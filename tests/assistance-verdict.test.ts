import { describe, expect, it } from "vitest";
import {
  analyserIdentifiantSeance,
  etatBorneAuMoment,
  etatImpression,
  identifiantsVoisins,
  resumer,
  suiteADonner,
  verdictPaiement,
  type ParcoursSeance,
  type SigneDeVie,
  type VenteSeance,
} from "../src/assistance/verdict.js";

// Assistance aux invités, étape 1 : les règles du verdict d'une séance (sans base de données)
const T0 = Date.UTC(2026, 11, 12, 22, 41); // samedi 12/12/2026, 23:41 à Paris
const MIN = 60_000;

const vente = (statut: VenteSeance["statut"], montantTtcCents: number, extra: Partial<VenteSeance> = {}): VenteSeance => ({
  transactionIdModule: "S513-20261212-K7PX2M-1",
  horodatage: new Date(T0 + 2 * MIN),
  statut,
  montantTtcCents,
  moyenPaiement: "SANS_CONTACT",
  encaissement: null,
  motif: null,
  gratuite: null,
  test: false,
  nbTirages: 1,
  ...extra,
});

const parcours = (extra: Partial<ParcoursSeance> = {}): ParcoursSeance => ({
  debut: new Date(T0),
  fin: new Date(T0 + 4 * MIN),
  issue: "validee",
  etapes: { photo: "2026-12-12T23:41:30+01:00", paiement_demande: "2026-12-12T23:42:40+01:00", impression: "2026-12-12T23:43:05+01:00" },
  tirages: 1,
  paiementStatut: "accepte",
  passages: [{ statut: "accepte", enregistrement: { statut: "fait" } }],
  ...extra,
});

const signe = (minutes: number, extra: Partial<SigneDeVie> = {}): SigneDeVie => ({
  horodatage: new Date(T0 + minutes * MIN),
  imprimanteOk: true,
  modulePaiementOk: true,
  erreurs: [],
  papierRestant: 300,
  ...extra,
});

const BOURRAGE = { code: "PRN_PAPIER_ERREUR", message: "Bourrage papier", composant: "imprimante" };

describe("identifiant de séance", () => {
  it("lit une séance, une vente, un remboursement", () => {
    const attendu = { borne: "S513", jour: "20261212", code: "K7PX2M" };
    expect(analyserIdentifiantSeance("S513-20261212-K7PX2M")).toEqual(attendu);
    expect(analyserIdentifiantSeance(" S513-20261212-K7PX2M-2 ")).toEqual(attendu);
    expect(analyserIdentifiantSeance("S513-20261212-K7PX2M-1-RMB1")).toEqual(attendu);
  });

  it("code tout en chiffres, séance sans code, borne avec un tiret", () => {
    expect(analyserIdentifiantSeance("S513-20261212-123456")?.code).toBe("123456");
    expect(analyserIdentifiantSeance("S513-20261212-123456-1")?.code).toBe("123456");
    expect(analyserIdentifiantSeance("S513-20261212-T234110")?.code).toBe("T234110");
    expect(analyserIdentifiantSeance("C-012-20261212-K7PX2M")).toEqual({ borne: "C-012", jour: "20261212", code: "K7PX2M" });
  });

  it("refuse ce qui n'en est pas un", () => {
    for (const id of ["", "S513", "S513-K7PX2M", "S513-20261312-K7PX2M", "S513-20261232-K7PX2M", "S513-2026121-K7PX2M"]) expect(analyserIdentifiantSeance(id), id).toBeNull();
  });

  it("séance à cheval sur minuit : les identifiants des jours voisins, fin de mois et d'année compris", () => {
    const s = { borne: "C260", jour: "20261205", code: "VEVNQF" };
    expect(identifiantsVoisins(s, [0, -1, -2])).toEqual(["C260-20261205-VEVNQF", "C260-20261204-VEVNQF", "C260-20261203-VEVNQF"]);
    expect(identifiantsVoisins({ ...s, jour: "20261231" }, [0, 1])).toEqual(["C260-20261231-VEVNQF", "C260-20270101-VEVNQF"]);
    expect(identifiantsVoisins({ ...s, jour: "20270301" }, [-1])).toEqual(["C260-20270228-VEVNQF"]);
  });
});

