import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { TZDate } from "@date-fns/tz";
import { format } from "date-fns";
import { z } from "zod";
import { Prisma, type GalerieClient } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../lib/http.js";
import { FUSEAU_METIER, jourEtHeureLocaux } from "../lib/temps.js";
import { EXTENSIONS_VIDEO, extensionDuChemin } from "../lib/stockage.js";
import { perimetreCreneauBooth, photoDeBooth, photosVenduesBooth, toutesPhotosBooth, type PhotoBooth } from "../lib/photosBooth.js";
import { mediasAchetes } from "../lib/seancesVentes.js";
import { urlSignee } from "../souvenir/seance.js";

// Galerie client d'un événement (galerie.selfizee.fr, demande du 22/12/2026 ; contrat : docs/galerie-client.md).
// Toutes les photos et vidéos d'un événement de la Régie (table medias) ou d'un événement booth (lues chez Booth),
// payées ou non. Deux entrées : le lien à clé longue (envoyé par e-mail, impossible à deviner) et le code d'accès de
// 8 caractères, tapé sur l'accueil de la galerie. Pas le code de l'événement : R + 3 caractères, imprimé dans le QR
// de chaque tirage, il ouvrirait la galerie entière à n'importe quel invité.

/** Sans 0, O, 1, I ni L : rien qui se confonde à la lecture ou au téléphone. */
const ALPHABET_CODE = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const LONGUEUR_CODE = 8;
/** Médias par page de la galerie (Booth en sert 100 au plus) */
export const PAR_PAGE_GALERIE = 48;
/** La date de fin n'est montrée aux visiteurs qu'à partir de 7 jours avant (retour du 22/12) */
export const PREAVIS_FIN_JOURS = 7;
const JOUR_MS = 86_400_000;

/**
 * Adresse publique de la galerie (GALERIE_URL). Par défaut galerie-dev.selfizee.fr, pour le moment (décision du
 * 22/12/2026) : galerie.selfizee.fr ensuite, quand son DNS et son certificat seront en place.
 */
export const adresseGalerie = () => (process.env.GALERIE_URL?.trim() || "https://galerie-dev.selfizee.fr").replace(/\/+$/, "");
export const lienGalerie = (cle: string) => `${adresseGalerie()}/g/${cle}`;

export const nouvelleCle = () => randomBytes(16).toString("base64url");
export const nouveauCode = () => Array.from({ length: LONGUEUR_CODE }, () => ALPHABET_CODE[randomInt(ALPHABET_CODE.length)]).join("");

/** « K7PX2M9Q » → « K7PX-2M9Q », comme on l'affiche et l'envoie. */
export const codeAffiche = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/** Code tapé (espaces, tirets, minuscules acceptés) → forme de la base ; null s'il ne peut pas exister. */
export function normaliserCodeGalerie(brut: string): string | null {
  const c = brut.toUpperCase().replace(/[\s\-.]/g, "");
  return c.length === LONGUEUR_CODE && [...c].every((x) => ALPHABET_CODE.includes(x)) ? c : null;
}

/** Une clé de lien bien formée (22 caractères base64url) : évite d'interroger la base pour n'importe quoi. */
export const cleValide = (cle: string) => /^[A-Za-z0-9_-]{22}$/.test(cle);

const jourParis = (instant = new Date()) => jourEtHeureLocaux(instant).jour.toISOString().slice(0, 10);

/** La galerie s'ouvre-t-elle ? Active, et dernier jour (heure de Paris, inclus) pas encore passé. */
export const galerieOuverte = (g: Pick<GalerieClient, "active" | "finLe">, maintenant = new Date()) =>
  g.active && (!g.finLe || g.finLe.toISOString().slice(0, 10) >= jourParis(maintenant));

