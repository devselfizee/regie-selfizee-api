import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { annulationHorsDelai, dansLaZone, deciderCarte, partOffert, finUid, finValidite, finValiditeRelative, formatNumero, jetonValide, LIMITE_REFUS_MINUTE, lireCsvCartes, lireNumero, lireReferenceCarte, nouveauJeton, montantMaxCommande, noterRefus, normaliserUid, nuitExploitation, reponseUtilisation, tropDeRefus, verifierRenvoi } from "../src/cartes/cartesLieu.js";
import { validerLotTransactions } from "../src/ingestion/validation.js";
import { corpsAssocier, corpsCreation, corpsLot, corpsMouvement, corpsRemplacement, corpsTirages, lieuxClient, lundis, zoneCarte, messageUidExistant, routeClientPermise, validiteRelative } from "../src/routes/cartesLieu.js";

// Cartes sans contact du lieu (Mifare), avenant du 23/11/2026 et sa version 2 (24/11)

const carte = {
  lieuId: 7,
  zone: "LIEU" as "LIEU" | "GROUPE" | "RESEAU",
  soldeOffertCents: 0,
  entrepriseLieu: null as number | null,
  effet: "DEBITE" as const,
  soldeCents: 2000,
  plafondJourCents: null as number | null,
  plafondJourTirages: null as number | null,
  plafondJourUtilisations: null as number | null,
  expireLe: null as Date | null,
  validiteFinLe: null as Date | null,
  activationRequise: false,
  activeeLe: null as Date | null,
  desactiveLe: null as Date | null,
};
const demande = { lieuBorne: 7, montantCents: 650, nb: 2, dejaJour: { cents: 0, tirages: 0, utilisations: 0 }, maintenant: new Date("2026-11-23T22:15:00Z") };

describe("UID des cartes", () => {
  it("accepte 4, 7 ou 10 octets en hexadécimal, ramenés en majuscules", () => {
    expect(normaliserUid("04a1b2c3")).toBe("04A1B2C3");
    expect(normaliserUid("04:A1:B2:C3:D4:E5:F6")).toBe("04A1B2C3D4E5F6");
    expect(normaliserUid(" 04A1B2C3D4E5F60718AA ")).toBe("04A1B2C3D4E5F60718AA");
  });
  it("refuse une longueur ou un caractère inattendu", () => {
    expect(normaliserUid("04A1B2")).toBeNull();
    expect(normaliserUid("04A1B2C3D4")).toBeNull();
    expect(normaliserUid("04A1B2CZ")).toBeNull();
  });
  it("n'affiche que la fin de l'UID", () => expect(finUid("04A1B2C3")).toBe("…B2C3"));
});

