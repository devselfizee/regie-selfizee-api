import sharp from "sharp";
import { prisma } from "../lib/prisma.js";
import { cheminAbsolu } from "../lib/stockage.js";
import { FORMATS_PAR_GABARIT } from "../config-evenement/cadres.js";
import { zoneDessinee } from "../config-evenement/composition.js";
import { compositionsDeLEvenement } from "../config-evenement/generation.js";
import type { Composition, Gabarit, Reglages } from "../config-evenement/reglages.js";
import { assemblerCadre, depuisDataUrl, lireKit } from "../config-evenement/zip.js";

// Ce que la page souvenir montre d'un tirage. La bandelette (droite ou couchée) s'imprime sur une page que la borne
// coupe au milieu : la bande de photos à gauche, la carte souvenir à droite (miniatures, QR, code de séance). L'invité
// a déjà la carte en main, et son QR mène à cette page : on ne lui montre que la bande (retour du 03/12/2026).
//
// Le JSON de séance de la borne ne dit pas quel format a servi. Quand l'événement mêle bandelettes et autres formats,
// on le reconnaît sur l'image : le tirage porte, autour des photos, le cadre que la borne a reçu pour ce format (celui
// du kit, ou celui dessiné au studio). On compare donc le tirage aux cadres de l'événement, sur leurs pixels opaques.
// Si aucun cadre ne ressort (cadre modifié depuis, cadre presque vide), reste le type du média (« multipose » :
// 4 poses, « photo » : une seule) : la bande n'est isolée que si tous les formats qu'il laisse sont des bandelettes.
// Dans le doute le tirage reste entier, plutôt que de couper en deux une photo qui n'était pas une bandelette.

const BANDELETTES: Gabarit[] = ["bandelette", "bandelette-couchee"];
/** Page du kit, en portrait (10x15, 1240×1844) : hors de ce rapport, ce n'est pas une bandelette. */
const RAPPORT_PAGE = 1240 / 1844;
const TOLERANCE = 0.03;

/** Vrai si le média ne peut être qu'une bandelette, d'après son type et les formats choisis pour l'événement. */
export function estBandelette(typeMedia: string, choisis: Pick<Composition, "gabarit">[]): boolean {
  const type = typeMedia.toLowerCase();
  if (type.includes("gif") || type.includes("video")) return false;
  const poses = type.includes("multipose") ? 4 : type === "photo" ? 1 : null;
  const compatibles = poses === null ? choisis : choisis.filter((c) => FORMATS_PAR_GABARIT[c.gabarit].poses === poses);
  // Aucun format ne va avec ce type : le type ne dit rien de fiable, on juge sur tous les formats
  const candidats = compatibles.length ? compatibles : choisis;
  return candidats.length > 0 && candidats.every((c) => BANDELETTES.includes(c.gabarit));
}

/** La bande dans une page de ces dimensions (image redressée) : sa moitié gauche ; null si ce n'est pas une page du kit. */
export function bandeDans(largeur: number, hauteur: number): { left: number; top: number; width: number; height: number } | null {
  if (!largeur || !hauteur || Math.abs(largeur / hauteur - RAPPORT_PAGE) > TOLERANCE) return null;
  return { left: 0, top: 0, width: Math.round(largeur / 2), height: hauteur };
}

/** Dimensions d'une image telle qu'elle s'affiche (orientation EXIF appliquée). */
export async function dimensionsRedressees(chemin: string): Promise<{ largeur: number; hauteur: number }> {
  const meta = await sharp(chemin).metadata();
  const tourne = (meta.orientation ?? 1) >= 5; // 5 à 8 : quart de tour à l'affichage
  return { largeur: tourne ? meta.height! : meta.width!, hauteur: tourne ? meta.width! : meta.height! };
}

// ─── Reconnaître le format d'un tirage à son cadre ───

/** Taille de comparaison : assez pour distinguer deux cadres, assez peu pour gommer la compression du tirage. */
const L = 124;
const H = 184;
/** En dessous de cette part de pixels opaques, un cadre ne permet pas de juger. */
const OPAQUE_MIN = 0.08;
/** Écart par couche au-delà duquel un pixel du tirage n'est pas celui du cadre. */
const ECART_PIXEL = 60;
/** Part de pixels différents tolérée : QR, code de séance et date écrits par la borne, bords des photos. */
const DIFFERENTS_MAX = 0.12;
/** Avance que le meilleur cadre doit avoir sur un cadre d'un autre genre. */
const AVANCE_MIN = 0.1;

/** Un cadre de la borne en petit : ses couleurs, et lesquels de ses pixels sont opaques. */
export interface Empreinte<T> {
  quoi: T;
  /** Largeur / hauteur de la page du cadre */
  rapport: number;
  rgba: Buffer;
  opaques: number;
}

export async function empreinteDuCadre<T>(quoi: T, cadre: Buffer): Promise<Empreinte<T>> {
  const { width = 1, height = 1 } = await sharp(cadre).metadata();
  const rgba = await sharp(cadre).ensureAlpha().resize(L, H, { fit: "fill" }).raw().toBuffer();
  let opaques = 0;
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] >= 250) opaques++;
  return { quoi, rapport: width / height, rgba, opaques };
}

/**
 * Le cadre que porte ce tirage, parmi ceux de l'événement ; null si aucun ne ressort nettement. `memeGenre` : deux
 * cadres entre lesquels il est inutile de trancher (deux bandelettes : la coupe est la même).
 */
