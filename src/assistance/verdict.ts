// Assistance aux invités (demande du 16/12/2026, après le bourrage du samedi 12/12 : l'invité n'avait pas été débité
// mais ne le savait pas). Ce que la Régie sait d'une séance, dit simplement : débité ou non, impression lancée ou non,
// état de la borne à ce moment-là. Règles fixes, sans base de données : ficheSeance.ts charge les données, ce fichier
// conclut. L'assistant ne fera que lire cette conclusion, jamais la déduire lui-même.

export type StatutVente = "ACCEPTEE" | "REFUSEE" | "ANNULEE" | "REMBOURSEE" | "EXPIREE" | "OFFERTE";

export interface VenteSeance {
  transactionIdModule: string;
  horodatage: Date;
  statut: StatutVente;
  montantTtcCents: number;
  moyenPaiement: string;
  encaissement: "CONFIRME" | "INCERTAIN" | null;
  motif: "INVITE" | "BANQUE" | "TERMINAL" | null;
  gratuite: string | null;
  test: boolean;
  nbTirages: number;
}

/** Un passage au terminal du parcours (schéma 1.1) : paiement de la séance ou « +1 » */
export interface PassageTerminal {
  statut: string;
  enregistrement?: { statut: string };
}

export interface ParcoursSeance {
  debut: Date;
  fin: Date;
  issue: string;
  /** Une clé par étape atteinte, valeur = heure de la première fois */
  etapes: Record<string, string>;
  tirages: number;
  /** paiement.statut du parcours ; null : aucun paiement demandé */
  paiementStatut: string | null;
  passages: PassageTerminal[];
}

export interface ErreurBorne {
  code: string;
  message?: string;
  composant?: string;
}

export interface SigneDeVie {
  horodatage: Date;
  imprimanteOk: boolean | null;
  modulePaiementOk: boolean | null;
  erreurs: ErreurBorne[] | null;
  papierRestant: number | null;
}

// ─── Identifiant de séance ──────────────────────────────────

const JOUR_MS = 86_400_000;
const instantDuJour = (jour: string) => Date.UTC(+jour.slice(0, 4), +jour.slice(4, 6) - 1, +jour.slice(6, 8));
const jourDeLInstant = (t: number) => new Date(t).toISOString().slice(0, 10).replaceAll("-", "");

/**
 * Lit un identifiant de séance (S513-20261212-K7PX2M) ou de vente (…-K7PX2M-1, …-K7PX2M-1-RMB1) : borne, jour, code.
 * null si ce n'en est pas un (jour impossible compris).
 */
export function analyserIdentifiantSeance(identifiant: string): { borne: string; jour: string; code: string } | null {
  const m = /^(.+?)-(\d{8})-([A-Za-z0-9]+)(?:-\d+)?(?:-RMB\d+)?$/.exec(identifiant.trim());
  if (!m) return null;
  const t = instantDuJour(m[2]);
  if (Number.isNaN(t) || jourDeLInstant(t) !== m[2]) return null;
  return { borne: m[1], jour: m[2], code: m[3] };
}

/**
 * Identifiants de la même séance datés d'autres jours. La borne date le parcours au début de la séance et chaque vente
 * au paiement : une séance commencée avant minuit et payée après a des identifiants de deux jours (voir
 * seancesPossibles, codes/codes.ts). `decalages` : jours ajoutés au jour donné, dans l'ordre de préférence.
 */
export function identifiantsVoisins(s: { borne: string; jour: string; code: string }, decalages: number[]): string[] {
  const t = instantDuJour(s.jour);
  return decalages.map((n) => `${s.borne}-${jourDeLInstant(t + n * JOUR_MS)}-${s.code}`);
}

// ─── Paiement ───────────────────────────────────────────────

export type VerdictPaiement = "debite" | "non_debite" | "incertain" | "rembourse" | "inconnu";