describe("décision pour une carte présentée", () => {
  it("débite le montant de la commande", () => {
    expect(deciderCarte(carte, demande)).toEqual({ ok: true, effet: "DEBITE", debitCents: 650, offertCents: 0 });
  });
  it("offre les tirages sans débit", () => {
    expect(deciderCarte({ ...carte, effet: "OFFERT", soldeCents: 0 }, demande)).toEqual({ ok: true, effet: "OFFERT", debitCents: 0, offertCents: 0 });
  });
  it("refuse sans débit partiel quand le solde ne couvre pas la commande", () => {
    expect(deciderCarte({ ...carte, soldeCents: 649 }, demande)).toEqual({ ok: false, raison: "SOLDE_INSUFFISANT" });
    expect(deciderCarte({ ...carte, soldeCents: 650 }, demande).ok).toBe(true);
  });
  it("refuse une carte inconnue, désactivée, expirée ou d'un autre lieu", () => {
    expect(deciderCarte(null, demande)).toEqual({ ok: false, raison: "INCONNUE" });
    expect(deciderCarte({ ...carte, desactiveLe: new Date() }, demande)).toEqual({ ok: false, raison: "DESACTIVEE" });
    expect(deciderCarte({ ...carte, lieuId: 8 }, demande)).toEqual({ ok: false, raison: "LIEU" });
    // Borne en stock : aucun lieu
    expect(deciderCarte(carte, { ...demande, lieuBorne: null })).toEqual({ ok: false, raison: "LIEU" });
  });
  it("valable jusqu'à la fin de la nuit d'expiration : 12 h le lendemain, heure de Paris", () => {
    const expireLe = new Date("2026-11-23T00:00:00Z");
    expect(deciderCarte({ ...carte, expireLe }, demande).ok).toBe(true);
    // 00 h 30 et 11 h 59 à Paris le 24 : encore la nuit du 23 ; 12 h : expirée
    expect(deciderCarte({ ...carte, expireLe }, { ...demande, maintenant: new Date("2026-11-23T23:30:00Z") }).ok).toBe(true);
    expect(deciderCarte({ ...carte, expireLe }, { ...demande, maintenant: new Date("2026-11-24T10:59:00Z") }).ok).toBe(true);
    expect(deciderCarte({ ...carte, expireLe }, { ...demande, maintenant: new Date("2026-11-24T11:00:00Z") })).toEqual({ ok: false, raison: "EXPIREE" });
  });
  it("la nuit d'exploitation passe minuit et bascule à 12 h", () => {
    expect(nuitExploitation(new Date("2026-11-23T22:15:00Z")).toISOString().slice(0, 10)).toBe("2026-11-23");
    expect(nuitExploitation(new Date("2026-11-24T03:00:00Z")).toISOString().slice(0, 10)).toBe("2026-11-23");
    expect(nuitExploitation(new Date("2026-11-24T10:59:00Z")).toISOString().slice(0, 10)).toBe("2026-11-23");
    expect(nuitExploitation(new Date("2026-11-24T11:00:00Z")).toISOString().slice(0, 10)).toBe("2026-11-24");
    // Après-midi du 23 à Paris (14 h) : déjà la nuit du 23 ; matin du 23 (10 h) : encore celle du 22
    expect(nuitExploitation(new Date("2026-11-23T13:00:00Z")).toISOString().slice(0, 10)).toBe("2026-11-23");
    expect(nuitExploitation(new Date("2026-11-23T09:00:00Z")).toISOString().slice(0, 10)).toBe("2026-11-22");
  });
  it("plafond en nombre d'utilisations, pour les deux effets", () => {
    const limitee = { ...carte, plafondJourUtilisations: 2 };
    expect(deciderCarte(limitee, { ...demande, dejaJour: { cents: 0, tirages: 0, utilisations: 1 } }).ok).toBe(true);
    expect(deciderCarte(limitee, { ...demande, dejaJour: { cents: 0, tirages: 0, utilisations: 2 } })).toEqual({ ok: false, raison: "PLAFOND" });
    expect(deciderCarte({ ...limitee, effet: "OFFERT" }, { ...demande, dejaJour: { cents: 0, tirages: 0, utilisations: 2 } })).toEqual({ ok: false, raison: "PLAFOND" });
  });
  it("refuse un montant au-dessus des tarifs", () => {
    const grille = { paliers: [{ de: 1, prixCents: 350 }, { de: 2, prixCents: 300 }], plusUnCents: 200 };
    expect(montantMaxCommande([grille], 2)).toBe(700);
    expect(montantMaxCommande([grille, { paliers: [{ de: 1, prixCents: 500 }], plusUnCents: 0 }], 2)).toBe(1000);
    expect(deciderCarte(carte, { ...demande, montantMax: 650 }).ok).toBe(true);
    expect(deciderCarte(carte, { ...demande, montantMax: 649 })).toEqual({ ok: false, raison: "MONTANT" });
  });
  it("applique le plafond du jour : en euros pour un débit, en tirages pour des tirages offerts", () => {
    expect(deciderCarte({ ...carte, plafondJourCents: 1000 }, { ...demande, dejaJour: { cents: 350, tirages: 1, utilisations: 1 } }).ok).toBe(true);
    expect(deciderCarte({ ...carte, plafondJourCents: 1000 }, { ...demande, dejaJour: { cents: 351, tirages: 1, utilisations: 1 } })).toEqual({ ok: false, raison: "PLAFOND" });
    const offerte = { ...carte, effet: "OFFERT" as const, plafondJourTirages: 4 };
    expect(deciderCarte(offerte, { ...demande, dejaJour: { cents: 0, tirages: 2, utilisations: 1 } }).ok).toBe(true);
    expect(deciderCarte(offerte, { ...demande, dejaJour: { cents: 0, tirages: 3, utilisations: 1 } })).toEqual({ ok: false, raison: "PLAFOND" });
  });
});

