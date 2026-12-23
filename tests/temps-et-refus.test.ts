import { describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { nbChampsAvenant3, sansChampsAvenant3, validerLotParcours, validerTransaction, type ParcoursJson, type TransactionJson } from "../src/ingestion/validation.js";
import { completer, type Candidate } from "../src/ingestion/transactions.js";

// Demande des bornes du 23/12/2026 : temps au terminal et cause des refus (avenant parcours n° 3, avenant ventes n° 5)

const accepte = () => ({
  demande: "2026-12-23T23:11:06+01:00",
  envoi: "2026-12-23T23:11:06+01:00",
  invite: "2026-12-23T23:11:07+01:00",
  carte: "2026-12-23T23:11:14+01:00",
  reponse: "2026-12-23T23:11:19+01:00",
  statut: "accepte",
  duree_ms: 12800,
  enregistrement: { statut: "fait", le: "2026-12-23T23:11:52+01:00", essais: 1, duree_ms: 2350 },
});
const refuse = () => ({
  demande: "2026-12-23T23:40:02+01:00",
  envoi: "2026-12-23T23:40:02+01:00",
  invite: "2026-12-23T23:40:03+01:00",
  reponse: "2026-12-23T23:40:51+01:00",
  statut: "refuse",
  cause: "banque_injoignable",
  duree_ms: 48900,
});
const parcours = (passages: unknown[]) =>
  ({
    parcours_id: "S513-20261223-AB12CD",
    evenement: "FJT5",
    kit: "nightlife",
    debut: "2026-12-23T23:10:00+01:00",
    fin: "2026-12-23T23:12:00+01:00",
    duree_s: 120,
    issue: "validee",
    etapes: { cadre: "2026-12-23T23:10:04+01:00" },
    photos: 1,
    tirages: 1,
    paiement: { demandes: passages.length, statut: "accepte", montant_ttc_centimes: 350, passages },
  }) as unknown as ParcoursJson;
const lot = (p: unknown) => ({ schema_version: "1.1", borne_id: "S513", envoye_le: "2026-12-23T23:13:00+01:00", logiciel_version: "2026.12.23", parcours: [p] });

describe("parcours : temps au terminal et cause d'un refus", () => {
  it("accepte les exemples de la demande", () => {
    expect(validerLotParcours(lot(parcours([refuse(), accepte()])))).toBe(true);
  });
  it("accepte une cause qui s'ajoutera plus tard, refuse une forme libre", () => {
    expect(validerLotParcours(lot(parcours([{ ...refuse(), cause: "nouvelle_cause_2027" }])))).toBe(true);
    expect(validerLotParcours(lot(parcours([{ ...refuse(), cause: "Banque injoignable !" }])))).toBe(false);
    expect(validerLotParcours(lot(parcours([{ ...accepte(), enregistrement: { statut: "fait", duree_ms: 600001 } }])))).toBe(false);
  });
  it("un renvoi qui ajoute ces champs est le même parcours, plus complet", () => {
    const sans = parcours([{ ...refuse(), invite: undefined, cause: undefined }, { ...accepte(), invite: undefined, carte: undefined, enregistrement: { statut: "fait", le: "2026-12-23T23:11:52+01:00", essais: 1 } }]);
    const avec = parcours([refuse(), accepte()]);
    const json = (p: ParcoursJson) => JSON.stringify(JSON.parse(JSON.stringify(p)));
    expect(json(sansChampsAvenant3(avec))).toBe(json(sansChampsAvenant3(JSON.parse(JSON.stringify(sans)))));
    expect(nbChampsAvenant3(avec)).toBe(5);
    expect(nbChampsAvenant3(JSON.parse(JSON.stringify(sans)))).toBe(0);
  });
});

describe("vente : cause_refus", () => {
  const vente = (): TransactionJson =>
    ({
      transaction_id: "S513-20261223-AB12CD-1",
      horodatage: "2026-12-23T23:40:51+01:00",
      montant_ttc_centimes: 350,
      devise: "EUR",
      statut: "refuse",
      motif: "banque",
      cause_refus: "banque_injoignable",
      module: { type: "INGENICO_SELF_2000" },
      moyen_paiement: "sans_contact",
      produit: { code: "TIRAGE", nb_tirages: 1 },
    }) as TransactionJson;
  it("accepte l'exemple de la demande", () => {
    expect(validerTransaction(vente())).toBe(true);
    expect(validerTransaction({ ...vente(), cause_refus: "" })).toBe(false);
  });
  it("un renvoi complète la cause d'une vente refusée déjà reçue", () => {
    const c: Candidate = { index: 0, t: vente(), horodatage: new Date(vente().horodatage), statut: "REFUSEE", moyenPaiement: "SANS_CONTACT", typeModuleId: 1, moduleRapprochable: true, tauxTvaBp: 2000 };
    const ligne = {
      horodatage: new Date(vente().horodatage), montantTtcCents: 350, statut: "REFUSEE", devise: "EUR", typeModuleId: 1, produitCode: "TIRAGE",
      moyenPaiement: "SANS_CONTACT", motif: "BANQUE", causeRefus: null, rapprochement: "NON_RAPPROCHE",
    } as unknown as Prisma.TransactionGetPayload<object>;
    expect(completer(ligne, c, null)).toEqual({ causeRefus: "banque_injoignable" });
    expect(completer({ ...ligne, causeRefus: "banque_injoignable" }, c, null)).toEqual({});
  });
});

describe("temps au terminal d'un passage", () => {
  it("calcule l'exemple de la demande : 7 s de présentation, 5 s de traitement, 2,35 s d'enregistrement", async () => {
    const { tempsPassage, passageDeVente, coteRefus } = await import("../src/stats/tempsTerminal.js");
    const t = tempsPassage(accepte() as never);
    expect(t).toEqual({ presentationMs: 7000, autorisationMs: 5000, payerVerdictMs: 12800, enregistrementMs: 2350, cause: null });
    const r = tempsPassage(refuse() as never);
    expect(r.autorisationMs).toBeNull();
    expect(r.payerVerdictMs).toBe(48900);
    expect(r.cause).toBe("banque_injoignable");
    expect(coteRefus("banque_injoignable")).toBe("nous");
    expect(coteRefus("code_faux")).toBe("carte");
    expect(coteRefus("nouvelle_cause")).toBe("autre");
    // La vente refusée de 23:40:51 retrouve son passage
    expect(passageDeVente([accepte(), refuse()] as never, new Date("2026-12-23T23:40:52+01:00"))?.statut).toBe("refuse");
    expect(passageDeVente([accepte()] as never, new Date("2026-12-23T23:40:52+01:00"))).toBeNull();
  });
});