export type RaisonPaiement =
  | "paiement_enregistre"
  | "rembourse_en_partie"
  | "rembourse"
  // Paiement accepté, enregistrement demandé sans réponse du terminal ni ticket retrouvé : débit probable, pas certain
  | "enregistrement_incertain"
  // Le parcours parle d'un paiement accepté, la vente correspondante n'est pas (encore) arrivée
  | "vente_manquante"
  // Carte acceptée par le terminal, puis paiement non enregistré : aucun débit (le cas du bourrage)
  | "accepte_non_enregistre"
  | "abandon_terminal"
  | "annule_invite"
  | "annule"
  | "refuse_banque"
  | "terminal_muet"
  | "gratuit"
  | "aucun_paiement"
  | "rien_recu";

export interface Paiement {
  verdict: VerdictPaiement;
  raison: RaisonPaiement;
  /** Ce qui reste débité : paiements enregistrés moins remboursements */
  montantDebiteCents: number;
  montantRembourseCents: number;
  /** Moyen du dernier paiement de la séance (débité, sinon tenté) */
  moyen: string | null;
  /** L'invité a vu « accepté » sur le terminal alors que rien n'a été débité */
  carteAccepteeSansDebit: boolean;
}

/** Vrai débit : accepté, payant, par un moyen de paiement (comme estVenteReelle, cartes de test comprises) */
const estDebit = (v: VenteSeance) => v.statut === "ACCEPTEE" && v.montantTtcCents > 0 && v.moyenPaiement !== "AUCUN";

const RAISONS_PARCOURS: Record<string, RaisonPaiement> = {
  refuse: "refuse_banque",
  annule: "annule",
  expire: "terminal_muet",
  offert: "accepte_non_enregistre",
};

function raisonSansDebit(v: VenteSeance): RaisonPaiement {
  if (v.statut === "OFFERTE") return "accepte_non_enregistre";
  if (v.statut === "REFUSEE") return "refuse_banque";
  if (v.statut === "EXPIREE") return "terminal_muet";
  if (v.statut === "ANNULEE") return v.motif === "TERMINAL" ? "abandon_terminal" : v.motif === "INVITE" ? "annule_invite" : "annule";
  return "gratuit"; // acceptée à 0 € ou sans moyen de paiement
}

export function verdictPaiement(ventes: VenteSeance[], parcours: ParcoursSeance | null): Paiement {
  const tentatives = ventes.filter((v) => v.statut !== "REMBOURSEE").sort((a, b) => a.horodatage.getTime() - b.horodatage.getTime());
  const debits = tentatives.filter(estDebit);
  const debite = debits.reduce((s, v) => s + v.montantTtcCents, 0);
  const rembourse = ventes.filter((v) => v.statut === "REMBOURSEE").reduce((s, v) => s + v.montantTtcCents, 0);
  const passages = parcours?.passages ?? [];
  const acceptes = passages.filter((p) => p.statut === "accepte");
  const carteAccepteeSansDebit =
    !debits.length && (tentatives.some((v) => v.statut === "OFFERTE") || acceptes.some((p) => p.enregistrement?.statut === "abandonne"));
  const commun = {
    montantDebiteCents: Math.max(0, debite - rembourse),
    montantRembourseCents: rembourse,
    moyen: (debits.at(-1) ?? tentatives.at(-1))?.moyenPaiement ?? null,
    carteAccepteeSansDebit,
  };

  if (debits.length) {
    if (rembourse >= debite) return { verdict: "rembourse", raison: "rembourse", ...commun };
    if (debits.some((v) => v.encaissement === "INCERTAIN")) return { verdict: "incertain", raison: "enregistrement_incertain", ...commun };
    return { verdict: "debite", raison: rembourse > 0 ? "rembourse_en_partie" : "paiement_enregistre", ...commun };
  }

  // Aucun débit reçu. Si le parcours dit qu'un paiement a été enregistré, il manque une vente : on ne conclut pas.
  if (acceptes.some((p) => p.enregistrement?.statut === "fait")) return { verdict: "incertain", raison: "vente_manquante", ...commun };

  if (!tentatives.length) {
    if (!parcours) return { verdict: "inconnu", raison: "rien_recu", ...commun };
    const statut = parcours.paiementStatut;
    if (!statut) return { verdict: "non_debite", raison: "aucun_paiement", ...commun };
    // « accepte » ou « inconnu » sans aucune vente reçue : la vente doit encore arriver
    const raison = RAISONS_PARCOURS[statut];
    return raison ? { verdict: "non_debite", raison, ...commun } : { verdict: "incertain", raison: "vente_manquante", ...commun };
  }

  return { verdict: "non_debite", raison: carteAccepteeSansDebit ? "accepte_non_enregistre" : raisonSansDebit(tentatives.at(-1)!), ...commun };
}

