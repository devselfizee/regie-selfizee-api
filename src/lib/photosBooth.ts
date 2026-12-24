import { TZDate } from "@date-fns/tz";
import { format } from "date-fns";
import { z } from "zod";
import { prisma } from "./prisma.js";
import { HttpError } from "./http.js";
import { FUSEAU_METIER } from "./temps.js";
import { VENTE_REELLE, ventesDesSeances } from "./seancesVentes.js";
import { parcoursDeVente, seancesPossibles } from "../codes/codes.js";
import { identifiantSeance } from "../synchro-pikcloud/json-seance.js";

// Photos des événements booth (docs/photos-booth-dans-regie.md). Un événement booth programmé sur un lieu tourne sur une
// borne de la Régie, mais ses photos restent chez Booth : la Régie les affiche sans les copier. La vignette d'une vente
// est une adresse publique de Booth (code + photo_uuid) que le navigateur charge lui-même ; aucun appel de serveur à
// serveur, aucun secret. Booth répond 302 vers l'image, ou 404 : l'écran revient alors à la case « ? » avec la raison.
// La borne (logiciel 2.0) n'envoie pas toujours le photo_uuid d'une séance booth, ni dans le parcours ni avec la vente :
// il est alors retrouvé chez Booth par la borne et l'heure du parcours, puis écrit dans le parcours (seul l'identifiant
// est gardé, la photo reste chez Booth).

// Caractères acceptés par Booth dans ses adresses publiques (au-delà : 404 chez lui, autant ne rien construire)
const CODE = /^[A-Za-z0-9]{1,16}$/;
const UUID = /^[A-Za-z0-9-]{1,100}$/;

/**
 * photo_uuid sous la forme de la Régie : minuscules, sans tirets (identifiantSeance). C'est aussi celle de Booth, qui le
 * garde tel que la borne l'envoie : 32 ou 64 hexadécimaux, jamais de tiret (vérifié le 08/12 sur 680 photos ; une
 * adresse avec tirets répond 404). Sert aux adresses de Booth et à comparer ses identifiants avec ceux de la Régie.
 */
const forme = (u: string) => identifiantSeance(u) ?? u;

/** Séance d'un événement booth : son code et le photo_uuid de sa photo chez Booth (null : pas trouvée) */
export interface SeanceBooth {
  code: string;
  photoUuid: string | null;
}

/** Racine publique de Booth (BOOTH_URL, ex. https://booth.selfizee.fr), sans « / » final ; null si non configurée */
export function racineBooth(): string | null {
  const r = process.env.BOOTH_URL?.trim().replace(/\/+$/, "");
  return r || null;
}

function adresse(chemin: string, s: SeanceBooth): string | null {
  const r = racineBooth();
  return r && s.photoUuid && CODE.test(s.code) && UUID.test(s.photoUuid) ? `${r}/${chemin}/${s.code}/${forme(s.photoUuid)}` : null;
}

/** Vignette de la photo chez Booth, pour une balise img (302 vers l'image, 404 si absente ou supprimée) */
export const vignetteBooth = (s: SeanceBooth) => adresse("p-vignette", s);

/** Page de la photo chez Booth (« Voir chez Booth ») ; sa première ouverture compte un scan QR dans les stats de Booth */
export const lienBooth = (s: SeanceBooth) => adresse("p", s);

