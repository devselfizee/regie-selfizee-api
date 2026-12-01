import type { TypeSujet } from "./sujets.js";

// Ce que le collecteur fait d'un message (document de Sébastien du 30/11/2026), en fonctions pures pour les tests.

/** Taille maximale d'un message lu (au-delà : ignoré) */
export const TAILLE_MAX = 64 * 1024;

/** JSON d'un message, ou null s'il est vide, trop gros, illisible ou pas un objet */
export function lireJson(corps: Buffer | string): Record<string, unknown> | null {
  const taille = typeof corps === "string" ? Buffer.byteLength(corps) : corps.length;
  if (!taille || taille > TAILLE_MAX) return null;
  try {
    const v: unknown = JSON.parse(corps.toString());
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** En ligne, sauf testament ({"en_ligne": false}) */
export const estEnLigne = (etat: Record<string, unknown>) => etat.en_ligne !== false;

/** Types dont la coupure lève l'alerte « hors ligne » (une alerte par borne : agent ou appli de la borne) */
export const SURVEILLES_HORS_LIGNE: readonly TypeSujet[] = ["agent", "borne"];

/** Délai avant de lever « hors ligne » : une coupure plus courte (redémarrage, réseau qui saute) ne dit rien */
export const DELAI_HORS_LIGNE_MS = 3 * 60_000;

export type DecisionBoucle = "lever" | "resoudre" | null;

/** Alerte « l'appli plante en boucle » d'après un événement de l'agent */
export function boucleDepuisEvenement(type: TypeSujet, evenement: Record<string, unknown>): DecisionBoucle {
  if (type !== "agent") return null;
  if (evenement.type === "appli_plante_en_boucle") return "lever";
  if (evenement.type === "appli_stable") return "resoudre";
  return null;
}

/** Alerte « l'appli plante en boucle » d'après l'état de l'agent : appli lancée sans redémarrage depuis une heure */
export function boucleDepuisEtat(type: TypeSujet, etat: Record<string, unknown>): DecisionBoucle {
  if (type !== "agent") return null;
  return etat.appli === "lancee" && etat.redemarrages_derniere_heure === 0 ? "resoudre" : null;
}