// ─── Impression ─────────────────────────────────────────────

export interface Impression {
  /** null : pas de parcours reçu, on ne sait pas */
  lancee: boolean | null;
  le: Date | null;
  /** La borne ne dit pas encore si le tirage est sorti (print_status demandé le 11/12/2026) */
  sortie: "inconnu";
  tirages: number | null;
}

export function etatImpression(ventes: VenteSeance[], parcours: ParcoursSeance | null): Impression {
  if (parcours) {
    const le = parcours.etapes.impression ? new Date(parcours.etapes.impression) : null;
    return { lancee: !!le, le, sortie: "inconnu", tirages: parcours.tirages };
  }
  // Sans parcours : une vente « offerte » dit que l'impression est partie (définition du statut)
  const offerte = ventes.some((v) => v.statut === "OFFERTE");
  const tirages = ventes.filter(estDebit).reduce((s, v) => s + v.nbTirages, 0);
  return { lancee: offerte ? true : null, le: null, sortie: "inconnu", tirages: ventes.length ? tirages : null };
}

// ─── Borne au moment de la séance ───────────────────────────

/** Signes de vie regardés autour de la séance : la borne en envoie un toutes les 5 minutes */
export const AVANT_SEANCE_MS = 5 * 60_000;
export const APRES_SEANCE_MS = 10 * 60_000;

export interface BorneAuMoment {
  /** false : aucun signe de vie reçu autour de la séance, on ne sait rien de la borne à ce moment-là */
  connu: boolean;
  imprimanteEnErreur: boolean | null;
  terminalEnErreur: boolean | null;
  /** Chaque code une fois, à sa première apparition */
  erreurs: (ErreurBorne & { le: Date })[];
  papierRestant: number | null;
}

const erreurImprimante = (e: ErreurBorne) => e.composant === "imprimante" || e.code.startsWith("PRN_");
const erreurTerminal = (e: ErreurBorne) => e.composant === "module_paiement" || e.code.startsWith("TPE_");

export function etatBorneAuMoment(signes: SigneDeVie[]): BorneAuMoment {
  if (!signes.length) return { connu: false, imprimanteEnErreur: null, terminalEnErreur: null, erreurs: [], papierRestant: null };
  const tries = [...signes].sort((a, b) => a.horodatage.getTime() - b.horodatage.getTime());
  const erreurs = new Map<string, ErreurBorne & { le: Date }>();
  for (const s of tries) for (const e of s.erreurs ?? []) if (!erreurs.has(e.code)) erreurs.set(e.code, { ...e, le: s.horodatage });
  const liste = [...erreurs.values()];
  return {
    connu: true,
    imprimanteEnErreur: tries.some((s) => s.imprimanteOk === false) || liste.some(erreurImprimante),
    terminalEnErreur: tries.some((s) => s.modulePaiementOk === false) || liste.some(erreurTerminal),
    erreurs: liste,
    papierRestant: tries.filter((s) => s.papierRestant !== null).at(-1)?.papierRestant ?? null,
  };
}

// ─── Suite à donner et résumé ───────────────────────────────

export interface Suite {
  /** rien : rien à faire ; a_verifier : la Régie ne peut pas conclure ; geste_a_prevoir : payé, tirage sans doute pas sorti */
  code: "rien" | "a_verifier" | "geste_a_prevoir";
  detail: string | null;
}

/** Un tirage était attendu et l'impression n'est jamais partie (photo payée en numérique seul : aucun tirage attendu) */
const impressionManquee = (i: Impression) => i.lancee === false && (i.tirages ?? 0) > 0;

