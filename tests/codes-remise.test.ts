import { describe, expect, it } from "vitest";
import type { CodeRemise, LotCodesRemise } from "@prisma/client";
import { ALPHABET, etatCode, genererCode, libelleRemise, normaliserCode, parcoursDeVente, seanceDeVente, seancesPossibles, titreLotCodes, utilisationDeVente } from "../src/codes/codes.js";

describe("libellés des lots de codes", () => {
  it("décrit la remise", () => {
    expect(libelleRemise({ type: "OFFERT", quantite: 1, pourcentage: null })).toBe("1 impression offerte");
    expect(libelleRemise({ type: "OFFERT", quantite: 3, pourcentage: null })).toBe("3 impressions offertes");
    expect(libelleRemise({ type: "POURCENTAGE", quantite: 2, pourcentage: 30 })).toBe("−30 % sur la commande, 2 utilisations");
    expect(libelleRemise({ type: "POURCENTAGE", quantite: 1, pourcentage: 30 })).toBe("−30 % sur la commande");
  });

  it("résume la création d'un lot pour la timeline du lieu", () => {
    const lot = { type: "OFFERT" as const, quantite: 1, pourcentage: null, libelle: "Offre lancement", nbCodes: 10, expireLe: new Date("2027-11-03T00:00:00Z"), seulementLieu: false };
    expect(titreLotCodes(lot)).toBe("10 codes de remise créés (1 impression offerte, lot « Offre lancement », valables jusqu'au 03/11/2027, sur toutes les bornes)");
    expect(titreLotCodes({ ...lot, libelle: null, nbCodes: 1, seulementLieu: true })).toBe(
      "1 code de remise créé (1 impression offerte, valable jusqu'au 03/11/2027, dans ce lieu seulement)"
    );
  });
});

// Codes de remise (demande de Sébastien, 02/11/2026)
const lot = (l: Partial<LotCodesRemise> = {}): LotCodesRemise => ({
  id: 1,
  libelle: null,
  type: "OFFERT",
  quantite: 4,
  pourcentage: null,
  lieuId: 10,
  seulementLieu: false,
  afficherRestant: false,
  expireLe: new Date("2027-11-03T00:00:00Z"),
  nbCodes: 50,
  creeParId: null,
  createdAt: new Date("2026-11-03T09:00:00Z"),
  ...l,
});
const code = (c: Partial<CodeRemise> = {}, l: Partial<LotCodesRemise> = {}) => ({ id: 1, code: "AB3CD", lotId: 1, utilise: 0, desactiveLe: null, ...c, lot: lot(l) });
const maintenant = new Date("2026-11-03T20:00:00Z");

describe("codes de remise", () => {
  it("génère 5 caractères sans les ambigus (0/O, 1/I/L)", () => {
    for (let i = 0; i < 200; i++) expect(genererCode()).toMatch(/^[A-HJKMNP-Z2-9]{5}$/);
    expect(ALPHABET).not.toMatch(/[01ILO]/);
  });

  it("lit un code tapé en minuscules ou avec un espace", () => {
    expect(normaliserCode("ab3 cd")).toBe("AB3CD");
  });

  it("donne ce qu'il reste sur un code entamé", () => {
    expect(etatCode(code({ utilise: 3 }), 10, maintenant)).toEqual({ valide: true, restant: 1 });
  });

  it("refuse un code inconnu, désactivé, épuisé", () => {
    expect(etatCode(null, 10, maintenant)).toEqual({ valide: false, raison: "INCONNU" });
    expect(etatCode(code({ desactiveLe: maintenant }), 10, maintenant)).toEqual({ valide: false, raison: "DESACTIVE" });
    expect(etatCode(code({ utilise: 4 }), 10, maintenant)).toEqual({ valide: false, raison: "EPUISE" });
  });

  it("vaut jusqu'au jour d'expiration inclus, heure de Paris", () => {
    const l = { expireLe: new Date("2026-11-03T00:00:00Z") };
    expect(etatCode(code({}, l), 10, new Date("2026-11-03T22:30:00Z")).valide).toBe(true); // 23 h 30 à Paris
    expect(etatCode(code({}, l), 10, new Date("2026-11-03T23:30:00Z"))).toEqual({ valide: false, raison: "EXPIRE" }); // 0 h 30 le 4
  });

  it("un code réservé à un lieu est refusé ailleurs, un code pour toutes les bornes passe partout", () => {
    expect(etatCode(code({}, { seulementLieu: true }), 12, maintenant)).toEqual({ valide: false, raison: "AUTRE_LIEU" });
    expect(etatCode(code({}, { seulementLieu: true }), null, maintenant)).toEqual({ valide: false, raison: "AUTRE_LIEU" });
    expect(etatCode(code({}, { seulementLieu: true }), 10, maintenant).valide).toBe(true);
    expect(etatCode(code({}, { seulementLieu: false }), 12, maintenant).valide).toBe(true);
  });
});