/** Dernier jour montré au visiteur : seulement s'il tombe dans les 7 jours, sinon null. */
export function finAnnoncee(g: Pick<GalerieClient, "finLe">, maintenant = new Date()): string | null {
  if (!g.finLe) return null;
  const fin = g.finLe.toISOString().slice(0, 10);
  const reste = (Date.parse(`${fin}T00:00:00Z`) - Date.parse(`${jourParis(maintenant)}T00:00:00Z`)) / JOUR_MS;
  return reste >= 0 && reste <= PREAVIS_FIN_JOURS ? fin : null;
}

/** La date de fin saisie dans la Régie : aujourd'hui ou plus tard (pour fermer tout de suite : « Désactiver »). */
export function finSaisie(fin: string | null, maintenant = new Date()): Date | null {
  if (fin === null) return null;
  if (fin < jourParis(maintenant)) throw new HttpError(400, "DATE_PASSEE", "Cette date est passée : choisissez aujourd'hui ou plus tard, ou désactivez le lien.");
  return new Date(`${fin}T00:00:00Z`);
}

/** Crée la clé et le code ; recommence si l'un d'eux existe déjà (improbable : 128 bits, 31⁸ codes). */
export async function avecCleEtCode<T>(ecrire: (cle: string, code: string) => Promise<T>): Promise<T> {
  for (let essai = 0; ; essai++) {
    try {
      return await ecrire(nouvelleCle(), nouveauCode());
    } catch (e) {
      const champs = e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002" ? String(e.meta?.target ?? "") : "";
      if (essai >= 4 || !/cle|code/.test(champs)) throw e;
    }
  }
}

// ─── L'événement montré ───

export type Sorte = "evenement" | "booth";

export interface EvenementGalerie {
  sorte: Sorte;
  id: number;
  lieuId: number;
  /** Nom de l'événement ; l'habituel d'un lieu (sans nom) prend le nom du lieu */
  titre: string;
  lieu: string;
  ville: string;
  /** Code de l'événement (Régie : R…, booth : celui de Booth) */
  code: string;
}

const lieuSelect = { select: { enseigne: true, ville: true } } as const;

/** L'événement d'une galerie (ou d'une sorte et d'un id, pour la Régie) ; null s'il n'existe plus. */
export async function evenementDe(cible: { configEvenementId: number | null; evenementBoothId: number | null }): Promise<EvenementGalerie | null> {
  if (cible.configEvenementId !== null) {
    const e = await prisma.configEvenement.findUnique({ where: { id: cible.configEvenementId }, include: { lieu: lieuSelect } });
    return e && { sorte: "evenement", id: e.id, lieuId: e.lieuId, titre: e.nom?.trim() || e.lieu.enseigne, lieu: e.lieu.enseigne, ville: e.lieu.ville ?? "", code: e.code };
  }
  if (cible.evenementBoothId !== null) {
    const b = await prisma.evenementBooth.findUnique({ where: { id: cible.evenementBoothId }, include: { lieu: lieuSelect } });
    return b && { sorte: "booth", id: b.id, lieuId: b.lieuId, titre: b.nom?.trim() || b.lieu.enseigne, lieu: b.lieu.enseigne, ville: b.lieu.ville ?? "", code: b.code };
  }
  return null;
}

export const cibleDe = (sorte: Sorte, id: number) => (sorte === "evenement" ? { configEvenementId: id, evenementBoothId: null } : { configEvenementId: null, evenementBoothId: id });

// ─── Les médias ───

export type TypeGalerie = "photo" | "video" | "gif";
export type Ordre = "recent" | "ancien";