describe("réponse à la borne", () => {
  const base = { accepte: true, effet: "DEBITE" as const, montantDebiteCents: 650, raison: null, annuleeLe: null };
  it("carte débitée : montant débité, libellé s'il existe, jamais le solde ni l'UID", () => {
    expect(reponseUtilisation(base, "Carte VIP")).toEqual({ ok: true, effet: "debite", montant_debite_centimes: 650, libelle: "Carte VIP" });
  });
  it("tirages offerts : sans montant", () => {
    expect(reponseUtilisation({ ...base, effet: "OFFERT", montantDebiteCents: 0 }, null)).toEqual({ ok: true, effet: "offert" });
  });
  it("refus : raison et message", () => {
    expect(reponseUtilisation({ ...base, accepte: false, effet: null, raison: "SOLDE_INSUFFISANT" }, null)).toEqual({ ok: false, raison: "SOLDE_INSUFFISANT", message: "Solde insuffisant" });
  });
  it("une utilisation annulée n'est jamais rendue acceptée à un renvoi", () => {
    expect(reponseUtilisation({ ...base, annuleeLe: new Date() }, "Carte VIP")).toEqual({ ok: false, raison: "ANNULEE", message: "Utilisation annulée par la borne" });
  });
});

describe("renvois, annulations et limite d'essais", () => {
  const demandee = { uid: "04A1B2C3", montantCents: 650, nb: 2 };
  it("un renvoi doit porter la même carte et la même commande", () => {
    expect(() => verifierRenvoi(demandee, demandee)).not.toThrow();
    expect(() => verifierRenvoi(demandee, { ...demandee, uid: "04A1B2C4" })).toThrow(/autre carte/);
    expect(() => verifierRenvoi(demandee, { ...demandee, montantCents: 700 })).toThrow(/autre carte/);
    // Ligne posée par une annulation arrivée la première : rien à comparer, la réponse sera ANNULEE
    expect(() => verifierRenvoi({ uid: null, montantCents: 0, nb: 0 }, demandee)).not.toThrow();
  });
  it("une annulation n'est plus acceptée après 7 jours", () => {
    const le = new Date("2026-11-23T22:15:00Z");
    expect(annulationHorsDelai(le, new Date("2026-11-30T22:15:00Z"))).toBe(false);
    expect(annulationHorsDelai(le, new Date("2026-11-30T22:16:00Z"))).toBe(true);
  });
  it("429 au-delà de quelques refus par minute et par borne", () => {
    const t = 1_000_000;
    for (let i = 0; i < LIMITE_REFUS_MINUTE; i++) {
      expect(tropDeRefus(9001, t)).toBe(false);
      noterRefus(9001, t);
    }
    expect(tropDeRefus(9001, t + 1000)).toBe(true);
    expect(tropDeRefus(9002, t + 1000)).toBe(false);
    expect(tropDeRefus(9001, t + 61_000)).toBe(false);
  });
});

describe("vente payée par une carte du lieu", () => {
  it("le schéma des ventes accepte carte_utilisation_id", () => {
    const lot = JSON.parse(readFileSync(new URL("../schemas/examples/transactions.ok.json", import.meta.url), "utf8"));
    lot.transactions = [{ ...lot.transactions[0], moyen_paiement: "autre", carte_utilisation_id: "S513-20261123-K9CTDU-231500-C" }];
    expect(validerLotTransactions(lot)).toBe(true);
    lot.transactions[0].carte_utilisation_id = "";
    expect(validerLotTransactions(lot)).toBe(false);
  });
});