/** Raison affichée quand la vignette Booth ne se charge pas, ou qu'aucune photo de la séance n'a été trouvée chez Booth */
export function raisonBooth(s: SeanceBooth): string {
  return racineBooth() ? `Photo pas trouvée chez Booth (événement booth ${s.code})` : `Photo chez Booth (événement booth ${s.code}), pas affichable ici`;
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

/** Parmi ces codes, ceux programmés comme événement booth sur un lieu de la Régie (créneaux, booth par défaut), en majuscules */
async function codesProgrammes(codes: string[]): Promise<Set<string>> {
  const majuscules = [...new Set(codes.map((c) => c.toUpperCase()))];
  if (!majuscules.length) return new Set();
  return new Set((await prisma.evenementBooth.findMany({ where: { code: { in: majuscules } }, select: { code: true }, distinct: ["code"] })).map((e) => e.code.toUpperCase()));
}

/**
 * Séance booth de chaque vente. Le parcours de sa séance (même borne, identifiant de vente = code de séance + « -n »)
 * donne le code de l'événement ; si ce n'est pas un événement de la Régie, la photo est chez Booth. photo_uuid : celui
 * du parcours, sinon celui de la vente, sinon retrouvé chez Booth par l'heure (voir retrouverChezBooth). Sans aucun
 * photo_uuid, seul un code programmé comme booth dans la Régie fait une séance booth, trouvée ou non chez Booth (jamais
 * rapprochée d'une photo de la Régie) : la séance d'un événement de la Régie supprimé depuis garde son rapprochement par
 * l'heure. Sans parcours, rien : on ne connaît pas le code. Clé : id de la vente.
 */
export async function seancesBooth(
  ventes: { id: bigint; borneId: number; transactionIdModule: string; pikcloudUuid: string | null }[]
): Promise<Map<bigint, SeanceBooth>> {
  const resultat = new Map<bigint, SeanceBooth>();
  if (!ventes.length) return resultat;
  const parBorne = new Map<number, Set<string>>();
  for (const v of ventes) {
    const ids = parBorne.get(v.borneId) ?? new Set<string>();
    for (const id of seancesPossibles(v.transactionIdModule)) ids.add(id);
    parBorne.set(v.borneId, ids);
  }
  const parcours = await prisma.parcours.findMany({
    where: { OR: [...parBorne].map(([borneId, seances]) => ({ borneId, parcoursId: { in: [...seances] } })) },
    select: { borneId: true, parcoursId: true, evenement: true, photoUuid: true, debut: true, fin: true },
  });
  if (!parcours.length) return resultat;
  const booth = await codesBooth(parcours.map((p) => p.evenement));
  const tous = new Map(parcours.map((p) => [cle(p), p]));
  // Parcours de la séance (au besoin daté de la veille : séance payée après minuit), s'il est d'un événement booth
  const seanceDe = (v: (typeof ventes)[number]) => {
    const p = parcoursDeVente(tous, v);
    return p && booth.has(p.evenement) ? p : undefined;
  };
  const sansUuid = new Map<string, ParcoursSeance>();
  for (const v of ventes) {
    const p = seanceDe(v);
    if (p && !p.photoUuid && !v.pikcloudUuid) sansUuid.set(cle(p), p);
  }
  const programmes = await codesProgrammes([...sansUuid.values()].map((p) => p.evenement));
  const aChercher = [...sansUuid.values()].filter((p) => programmes.has(p.evenement.toUpperCase()));
  const retrouves = aChercher.length ? await retrouverChezBooth(aChercher) : new Map<string, string>();
  for (const v of ventes) {
    const p = seanceDe(v);
    if (!p) continue;
    const photoUuid = p.photoUuid ?? v.pikcloudUuid ?? retrouves.get(cle(p)) ?? null;
    if (photoUuid || programmes.has(p.evenement.toUpperCase())) resultat.set(v.id, { code: p.evenement, photoUuid });
  }
  return resultat;
}

// ——— photo_uuid que la borne n'a pas envoyé : retrouvé chez Booth par la borne et l'heure ———

/** Parcours d'une séance booth (son code est dans evenement) */
interface ParcoursSeance {
  borneId: number;
  parcoursId: string;
  evenement: string;
  debut: Date;
  fin: Date;
}
const cle = (p: { borneId: number; parcoursId: string }) => `${p.borneId}|${p.parcoursId}`;

/** Instant → heure locale de Paris au format de Booth (« AAAA-MM-JJ HH:MM:SS ») */
const heureBooth = (d: Date) => format(new TZDate(d.getTime(), FUSEAU_METIER), "yyyy-MM-dd HH:mm:ss");

/**
 * Photo de chaque séance parmi des photos d'un code chez Booth : même borne, prise de vue entre le début et la fin du
 * parcours, bornes comprises. Les deux heures viennent de l'horloge de la borne, qui ne fait qu'une séance à la fois.
 * Plusieurs photos dans une séance : la photo plutôt que la vidéo, puis la première. Clé : borne|parcours → photo_uuid,
 * sous la forme de la Régie (c'est elle qui est écrite dans le parcours).
 */
function photosDesSeances(parcours: (ParcoursSeance & { borne: string })[], photos: z.infer<typeof photoBoothSchema>[]): Map<string, string> {
  const choisies = new Map<string, { uuid: string; video: boolean; t: number }>();
  for (const ph of photos) {
    const iso = instantDeBooth(ph.date_photo);
    if (!ph.uuid || !UUID.test(ph.uuid) || !ph.borne || !iso) continue;
    const t = Date.parse(iso);
    const borne = ph.borne.toUpperCase();
    const p = parcours.find((x) => x.borne.toUpperCase() === borne && x.debut.getTime() <= t && t <= x.fin.getTime());
    if (!p) continue;
    const video = ph.type_media === "video";
    const c = choisies.get(cle(p));
    if (!c || (c.video && !video) || (c.video === video && t < c.t)) choisies.set(cle(p), { uuid: forme(ph.uuid), video, t });
  }
  return new Map([...choisies].map(([k, c]) => [k, c.uuid]));
}

/** Écrit le photo_uuid retrouvé dans le parcours, s'il n'en a toujours pas : la séance n'est plus cherchée ensuite */
async function enregistrerUuids(parcours: ParcoursSeance[], trouves: Map<string, string>) {
  await Promise.all(
    parcours
      .filter((p) => trouves.has(cle(p)))
      .map((p) => prisma.parcours.updateMany({ where: { borneId: p.borneId, parcoursId: p.parcoursId, photoUuid: null }, data: { photoUuid: trouves.get(cle(p))! } }))
  );
}

const PAR_PAGE_MAX_BOOTH = 100; // maximum de Booth
const PAGES_MAX_BOOTH = 5;
const REESSAI_INTROUVABLE_MS = 10 * 60_000; // photo pas encore arrivée chez Booth (PikCloud la transmet en différé)
const REESSAI_PANNE_MS = 60_000;
/** Séances sans photo chez Booth au dernier essai : borne|parcours → instant avant lequel ne pas redemander */
const pasChezBooth = new Map<string, number>();

/**
 * photo_uuid de séances booth que la borne n'a envoyé ni dans le parcours ni avec la vente (logiciel 2.0), retrouvé
 * dans la liste de Booth (secret X-Regie-Token) : un appel par code et par borne, sur la période de ces séances. Ce qui
 * est trouvé est écrit dans le parcours ; une séance sans photo chez Booth n'est redemandée qu'après 10 minutes
 * (1 minute si Booth ne répond pas), pour ne pas l'interroger à chaque affichage. Booth pas configuré : rien.
 */
async function retrouverChezBooth(parcours: ParcoursSeance[]): Promise<Map<string, string>> {
  const trouves = new Map<string, string>();
  const maintenant = Date.now();
  if (pasChezBooth.size > 5_000) for (const [k, t] of pasChezBooth) if (t <= maintenant) pasChezBooth.delete(k);
  const aChercher = parcours.filter((p) => (pasChezBooth.get(cle(p)) ?? 0) <= maintenant);
  if (!aChercher.length || !racineBooth() || !process.env.BOOTH_API_TOKEN?.trim()) return trouves;

  const bornes = new Map(
    (await prisma.borne.findMany({ where: { id: { in: [...new Set(aChercher.map((p) => p.borneId))] } }, select: { id: true, identifiant: true } })).map((b) => [b.id, b.identifiant])
  );
  const groupes = new Map<string, (ParcoursSeance & { borne: string })[]>();
  for (const p of aChercher) {
    const borne = bornes.get(p.borneId);
    if (borne) groupes.set(`${p.evenement}|${borne}`, [...(groupes.get(`${p.evenement}|${borne}`) ?? []), { ...p, borne }]);
  }
  await Promise.all(
    [...groupes.values()].map(async (g) => {
      const du = heureBooth(new Date(Math.min(...g.map((p) => p.debut.getTime()))));
      const au = heureBooth(new Date(Math.max(...g.map((p) => p.fin.getTime()))));
      const photos: z.infer<typeof photoBoothSchema>[] = [];
      try {
        for (let page = 1; page <= PAGES_MAX_BOOTH; page++) {
          const l = await listePhotosBooth({ code: g[0].evenement, bornes: [g[0].borne], du, au, page, parPage: PAR_PAGE_MAX_BOOTH });
          photos.push(...l.photos);
          if (l.photos.length < PAR_PAGE_MAX_BOOTH || photos.length >= l.total) break;
        }
      } catch {
        for (const p of g) pasChezBooth.set(cle(p), maintenant + REESSAI_PANNE_MS);
        return;
      }
      const lies = photosDesSeances(g, photos);
      for (const p of g) {
        const u = lies.get(cle(p));
        if (u) trouves.set(cle(p), u);
        else pasChezBooth.set(cle(p), maintenant + REESSAI_INTROUVABLE_MS);
      }
    })
  );
  await enregistrerUuids(aChercher, trouves);
  return trouves;
}

/**
 * Sens inverse, pour la galerie : les photos d'une page de Booth donnent leur photo_uuid aux parcours de leurs séances
 * qui n'en ont pas (même règle), pour que les photos vendues soient marquées sans attendre l'affichage des ventes.
 */
async function lierPhotosAuxParcours(code: string, photos: z.infer<typeof photoBoothSchema>[]) {
  const datees = photos.map((p) => ({ p, iso: instantDeBooth(p.date_photo) })).filter((x) => x.p.uuid && x.p.borne && x.iso);
  if (!datees.length) return;
  const instants = datees.map((x) => Date.parse(x.iso!));
  const parcours = await prisma.parcours.findMany({
    where: {
      photoUuid: null,
      evenement: { equals: code, mode: "insensitive" },
      borne: { identifiant: { in: [...new Set(datees.map((x) => x.p.borne!))], mode: "insensitive" } },
      debut: { lte: new Date(Math.max(...instants)) },
      fin: { gte: new Date(Math.min(...instants)) },
    },
    select: { borneId: true, parcoursId: true, evenement: true, debut: true, fin: true, borne: { select: { identifiant: true } } },
  });
  if (!parcours.length) return;
  const seances = parcours.map(({ borne, ...p }) => ({ ...p, borne: borne.identifiant }));
  await enregistrerUuids(seances, photosDesSeances(seances, photos));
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

/** La lecture des listes de Booth est-elle configurée (adresse et secret) ? */
export const boothLisible = () => !!racineBooth() && !!process.env.BOOTH_API_TOKEN?.trim();

/** Écart toléré entre l'heure de la photo chez Booth et les bornes du parcours */
const MARGE_SEANCE_MS = 10 * 60_000;

/**
 * Le fichier d'origine de la photo d'une vente d'événement booth (`url_photo` chez Booth), pour le télécharger depuis le
 * récap de la commande (retour du 24/12/2026) : relu dans la liste de Booth (secret) par le code, la borne et la
 * période du parcours, reconnu par son photo_uuid. null : pas une séance booth, photo inconnue de Booth, ou sans
 * adresse. Booth en panne ou pas configuré : l'erreur de listePhotosBooth.
 */
export async function fichierBoothDeVente(v: { id: bigint; borneId: number; transactionIdModule: string; pikcloudUuid: string | null }) {
  const s = (await seancesBooth([v])).get(v.id);
  if (!s?.photoUuid) return null;
  const [parcours, borne] = await Promise.all([
    prisma.parcours.findMany({
      where: { borneId: v.borneId, parcoursId: { in: seancesPossibles(v.transactionIdModule) } },
      select: { borneId: true, parcoursId: true, debut: true, fin: true },
    }),
    prisma.borne.findUnique({ where: { id: v.borneId }, select: { identifiant: true } }),
  ]);
  const p = parcoursDeVente(new Map(parcours.map((x) => [cle(x), x])), v);
  if (!p || !borne) return null;
  const du = heureBooth(new Date(p.debut.getTime() - MARGE_SEANCE_MS));
  const au = heureBooth(new Date(p.fin.getTime() + MARGE_SEANCE_MS));
  const uuid = forme(s.photoUuid);
  for (let page = 1; page <= PAGES_MAX_BOOTH; page++) {
    const l = await listePhotosBooth({ code: s.code, bornes: [borne.identifiant], du, au, page, parPage: PAR_PAGE_MAX_BOOTH });
    const photo = l.photos.find((x) => !!x.uuid && forme(x.uuid) === uuid);
    if (photo) {
      if (!photo.url_photo || !/^https?:\/\//i.test(photo.url_photo)) return null;
      return { code: s.code, url: photo.url_photo, video: photo.type_media === "video", datePhoto: instantDeBooth(photo.date_photo) };
    }
    if (l.photos.length < PAR_PAGE_MAX_BOOTH || page * PAR_PAGE_MAX_BOOTH >= l.total) break;
  }
  return null;
}

/** Pages de 100 lues au plus pour la galerie client d'un événement booth (10 000 photos) */
const PAGES_MAX_GALERIE = 100;
/** Pages demandées à Booth en même temps */
const APPELS_SIMULTANES = 4;
/** Liste gardée 2 minutes : le visiteur qui défile, filtre ou trie ne relance pas toute la lecture */
const CACHE_LISTE_MS = 2 * 60_000;
const listesGardees = new Map<string, { expire: number; photos: Promise<z.infer<typeof photoBoothSchema>[]> }>();
/** Oublie les listes gardées (tests) */
export const oublierListesBooth = () => listesGardees.clear();

/**
 * Toutes les photos d'un code chez Booth sur une période et des bornes, dans l'ordre de Booth (date_photo décroissante,
 * photos sans date en dernier), pour la galerie client : filtres par type, tri, compteurs et retrait des séances de
 * test se font ensuite sur la liste entière, ce que la liste paginée de Booth ne permet pas. Première page, puis les
 * suivantes par 4 ; gardée 2 minutes (une lecture partagée par les visiteurs simultanés). Booth en panne : 502, rien
 * n'est gardé.
 */
export function toutesPhotosBooth(p: { code: string; bornes: string[]; du?: string; au?: string }) {
  const cle = JSON.stringify([p.code, p.bornes, p.du ?? null, p.au ?? null]);
  const maintenant = Date.now();
  const gardee = listesGardees.get(cle);
  if (gardee && gardee.expire > maintenant) return gardee.photos;
  if (listesGardees.size > 200) for (const [k, v] of listesGardees) if (v.expire <= maintenant) listesGardees.delete(k);

  const photos = (async () => {
    const lire = (page: number) => listePhotosBooth({ ...p, page, parPage: PAR_PAGE_MAX_BOOTH });
    const premiere = await lire(1);
    const pages = Math.min(PAGES_MAX_GALERIE, Math.ceil(premiere.total / PAR_PAGE_MAX_BOOTH));
    const suite: z.infer<typeof photoBoothSchema>[][] = [];
    for (let debut = 2; debut <= pages; debut += APPELS_SIMULTANES) {
      const lot = Array.from({ length: Math.min(APPELS_SIMULTANES, pages - debut + 1) }, (_, i) => lire(debut + i));
      suite.push(...(await Promise.all(lot)).map((l) => l.photos));
    }
    return [premiere.photos, ...suite].flat();
  })();
  listesGardees.set(cle, { expire: maintenant + CACHE_LISTE_MS, photos });
  photos.catch(() => listesGardees.delete(cle));
  return photos;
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
export type CreneauBooth = { code: string; nom: string | null; parDefaut: boolean; dateDebut: Date; dateFin: Date; heureDebut: string | null; heureFin: string | null };

/** Période d'un créneau, en heure de Paris, réduite aux jours choisis ; début après la fin : jours choisis hors du créneau */
function periodeCreneauBooth(c: CreneauBooth, f: { du?: string; au?: string } = {}) {
  const bornesDu = [!c.parDefaut ? `${jour(c.dateDebut)} ${c.heureDebut ?? "00:00"}:00` : null, f.du ? `${f.du} 00:00:00` : null].filter((x): x is string => !!x);
  const bornesAu = [!c.parDefaut ? `${jour(c.dateFin)} ${c.heureFin ? `${c.heureFin}:00` : "23:59:59"}` : null, f.au ? `${f.au} 23:59:59` : null].filter((x): x is string => !!x);
  return {
    du: bornesDu.sort().at(-1), // le plus tard des débuts
    au: bornesAu.sort().at(0), // la plus tôt des fins
  };
}

/**
 * Ce qu'on demande à Booth pour un créneau : période (celle du créneau en heure de Paris, réduite aux jours choisis ;
 * aucune pour un booth par défaut, hors jours choisis) et bornes affectées au lieu sur cette période. Vide : rien à lire.
 */
export async function perimetreCreneauBooth(lieuId: number, c: CreneauBooth, f: { du?: string; au?: string } = {}) {
  const { du, au } = periodeCreneauBooth(c, f);
  if (du && au && du > au) return { du, au, bornes: [] as string[] };

  const affectations = await prisma.affectationBorne.findMany({
    where: {
      lieuId,
      ...(au ? { debut: { lte: instantParis(au) } } : {}),
      ...(du ? { OR: [{ fin: null }, { fin: { gte: instantParis(du) } }] } : {}),
    },
    select: { borne: { select: { identifiant: true } } },
  });
  return { du, au, bornes: [...new Set(affectations.map((a) => a.borne.identifiant))].sort() };
}

/** Une photo de Booth telle que la Régie la montre (galerie interne et galerie client). */
export type PhotoBooth = ReturnType<typeof photoDeBooth>;
export const photoDeBooth = (p: z.infer<typeof photoBoothSchema>) => ({
  uuid: p.uuid,
  borne: p.borne,
  datePhoto: instantDeBooth(p.date_photo),
  video: p.type_media === "video",
  urlPhoto: p.url_photo,
  urlVignette: p.url_vignette,
  nbTirages: p.count_print,
  test: p.test,
});

/**
 * Photos vendues parmi des photos d'un code booth (galerie de la Régie et galerie client) : vraies ventes du lieu reliées
 * à leur séance. Les séances dont la borne n'a pas envoyé le photo_uuid sont d'abord reliées par l'heure. Rend les
 * identifiants tels que Booth les donne ; comparés sous la forme de la Régie.
 */
export async function photosVenduesBooth(code: string, lieuId: number, photos: z.infer<typeof photoBoothSchema>[]): Promise<Set<string>> {
  await lierPhotosAuxParcours(code, photos);
  const avecUuid = photos.filter((p): p is typeof p & { uuid: string } => !!p.uuid);
  if (!avecUuid.length) return new Set();
  const vendues = new Set((await ventesDesSeances(avecUuid.map((p) => forme(p.uuid)), { ...VENTE_REELLE, lieuId })).map((v) => v.photoUuid));
  return new Set(avecUuid.filter((p) => vendues.has(forme(p.uuid))).map((p) => p.uuid));
}

/** Marge autour des parcours pour chercher leurs ventes (le paiement suit la séance) */
const MARGE_VENTES_MS = 60 * 60_000;

/**
 * Séances payées et montant encaissé d'un événement booth sur un lieu et une période (retour du 24/12/2026 : la galerie
 * d'un événement booth donne les mêmes chiffres que celle des événements de la Régie). Vraies ventes du lieu (acceptées,
 * débitées, hors cartes de test) dont le parcours de séance porte ce code et touche la période ; une séance
 * compte une fois, quel que soit son nombre de paiements. Lu dans la Régie seule : rien n'est demandé à Booth, et une
 * séance payée compte même si sa photo n'est pas (ou plus) chez Booth.
 */
export const ventesCreneauBooth = (lieuId: number, code: string, du?: string, au?: string) => ventesSeancesBooth([{ lieuId, code, du, au }]);

/**
 * Séances payées et montant de tous ces événements booth réunis, sur les jours choisis (page « Photos » : total des
 * événements de la Régie et des événements booth). Une séance compte une fois, même si deux événements du lieu portent
 * le même code sur la même période.
 */
export const ventesEvenementsBooth = (creneaux: (CreneauBooth & { lieuId: number })[], f: { du?: string; au?: string } = {}, sauf?: Set<bigint>) =>
  ventesSeancesBooth(
    creneaux.map((c) => ({ lieuId: c.lieuId, code: c.code, ...periodeCreneauBooth(c, f) })),
    sauf
  );

/** Séances d'un code booth sur un lieu et une période (heure de Paris ; sans borne : pas de limite de ce côté) */
type SeancesBooth = { lieuId: number; code: string; du?: string; au?: string };

/** `sauf` : ids de ventes à laisser de côté (déjà comptées ailleurs) */
async function ventesSeancesBooth(demandes: SeancesBooth[], sauf?: Set<bigint>): Promise<{ seancesPayees: number; montantTtcCents: number }> {
  const rien = { seancesPayees: 0, montantTtcCents: 0 };
  const portees = demandes
    .filter((d) => !(d.du && d.au && d.du > d.au)) // jours choisis hors du créneau
    .map((d) => ({ lieuId: d.lieuId, code: d.code.toLowerCase(), debut: d.du ? instantParis(d.du) : null, fin: d.au ? instantParis(d.au) : null }));
  if (!portees.length) return rien;
  // Une seule lecture pour toutes les demandes, à grosses mailles ; chaque parcours est ensuite vérifié sur sa demande
  const plusTot = portees.every((p) => p.debut) ? new Date(Math.min(...portees.map((p) => p.debut!.getTime()))) : null;
  const plusTard = portees.every((p) => p.fin) ? new Date(Math.max(...portees.map((p) => p.fin!.getTime()))) : null;
  const parcours = (
    await prisma.parcours.findMany({
      where: {
        lieuId: { in: [...new Set(portees.map((p) => p.lieuId))] },
        evenement: { in: [...new Set(portees.map((p) => p.code))], mode: "insensitive" },
        // Séance qui touche la période : une séance commencée avant et finie dedans a sa photo dans la liste de Booth
        ...(plusTot ? { fin: { gte: plusTot } } : {}),
        ...(plusTard ? { debut: { lte: plusTard } } : {}),
      },
      select: { lieuId: true, borneId: true, parcoursId: true, evenement: true, debut: true, fin: true },
    })
  ).filter((s) => portees.some((p) => p.lieuId === s.lieuId && p.code === s.evenement?.toLowerCase() && (!p.debut || s.fin >= p.debut) && (!p.fin || s.debut <= p.fin)));
  if (!parcours.length) return rien;
  const fenetres = new Map<string, { lieuId: number; borneId: number; debut: number; fin: number }>();
  for (const p of parcours) {
    const k = `${p.lieuId}|${p.borneId}`;
    const b = fenetres.get(k);
    fenetres.set(k, { lieuId: p.lieuId!, borneId: p.borneId, debut: Math.min(b?.debut ?? Infinity, p.debut.getTime()), fin: Math.max(b?.fin ?? -Infinity, p.fin.getTime()) });
  }
  const ventes = await prisma.transaction.findMany({
    where: {
      ...VENTE_REELLE,
      OR: [...fenetres.values()].map((f) => ({ lieuId: f.lieuId, borneId: f.borneId, horodatage: { gte: new Date(f.debut - MARGE_VENTES_MS), lte: new Date(f.fin + MARGE_VENTES_MS) } })),
    },
    select: { id: true, borneId: true, transactionIdModule: true, montantTtcCents: true },
  });
  const seances = new Map(parcours.map((p) => [cle(p), cle(p)]));
  const payees = new Set<string>();
  let montantTtcCents = 0;
  for (const v of ventes) {
    const seance = parcoursDeVente(seances, v);
    if (!seance || sauf?.has(v.id)) continue;
    payees.add(seance);
    montantTtcCents += v.montantTtcCents;
  }
  return { seancesPayees: payees.size, montantTtcCents };
}

export async function photosCreneauBooth(lieuId: number, c: CreneauBooth, f: { du?: string; au?: string; page: number }) {
  const { du, au, bornes } = await perimetreCreneauBooth(lieuId, c, f);
  const ventes = await ventesCreneauBooth(lieuId, c.code, du, au);
  const vide = { total: 0, page: f.page, parPage: PAR_PAGE_BOOTH, du: du ?? null, au: au ?? null, bornes: [] as string[], ventes, photos: [] };
  if (!bornes.length) return vide;

  const liste = await listePhotosBooth({ code: c.code, bornes, du, au, page: f.page, parPage: PAR_PAGE_BOOTH });
  const vendues = await photosVenduesBooth(c.code, lieuId, liste.photos);
  return {
    total: liste.total,
    page: f.page,
    parPage: PAR_PAGE_BOOTH,
    du: du ?? null,
    au: au ?? null,
    bornes,
    ventes,
    photos: liste.photos.map((p) => ({
      ...photoDeBooth(p),
      vendue: !!p.uuid && vendues.has(p.uuid),
      lienBooth: p.uuid ? lienBooth({ code: c.code, photoUuid: p.uuid }) : null,
    })),
  };
}