describe("séance d'une vente (lien vente ↔ code par utilisation_id)", () => {
  it("retire le n° de paiement et de remboursement", () => {
    expect(seanceDeVente("S513-20261103-K9CTDU-1")).toBe("S513-20261103-K9CTDU");
    expect(seanceDeVente("S513-20261103-K9CTDU-2-RMB1")).toBe("S513-20261103-K9CTDU");
    expect(seanceDeVente("S513-20261103-K9CTDU")).toBe("S513-20261103-K9CTDU");
  });
  // C260, 05/12/2026 : parcours daté du début de la séance (04/12, 13:16), ventes datées du paiement (05/12, 00:43)
  it("parcours possibles d'une vente : le même jour, puis les deux jours d'avant ; changement de mois et d'année", () => {
    expect(seancesPossibles("C260-20261205-VEVNQF-3")).toEqual(["C260-20261205-VEVNQF", "C260-20261204-VEVNQF", "C260-20261203-VEVNQF"]);
    expect(seancesPossibles("S12-20260301-ZZ9K2A-1-RMB1")).toEqual(["S12-20260301-ZZ9K2A", "S12-20260228-ZZ9K2A", "S12-20260227-ZZ9K2A"]);
    expect(seancesPossibles("MT-0042-20270101-AB12CD-2", [1, 0, -1])).toEqual(["MT-0042-20261231-AB12CD", "MT-0042-20270101-AB12CD", "MT-0042-20270102-AB12CD"]);
    // Autre forme, ou date impossible : la séance seule
    expect(seancesPossibles("VENTE-LIBRE-7")).toEqual(["VENTE-LIBRE"]);
    expect(seancesPossibles("S12-20261332-ZZ9K2A-1")).toEqual(["S12-20261332-ZZ9K2A"]);
  });
  it("parcours d'une vente : celui du même jour d'abord, même sans photo_uuid ; sinon celui de la veille", () => {
    const v = { borneId: 7, transactionIdModule: "C260-20261205-VEVNQF-1" };
    expect(parcoursDeVente(new Map([["7|C260-20261204-VEVNQF", "veille"]]), v)).toBe("veille");
    expect(parcoursDeVente(new Map<string, string | null>([["7|C260-20261205-VEVNQF", null], ["7|C260-20261204-VEVNQF", "veille"]]), v)).toBeNull();
    expect(parcoursDeVente(new Map([["8|C260-20261204-VEVNQF", "autre borne"]]), v)).toBeUndefined();
  });
  it("relie l'utilisation à sa vente : code_utilisation_id, séance, ou la vente elle-même", () => {
    const v = { id: 1n, borneId: 7, transactionIdModule: "S513-20261103-K9CTDU-1", codeRemise: "K7PX2", codeUtilisationId: "S513-20261103-K9CTDU-234112" };
    expect(utilisationDeVente({ borneId: 7, utilisationId: "S513-20261103-K9CTDU-234112" }, v)).toBe(true);
    expect(utilisationDeVente({ borneId: 7, utilisationId: "S513-20261103-K9CTDU" }, v)).toBe(true);
    expect(utilisationDeVente({ borneId: 8, utilisationId: "S513-20261103-K9CTDU" }, v)).toBe(false);
    expect(utilisationDeVente({ borneId: 7, utilisationId: "S513-20261103-K9CTDU-99" }, v)).toBe(false);
    expect(utilisationDeVente({ borneId: 7, utilisationId: null }, v)).toBe(false);
  });
});