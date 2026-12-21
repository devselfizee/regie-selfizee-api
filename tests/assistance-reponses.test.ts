import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ecrireJeton, lireJeton } from "../src/assistance/jeton.js";
import { casPhoto, extraireContact, motifAutomatique, reponse, type StatutInvite } from "../src/assistance/reponses.js";

// Assistance aux invités, étape 3 : jeton de séance et réponses des boutons (règles pures, sans base)

const statut = (s: Partial<StatutInvite>): StatutInvite => ({
  verdict: "debite", raison: "paiement_enregistre", montantDebiteCents: 800, montantRembourseCents: 0, carteAccepteeSansDebit: false,
  impressionLancee: true, tirages: 1, imprimanteEnErreur: false, suite: "rien", ...s,
});

describe("jeton de séance", () => {
  beforeEach(() => void (process.env.ASSISTANCE_API_SECRET = "secret-de-test"));
  afterEach(() => void delete process.env.ASSISTANCE_API_SECRET);
  const T = Date.parse("2026-12-13T03:00:00Z");

  it("signé par la Régie : relu tel quel, refusé s'il est expiré, retouché ou signé avec un autre secret", () => {
    const j = ecrireJeton("S306-20261213-AHPJCV", 3600, T);
    expect(lireJeton(j, T + 59 * 60_000)).toBe("S306-20261213-AHPJCV");
    expect(lireJeton(j, T + 61 * 60_000)).toBeNull();
    // La séance d'un autre avec la signature de la sienne
    expect(lireJeton(j.replace("AHPJCV", "VF5FC7"), T)).toBeNull();
    // Une expiration repoussée
    const [seance, exp, sig] = j.split(".");
    expect(lireJeton(`${seance}.${Number(exp) + 86_400}.${sig}`, T)).toBeNull();
    process.env.ASSISTANCE_API_SECRET = "un-autre";
    expect(lireJeton(j, T)).toBeNull();
  });

  it("sans secret configuré, ou pour autre chose qu'une séance : rien", () => {
    expect(lireJeton(ecrireJeton("n-importe-quoi", 3600, T), T)).toBeNull();
    expect(lireJeton("S306-20261213-AHPJCV", T)).toBeNull();
    const j = ecrireJeton("S306-20261213-AHPJCV", 3600, T);
    delete process.env.ASSISTANCE_API_SECRET;
    expect(lireJeton(j, T)).toBeNull();
  });
});

describe("« Ma photo n'est pas sortie »", () => {
  it("non débité : rien payé, même si l'imprimante était en erreur (l'erreur de ruban du 13/12)", () => {
    const s = statut({ verdict: "non_debite", raison: "abandon_terminal", montantDebiteCents: 0, imprimanteEnErreur: true });
    expect(casPhoto(s)).toBe("non_debite");
    expect(motifAutomatique(s)).toBeNull();
  });

  it("payé et tirage sans doute pas sorti : une personne est prévenue sans que l'invité le demande", () => {
    const s = statut({ imprimanteEnErreur: true, suite: "geste_a_prevoir" });
    expect(casPhoto(s)).toBe("payee_non_sortie");
    expect(motifAutomatique(s)).toBe("geste_a_prevoir");
  });

  it("rien de sûr sur le paiement : à vérifier, quel que soit le reste", () => {
    for (const verdict of ["incertain", "inconnu"] as const) {
      const s = statut({ verdict, suite: "a_verifier", impressionLancee: null, tirages: null });
      expect(casPhoto(s)).toBe("a_verifier");
      expect(motifAutomatique(s)).toBe("a_verifier");
    }
  });

  it("rien reçu de la borne : à vérifier pour l'invité, mais personne n'est dérangé tout seul", () => {
    const s = statut({ verdict: "inconnu", raison: "rien_recu", montantDebiteCents: 0, suite: "a_verifier", impressionLancee: null, tirages: null });
    expect(casPhoto(s)).toBe("a_verifier");
    expect(motifAutomatique(s)).toBeNull();
  });

  it("payé sans rien d'anormal : impression lancée, photo sans tirage, déroulé pas reçu, déjà remboursé", () => {
    expect(casPhoto(statut({}))).toBe("lancee");
    expect(casPhoto(statut({ tirages: 0, impressionLancee: false }))).toBe("sans_tirage");
    expect(casPhoto(statut({ impressionLancee: null, tirages: 1 }))).toBe("inconnu");
    expect(casPhoto(statut({ verdict: "rembourse", raison: "rembourse", montantDebiteCents: 0, montantRembourseCents: 800 }))).toBe("rembourse");
  });
});

describe("réponses des boutons", () => {
  it("chaque bouton a sa réponse, tirée du statut de la séance", () => {
    const s = statut({ imprimanteEnErreur: true, suite: "geste_a_prevoir" });
    expect(reponse("debit", s)).toEqual({ code: "paiement", donnees: s });
    expect(reponse("photo", s)).toEqual({ code: "photo", donnees: { cas: "payee_non_sortie", montantDebiteCents: 800 } });
    // « Parler à quelqu'un » : le bouton seul (rien n'est transmis), puis le message pour l'équipe
    expect(reponse("humain", s, false, false, false)).toEqual({ code: "humain", donnees: { contact: false, transmis: false, prevenue: false } });
    expect(reponse("humain", s, false, false, true)).toEqual({ code: "humain", donnees: { contact: false, transmis: false, prevenue: true } });
    expect(reponse("humain", s)).toEqual({ code: "humain", donnees: { contact: false, transmis: true, prevenue: true } });
    expect(reponse("humain", s, true)).toEqual({ code: "humain", donnees: { contact: true, transmis: true, prevenue: true } });
  });

  it("le contact écrit au fil d'un message pour l'équipe : le premier e-mail, sinon le premier numéro", () => {
    expect(extraireContact("Rappelez-moi au 06 12 34 56 78, merci")).toBe("06 12 34 56 78");
    expect(extraireContact("mon mail : Lea.Martin@exemple.fr. Merci !")).toBe("Lea.Martin@exemple.fr");
    expect(extraireContact("+33 6 12 34 56 78 ou lea@exemple.fr")).toBe("lea@exemple.fr");
    expect(extraireContact("La photo n'est pas sortie à 23h40, j'ai payé 8 €")).toBeNull();
  });
});
