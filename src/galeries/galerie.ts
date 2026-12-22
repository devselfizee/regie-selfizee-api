import { randomBytes, randomInt } from "node:crypto";
import { Prisma, type GalerieClient } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../lib/http.js";
import { jourEtHeureLocaux } from "../lib/temps.js";
import { EXTENSIONS_VIDEO, extensionDuChemin } from "../lib/stockage.js";
import { listePhotosBooth, perimetreCreneauBooth, photoDeBooth } from "../lib/photosBooth.js";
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
}

export interface PageGalerie {
  total: number;
  page: number;
  parPage: number;
  /** Nombre de médias par type, pour n'afficher que les filtres utiles ; null pour un événement booth (Booth ne les donne pas) */
  compteurs: Record<TypeGalerie, number> | null;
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

/** Chemin signé d'un fichier de la galerie : v = vignette, e = grand format, t = téléchargement. */
export const cheminFichier = (cle: string, uuid: string, format: "v" | "e" | "t") => `/galeries/${cle}/f/${uuid}/${format}`;

/** Une page de médias. `base` : adresse publique de cette API, pour les URLs signées des fichiers de la Régie. */
export async function pageGalerie(
  g: Pick<GalerieClient, "cle" | "configEvenementId" | "evenementBoothId">,
  ev: EvenementGalerie,
  f: { page: number; type?: TypeGalerie; ordre: Ordre },
  base: string
): Promise<PageGalerie> {
  if (ev.sorte === "evenement") {
    const visibles = visiblesDe(ev.id);
    const where = f.type ? { AND: [visibles, FILTRES[f.type]] } : visibles;
    const sens = f.ordre === "recent" ? "desc" : "asc";
    const [medias, total, photo, video, gif, bornes] = await Promise.all([
      prisma.media.findMany({
        where,
        orderBy: [{ datePhoto: { sort: sens, nulls: "last" } }, { id: sens }],
        skip: (f.page - 1) * PAR_PAGE_GALERIE,
        take: PAR_PAGE_GALERIE,
        select: { uuid: true, typeMedia: true, mediaChemin: true, vignetteChemin: true, datePhoto: true },
      }),
      prisma.media.count({ where }),
      prisma.media.count({ where: { AND: [visibles, FILTRES.photo] } }),
      prisma.media.count({ where: { AND: [visibles, FILTRES.video] } }),
      prisma.media.count({ where: { AND: [visibles, FILTRES.gif] } }),
      prisma.media.aggregate({ where: visibles, _min: { datePhoto: true }, _max: { datePhoto: true } }),
    ]);
    return {
      total,
      page: f.page,
      parPage: PAR_PAGE_GALERIE,
      compteurs: { photo, video, gif },
      du: bornes._min.datePhoto ? jourParis(bornes._min.datePhoto) : null,
      au: bornes._max.datePhoto ? jourParis(bornes._max.datePhoto) : null,
      medias: medias.map((m) => ({
        id: m.uuid,
        type: typeDe(m),
        prisLe: m.datePhoto?.toISOString() ?? null,
        vignette: m.vignetteChemin ? urlSignee(base, cheminFichier(g.cle, m.uuid, "v")) : null,
        ecran: urlSignee(base, cheminFichier(g.cle, m.uuid, "e")),
        telechargement: urlSignee(base, cheminFichier(g.cle, m.uuid, "t")),
      })),
    };
  }

  // Événement booth : la liste vient de Booth, adresses publiques de Booth, dans l'ordre de Booth (lot 4 : tri et filtres)
  const b = await prisma.evenementBooth.findUniqueOrThrow({ where: { id: ev.id } });
  const { du, au, bornes } = await perimetreCreneauBooth(ev.lieuId, b);
  const vide: PageGalerie = { total: 0, page: f.page, parPage: PAR_PAGE_GALERIE, compteurs: null, du: du?.slice(0, 10) ?? null, au: au?.slice(0, 10) ?? null, medias: [] };
  if (!bornes.length || f.type === "gif") return vide;
  const liste = await listePhotosBooth({ code: b.code, bornes, du, au, page: f.page, parPage: PAR_PAGE_GALERIE });
  const photos = liste.photos.map(photoDeBooth).filter((p) => !p.test && (p.urlPhoto || p.urlVignette));
  return {
    ...vide,
    total: liste.total,
    medias: photos
      .filter((p) => !f.type || (f.type === "video") === p.video)
      .map((p, i) => ({
        id: p.uuid ?? `booth-${f.page}-${i}`,
        type: p.video ? "video" : "photo",
        prisLe: p.datePhoto,
        vignette: p.urlVignette,
        ecran: p.urlPhoto,
        telechargement: p.urlPhoto,
      })),
  };
}