// Avenant « gestion des cartes » du 07/12/2026, § 0 points 1, 4 et 5
describe("enregistrement et crédit d'une carte", () => {
  const base = { uid: "04:a1:b2:c3", lieuId: 7, effet: "DEBITE" };
  it("origine obligatoire pour un solde de départ non nul", () => {
    expect(corpsCreation.safeParse({ ...base, soldeInitialCents: 2000 }).success).toBe(false);
    expect(corpsCreation.safeParse({ ...base, soldeInitialCents: 2000, origineSolde: "VENDU" }).success).toBe(true);
    expect(corpsCreation.safeParse({ ...base, soldeInitialCents: 0 }).success).toBe(true);
    expect(corpsCreation.safeParse({ ...base, effet: "OFFERT", soldeInitialCents: 2000 }).success).toBe(true);
    expect(corpsCreation.safeParse({ ...base, soldeInitialCents: 2000, origineSolde: "PAYE" }).success).toBe(false);
  });
  it("UID normalisé à l'enregistrement", () => expect(corpsCreation.parse(base).uid).toBe("04A1B2C3"));
  it("origine obligatoire pour un crédit, pas pour un retrait", () => {
    expect(corpsMouvement.safeParse({ montantCents: 1000 }).success).toBe(false);
    expect(corpsMouvement.safeParse({ montantCents: 1000, origine: "OFFERT" }).success).toBe(true);
    expect(corpsMouvement.safeParse({ montantCents: -500 }).success).toBe(true);
  });
  it("un doublon nomme le lieu qui a déjà la carte", () => {
    expect(messageUidExistant("Bowling du Lac")).toBe("Cette carte est déjà enregistrée au lieu « Bowling du Lac ».");
    expect(messageUidExistant(null)).toBe("Cette carte est déjà enregistrée.");
  });
});

// Avenant « gestion des cartes » du 07/12/2026, § 1 à 3 : numéro, jeton du QR, lots, stock
describe("numéro, jeton et lots", () => {
  it("numéro imprimé SZ- et 6 chiffres, relu sous plusieurs formes", () => {
    expect(formatNumero(4127)).toBe("SZ-004127");
    expect(formatNumero(1234567)).toBe("SZ-1234567");
    for (const v of ["SZ-004127", "sz004127", "SZ 4127", "4127"]) expect(lireNumero(v)).toBe(4127);
    for (const v of ["", "SZ-", "0", "AB-12", "12a"]) expect(lireNumero(v)).toBeNull();
  });
  it("jeton aléatoire de 24 caractères, sans lien avec l'UID", () => {
    const a = nouveauJeton();
    expect(a).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(jetonValide(a)).toBe(true);
    expect(nouveauJeton()).not.toBe(a);
    expect(jetonValide("trop-court")).toBe(false);
  });
  it("une carte en stock est refusée par toutes les bornes, même une borne en stock", () => {
    expect(deciderCarte({ ...carte, lieuId: null }, demande)).toEqual({ ok: false, raison: "INCONNUE" });
    expect(deciderCarte({ ...carte, lieuId: null }, { ...demande, lieuBorne: null })).toEqual({ ok: false, raison: "INCONNUE" });
  });
  it("CSV de l'imprimeur avec en-tête, séparateur « ; », numéro et jeton facultatifs", () => {
    const jeton = "k7Q2xW9pAbCdEfGhIjKlMn";
    const r = lireCsvCartes(`﻿Numéro carte;UID;Jeton QR\r\nSZ-000101;04:a1:b2:c3;${jeton}\r\n;04A1B2C4;\r\n\r\n`);
    expect(r.erreurs).toEqual([]);
    expect(r.lignes).toEqual([
      { ligne: 2, uid: "04A1B2C3", numero: 101, jeton },
      { ligne: 3, uid: "04A1B2C4", numero: null, jeton: null },
    ]);
  });
  it("CSV sans en-tête : UID, numéro, jeton dans cet ordre", () => {
    expect(lireCsvCartes("04A1B2C3,102\n04A1B2C5").lignes.map((l) => [l.uid, l.numero])).toEqual([["04A1B2C3", 102], ["04A1B2C5", null]]);
  });
  it("CSV : lignes mal formées et doublons du fichier signalés avec leur numéro de ligne", () => {
    const r = lireCsvCartes("uid;numero;jeton\nZZZ;1;\n04A1B2C3;2;court\n04A1B2C3;3;\n04A1B2C6;3;\n04A1B2C7;x;");
    expect(r.erreurs.map((e) => e.ligne)).toEqual([2, 3, 5, 6]);
    expect(r.lignes.map((l) => l.ligne)).toEqual([4]);
    expect(lireCsvCartes("uid\n04A1B2C3\n04a1b2c3").erreurs).toEqual([{ ligne: 3, message: "UID 04A1B2C3 en double dans le fichier" }]);
  });
  it("lot : origine obligatoire pour un solde de départ", () => {
    expect(corpsLot.safeParse({ nom: "Bowling 500", effet: "DEBITE", soldeInitialCents: 2000 }).success).toBe(false);
    expect(corpsLot.safeParse({ nom: "Bowling 500", effet: "DEBITE", soldeInitialCents: 2000, origineSolde: "VENDU" }).success).toBe(true);
    expect(corpsLot.safeParse({ nom: "Vierges", effet: "DEBITE" }).success).toBe(true);
  });
  it("associer : un lot, ou une plage de numéros de 5 000 cartes au plus", () => {
    expect(corpsAssocier.parse({ lieuId: 7, lotId: 3 })).toEqual({ lieuId: 7, lotId: 3, plage: null });
    expect(corpsAssocier.parse({ lieuId: 7, de: "SZ-004100", a: "4199" })).toEqual({ lieuId: 7, lotId: null, plage: { de: 4100, a: 4199 } });
    expect(corpsAssocier.parse({ lieuId: 7, de: "SZ-004100" }).plage).toEqual({ de: 4100, a: 4100 });
    expect(corpsAssocier.safeParse({ lieuId: 7, de: "4199", a: "4100" }).success).toBe(false);
    expect(corpsAssocier.safeParse({ lieuId: 7, de: "1", a: "5001" }).success).toBe(false);
    expect(corpsAssocier.safeParse({ lieuId: 7 }).success).toBe(false);
  });
  it("doublon d'une carte en stock", () => expect(messageUidExistant(null, true)).toBe("Cette carte est déjà enregistrée, en stock."));
});