export interface MediaGalerie {
  /** uuid du média (Régie) ou de la séance (booth) */
  id: string;
  type: TypeGalerie;
  prisLe: string | null;
  /** Vignette (JPEG, 480 px de large environ) ; null pour une vidéo de la Régie : la page montre la vidéo elle-même */
  vignette: string | null;
  /** Grand format : photo réduite à 1600 px, GIF ou vidéo tels quels */
  ecran: string | null;
  /** Fichier d'origine, en pièce jointe (null : pas de téléchargement possible) */
  telechargement: string | null;
  /** Jeton du lien de partage de cette photo seule (jetonPhoto) ; null : pas de lien possible */
  partage: string | null;
  /**
   * Achetée : séance payée (même règle que la galerie de la Régie), jamais le prix (demande du 23/12). Seulement dans
   * la galerie ; absent avec une photo partagée seule.
   */
  achetee?: boolean;
}

export interface PageGalerie {
  total: number;
  page: number;
  parPage: number;
  /** Nombre de médias par type, pour n'afficher que les filtres utiles (booth : jamais de GIF) */
  compteurs: Record<TypeGalerie, number>;
  /** Médias achetés de l'événement (tous types), pour le filtre « Achetées » */
  achetees: number;
  /** Premier et dernier jour des prises de vue (heure de Paris) */
  du: string | null;
  au: string | null;
  medias: MediaGalerie[];
}

// Types de la borne : boomerang et slowmotion sont des vidéos courtes, gif-multipose un GIF
const TYPES_VIDEO = ["video", "boomerang", "slowmotion"];
const finitPar = (exts: string[]) => exts.map((x) => ({ mediaChemin: { endsWith: `.${x}`, mode: "insensitive" as const } }));
const estVideo: Prisma.MediaWhereInput = { OR: [{ typeMedia: { in: TYPES_VIDEO } }, ...finitPar([...EXTENSIONS_VIDEO])] };
const estGif: Prisma.MediaWhereInput = { AND: [{ NOT: estVideo }, { OR: [{ typeMedia: { contains: "gif", mode: "insensitive" } }, ...finitPar(["gif"])] }] };
const FILTRES: Record<TypeGalerie, Prisma.MediaWhereInput> = { video: estVideo, gif: estGif, photo: { AND: [{ NOT: estVideo }, { NOT: estGif }] } };

/** Type d'un média de la Régie, même règle que les filtres. */
export function typeDe(m: { typeMedia: string; mediaChemin: string | null }): TypeGalerie {
  const ext = m.mediaChemin ? extensionDuChemin(m.mediaChemin) : "";
  if (TYPES_VIDEO.includes(m.typeMedia) || EXTENSIONS_VIDEO.has(ext)) return "video";
  if (/gif/i.test(m.typeMedia) || ext === "gif") return "gif";
  return "photo";
}

/** Les médias visibles d'un événement de la Régie : reçus, hors séances de test, pas encore effacés. */
export const visiblesDe = (configEvenementId: number): Prisma.MediaWhereInput => ({ configEvenementId, test: false, mediaStatut: "TELECHARGE", mediaChemin: { not: null } });

/**
 * Chemin signé d'un fichier de la galerie : v = vignette, e = grand format, t = téléchargement. Par le numéro de la
 * galerie, jamais sa clé : une photo partagée seule ne doit pas donner la clé de toute la galerie (la signature suffit
 * à ce que personne ne fabrique d'autre chemin).
 */
export const cheminFichier = (galerieId: number, uuid: string, format: "v" | "e" | "t") => `/galeries/f/${galerieId}/${uuid}/${format}`;

/**
 * Fichier d'un événement booth relayé par cette API : son adresse chez Booth, la date de prise de vue (heure de Paris,
 * pour le nom du fichier téléchargé) et vidéo ou non. Écrit dans le chemin signé : la route ne relaie que ce que la
 * galerie a elle-même listé.
 */
export interface SourceBooth {
  u: string;
  d: string | null;
  v: boolean;
}
const sourceBoothSchema = z.object({ u: z.url({ protocol: /^https?$/ }).max(2000), d: z.string().regex(/^\d{4}(_\d{2}){5}$/).nullable(), v: z.boolean() });

