import type { PassageTerminalJson } from "../ingestion/validation.js";

// Temps au terminal et cause des refus (demande des bornes du 23/12/2026, avenants parcours n° 3 et ventes n° 5).
// Les temps viennent des passages du parcours (kit nightlife) ; la cause, de la vente (tous kits) ou du passage.

/** De quel côté vient un refus : la carte de l'invité, nous (technique : réseau du lieu, terminal), ou l'invité */
export type CoteRefus = "carte" | "nous" | "invite" | "autre";

/** Familles connues ; la liste est ouverte (une valeur inconnue est gardée, côté « autre ») */
export const CAUSES_REFUS: Record<string, CoteRefus> = {
  carte_expiree: "carte",
  carte_mal_lue: "carte",
  carte_non_acceptee: "carte",
  carte_refusee: "carte",
  code_faux: "carte",
  auth_porteur: "carte",
  banque_refus: "carte",
  carte_test: "carte",
  banque_injoignable: "nous",
  indisponible: "nous",
  terminal_pas_pret: "nous",
  annule_terminal: "invite",
};

export const coteRefus = (cause: string | null | undefined): CoteRefus | null => (cause ? (CAUSES_REFUS[cause] ?? "autre") : null);

/** Temps d'un passage au terminal, en millisecondes ; null quand la borne ne l'a pas donné */
export interface TempsPassage {
  /** « Présentez carte » → carte lue : le temps de l'invité */
  presentationMs: number | null;
  /** Carte lue → verdict : lecture et appel à la banque (le plus proche du temps d'autorisation) */
  autorisationMs: number | null;
  /** « Payer » → verdict (duree_ms) : temps de l'invité compris ; repli quand la carte lue manque */
  payerVerdictMs: number | null;
  /** Enregistrement, essais compris */
  enregistrementMs: number | null;
  cause: string | null;
}

const ecart = (de?: string, a?: string): number | null => {
  if (!de || !a) return null;
  const ms = new Date(a).getTime() - new Date(de).getTime();
  // Plus de 10 min : horloge déréglée ou écran mal daté, on ne le compte pas
  return Number.isFinite(ms) && ms >= 0 && ms <= 600_000 ? ms : null;
};

export function tempsPassage(p: PassageTerminalJson): TempsPassage {
  return {
    presentationMs: ecart(p.invite, p.carte),
    autorisationMs: ecart(p.carte, p.reponse),
    payerVerdictMs: p.duree_ms ?? null,
    enregistrementMs: p.enregistrement?.duree_ms ?? null,
    cause: p.statut === "refuse" ? (p.cause ?? null) : null,
  };
}

/** Passages d'un parcours (paiement puis « +1 »), depuis les colonnes JSON */
export function passagesDuParcours(paiement: unknown, upsell: unknown): PassageTerminalJson[] {
  const liste = (v: unknown) => (Array.isArray(v) ? (v as PassageTerminalJson[]) : []);
  return [...liste(paiement), ...liste(upsell)];
}

/** Le passage d'une vente : celui dont le verdict est le plus proche de l'heure de la vente (à 15 s près) */
export function passageDeVente(passages: PassageTerminalJson[], horodatage: Date): PassageTerminalJson | null {
  let meilleur: PassageTerminalJson | null = null;
  let mieux = 15_000;
  for (const p of passages) {
    if (!p.reponse) continue;
    const d = Math.abs(new Date(p.reponse).getTime() - horodatage.getTime());
    if (d <= mieux) {
      mieux = d;
      meilleur = p;
    }
  }
  return meilleur;
}