describe("cartes vues par un compte client", () => {
  it("un compte client est limité à ses lieux ; un salarié voit toutes les cartes", () => {
    expect(lieuxClient({ compte: "REGIE", lieuIds: [7, 9] } as never)).toEqual([7, 9]);
    expect(lieuxClient({ compte: "REGIE", lieuIds: [] } as never)).toEqual([]);
    expect(lieuxClient({ compte: "KONITYS", lieuIds: [7] } as never)).toBeNull();
  });
  it("lecture et désactivation seulement : ni stock, ni lots, ni crédit, ni entrée de cartes", () => {
    for (const [m, c] of [["GET", "/"], ["GET", "/inconnues"], ["GET", "/stats"], ["GET", "/12"], ["POST", "/12/desactiver"]]) expect(routeClientPermise(m, c)).toBe(true);
    for (const [m, c] of [["GET", "/lots"], ["GET", "/lots/3/export"], ["POST", "/"], ["POST", "/associer"], ["POST", "/12/mouvement"], ["POST", "/12/stock"], ["PATCH", "/12"], ["POST", "/lots/3/import"]])
      expect(routeClientPermise(m, c)).toBe(false);
  });
});

describe("validité relative (point 9)", () => {
  const jour = (d: Date) => d.toISOString().slice(0, 10);
  it("compte à partir de la nuit d'exploitation du départ", () => {
    // 16 h à Paris le 09/12
    const debut = new Date("2026-12-09T15:00:00Z");
    expect(jour(finValiditeRelative(debut, 12, "MOIS"))).toBe("2027-12-09");
    expect(jour(finValiditeRelative(debut, 1, "NUITS"))).toBe("2026-12-09");
    expect(jour(finValiditeRelative(debut, 3, "NUITS"))).toBe("2026-12-11");
    // 10 h à Paris le 10 : encore la nuit du 9
    expect(jour(finValiditeRelative(new Date("2026-12-10T09:00:00Z"), 1, "NUITS"))).toBe("2026-12-09");
  });
  it("un 31 devient le dernier jour d'un mois plus court", () => {
    expect(jour(finValiditeRelative(new Date("2027-01-31T15:00:00Z"), 1, "MOIS"))).toBe("2027-02-28");
    expect(jour(finValiditeRelative(new Date("2027-03-31T15:00:00Z"), 11, "MOIS"))).toBe("2028-02-29");
  });
  it("la plus proche de la date fixe et de la fin relative fait foi", () => {
    const fixe = new Date("2027-12-31T00:00:00Z");
    const relative = new Date("2027-06-30T00:00:00Z");
    expect(finValidite({ expireLe: fixe, validiteFinLe: relative })).toEqual(relative);
    expect(finValidite({ expireLe: relative, validiteFinLe: fixe })).toEqual(relative);
    expect(finValidite({ expireLe: null, validiteFinLe: null })).toBeNull();
    const apres = { ...demande, maintenant: new Date("2027-07-01T15:00:00Z") };
    expect(deciderCarte({ ...carte, expireLe: fixe, validiteFinLe: relative }, apres)).toEqual({ ok: false, raison: "EXPIREE" });
    expect(deciderCarte({ ...carte, expireLe: fixe }, apres).ok).toBe(true);
  });
  it("durée : 120 mois ou 3 650 nuits au plus", () => {
    expect(validiteRelative.safeParse({ duree: 12, unite: "MOIS" }).success).toBe(true);
    expect(validiteRelative.safeParse({ duree: 121, unite: "MOIS" }).success).toBe(false);
    expect(validiteRelative.safeParse({ duree: 365, unite: "NUITS" }).success).toBe(true);
    expect(validiteRelative.safeParse({ duree: 0, unite: "NUITS" }).success).toBe(false);
  });
});