/** Chemin signé d'un fichier booth : e = photo réduite à 1600 px, t = fichier d'origine en pièce jointe. */
export const cheminBooth = (galerieId: number, s: SourceBooth, format: "e" | "t") =>
  `/galeries/b/${galerieId}/${Buffer.from(JSON.stringify(s)).toString("base64url")}/${format}`;

// ─── Lien de partage d'une photo seule ───

/**
 * Jeton du lien de partage d'une photo (page /photo/<jeton>) : le numéro de la galerie, l'identifiant de la photo et
 * une signature. Il montre cette photo seule, jamais le reste de la galerie, et ne contient pas sa clé. La signature
 * dépend de la clé : « Nouveau lien » dans la Régie annule aussi les photos déjà partagées ; une galerie fermée ne les
 * montre plus. null sans secret configuré, ou pour une photo booth sans identifiant chez Booth.
 */
const signaturePhoto = (g: { id: number; cle: string }, id: string, secret: string) =>
  createHmac("sha256", secret).update(`photo-galerie\n${g.id}\n${g.cle}\n${id}`).digest("base64url").slice(0, 22);
const ID_PARTAGEABLE = /^[0-9a-f]{8}(-?[0-9a-f]{4}){3}-?[0-9a-f]{12}([0-9a-f]{32})?$/i;
const secretPartage = () => process.env.SOUVENIR_API_SECRET?.trim() ?? "";

export function jetonPhoto(g: { id: number; cle: string }, id: string): string | null {
  const secret = secretPartage();
  return secret && ID_PARTAGEABLE.test(id) ? `${g.id.toString(36)}.${id}.${signaturePhoto(g, id, secret)}` : null;
}

/** Galerie et photo d'un jeton bien formé ; la signature se vérifie avec la clé de la galerie (verifierJetonPhoto). */
export function lireJetonPhoto(jeton: string): { galerieId: number; id: string; sig: string } | null {
  const m = /^([0-9a-z]{1,10})\.([0-9a-f-]{32,64})\.([A-Za-z0-9_-]{22})$/i.exec(jeton);
  if (!m || !ID_PARTAGEABLE.test(m[2])) return null;
  const galerieId = parseInt(m[1], 36);
  return Number.isSafeInteger(galerieId) && galerieId > 0 ? { galerieId, id: m[2], sig: m[3] } : null;
}

export function verifierJetonPhoto(g: { id: number; cle: string }, j: { id: string; sig: string }): boolean {
  const secret = secretPartage();
  if (!secret) return false;
  const attendu = Buffer.from(signaturePhoto(g, j.id, secret));
  const recu = Buffer.from(j.sig);
  return attendu.length === recu.length && timingSafeEqual(attendu, recu);
}

