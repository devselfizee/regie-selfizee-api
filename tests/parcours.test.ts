import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { creerApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { genererCle } from "../src/lib/cleBorne.js";
import { initialiserReferentiel } from "../src/referentiel/initial.js";
import { viderBase } from "./aide.js";

// Parcours invité : ingestion, doublons, conflits, rattachement au lieu, entonnoir (avenant du 26/10/2026)
const app = creerApp();
const api = request(app);
afterAll(() => prisma.$disconnect());

let cle: string;
let lieuId: number;

beforeEach(async () => {
  await viderBase();
  await initialiserReferentiel();
  const bar = await prisma.refValeur.findFirstOrThrow({ where: { categorie: "TYPE_LIEU", code: "BAR" } });
  const gamme = await prisma.gamme.findUniqueOrThrow({ where: { code: "SPHERIK" } });
  const k = genererCle();
  cle = k.cle;
  const borne = await prisma.borne.create({ data: { identifiant: "S513", gammeId: gamme.id, apiKeyHash: k.hash, apiKeyPrefix: k.prefixe } });
  lieuId = (await prisma.lieu.create({ data: { raisonSociale: "R", enseigne: "La Ruche", typeLieuId: bar.id } })).id;
  await prisma.affectationBorne.create({ data: { borneId: borne.id, lieuId, debut: new Date("2026-10-01T00:00:00Z") } });
});

const seance = (id: string, etapes: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  parcours_id: `S513-20261022-${id}`, evenement: "FJT5", kit: "nightlife",
  debut: "2026-10-22T23:10:00+02:00", fin: "2026-10-22T23:11:00+02:00", duree_s: 60,
  issue: "validee", etapes, photos: 1, tirages: 0, ...extra,
});
const h = (mm: string) => `2026-10-22T23:${mm}:00+02:00`;
const envoyer = (parcours: unknown[]) =>
  api.post("/ingest/v1/parcours").set("Authorization", `Bearer ${cle}`).send({
    schema_version: "1.0", borne_id: "S513", envoye_le: "2026-10-22T23:12:00+02:00", logiciel_version: "1", parcours,
  });