describe("paiement d'une séance", () => {
  it("payé et enregistré : débité", () => {
    const p = verdictPaiement([vente("ACCEPTEE", 800, { encaissement: "CONFIRME" })], parcours());
    expect(p).toMatchObject({ verdict: "debite", raison: "paiement_enregistre", montantDebiteCents: 800, montantRembourseCents: 0, moyen: "SANS_CONTACT", carteAccepteeSansDebit: false });
  });

  it("le bourrage du 12/12 : carte acceptée, enregistrement abandonné → non débité", () => {
    const p = verdictPaiement([vente("OFFERTE", 800)], parcours({ paiementStatut: "offert", passages: [{ statut: "accepte", enregistrement: { statut: "abandonne" } }] }));
    expect(p).toMatchObject({ verdict: "non_debite", raison: "accepte_non_enregistre", montantDebiteCents: 0, carteAccepteeSansDebit: true });
  });

  it("vente annulée dont le parcours dit « accepté puis abandonné » : la carte a été acceptée sans débit", () => {
    const p = verdictPaiement([vente("ANNULEE", 800, { motif: "TERMINAL" })], parcours({ paiementStatut: "annule", passages: [{ statut: "accepte", enregistrement: { statut: "abandonne" } }] }));
    expect(p).toMatchObject({ verdict: "non_debite", raison: "accepte_non_enregistre", carteAccepteeSansDebit: true });
  });

  it("refus, annulation, terminal muet : non débité, avec la raison de la dernière tentative", () => {
    const sans = (v: VenteSeance) => verdictPaiement([v], null);
    expect(sans(vente("REFUSEE", 800, { motif: "BANQUE" }))).toMatchObject({ verdict: "non_debite", raison: "refuse_banque" });
    expect(sans(vente("ANNULEE", 800, { motif: "TERMINAL" }))).toMatchObject({ verdict: "non_debite", raison: "abandon_terminal", carteAccepteeSansDebit: false });
    expect(sans(vente("ANNULEE", 800, { motif: "INVITE" }))).toMatchObject({ verdict: "non_debite", raison: "annule_invite" });
    expect(sans(vente("EXPIREE", 800))).toMatchObject({ verdict: "non_debite", raison: "terminal_muet" });
    const deux = verdictPaiement([vente("REFUSEE", 800, { horodatage: new Date(T0 + MIN) }), vente("EXPIREE", 800, { horodatage: new Date(T0 + 3 * MIN) })], null);
    expect(deux.raison).toBe("terminal_muet");
  });

  it("séance gratuite : non débité", () => {
    const p = verdictPaiement([vente("ACCEPTEE", 0, { moyenPaiement: "AUCUN", gratuite: "MODE_GRATUIT" })], parcours({ paiementStatut: null, passages: [] }));
    expect(p).toMatchObject({ verdict: "non_debite", raison: "gratuit", montantDebiteCents: 0, moyen: "AUCUN" });
  });

  it("deux tentatives sans réponse puis un paiement accepté : débité une fois", () => {
    const p = verdictPaiement(
      [
        vente("EXPIREE", 1400, { horodatage: new Date(T0 + MIN) }),
        vente("EXPIREE", 1400, { horodatage: new Date(T0 + 2 * MIN) }),
        vente("ACCEPTEE", 900, { horodatage: new Date(T0 + 3 * MIN), moyenPaiement: "CB" }),
      ],
      null
    );
    expect(p).toMatchObject({ verdict: "debite", montantDebiteCents: 900, moyen: "CB" });
  });

  it("« +1 pour un pote » : les paiements s'additionnent", () => {
    expect(verdictPaiement([vente("ACCEPTEE", 800), vente("ACCEPTEE", 500, { transactionIdModule: "S513-20261212-K7PX2M-2" })], null).montantDebiteCents).toBe(1300);
  });

  it("enregistrement incertain : on ne dit ni débité ni non débité", () => {
    const p = verdictPaiement([vente("ACCEPTEE", 800, { encaissement: "INCERTAIN" })], null);
    expect(p).toMatchObject({ verdict: "incertain", raison: "enregistrement_incertain" });
  });

  it("remboursement total, puis partiel", () => {
    const rmb = (cents: number) => vente("REMBOURSEE", cents, { transactionIdModule: "S513-20261212-K7PX2M-1-RMB1", horodatage: new Date(T0 + 3 * 1440 * MIN) });
    expect(verdictPaiement([vente("ACCEPTEE", 800), rmb(800)], null)).toMatchObject({ verdict: "rembourse", raison: "rembourse", montantDebiteCents: 0, montantRembourseCents: 800 });
    expect(verdictPaiement([vente("ACCEPTEE", 800), rmb(300)], null)).toMatchObject({ verdict: "debite", raison: "rembourse_en_partie", montantDebiteCents: 500, montantRembourseCents: 300 });
  });

  it("le parcours dit un paiement enregistré, la vente n'est pas arrivée : incertain", () => {
    expect(verdictPaiement([], parcours())).toMatchObject({ verdict: "incertain", raison: "vente_manquante" });
    // Même si une tentative refusée est déjà là
    expect(verdictPaiement([vente("REFUSEE", 800)], parcours())).toMatchObject({ verdict: "incertain", raison: "vente_manquante" });
    // Parcours 1.0 (sans passages) : son statut suffit
    expect(verdictPaiement([], parcours({ passages: [] }))).toMatchObject({ verdict: "incertain", raison: "vente_manquante" });
    expect(verdictPaiement([], parcours({ paiementStatut: "inconnu", passages: [] })).verdict).toBe("incertain");
  });

  it("parcours seul, sans paiement abouti : non débité", () => {
    expect(verdictPaiement([], parcours({ paiementStatut: null, passages: [], issue: "delai" }))).toMatchObject({ verdict: "non_debite", raison: "aucun_paiement", moyen: null });
    expect(verdictPaiement([], parcours({ paiementStatut: "refuse", passages: [{ statut: "refuse" }] })).raison).toBe("refuse_banque");
    expect(verdictPaiement([], parcours({ paiementStatut: "expire", passages: [{ statut: "expire" }] })).raison).toBe("terminal_muet");
  });

  it("rien reçu : inconnu", () => {
    expect(verdictPaiement([], null)).toMatchObject({ verdict: "inconnu", raison: "rien_recu", montantDebiteCents: 0 });
  });
});