describe("cartes à activer (mode B)", () => {
  it("refusée à la borne tant qu'elle n'est pas activée", () => {
    expect(deciderCarte({ ...carte, activationRequise: true }, demande)).toEqual({ ok: false, raison: "INCONNUE" });
    expect(deciderCarte({ ...carte, activationRequise: true, activeeLe: new Date("2026-11-23T20:00:00Z") }, demande).ok).toBe(true);
  });
  it("retrouvée par le lien du QR code, le jeton ou le numéro", () => {
    const jeton = "Ab3_dEf-GhIjKlMnOpQrStUv";
    expect(lireReferenceCarte(`https://cartes.example/c/${jeton}?x=1`)).toEqual({ jeton });
    expect(lireReferenceCarte(jeton)).toEqual({ jeton });
    expect(lireReferenceCarte("SZ-004127")).toEqual({ numero: 4127 });
    expect(lireReferenceCarte(" 4127 ")).toEqual({ numero: 4127 });
    expect(lireReferenceCarte("https://cartes.example/c/court")).toBeNull();
    expect(lireReferenceCarte("bonjour")).toBeNull();
  });
  it("le compte client peut retrouver et activer les cartes de ses lieux, rien d'autre", () => {
    expect(routeClientPermise("GET", "/trouver")).toBe(true);
    expect(routeClientPermise("POST", "/12/activer")).toBe(true);
    expect(routeClientPermise("POST", "/activer")).toBe(false);
    expect(routeClientPermise("POST", "/12/mouvement")).toBe(false);
  });
  it("lot : pas d'activation par défaut", () => {
    expect(corpsLot.parse({ nom: "Comptoir", effet: "DEBITE" }).activationRequise).toBe(false);
    expect(corpsLot.parse({ nom: "Comptoir", effet: "DEBITE", soldeInitialCents: 1000, origineSolde: "VENDU", activationRequise: true }).activationRequise).toBe(true);
  });
});