describe("parcours invité", () => {
  it("enregistre, rattache au lieu, reconnaît les doublons et refuse un contenu différent", async () => {
    const a = seance("AAAAAA", { cadre: h("10"), photo: h("10"), offre: h("10"), paiement: h("11") }, { paiement: { demandes: 1, statut: "accepte", montant_ttc_centimes: 350 }, tirages: 1 });
    const r1 = (await envoyer([a]).expect(200)).body;
    expect(r1).toMatchObject({ recus: 1, crees: 1, doublons: 0, rejetees: 0, non_affectees: 0 });
    expect((await prisma.parcours.findFirstOrThrow()).lieuId).toBe(lieuId);

    const r2 = (await envoyer([a, { ...a, duree_s: 61 }]).expect(200)).body;
    expect(r2.doublons).toBe(1);
    expect(r2.erreurs.map((e: { code: string }) => e.code)).toEqual(["DOUBLON_DANS_LE_LOT"]);

    const r3 = (await envoyer([{ ...a, duree_s: 61 }]).expect(200)).body;
    expect(r3.erreurs[0]).toMatchObject({ parcours_id: a.parcours_id, code: "CONFLIT_DOUBLON" });
  });

  it("1.1 : enregistre rendu, fermeture de l'offre et passages ; un parcours reconstitué complète l'original 1.0", async () => {
    const paiement = { demandes: 1, statut: "accepte", montant_ttc_centimes: 350 };
    const a = seance("AAAAAA", { cadre: h("10"), offre: h("10"), paiement: h("11") }, { paiement, tirages: 1 });
    const b = seance("BBBBBB", { cadre: h("10"), offre: h("10") }, { rendu: "couleur", offre_fermeture: "non_merci" });
    expect((await envoyer([a, b]).expect(200)).body).toMatchObject({ crees: 2, rejetees: 0 });
    expect(await prisma.parcours.findFirstOrThrow({ where: { parcoursId: b.parcours_id } })).toMatchObject({ rendu: "couleur", offreFermeture: "non_merci", reconstitue: false });

    const passages = [{ demande: h("11"), reponse: h("11"), statut: "accepte", enregistrement: { statut: "fait" } }];
    const aReconstitue = { ...a, rendu: "noir_blanc", offre_fermeture: "paiement", reconstitue: true, paiement: { ...paiement, passages } };
    const r = (await envoyer([aReconstitue]).expect(200)).body;
    expect(r).toMatchObject({ crees: 0, enrichis: 1, doublons: 0, rejetees: 0 });
    expect(await prisma.parcours.findFirstOrThrow({ where: { parcoursId: a.parcours_id } })).toMatchObject({ rendu: "noir_blanc", offreFermeture: "paiement", paiementPassages: passages, reconstitue: true, dureeS: 60 });

    // Second renvoi : doublon ordinaire ; un champ 1.0 changé ou un original déjà en 1.1 : conflit
    expect((await envoyer([aReconstitue]).expect(200)).body).toMatchObject({ enrichis: 0, doublons: 1 });
    expect((await envoyer([{ ...aReconstitue, rendu: "couleur" }]).expect(200)).body.erreurs[0].code).toBe("CONFLIT_DOUBLON");
    expect((await envoyer([{ ...b, rendu: "surprise", reconstitue: true }]).expect(200)).body.erreurs[0].code).toBe("CONFLIT_DOUBLON");
    const c = seance("CCCCCC", { cadre: h("10") }, { issue: "delai" });
    await envoyer([c]).expect(200);
    expect((await envoyer([{ ...c, duree_s: 61, reconstitue: true }]).expect(200)).body.erreurs[0].code).toBe("CONFLIT_DOUBLON");
  });

  // Logiciel 2.0 de la borne : photo_uuid en empreinte de 64 hexadécimaux (événements booth, 07/12/2026)
  it("photo_uuid : empreinte de 64 hexadécimaux acceptée (parcours et ventes), en minuscules ; UUID ramené à sa forme canonique", async () => {
    const empreinte = "B8F649FA".repeat(8);
    const sansTirets = "0F8C1C2E5B7A4C1E9D2A3F4B5C6D7E8F";
    const canonique = "0f8c1c2e-5b7a-4c1e-9d2a-3f4b5c6d7e8f";
    const a = seance("AAAAAA", { cadre: h("10") }, { photo_uuid: empreinte });
    const b = seance("BBBBBB", { cadre: h("10") }, { photo_uuid: sansTirets });
    expect((await envoyer([a, b]).expect(200)).body).toMatchObject({ crees: 2, rejetees: 0 });
    const parcours = await prisma.parcours.findMany({ orderBy: { parcoursId: "asc" }, select: { photoUuid: true } });
    expect(parcours.map((p) => p.photoUuid)).toEqual([empreinte.toLowerCase(), canonique]);

    const vente = (seance: string, pikcloud_uuid: string) => ({
      transaction_id: `S513-20261022-${seance}-1`, horodatage: h("11"), montant_ttc_centimes: 350, devise: "EUR", statut: "accepte",
      module: { type: "HEXAPAY" }, moyen_paiement: "cb", reference_monetique: "554821", produit: { code: "TIRAGE", nb_tirages: 1 }, pikcloud_uuid,
    });
    const r = await api.post("/ingest/v1/transactions").set("Authorization", `Bearer ${cle}`)
      .send({ schema_version: "1.1", borne_id: "S513", envoye_le: h("12"), logiciel_version: "2.0.3495", transactions: [vente("AAAAAA", empreinte), vente("BBBBBB", sansTirets)] })
      .expect(200);
    expect(r.body).toMatchObject({ creees: 2, rejetees: 0 });
    const ventes = await prisma.transaction.findMany({ orderBy: { transactionIdModule: "asc" }, select: { pikcloudUuid: true } });
    expect(ventes.map((v) => v.pikcloudUuid)).toEqual([empreinte.toLowerCase(), canonique]);
  });

  it("entonnoir : une étape non atteinte ne compte pas", async () => {
    await envoyer([
      seance("AAAAAA", { cadre: h("10"), photo: h("10"), offre: h("10"), paiement: h("11") }, { paiement: { demandes: 1, statut: "accepte", montant_ttc_centimes: 350 } }),
      seance("BBBBBB", { cadre: h("10"), photo: h("10"), offre: h("10") }),
      seance("T231000", { cadre: h("10") }, { issue: "delai", photos: 0 }),
    ]).expect(200);
    const e = (await api.get(`/api/stats/lieux/${lieuId}/parcours?du=2026-10-22&au=2026-10-22`).expect(200)).body;
    expect(e.commencees).toBe(3);
    expect(e.etapes).toMatchObject({ cadre: 3, photo: 2, offre: 2, paiement: 1, impression: 0 });
    expect(e.payees).toBe(1);
  });
});