export async function cadreDuTirage<T>(chemin: string, empreintes: Empreinte<T>[], memeGenre: (a: T, b: T) => boolean): Promise<T | null> {
  const d = await dimensionsRedressees(chemin);
  const candidats = empreintes.filter((e) => e.opaques >= OPAQUE_MIN * L * H && Math.abs(e.rapport - d.largeur / d.hauteur) <= TOLERANCE);
  if (!candidats.length) return null;
  const tirage = await sharp(chemin).rotate().removeAlpha().resize(L, H, { fit: "fill" }).raw().toBuffer();
  const notes = candidats
    .map((e) => {
      let differents = 0;
      for (let p = 0; p < L * H; p++) {
        if (e.rgba[p * 4 + 3] < 250) continue;
        const ecart = Math.max(Math.abs(e.rgba[p * 4] - tirage[p * 3]), Math.abs(e.rgba[p * 4 + 1] - tirage[p * 3 + 1]), Math.abs(e.rgba[p * 4 + 2] - tirage[p * 3 + 2]));
        if (ecart > ECART_PIXEL) differents++;
      }
      return { quoi: e.quoi, part: differents / e.opaques };
    })
    .sort((a, b) => a.part - b.part);
  const [meilleur] = notes;
  if (meilleur.part > DIFFERENTS_MAX) return null;
  const rival = notes.find((n) => !memeGenre(n.quoi, meilleur.quoi));
  return rival && rival.part - meilleur.part < AVANCE_MIN ? null : meilleur.quoi;
}

type CadreEnBase = { compositionId: string; formatId: string; updatedAt: Date };

/** Les cadres que la borne a reçus pour l'événement, un par format choisi : celui du kit, habillé par le studio s'il y en a un. */
async function empreintesDeLEvenement(evenementId: number, reglages: Reglages, cadres: CadreEnBase[]): Promise<Empreinte<Gabarit>[]> {
  const images = cadres.length
    ? await prisma.cadreEvenement.findMany({ where: { configEvenementId: evenementId }, select: { compositionId: true, image: true } })
    : [];
  const empreintes: Empreinte<Gabarit>[] = [];
  for (const { composition, kit } of compositionsDeLEvenement(reglages)) {
    try {
      const cadreKit = lireKit(kit.overlay);
      const studio = cadres.find((c) => c.compositionId === composition.id);
      const image = studio && images.find((i) => i.compositionId === composition.id)?.image;
      const cadre = studio && image ? await assemblerCadre(cadreKit, depuisDataUrl(image), zoneDessinee(kit, studio.formatId)) : cadreKit;
      empreintes.push(await empreinteDuCadre(composition.gabarit, cadre));
    } catch {
      // Cadre illisible : ce format ne sera pas reconnu à l'image
    }
  }
  return empreintes;
}

// Mémoire du processus : les cadres d'un événement (refaits quand ses formats ou ses cadres changent), et la réponse
// de chaque média (la page demande les dimensions, puis le navigateur le fichier : une seule comparaison)
const cadresConnus = new Map<number, { cle: string; empreintes: Promise<Empreinte<Gabarit>[]> }>();
const reponses = new Map<string, { cle: string; bande: Promise<boolean> }>();
const REPONSES_MAX = 5000;

const estBande = (g: Gabarit) => BANDELETTES.includes(g);

/**
 * Vrai si la page souvenir ne doit montrer que la bande de ce média (photo fixe) : c'est une bandelette. Sans
 * calcul quand l'événement n'a que des bandelettes, ou aucune ; sinon le tirage est comparé aux cadres de l'événement.
 */
export async function montreLaBande(
  m: { uuid: string; typeMedia: string; mediaChemin: string },
  evenement: { id: number; reglages: Reglages }
): Promise<boolean> {
  const choisis = evenement.reglages.gabarits.choisis;
  const type = m.typeMedia.toLowerCase();
  if (type.includes("gif") || type.includes("video") || !choisis.some((c) => estBande(c.gabarit))) return false;
  if (choisis.every((c) => estBande(c.gabarit))) return true;

  const cadres = await prisma.cadreEvenement.findMany({ where: { configEvenementId: evenement.id }, select: { compositionId: true, formatId: true, updatedAt: true } });
  const cle = JSON.stringify([choisis, cadres.map((c) => [c.compositionId, c.updatedAt.getTime()]).sort()]);
  const connue = reponses.get(m.uuid);
  if (connue?.cle === cle) return connue.bande;

  let connus = cadresConnus.get(evenement.id);
  if (connus?.cle !== cle) cadresConnus.set(evenement.id, (connus = { cle, empreintes: empreintesDeLEvenement(evenement.id, evenement.reglages, cadres) }));
  const bande = connus.empreintes
    .then((empreintes) => cadreDuTirage(cheminAbsolu(m.mediaChemin), empreintes, (a, b) => estBande(a) === estBande(b)))
    .then((gabarit) => (gabarit ? estBande(gabarit) : estBandelette(m.typeMedia, choisis)))
    .catch(() => {
      // Panne passagère (base, fichier) : tirage entier cette fois, et on recommencera à la prochaine demande
      reponses.delete(m.uuid);
      cadresConnus.delete(evenement.id);
      return false;
    });
  if (reponses.size >= REPONSES_MAX) reponses.delete(reponses.keys().next().value!);
  reponses.set(m.uuid, { cle, bande });
  return bande;
}