describe("zone de validité et crédit offert (§ 4 bis)", () => {
  it("zone LIEU : seulement les bornes du lieu d'origine", () => {
    expect(dansLaZone({ lieuId: 7, zone: "LIEU", entrepriseLieu: 3 }, 7, 3)).toBe(true);
    expect(dansLaZone({ lieuId: 7, zone: "LIEU", entrepriseLieu: 3 }, 8, 3)).toBe(false);
  });
  it("zone GROUPE : les lieux de la même entreprise ; sans entreprise, comme LIEU", () => {
    expect(dansLaZone({ lieuId: 7, zone: "GROUPE", entrepriseLieu: 3 }, 8, 3)).toBe(true);
    expect(dansLaZone({ lieuId: 7, zone: "GROUPE", entrepriseLieu: 3 }, 8, 4)).toBe(false);
    expect(dansLaZone({ lieuId: 7, zone: "GROUPE", entrepriseLieu: null }, 8, null)).toBe(false);
    expect(dansLaZone({ lieuId: 7, zone: "GROUPE", entrepriseLieu: null }, 7, null)).toBe(true);
  });
  it("zone RESEAU : toute borne installée dans un lieu, jamais une borne en stock", () => {
    expect(dansLaZone({ lieuId: 7, zone: "RESEAU" }, 42)).toBe(true);
    expect(dansLaZone({ lieuId: 7, zone: "RESEAU" }, null)).toBe(false);
    expect(dansLaZone({ lieuId: null, zone: "RESEAU" }, 42)).toBe(false);
  });
  it("la borne refuse hors zone avec la raison LIEU", () => {
    expect(deciderCarte({ ...carte, zone: "GROUPE", entrepriseLieu: 3 }, { ...demande, lieuBorne: 8, entrepriseBorne: 3 }).ok).toBe(true);
    expect(deciderCarte({ ...carte, zone: "GROUPE", entrepriseLieu: 3 }, { ...demande, lieuBorne: 8, entrepriseBorne: 5 })).toEqual({ ok: false, raison: "LIEU" });
    expect(deciderCarte({ ...carte, zone: "RESEAU" }, { ...demande, lieuBorne: 99 }).ok).toBe(true);
  });
  it("le crédit payé est consommé d'abord", () => {
    expect(partOffert(2000, 500, 650)).toBe(0);
    expect(partOffert(2000, 500, 1600)).toBe(100);
    expect(partOffert(500, 500, 350)).toBe(350);
    expect(partOffert(2000, 0, 2000)).toBe(0);
    // Part offerte incohérente (plus grande que le solde) : ramenée au solde
    expect(partOffert(300, 900, 300)).toBe(300);
  });
  it("la décision dit la part offerte du débit", () => {
    expect(deciderCarte({ ...carte, soldeCents: 1000, soldeOffertCents: 600 }, demande)).toEqual({ ok: true, effet: "DEBITE", debitCents: 650, offertCents: 250 });
  });
  it("la zone vaut LIEU par défaut", () => {
    expect(zoneCarte.parse(undefined)).toBe("LIEU");
    expect(corpsLot.parse({ nom: "Réseau", effet: "DEBITE", zone: "RESEAU" }).zone).toBe("RESEAU");
    expect(() => zoneCarte.parse("MONDE")).toThrow();
  });
});

describe("évolution par semaine", () => {
  it("rend les n derniers lundis, le plus ancien d'abord", () => {
    // Mercredi 09/12/2026
    expect(lundis(new Date("2026-12-09T00:00:00Z"), 4)).toEqual(["2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07"]);
    // Un dimanche reste dans la semaine commencée le lundi d'avant ; un lundi commence la sienne
    expect(lundis(new Date("2026-12-13T00:00:00Z"), 1)).toEqual(["2026-12-07"]);
    expect(lundis(new Date("2026-12-14T00:00:00Z"), 1)).toEqual(["2026-12-14"]);
  });
  it("un compte client peut lire l'évolution de ses lieux", () => expect(routeClientPermise("GET", "/stats/semaines")).toBe(true));
});

