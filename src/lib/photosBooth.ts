import { TZDate } from "@date-fns/tz";
import { z } from "zod";
import { prisma } from "./prisma.js";
import { HttpError } from "./http.js";
import { FUSEAU_METIER } from "./temps.js";
import { VENTE_REELLE, ventesDesSeances } from "./seancesVentes.js";
import { seanceDeVente } from "../codes/codes.js";
import { estUuid } from "../synchro-pikcloud/json-seance.js";

// Photos des événements booth (docs/photos-booth-dans-regie.md). Un événement booth programmé sur un lieu tourne sur une
// borne de la Régie, mais ses photos restent chez Booth : la Régie les affiche sans les copier. La vignette d'une vente
// est une adresse publique de Booth (code + photo_uuid) que le navigateur charge lui-même ; aucun appel de serveur à
// serveur, aucun secret. Booth répond 302 vers l'image, ou 404 : l'écran revient alors à la case « ? » avec la raison.

// Caractères acceptés par Booth dans ses adresses publiques (au-delà : 404 chez lui, autant ne rien construire)
const CODE = /^[A-Za-z0-9]{1,16}$/;
const UUID = /^[A-Za-z0-9-]{1,100}$/;

/** Séance d'un événement booth : son code et le photo_uuid de sa photo chez Booth */
export interface SeanceBooth {
  code: string;
  photoUuid: string;
}

/** Racine publique de Booth (BOOTH_URL, ex. https://booth.selfizee.fr), sans « / » final ; null si non configurée */
export function racineBooth(): string | null {
  const r = process.env.BOOTH_URL?.trim().replace(/\/+$/, "");
  return r || null;
}

function adresse(chemin: string, s: SeanceBooth): string | null {
  const r = racineBooth();
  return r && CODE.test(s.code) && UUID.test(s.photoUuid) ? `${r}/${chemin}/${s.code}/${s.photoUuid}` : null;
}

/** Vignette de la photo chez Booth, pour une balise img (302 vers l'image, 404 si absente ou supprimée) */
export const vignetteBooth = (s: SeanceBooth) => adresse("p-vignette", s);

/** Page de la photo chez Booth (« Voir chez Booth ») ; sa première ouverture compte un scan QR dans les stats de Booth */
export const lienBooth = (s: SeanceBooth) => adresse("p", s);

/** Raison affichée quand la vignette Booth ne se charge pas (ou ne peut pas être construite) */
export function raisonBooth(s: SeanceBooth): string {
  return racineBooth() && vignetteBooth(s)
    ? `Photo pas trouvée chez Booth (événement booth ${s.code})`
    : `Photo chez Booth (événement booth ${s.code}), pas affichable ici`;
}

/** Parmi ces codes de séance, ceux d'un événement booth : tout code qui n'est pas un événement de la Régie */
export async function codesBooth(codes: string[]): Promise<Set<string>> {
  const valides = [...new Set(codes.filter((c) => CODE.test(c)))];
  if (!valides.length) return new Set();
  const candidats = [...new Set([...valides, ...valides.map((c) => c.toUpperCase())])];
  const regie = new Set(
    (await prisma.configEvenement.findMany({ where: { code: { in: candidats } }, select: { code: true } })).map((e) => e.code.toUpperCase())
  );
  return new Set(valides.filter((c) => !regie.has(c.toUpperCase())));
}

/**
 * Séance booth de chaque vente. Le parcours de sa séance (même borne, identifiant de vente = code de séance + « -n »)
 * donne le code de l'événement ; si ce n'est pas un événement de la Régie, la photo est chez Booth. photo_uuid : celui
 * du parcours (tel que la borne l'envoie), sinon celui de la vente. Sans parcours, rien : on ne connaît pas le code.
 * Clé : id de la vente.
 */