describe("impression", () => {
  it("lancée quand le parcours a atteint l'étape impression ; sortie toujours inconnue", () => {
    expect(etatImpression([], parcours())).toMatchObject({ lancee: true, sortie: "inconnu", tirages: 1 });
    expect(etatImpression([], parcours()).le?.toISOString()).toBe("2026-12-12T22:43:05.000Z");
    expect(etatImpression([], parcours({ etapes: { photo: "2026-12-12T23:41:30+01:00" }, tirages: 0 }))).toMatchObject({ lancee: false, le: null, tirages: 0 });
  });

  it("sans parcours : on ne sait pas, sauf pour une vente offerte (impression partie)", () => {
    expect(etatImpression([vente("ACCEPTEE", 800, { nbTirages: 2 })], null)).toMatchObject({ lancee: null, tirages: 2 });
    expect(etatImpression([vente("OFFERTE", 800)], null).lancee).toBe(true);
    expect(etatImpression([], null)).toMatchObject({ lancee: null, tirages: null });
  });
});

describe("borne au moment de la séance", () => {
  it("aucun signe de vie : inconnu", () => {
    expect(etatBorneAuMoment([])).toEqual({ connu: false, imprimanteEnErreur: null, terminalEnErreur: null, erreurs: [], papierRestant: null });
  });

  it("tout va bien", () => {
    expect(etatBorneAuMoment([signe(-3), signe(2, { papierRestant: 299 })])).toEqual({ connu: true, imprimanteEnErreur: false, terminalEnErreur: false, erreurs: [], papierRestant: 299 });
  });

  it("bourrage vu au signe de vie suivant : imprimante en erreur, chaque code une fois à sa première heure", () => {
    const b = etatBorneAuMoment([signe(7, { imprimanteOk: false, erreurs: [BOURRAGE] }), signe(-3), signe(2, { imprimanteOk: false, erreurs: [BOURRAGE], papierRestant: null })]);
    expect(b).toMatchObject({ connu: true, imprimanteEnErreur: true, terminalEnErreur: false, papierRestant: 300 });
    expect(b.erreurs).toEqual([{ ...BOURRAGE, le: new Date(T0 + 2 * MIN) }]);
  });

  it("erreur reconnue par son code même sans composant ni drapeau ; terminal en panne", () => {
    expect(etatBorneAuMoment([signe(0, { imprimanteOk: null, erreurs: [{ code: "PRN_CAPOT" }] })]).imprimanteEnErreur).toBe(true);
    expect(etatBorneAuMoment([signe(0, { modulePaiementOk: false })]).terminalEnErreur).toBe(true);
    expect(etatBorneAuMoment([signe(0, { erreurs: [{ code: "TPE_MUET" }] })])).toMatchObject({ imprimanteEnErreur: false, terminalEnErreur: true });
    expect(etatBorneAuMoment([signe(0, { erreurs: null })]).imprimanteEnErreur).toBe(false);
  });
});

