import type { BorneAuMoment, Impression, Paiement, RaisonPaiement, Suite, VerdictPaiement } from "./verdict.js";

// Réponses de la page d'assistance aux boutons de l'invité, sans IA : tout vient de la fiche de la séance. Règles
// pures, sans base. Les réponses sont des données (verdict, raison, cas) : la page écrit la phrase dans la langue de
// l'invité. Rien d'interne n'y figure (ni code d'erreur, ni identifiant de vente, ni chiffres de carte).

export const BOUTONS = ["debit", "photo", "humain"] as const;
export type Bouton = (typeof BOUTONS)[number];

/** Ce que l'invité a le droit de savoir de sa séance */
export interface StatutInvite {
  verdict: VerdictPaiement;
  raison: RaisonPaiement;
  montantDebiteCents: number;
  montantRembourseCents: number;
  carteAccepteeSansDebit: boolean;
  /** null : la borne n'a pas (encore) envoyé le déroulé de la séance */
  impressionLancee: boolean | null;
  tirages: number | null;
  imprimanteEnErreur: boolean | null;
  suite: Suite["code"];
}

export function statutInvite(f: { paiement: Paiement; impression: Impression; borne: { auMoment: BorneAuMoment }; suite: Suite }): StatutInvite {
  return {
    verdict: f.paiement.verdict,
    raison: f.paiement.raison,
    montantDebiteCents: f.paiement.montantDebiteCents,
    montantRembourseCents: f.paiement.montantRembourseCents,
    carteAccepteeSansDebit: f.paiement.carteAccepteeSansDebit,
    impressionLancee: f.impression.lancee,
    tirages: f.impression.tirages,
    imprimanteEnErreur: f.borne.auMoment.imprimanteEnErreur,
    suite: f.suite.code,
  };
}

/**
 * « Ma photo n'est pas sortie » :
 * - a_verifier : on ne sait pas dire s'il a payé, une personne regarde ;
 * - non_debite : rien payé, il peut refaire une séance ;
 * - rembourse : déjà remboursé ;
 * - payee_non_sortie : payé, et la borne dit que le tirage n'est sans doute pas sorti : une personne est prévenue ;
 * - sans_tirage : payé pour une photo sans tirage (numérique) ;
 * - lancee : payé, la borne dit avoir lancé l'impression (elle ne dit pas encore si le tirage est sorti) ;
 * - inconnu : payé, déroulé de la séance pas reçu.
 */
export type CasPhoto = "a_verifier" | "non_debite" | "rembourse" | "payee_non_sortie" | "sans_tirage" | "lancee" | "inconnu";

export function casPhoto(s: StatutInvite): CasPhoto {
  if (s.suite === "a_verifier") return "a_verifier";
  if (s.verdict === "non_debite") return "non_debite";
  if (s.verdict === "rembourse") return "rembourse";
  if (s.suite === "geste_a_prevoir") return "payee_non_sortie";
  if (s.tirages === 0) return "sans_tirage";
  return s.impressionLancee ? "lancee" : "inconnu";
}

/**
 * La séance demande une personne sans que l'invité ait à le demander ; null sinon. Rien reçu de la borne : personne
 * n'est dérangé tout seul (la vente arrive souvent quelques minutes après, et un identifiant de séance s'invente) ;
 * l'invité peut toujours le demander.
 */
export const motifAutomatique = (s: StatutInvite): "geste_a_prevoir" | "a_verifier" | null =>
  s.suite === "rien" || s.raison === "rien_recu" ? null : s.suite;

export type Reponse =
  | { code: "paiement"; donnees: StatutInvite }
  | { code: "photo"; donnees: { cas: CasPhoto; montantDebiteCents: number } }
  /**
   * « Parler à quelqu'un ». transmis false : l'invité vient de toucher le bouton, on lui demande d'écrire son message
   * (personne n'est encore prévenu pour autant) ; true : son message ou son contact est parti à l'équipe.
   */
  | { code: "humain"; donnees: { contact: boolean; transmis: boolean; prevenue: boolean } };

/**
 * Le premier e-mail ou numéro de téléphone écrit dans un message pour l'équipe : de quoi recontacter l'invité, rangé à
 * part de la conversation. null : il n'en a pas donné.
 */
export function extraireContact(texte: string): string | null {
  const trouve = /[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>(),;]+/.exec(texte) ?? /(?:\+|00)?\d(?:[\s.\-()]*\d){7,}/.exec(texte);
  return trouve ? trouve[0].replace(/[.,;]+$/, "").slice(0, 200) : null;
}

export function reponse(bouton: Bouton, s: StatutInvite, contactLaisse = false, transmis = true, prevenue = transmis): Reponse {
  if (bouton === "debit") return { code: "paiement", donnees: s };
  if (bouton === "photo") return { code: "photo", donnees: { cas: casPhoto(s), montantDebiteCents: s.montantDebiteCents } };
  return { code: "humain", donnees: { contact: contactLaisse, transmis, prevenue } };
}