export async function seancesBooth(
  ventes: { id: bigint; borneId: number; transactionIdModule: string; pikcloudUuid: string | null }[]
): Promise<Map<bigint, SeanceBooth>> {
  const resultat = new Map<bigint, SeanceBooth>();
  if (!ventes.length) return resultat;
  const parBorne = new Map<number, Set<string>>();
  for (const v of ventes) parBorne.set(v.borneId, (parBorne.get(v.borneId) ?? new Set()).add(seanceDeVente(v.transactionIdModule)));
  const parcours = await prisma.parcours.findMany({
    where: { OR: [...parBorne].map(([borneId, seances]) => ({ borneId, parcoursId: { in: [...seances] } })) },
    select: { borneId: true, parcoursId: true, evenement: true, photoUuid: true },
  });
  if (!parcours.length) return resultat;
  const booth = await codesBooth(parcours.map((p) => p.evenement));
  const seances = new Map(parcours.map((p) => [`${p.borneId}|${p.parcoursId}`, p]));
  for (const v of ventes) {
    const p = seances.get(`${v.borneId}|${seanceDeVente(v.transactionIdModule)}`);
    const photoUuid = p?.photoUuid ?? v.pikcloudUuid;
    if (p && photoUuid && booth.has(p.evenement)) resultat.set(v.id, { code: p.evenement, photoUuid });
  }
  return resultat;
}

// ——— Galerie d'un créneau booth : la liste lue chez Booth (GET /api/regie/photos, secret X-Regie-Token) ———

/** Photos par page dans la galerie d'un créneau booth (Booth : 100 au plus) */
export const PAR_PAGE_BOOTH = 48;
const DELAI_BOOTH_MS = 5_000;

const texte = z.string().nullish().transform((v) => v ?? null);
const photoBoothSchema = z.looseObject({
  uuid: texte,
  borne: texte,
  date_photo: texte,
  type_media: texte,
  url_photo: texte,
  url_vignette: texte,
  count_print: z.number().nullish().transform((v) => v ?? null),
  test: z.boolean().nullish().transform((v) => v ?? false),
});
const listeBoothSchema = z.looseObject({ total: z.number().int().min(0), page: z.number().int(), par_page: z.number().int(), photos: z.array(photoBoothSchema) });

const INDISPONIBLE = () => new HttpError(502, "BOOTH_INDISPONIBLE", "Booth ne répond pas : les photos de cet événement ne peuvent pas être affichées pour l'instant.");

/**
 * Une page de photos d'un code chez Booth. `bornes` : toujours envoyées (un même code peut tourner hors Régie) ;
 * `du` / `au` en heure locale de la borne, « AAAA-MM-JJ HH:MM:SS », bornes incluses. Toute réponse autre qu'un 200
 * lisible (Booth pas à jour, en panne, secret refusé) : « Booth ne répond pas ».
 */
export async function listePhotosBooth(p: { code: string; bornes: string[]; du?: string; au?: string; page: number; parPage: number }) {
  const racine = racineBooth();
  const secret = process.env.BOOTH_API_TOKEN?.trim();
  if (!racine || !secret) throw new HttpError(503, "BOOTH_NON_CONFIGURE", "La lecture des photos chez Booth n'est pas configurée.");
  const q = new URLSearchParams({ code: p.code, bornes: p.bornes.join(","), page: String(p.page), par_page: String(p.parPage) });
  if (p.du) q.set("du", p.du);
  if (p.au) q.set("au", p.au);
  let reponse: Response;
  try {
    reponse = await fetch(`${racine}/api/regie/photos?${q}`, {
      headers: { "X-Regie-Token": secret, Accept: "application/json" },
      signal: AbortSignal.timeout(DELAI_BOOTH_MS),
    });
  } catch {
    throw INDISPONIBLE();
  }
  if (reponse.status !== 200) throw INDISPONIBLE();
  const corps = listeBoothSchema.safeParse(await reponse.json().catch(() => null));
  if (!corps.success) throw INDISPONIBLE();
  return corps.data;
}

