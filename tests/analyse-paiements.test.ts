import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { creerApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { genererCle } from "../src/lib/cleBorne.js";
import { initialiserReferentiel } from "../src/referentiel/initial.js";
import { viderBase } from "./aide.js";

// Analyses → Paiements : filtre par type de module de paiement (Hexapay ou module en direct), demande du 11/12/2026
const app = creerApp();
const api = request(app);
afterAll(() => prisma.$disconnect());

const cles = new Map<string, string>();

beforeEach(async () => {
  await viderBase();
  await initialiserReferentiel();
  const bar = await prisma.refValeur.findFirstOrThrow({ where: { categorie: "TYPE_LIEU", code: "BAR" } });
  const gamme = await prisma.gamme.findUniqueOrThrow({ where: { code: "SPHERIK" } });
  const lieuId = (await prisma.lieu.create({ data: { raisonSociale: "R", enseigne: "La Ruche", typeLieuId: bar.id } })).id;
  for (const identifiant of ["S513", "C260"]) {
    const k = genererCle();
    cles.set(identifiant, k.cle);
    const borne = await prisma.borne.create({ data: { identifiant, gammeId: gamme.id, apiKeyHash: k.hash, apiKeyPrefix: k.prefixe } });
    await prisma.affectationBorne.create({ data: { borneId: borne.id, lieuId, debut: new Date("2026-10-01T00:00:00Z") } });
  }
});

const h = (mm: string) => `2026-10-22T23:${mm}:00+02:00`;
const envoyer = (borne: string, chemin: string, corps: object) =>
  api.post(chemin).set("Authorization", `Bearer ${cles.get(borne)}`).send({ borne_id: borne, envoye_le: h("50"), logiciel_version: "2.0.3495", ...corps }).expect(200);

/** Séance qui demande un paiement (parcours), avec ou sans passage au terminal (vente) sur ce type de module */
async function seance(borne: string, code: string, mm: string, module: string | null) {
  const id = `${borne}-20261022-${code}`;
  const paiement = { demandes: 1, statut: module ? "accepte" : "inconnu", montant_ttc_centimes: 500 };
  const parcours = {
    parcours_id: id, evenement: "FJT5", kit: "nightlife", debut: h(mm), fin: h(String(+mm + 1).padStart(2, "0")), duree_s: 60, issue: "validee",
    etapes: { cadre: h(mm), photo: h(mm), offre: h(mm), paiement: h(mm), paiement_demande: h(mm) }, photos: 1, tirages: module ? 1 : 0, paiement,
  };
  const r = await envoyer(borne, "/ingest/v1/parcours", { schema_version: "1.1", parcours: [parcours] });
  expect(r.body).toMatchObject({ crees: 1, rejetees: 0 });
  if (!module) return;
  const vente = {
    transaction_id: `${id}-1`, horodatage: h(mm), montant_ttc_centimes: 500, devise: "EUR", statut: "accepte", module: { type: module },
    moyen_paiement: "cb", reference_monetique: "554821", produit: { code: "TIRAGE", nb_tirages: 1 },
  };
  expect((await envoyer(borne, "/ingest/v1/transactions", { schema_version: "1.1", transactions: [vente] })).body).toMatchObject({ creees: 1, rejetees: 0 });
}

const analyse = (filtres = "") => api.get(`/api/stats/paiements-analyse?du=2026-10-22&au=2026-10-22${filtres}`);

describe("analyse des paiements : type de module", () => {
  it("filtre par type de module ; une demande sans passage prend le module de sa borne ; liste des modules pour le filtre", async () => {
    await seance("S513", "AAAAAA", "10", "HEXAPAY");
    await seance("S513", "BBBBBB", "20", "HEXAPAY");
    await seance("C260", "CCCCCC", "10", "INGENICO_SELF_2000");
    // Demande sans passage reçu : module de la vente la plus proche de la borne C260
    await seance("C260", "DDDDDD", "30", null);

    const tout = (await analyse().expect(200)).body;
    expect(tout).toMatchObject({ demandes: 4, aboutis: 3 });
    expect(tout.modules).toEqual([
      { code: "INGENICO_SELF_2000", libelle: "Ingenico Self 2000" },
      { code: "HEXAPAY", libelle: "Terminal Hexapay" },
    ]);

    const hexapay = (await analyse("&typeModule=HEXAPAY").expect(200)).body;
    expect(hexapay).toMatchObject({ demandes: 2, aboutis: 2 });
    expect(hexapay.parBorne.map((b: { identifiant: string }) => b.identifiant)).toEqual(["S513"]);
    // Les listes des filtres restent complètes
    expect(hexapay.modules).toHaveLength(2);
    expect(hexapay.bornes.map((b: { identifiant: string }) => b.identifiant)).toEqual(["C260", "S513"]);

    const direct = (await analyse("&typeModule=INGENICO_SELF_2000").expect(200)).body;
    expect(direct).toMatchObject({ demandes: 2, aboutis: 1 });
    expect(direct.arbre.sansVente.nb).toBe(1);

    // Avec la borne : les deux filtres se cumulent
    const s513 = (await prisma.borne.findUniqueOrThrow({ where: { identifiant: "S513" } })).id;
    expect((await analyse(`&borneId=${s513}&typeModule=INGENICO_SELF_2000`).expect(200)).body.demandes).toBe(0);
  });

  it("refuse un type de module mal formé ; un type absent de la période ne donne rien", async () => {
    await seance("S513", "AAAAAA", "10", "HEXAPAY");
    await analyse("&typeModule=hexa%20pay").expect(400);
    expect((await analyse("&typeModule=STRIPE_QR").expect(200)).body.demandes).toBe(0);
  });
});