/** Le fichier booth d'un chemin ; null s'il est illisible (la signature a déjà été vérifiée). */
export function lireSourceBooth(brut: string): SourceBooth | null {
  try {
    return sourceBoothSchema.parse(JSON.parse(Buffer.from(brut, "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

/** « 2026_12_19_22_15_12 » : l'heure de Paris d'une prise de vue, comme les noms des fichiers de la Régie. */
const nomDate = (iso: string | null) => (iso ? format(new TZDate(Date.parse(iso), FUSEAU_METIER), "yyyy_MM_dd_HH_mm_ss") : null);
const estHttp = (u: string | null): u is string => !!u && /^https?:\/\//i.test(u);

/** Une page de médias. `base` : adresse publique de cette API, pour les URLs signées des fichiers de la Régie. */
type GaleriePage = Pick<GalerieClient, "id" | "cle" | "configEvenementId" | "evenementBoothId">;

const selectMedia = { id: true, uuid: true, photoUuid: true, typeMedia: true, mediaChemin: true, vignetteChemin: true, datePhoto: true } as const;
type MediaRegie = Prisma.MediaGetPayload<{ select: typeof selectMedia }>;

/** Un média de la Régie tel que la galerie le montre : fichiers en URLs signées, lien de partage. */
const versMediaRegie = (g: GaleriePage, m: MediaRegie, base: string, achetee?: boolean): MediaGalerie => ({
  id: m.uuid,
  type: typeDe(m),
  prisLe: m.datePhoto?.toISOString() ?? null,
  vignette: m.vignetteChemin ? urlSignee(base, cheminFichier(g.id, m.uuid, "v")) : null,
  ecran: urlSignee(base, cheminFichier(g.id, m.uuid, "e")),
  telechargement: urlSignee(base, cheminFichier(g.id, m.uuid, "t")),
  partage: jetonPhoto(g, m.uuid),
  ...(achetee === undefined ? {} : { achetee }),
});

type PhotoBoothGalerie = PhotoBooth & { id: string; achetee?: boolean };

/**
 * Une photo de Booth telle que la galerie la montre. Vignette et vidéo à l'écran : adresses de Booth. Photo à l'écran
 * et téléchargements : relayés par cette API (cheminBooth), pour le partage du fichier depuis le téléphone, une vraie
 * pièce jointe et le compte des téléchargements.
 */
function versMediaBooth(g: GaleriePage, p: PhotoBoothGalerie, base: string): MediaGalerie {
  const fichier = (format: "e" | "t") =>
    estHttp(p.urlPhoto) ? urlSignee(base, cheminBooth(g.id, { u: p.urlPhoto, d: nomDate(p.datePhoto), v: p.video }, format)) : null;
  return {
    id: p.id,
    type: p.video ? "video" : "photo",
    prisLe: p.datePhoto,
    vignette: p.urlVignette,
    ecran: p.video ? p.urlPhoto : fichier("e"),
    telechargement: fichier("t"),
    partage: jetonPhoto(g, p.id),
    ...(p.achetee === undefined ? {} : { achetee: p.achetee }),
  };
}

/**
 * Les photos d'un événement booth montrées dans la galerie : liste entière de Booth (gardée 2 minutes), sans les séances
 * de test ; `avecAchats` : chacune dit si elle est achetée (ventes du lieu, photosVenduesBooth).
 */
async function photosBoothGalerie(ev: EvenementGalerie, avecAchats = false): Promise<PhotoBoothGalerie[]> {
  const b = await prisma.evenementBooth.findUniqueOrThrow({ where: { id: ev.id } });
  const { du, au, bornes } = await perimetreCreneauBooth(ev.lieuId, b);
  const brutes = bornes.length ? await toutesPhotosBooth({ code: b.code, bornes, du, au }) : [];
  const vendues = avecAchats && brutes.length ? await photosVenduesBooth(b.code, ev.lieuId, brutes) : null;
  return brutes
    .map((p, i) => ({ ...photoDeBooth(p), id: p.uuid ?? `booth-${i}`, ...(vendues ? { achetee: !!p.uuid && vendues.has(p.uuid) } : {}) }))
    .filter((p) => !p.test && (p.urlPhoto || p.urlVignette));
}

/** Une photo de la galerie (lien de partage d'une photo seule) ; null si elle n'y est pas ou plus. */
export async function photoGalerie(g: GaleriePage, ev: EvenementGalerie, id: string, base: string): Promise<MediaGalerie | null> {
  if (ev.sorte === "evenement") {
    if (!z.uuid().safeParse(id).success) return null;
    const m = await prisma.media.findFirst({ where: { uuid: id, ...visiblesDe(ev.id) }, select: selectMedia });
    return m && versMediaRegie(g, m, base);
  }
  const p = (await photosBoothGalerie(ev)).find((x) => x.id === id);
  return p ? versMediaBooth(g, p, base) : null;
}

export async function pageGalerie(
  g: GaleriePage,
  ev: EvenementGalerie,
  f: { page: number; type?: TypeGalerie; ordre: Ordre; achetees?: boolean },
  base: string
): Promise<PageGalerie> {
  if (ev.sorte === "evenement") {
    const visibles = visiblesDe(ev.id);
    // Achetés : séances payées du lieu reliées aux médias de l'événement (même règle que la galerie de la Régie)
    const achats = await mediasAchetes(visibles, { lieuId: ev.lieuId });
    const achetes: Prisma.MediaWhereInput = { OR: [{ photoUuid: { in: achats.uuids } }, { id: { in: achats.ids } }] };
    const filtres = [visibles, ...(f.type ? [FILTRES[f.type]] : []), ...(f.achetees ? [achetes] : [])];
    const where = filtres.length > 1 ? { AND: filtres } : visibles;
    const sens = f.ordre === "recent" ? "desc" : "asc";
    const [medias, total, photo, video, gif, achetees, bornes] = await Promise.all([
      prisma.media.findMany({
        where,
        orderBy: [{ datePhoto: { sort: sens, nulls: "last" } }, { id: sens }],
        skip: (f.page - 1) * PAR_PAGE_GALERIE,
        take: PAR_PAGE_GALERIE,
        select: selectMedia,
      }),
      prisma.media.count({ where }),
      prisma.media.count({ where: { AND: [visibles, FILTRES.photo] } }),
      prisma.media.count({ where: { AND: [visibles, FILTRES.video] } }),
      prisma.media.count({ where: { AND: [visibles, FILTRES.gif] } }),
      prisma.media.count({ where: { AND: [visibles, achetes] } }),
      prisma.media.aggregate({ where: visibles, _min: { datePhoto: true }, _max: { datePhoto: true } }),
    ]);
    const uuidsAchetes = new Set(achats.uuids);
    const idsAchetes = new Set(achats.ids);
    return {
      total,
      page: f.page,
      parPage: PAR_PAGE_GALERIE,
      compteurs: { photo, video, gif },
      achetees,
      du: bornes._min.datePhoto ? jourParis(bornes._min.datePhoto) : null,
      au: bornes._max.datePhoto ? jourParis(bornes._max.datePhoto) : null,
      medias: medias.map((m) => versMediaRegie(g, m, base, (!!m.photoUuid && uuidsAchetes.has(m.photoUuid)) || idsAchetes.has(m.id))),
    };
  }

  // Événement booth : la liste entière lue chez Booth (gardée 2 minutes) ; filtres, tri et compteurs faits ici
  const visibles = await photosBoothGalerie(ev, true);
  const typeBooth = (p: PhotoBooth): TypeGalerie => (p.video ? "video" : "photo");
  const instant = (p: PhotoBooth) => (p.datePhoto ? Date.parse(p.datePhoto) : null);
  // Par date de prise de vue, dans l'ordre choisi ; sans date en dernier (tri stable : l'ordre de Booth sinon)
  const choisies = visibles
    .filter((p) => (!f.type || typeBooth(p) === f.type) && (!f.achetees || p.achetee))
    .sort((x, y) => {
      const a = instant(x);
      const b = instant(y);
      if (a === null || b === null) return a === null ? (b === null ? 0 : 1) : -1;
      return f.ordre === "recent" ? b - a : a - b;
    });
  const datees = visibles.map(instant).filter((t): t is number => t !== null);
  return {
    total: choisies.length,
    page: f.page,
    parPage: PAR_PAGE_GALERIE,
    compteurs: { photo: visibles.filter((p) => !p.video).length, video: visibles.filter((p) => p.video).length, gif: 0 },
    achetees: visibles.filter((p) => p.achetee).length,
    du: datees.length ? jourParis(new Date(Math.min(...datees))) : null,
    au: datees.length ? jourParis(new Date(Math.max(...datees))) : null,
    medias: choisies.slice((f.page - 1) * PAR_PAGE_GALERIE, f.page * PAR_PAGE_GALERIE).map((p) => versMediaBooth(g, p, base)),
  };
}
