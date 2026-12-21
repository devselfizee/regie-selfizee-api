import { z } from "zod";
import { GABARITS, type Gabarit } from "./reglages.js";

// Formats du studio autorisés pour chaque gabarit du kit (le front filtre le studio avec la même table,
// regie-selfizee-web src/studio/regie/formatsKit.ts). Tous en 10x15 portrait (1240×1844), sauf la photo
// 10x15 paysage (1844×1240, photo pleine page, cadre du kit transparent). La bandelette se
// dessine sur la page entière (bande + carte souvenir, format « bandelette-carte ») ; « marque-page » (la
// bande seule, la carte du kit gardée) reste accepté pour les cadres enregistrés avant. Les deux cartes à
// QR de la « photo + deux cartes » viennent du kit.
export const FORMATS_PAR_GABARIT: Record<Gabarit, { formats: string[]; gabaritsStudio?: string[]; poses: number }> = {
  bandelette: { formats: ["bandelette-carte", "marque-page"], gabaritsStudio: ["bc-4", "mp-4"], poses: 4 },
  pola: { formats: ["polaroid", "carte-postale-portrait"], poses: 1 },
  planche: { formats: ["polaroid-multishoot"], gabaritsStudio: ["polm-4"], poses: 4 },
  carte: { formats: ["polaroid", "carte-postale-portrait"], poses: 1 },
  paysage: { formats: ["carte-postale-paysage"], poses: 1 },
  // Même page que la bandelette, la bande se lit couchée (photos tournées d'un quart de tour, `rotation`)
  "bandelette-couchee": { formats: ["bandelette-carte"], gabaritsStudio: ["bcc-4"], poses: 4 },
};

/** Plafond d'un cadre (rendu PNG + JSON Fabric avec ses illustrations), comme le studio Kalifun. */
export const TAILLE_MAX_CADRE = 25 * 1024 * 1024;

export const gabaritParam = z.enum(GABARITS);

const dataUrl = (type: "png" | "jpeg") =>
  z.string().regex(new RegExp(`^data:image/${type === "png" ? "png" : "(jpeg|png)"};base64,[A-Za-z0-9+/=]+$`), `Image ${type.toUpperCase()} attendue (data URL)`);

export const cadreSchema = z.object({
  nom: z.string().trim().min(1).max(120),
  formatId: z.string().min(1).max(60),
  gabaritStudioId: z.string().max(60).nullish(),
  nbPoses: z.number().int().min(0).max(12),
  canvas: z.string().min(2),
  image: dataUrl("png"),
  vignette: dataUrl("jpeg").nullish(),
  // Le dessin que le studio avait ouvert (cadre du lieu repris, cadre rouvert), et s'il l'enregistre sans l'avoir
  // retouché : voir `dessinDe` (routes/cadresEvenement.ts)
  dessin: z.string().regex(/^[a-f0-9-]{32,36}$/).nullish(),
  inchange: z.boolean().optional(),
});
export type CadreSaisi = z.infer<typeof cadreSchema>;

/** Message d'erreur si le cadre ne correspond pas au gabarit du kit, sinon null. */
export function verifierCadre(gabarit: Gabarit, c: CadreSaisi): string | null {
  const regle = FORMATS_PAR_GABARIT[gabarit];
  if (!regle.formats.includes(c.formatId)) return `Le format « ${c.formatId} » ne convient pas à ce gabarit (attendu : ${regle.formats.join(", ")}).`;
  if (regle.gabaritsStudio && c.gabaritStudioId && !regle.gabaritsStudio.includes(c.gabaritStudioId))
    return `Le gabarit « ${c.gabaritStudioId} » du studio ne convient pas (attendu : ${regle.gabaritsStudio.join(", ")}).`;
  if (c.nbPoses !== regle.poses) return `Ce gabarit attend ${regle.poses} pose${regle.poses > 1 ? "s" : ""}, le cadre en a ${c.nbPoses}.`;
  return null;
}

/** Un cadre par dessin, le premier de la liste ; `copies` : combien d'autres cadres du lieu ont le même dessin. */
export function unParDessin<T extends { dessin: string }>(cadres: T[]): (T & { copies: number })[] {
  const parDessin = new Map<string, T & { copies: number }>();
  for (const c of cadres) {
    const garde = parDessin.get(c.dessin);
    if (garde) garde.copies++;
    else parDessin.set(c.dessin, { ...c, copies: 0 });
  }
  return [...parDessin.values()];
}