/** Heure locale de Booth (« AAAA-MM-JJ HH:MM[:SS] », Paris) en instant ISO ; null si illisible */
function instantDeBooth(s: string | null): string | null {
  const m = s ? /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s) : null;
  if (!m) return null;
  const d = new TZDate(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0), FUSEAU_METIER);
  return Number.isNaN(d.getTime()) ? null : new Date(d.getTime()).toISOString();
}

/** Instant d'une heure locale de Paris (« AAAA-MM-JJ HH:MM:SS ») */
const instantParis = (local: string) => new Date(new TZDate(+local.slice(0, 4), +local.slice(5, 7) - 1, +local.slice(8, 10), +local.slice(11, 13), +local.slice(14, 16), +local.slice(17, 19), FUSEAU_METIER).getTime());

const jour = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Photos d'un créneau booth du lieu, lues chez Booth. Période : celle du créneau (jours en heure de Paris), réduite aux
 * jours choisis dans la galerie ; un booth par défaut n'a pas de dates, seulement celles de la galerie. Bornes : celles
 * affectées au lieu sur la période. Chaque photo est marquée « vendue » si une vraie vente du lieu a son photo_uuid.
 */
export async function photosCreneauBooth(
  lieuId: number,
  c: { code: string; nom: string | null; parDefaut: boolean; dateDebut: Date; dateFin: Date; heureDebut: string | null; heureFin: string | null },
  f: { du?: string; au?: string; page: number }
) {
  const bornesDu = [!c.parDefaut ? `${jour(c.dateDebut)} ${c.heureDebut ?? "00:00"}:00` : null, f.du ? `${f.du} 00:00:00` : null].filter((x): x is string => !!x);
  const bornesAu = [!c.parDefaut ? `${jour(c.dateFin)} ${c.heureFin ? `${c.heureFin}:00` : "23:59:59"}` : null, f.au ? `${f.au} 23:59:59` : null].filter((x): x is string => !!x);
  const du = bornesDu.sort().at(-1); // le plus tard des débuts
  const au = bornesAu.sort().at(0); // la plus tôt des fins
  const vide = { total: 0, page: f.page, parPage: PAR_PAGE_BOOTH, du: du ?? null, au: au ?? null, bornes: [] as string[], photos: [] };
  if (du && au && du > au) return vide;

  const affectations = await prisma.affectationBorne.findMany({
    where: {
      lieuId,
      ...(au ? { debut: { lte: instantParis(au) } } : {}),
      ...(du ? { OR: [{ fin: null }, { fin: { gte: instantParis(du) } }] } : {}),
    },
    select: { borne: { select: { identifiant: true } } },
  });
  const bornes = [...new Set(affectations.map((a) => a.borne.identifiant))].sort();
  if (!bornes.length) return vide;

  const liste = await listePhotosBooth({ code: c.code, bornes, du, au, page: f.page, parPage: PAR_PAGE_BOOTH });
  const uuids = liste.photos.map((p) => p.uuid).filter((u): u is string => !!u);
  const vendues = new Set(uuids.length ? (await ventesDesSeances(uuids, { ...VENTE_REELLE, lieuId }, estUuid)).map((v) => v.photoUuid) : []);
  return {
    total: liste.total,
    page: f.page,
    parPage: PAR_PAGE_BOOTH,
    du: du ?? null,
    au: au ?? null,
    bornes,
    photos: liste.photos.map((p) => ({
      uuid: p.uuid,
      borne: p.borne,
      datePhoto: instantDeBooth(p.date_photo),
      video: p.type_media === "video",
      urlPhoto: p.url_photo,
      urlVignette: p.url_vignette,
      nbTirages: p.count_print,
      test: p.test,
      vendue: !!p.uuid && vendues.has(p.uuid),
      lienBooth: p.uuid ? lienBooth({ code: c.code, photoUuid: p.uuid }) : null,
    })),
  };
}
