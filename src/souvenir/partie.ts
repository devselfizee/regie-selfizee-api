import sharp from "sharp";
import { FORMATS_PAR_GABARIT } from "../config-evenement/cadres.js";
import type { Composition, Gabarit } from "../config-evenement/reglages.js";

// Ce que la page souvenir montre d'un tirage. La bandelette (droite ou couchée) s'imprime sur une page que la borne
// coupe au milieu : la bande de photos à gauche, la carte souvenir à droite (miniatures, QR, code de séance). L'invité
// a déjà la carte en main, et son QR mène à cette page : on ne lui montre que la bande (retour du 03/12/2026).
//
// Le JSON de séance de la borne ne dit pas quel format a servi. On le déduit des formats choisis pour l'événement, en
// écartant ceux que le type du média exclut (« multipose » : 4 poses, « photo » : une seule). La bande n'est isolée
// que si tous les formats restants sont des bandelettes : dans le doute (bandelette et planche de 4 photos sur le même
// événement), le tirage reste entier, plutôt que de couper en deux une photo qui n'était pas une bandelette.

const BANDELETTES: Gabarit[] = ["bandelette", "bandelette-couchee"];
/** Page du kit, en portrait (10x15, 1240×1844) : hors de ce rapport, ce n'est pas un tirage du kit. */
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