describe("remplacement d'une carte (perdue, volée, abîmée)", () => {
  it("demande le motif et une seule nouvelle carte : numéro en stock ou UID lu par une borne", () => {
    expect(corpsRemplacement.safeParse({ motif: "PERDUE", numero: "SZ-004188" }).success).toBe(true);
    expect(corpsRemplacement.safeParse({ motif: "VOLEE", uid: "04:a1:b2:c3" }).success).toBe(true);
    expect(corpsRemplacement.safeParse({ motif: "PERDUE" }).success).toBe(false);
    expect(corpsRemplacement.safeParse({ motif: "PERDUE", numero: "SZ-004188", uid: "04A1B2C3" }).success).toBe(false);
    expect(corpsRemplacement.safeParse({ motif: "OUBLIEE", numero: "SZ-004188" }).success).toBe(false);
    expect(corpsRemplacement.safeParse({ motif: "ABIMEE", uid: "pas un uid" }).success).toBe(false);
  });
  it("le crédit reporté n'est pas offert et ne se saisit pas à la main", () => {
    expect(partOffert(1500, 500, 1500)).toBe(500);
    expect(corpsMouvement.safeParse({ montantCents: 1000, origine: "REPORT" }).success).toBe(false);
  });
  it("un compte client ne remplace pas une carte (réservé à Selfizee)", () => expect(routeClientPermise("POST", "/12/remplacer")).toBe(false));
});

describe("mode F : forfait de tirages", () => {
  const forfait = { ...carte, effet: "OFFERT" as const, soldeCents: 0 };
  it("décompte les tirages tant que le forfait couvre la commande, sinon SOLDE_INSUFFISANT", () => {
    expect(deciderCarte({ ...forfait, tiragesRestants: 5 }, { ...demande, nb: 2 })).toEqual({ ok: true, effet: "OFFERT", debitCents: 0, offertCents: 0, tiragesForfait: 2 });
    expect(deciderCarte({ ...forfait, tiragesRestants: 2 }, { ...demande, nb: 2 }).ok).toBe(true);
    expect(deciderCarte({ ...forfait, tiragesRestants: 1 }, { ...demande, nb: 2 })).toEqual({ ok: false, raison: "SOLDE_INSUFFISANT" });
    expect(deciderCarte({ ...forfait, tiragesRestants: 0 }, { ...demande, nb: 1 })).toEqual({ ok: false, raison: "SOLDE_INSUFFISANT" });
  });
  it("sans forfait (personnel, mode E), rien n'est décompté", () => {
    const d = deciderCarte({ ...forfait, tiragesRestants: null }, demande);
    expect(d).toEqual({ ok: true, effet: "OFFERT", debitCents: 0, offertCents: 0 });
    expect(d.ok && d.tiragesForfait).toBeFalsy();
  });
  it("le plafond par nuit s'applique aussi à un forfait", () => {
    expect(deciderCarte({ ...forfait, tiragesRestants: 10, plafondJourTirages: 3 }, { ...demande, nb: 2, dejaJour: { cents: 0, tirages: 2, utilisations: 1 } })).toEqual({ ok: false, raison: "PLAFOND" });
  });
  it("un forfait demande son origine, et son prix quand il est vendu", () => {
    const base = { uid: "04A1B2C3", lieuId: 7, effet: "OFFERT", tiragesForfait: 5 };
    expect(corpsCreation.safeParse(base).success).toBe(false);
    expect(corpsCreation.safeParse({ ...base, origineSolde: "VENDU" }).success).toBe(false);
    expect(corpsCreation.safeParse({ ...base, origineSolde: "VENDU", prixForfaitCents: 1500 }).success).toBe(true);
    expect(corpsCreation.safeParse({ ...base, origineSolde: "OFFERT" }).success).toBe(true);
    expect(corpsLot.safeParse({ nom: "Anniversaires", effet: "OFFERT", tiragesForfait: 5, origineSolde: "VENDU" }).success).toBe(false);
    expect(corpsLot.safeParse({ nom: "Anniversaires", effet: "OFFERT", tiragesForfait: 5, origineSolde: "VENDU", prixForfaitCents: 1500 }).success).toBe(true);
  });
  it("ajouter des tirages demande l'origine ; en retirer, non", () => {
    expect(corpsTirages.safeParse({ tirages: 5 }).success).toBe(false);
    expect(corpsTirages.safeParse({ tirages: 5, origine: "VENDU" }).success).toBe(false);
    expect(corpsTirages.safeParse({ tirages: 5, origine: "VENDU", prixCents: 1500 }).success).toBe(true);
    expect(corpsTirages.safeParse({ tirages: -2 }).success).toBe(true);
    expect(corpsTirages.safeParse({ tirages: 0, origine: "OFFERT" }).success).toBe(false);
  });
});
