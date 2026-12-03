import { describe, expect, it } from "vitest";
import { jourEtHeureLocaux, offsetMinutes } from "../src/lib/temps.js";
import { htDepuisTtc, pctVersBp } from "../src/lib/montants.js";
import { decouperCle, genererCle, verifierSecret } from "../src/lib/cleBorne.js";
import { numeroInternational } from "../src/lib/envoi.js";

describe("temps", () => {
  it("lit le décalage d'un horodatage RFC 3339", () => {
    expect(offsetMinutes("2026-10-05T22:47:31+02:00")).toBe(120);
    expect(offsetMinutes("2026-10-05T22:47:31.120-03:30")).toBe(-210);
    expect(offsetMinutes("2026-10-05T20:47:31Z")).toBe(0);
  });

  it("calcule le jour et l'heure à Paris, y compris après minuit UTC", () => {
    // 23h30 UTC le 5 octobre = 1h30 le 6 octobre à Paris (heure d'été)
    const r = jourEtHeureLocaux(new Date("2026-10-05T23:30:00Z"));
    expect(r.jour.toISOString()).toBe("2026-10-06T00:00:00.000Z");
    expect(r.heure).toBe(1);
  });

  it("gère l'heure d'hiver", () => {
    // 23h30 UTC le 15 décembre = 0h30 le 16 à Paris (UTC+1)
    const r = jourEtHeureLocaux(new Date("2026-12-15T23:30:00Z"));
    expect(r.jour.toISOString().slice(0, 10)).toBe("2026-12-16");
    expect(r.heure).toBe(0);
  });
});

describe("montants", () => {
  it("calcule le HT depuis le TTC", () => {
    expect(htDepuisTtc(800, 2000)).toBe(667); // 8,00 € TTC à 20 %
    expect(htDepuisTtc(1200, 2000)).toBe(1000);
    expect(htDepuisTtc(500, 0)).toBe(500);
  });
  it("convertit un pourcentage en points de base", () => {
    expect(pctVersBp(20)).toBe(2000);
    expect(pctVersBp(5.5)).toBe(550);
  });
});

describe("clé borne", () => {
  it("génère une clé vérifiable, et refuse une clé altérée", () => {
    const { cle, prefixe, hash } = genererCle();
    const parts = decouperCle(cle);
    expect(parts?.prefixe).toBe(prefixe);
    expect(verifierSecret(parts!.secret, hash)).toBe(true);
    expect(verifierSecret(parts!.secret.replace(/.$/, (c) => (c === "A" ? "B" : "A")), hash)).toBe(false);
  });
  it("refuse un format inconnu", () => {
    expect(decouperCle("Bearer n'importe quoi")).toBeNull();
  });
});

describe("numéros de téléphone", () => {
  it("passe au format international attendu par SMSEnvoi", () => {
    expect(numeroInternational("06 12 34 56 78")).toBe("33612345678");
    expect(numeroInternational("+33 6 12 34 56 78")).toBe("33612345678");
    expect(numeroInternational("0033612345678")).toBe("33612345678");
  });
});

describe("département depuis le code postal", () => {
  it("métropole, Corse, outre-mer, inconnu", async () => {
    const { departement } = await import("../src/lib/departement.js");
    expect(departement("22000")).toBe("22");
    expect(departement("20090")).toBe("2A");
    expect(departement("20200")).toBe("2B");
    expect(departement("97400")).toBe("974");
    expect(departement(null)).toBeNull();
  });
});

describe("avenant ventes n° 2 : gratuite « sans_tirage »", () => {
  const lot = (gratuite: string, moyen: string) => ({
    schema_version: "1.1", borne_id: "S513", envoye_le: "2026-10-27T10:00:00+01:00", logiciel_version: "1",
    transactions: [{ transaction_id: "S513-20261027-K7PX2M-1", horodatage: "2026-10-27T09:00:00+01:00", montant_ttc_centimes: 0, devise: "EUR",
      statut: "accepte", module: { type: "HEXAPAY" }, moyen_paiement: moyen, produit: { code: "NUMERIQUE", nb_tirages: 0 }, gratuite }],
  });
  it("accepte sans_tirage avec le moyen « aucun », le refuse avec une carte", async () => {
    const { validerLotTransactions } = await import("../src/ingestion/validation.js");
    expect(validerLotTransactions(lot("sans_tirage", "aucun"))).toBe(true);
    expect(validerLotTransactions(lot("sans_tirage", "cb"))).toBe(false);
  });
});

describe("avenant ventes n° 2 : carte_fin", () => {
  const lot = (carte: string, moyen: string) => ({
    schema_version: "1.1", borne_id: "S513", envoye_le: "2026-10-27T10:00:00+01:00", logiciel_version: "1",
    transactions: [{ transaction_id: "S513-20261027-K7PX2M-1", horodatage: "2026-10-27T09:00:00+01:00", montant_ttc_centimes: 350, devise: "EUR",
      statut: "accepte", module: { type: "HEXAPAY" }, moyen_paiement: moyen, reference_monetique: "554821", produit: { code: "TIRAGE", nb_tirages: 1 }, carte_fin: carte,
      pikcloud_uuid: "0f8c1c2e5b7a4c1e9d2a3f4b5c6d7e8f" }],
  });
  it("4 chiffres, seulement avec une carte ; photo_uuid avec ou sans tirets", async () => {
    const { validerLotTransactions } = await import("../src/ingestion/validation.js");
    expect(validerLotTransactions(lot("8621", "sans_contact"))).toBe(true);
    expect(validerLotTransactions(lot("8621", "cb"))).toBe(true);
    expect(validerLotTransactions(lot("862", "cb"))).toBe(false);
    expect(validerLotTransactions(lot("8621", "web"))).toBe(false);
  });
});

describe("page souvenir : la bande d'une bandelette, sans sa carte souvenir", () => {
  const g = (...gabarits: string[]) => gabarits.map((gabarit) => ({ gabarit })) as { gabarit: "bandelette" }[];
  it("isole la bande seulement si le média ne peut être qu'une bandelette", async () => {
    const { estBandelette } = await import("../src/souvenir/partie.js");
    expect(estBandelette("multipose", g("bandelette"))).toBe(true);
    expect(estBandelette("multipose", g("bandelette", "bandelette-couchee", "pola", "carte"))).toBe(true);
    // Une seule pose : c'est le pola, pas la bandelette
    expect(estBandelette("photo", g("bandelette", "pola"))).toBe(false);
    // Bandelette et planche ont 4 poses : dans le doute, le tirage reste entier
    expect(estBandelette("multipose", g("bandelette", "planche"))).toBe(false);
    // Type que les formats de l'événement contredisent, ou inconnu : jugé sur tous les formats
    expect(estBandelette("photo", g("bandelette"))).toBe(true);
    expect(estBandelette("strip", g("bandelette", "pola"))).toBe(false);
    expect(estBandelette("gif-multipose", g("bandelette"))).toBe(false);
    expect(estBandelette("multipose", [])).toBe(false);
  });
  it("prend la moitié gauche d'une page du kit, et rien d'une autre image", async () => {
    const { bandeDans } = await import("../src/souvenir/partie.js");
    expect(bandeDans(1240, 1844)).toEqual({ left: 0, top: 0, width: 620, height: 1844 });
    expect(bandeDans(1844, 1240)).toBeNull();
    expect(bandeDans(1000, 1000)).toBeNull();
  });
});