export function suiteADonner(p: Paiement, i: Impression, b: BorneAuMoment): Suite {
  if (p.verdict === "inconnu" || p.verdict === "incertain")
    return { code: "a_verifier", detail: "La Régie ne peut pas conclure seule : à vérifier par une personne (ventes de la borne, relevé du terminal)." };
  if (p.verdict === "debite" && (impressionManquee(i) || b.imprimanteEnErreur))
    return {
      code: "geste_a_prevoir",
      detail:
        impressionManquee(i)
          ? "L'invité a payé et l'impression n'a pas été lancée : remboursement ou réimpression à prévoir."
          : "L'invité a payé et l'imprimante était en erreur : tirage peut-être pas sorti, remboursement ou réimpression à prévoir.",
    };
  return { code: "rien", detail: null };
}

const euros = (cents: number) => `${(cents / 100).toFixed(2).replace(".", ",")} €`;

const PHRASES: Record<RaisonPaiement, (p: Paiement) => string> = {
  paiement_enregistre: (p) => `Vous avez été débité de ${euros(p.montantDebiteCents)}.`,
  rembourse_en_partie: (p) =>
    `Vous avez été débité de ${euros(p.montantDebiteCents + p.montantRembourseCents)} et remboursé de ${euros(p.montantRembourseCents)}.`,
  rembourse: (p) => `Vous avez été remboursé de ${euros(p.montantRembourseCents)}.`,
  enregistrement_incertain: () =>
    "Le paiement a été accepté, mais le terminal n'a pas confirmé son enregistrement : le débit est probable, pas certain. Il sera vérifié avec le relevé du terminal.",
  vente_manquante: () => "La borne indique un paiement accepté, mais la Régie n'a pas encore reçu la vente : impossible de dire pour l'instant si vous avez été débité.",
  accepte_non_enregistre: () => "Vous n'avez pas été débité : votre carte a été acceptée, mais le paiement n'a pas été enregistré.",
  // Pas « avant l'impression » : au MANGO CLUB le 13/12/2026 (S306-20261213-AHPJCV), la borne a envoyé une vente annulée
  // par le terminal alors que l'impression était lancée, puis en erreur de ruban
  abandon_terminal: () => "Vous n'avez pas été débité : le paiement a été abandonné, rien n'a été enregistré.",
  annule_invite: () => "Vous n'avez pas été débité : le paiement a été annulé.",
  annule: () => "Vous n'avez pas été débité : le paiement a été annulé.",
  refuse_banque: () => "Vous n'avez pas été débité : la carte a été refusée par la banque.",
  terminal_muet: () => "Vous n'avez pas été débité : le terminal de paiement n'a pas répondu.",
  gratuit: () => "Vous n'avez pas été débité : cette séance était gratuite.",
  aucun_paiement: () => "Vous n'avez pas été débité : aucun paiement n'a été demandé pendant cette séance.",
  rien_recu: () => "La Régie n'a rien reçu de la borne pour cette séance : impossible de dire ce qui s'est passé.",
};

// Référentiel publié des codes d'erreur (docs/synchronisation-bornes.md) ; un code inconnu reste « en erreur »
const PANNES_IMPRIMANTE: Record<string, string> = {
  PRN_PAPIER_ERREUR: "erreur papier (bourrage)",
  PRN_PAPIER_FIN: "plus de papier",
  PRN_CAPOT: "capot ouvert",
  PRN_HORS_LIGNE: "imprimante hors ligne",
  PRN_ABSENTE: "imprimante absente",
};

/** La phrase à dire à l'invité : le paiement d'abord, puis l'impression. */
export function resumer(p: Paiement, i: Impression, b: BorneAuMoment): string {
  const phrases = [PHRASES[p.raison](p)];
  if (b.imprimanteEnErreur) {
    const pannes = [...new Set(b.erreurs.map((e) => PANNES_IMPRIMANTE[e.code]).filter(Boolean))];
    phrases.push(`L'imprimante était en erreur à ce moment-là${pannes.length ? ` : ${pannes.join(", ")}` : ""}.`);
  } else if (impressionManquee(i) && p.verdict === "debite") phrases.push("L'impression n'a pas été lancée.");
  else if (i.lancee === true) phrases.push("L'impression a été lancée.");
  return phrases.join(" ");
}