describe("résumé et suite à donner", () => {
  const conclure = (ventes: VenteSeance[], p: ParcoursSeance | null, signes: SigneDeVie[]) => {
    const [paiement, impression, borne] = [verdictPaiement(ventes, p), etatImpression(ventes, p), etatBorneAuMoment(signes)];
    return { resume: resumer(paiement, impression, borne), suite: suiteADonner(paiement, impression, borne).code };
  };

  it("le bourrage du 12/12", () => {
    const r = conclure(
      [vente("OFFERTE", 800)],
      parcours({ paiementStatut: "offert", passages: [{ statut: "accepte", enregistrement: { statut: "abandonne" } }] }),
      [signe(-3), signe(2, { imprimanteOk: false, erreurs: [BOURRAGE] })]
    );
    expect(r.resume).toBe(
      "Vous n'avez pas été débité : votre carte a été acceptée, mais le paiement n'a pas été enregistré. L'imprimante était en erreur à ce moment-là : erreur papier (bourrage)."
    );
    expect(r.suite).toBe("rien");
  });

  it("MANGO CLUB, 13/12 à 03:56 (S306-20261213-AHPJCV) : vente annulée par le terminal, impression lancée, erreur de ruban", () => {
    const r = conclure(
      [vente("ANNULEE", 350, { motif: "TERMINAL", moyenPaiement: "AUTRE" })],
      parcours({ paiementStatut: "annule", passages: [] }),
      [signe(-3), signe(3, { imprimanteOk: false, erreurs: [{ code: "PRN_ERREUR", message: "Toner error : SDK DNP 0x00020004 Ribbon Error", composant: "imprimante" }] })]
    );
    expect(r).toEqual({ resume: "Vous n'avez pas été débité : le paiement a été abandonné, rien n'a été enregistré. L'imprimante était en erreur à ce moment-là.", suite: "rien" });
  });

  it("payé, tout va bien", () => {
    expect(conclure([vente("ACCEPTEE", 800)], parcours(), [signe(2)])).toEqual({ resume: "Vous avez été débité de 8,00 €. L'impression a été lancée.", suite: "rien" });
  });

  it("payé et imprimante en erreur, ou impression jamais lancée : un geste à prévoir", () => {
    const erreur = conclure([vente("ACCEPTEE", 800)], parcours(), [signe(2, { imprimanteOk: false, erreurs: [{ code: "PRN_PAPIER_FIN" }, { code: "PRN_INCONNU" }] })]);
    expect(erreur).toEqual({ resume: "Vous avez été débité de 8,00 €. L'imprimante était en erreur à ce moment-là : plus de papier.", suite: "geste_a_prevoir" });
    const sansImpression = conclure([vente("ACCEPTEE", 800)], parcours({ etapes: {} }), [signe(2)]);
    expect(sansImpression).toEqual({ resume: "Vous avez été débité de 8,00 €. L'impression n'a pas été lancée.", suite: "geste_a_prevoir" });
  });

  it("photo payée en numérique seul : aucun tirage attendu, rien à signaler", () => {
    const r = conclure([vente("ACCEPTEE", 300, { nbTirages: 0 })], parcours({ etapes: {}, tirages: 0 }), [signe(2)]);
    expect(r).toEqual({ resume: "Vous avez été débité de 3,00 €.", suite: "rien" });
  });

  it("incertain ou inconnu : à vérifier par une personne", () => {
    expect(conclure([vente("ACCEPTEE", 800, { encaissement: "INCERTAIN" })], null, []).suite).toBe("a_verifier");
    const rien = conclure([], null, []);
    expect(rien).toEqual({ resume: "La Régie n'a rien reçu de la borne pour cette séance : impossible de dire ce qui s'est passé.", suite: "a_verifier" });
  });

  it("remboursements", () => {
    const rmb = (cents: number) => vente("REMBOURSEE", cents, { transactionIdModule: "S513-20261212-K7PX2M-1-RMB1" });
    expect(conclure([vente("ACCEPTEE", 800), rmb(800)], null, []).resume).toBe("Vous avez été remboursé de 8,00 €.");
    expect(conclure([vente("ACCEPTEE", 800), rmb(300)], null, []).resume).toBe("Vous avez été débité de 8,00 € et remboursé de 3,00 €.");
  });
});
