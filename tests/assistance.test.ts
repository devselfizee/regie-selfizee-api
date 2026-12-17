import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { creerApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { genererCle } from "../src/lib/cleBorne.js";
import { initialiserReferentiel } from "../src/referentiel/initial.js";
import { viderBase } from "./aide.js";

// Assistance aux invités, étape 1 : la fiche d'une séance, de ce que la borne envoie jusqu'à la route
const app = creerApp();
const api = request(app);
afterAll(() => prisma.$disconnect());

let cle: string;
let borneId: number;
let lieuId: number;

beforeEach(async () => {
  await prisma.evenementAppareil.deleteMany();
  await prisma.etatAppareil.deleteMany();
  await viderBase();
  await initialiserReferentiel();
  const bar = await prisma.refValeur.findFirstOrThrow({ where: { categorie: "TYPE_LIEU", code: "BAR" } });
  const gamme = await prisma.gamme.findUniqueOrThrow({ where: { code: "SPHERIK" } });
  const [alice] = await Promise.all([
    prisma.user.create({ data: { email: "alice@test.fr", nom: "Martin", prenom: "Alice", role: "COMMERCIAL" } }),
    prisma.user.create({ data: { email: "bob@test.fr", nom: "Durand", prenom: "Bob", role: "COMMERCIAL" } }),
  ]);
  const k = genererCle();
  cle = k.cle;
  borneId = (await prisma.borne.create({ data: { identifiant: "S513", gammeId: gamme.id, statut: "INSTALLEE", apiKeyHash: k.hash, apiKeyPrefix: k.prefixe } })).id;
  lieuId = (await prisma.lieu.create({ data: { raisonSociale: "C", enseigne: "Le Club", typeLieuId: bar.id, commercialId: alice.id } })).id;
  await prisma.affectationBorne.create({ data: { borneId, lieuId, debut: new Date("2026-10-01T00:00:00Z") } });
});

const borne = (chemin: string, corps: Record<string, unknown>) =>
  api.post(`/ingest/v1/${chemin}`).set("Authorization", `Bearer ${cle}`).send({ schema_version: "1.1", borne_id: "S513", ...corps }).expect(200);

const vente = (id: string, horodatage: string, statut: string, extra: Record<string, unknown> = {}) => ({
  transaction_id: id, horodatage, montant_ttc_centimes: 800, devise: "EUR", statut,
  module: { type: "HEXAPAY" }, moyen_paiement: "sans_contact", produit: { code: "TIRAGE", nb_tirages: 1 }, ...extra,
});
const ventes = (transactions: unknown[]) => borne("transactions", { envoye_le: "2026-12-13T00:10:00+01:00", logiciel_version: "2026.12.1", transactions });
const parcours = (id: string, debut: string, fin: string, extra: Record<string, unknown>) =>
  borne("parcours", {
    envoye_le: "2026-12-13T00:10:00+01:00", logiciel_version: "2026.12.1",
    parcours: [{ parcours_id: id, evenement: "FJT5", kit: "nightlife", debut, fin, duree_s: 240, issue: "validee", photos: 1, tirages: 1, ...extra }],
  });
const signes = (heartbeats: unknown[]) => borne("heartbeats", { heartbeats });

const h = (hhmm: string, jour = "12") => `2026-12-${jour}T${hhmm}:00+01:00`;
const BOURRAGE = { code: "PRN_PAPIER_ERREUR", message: "Bourrage papier", composant: "imprimante" };

/** Samedi 12/12 : carte acceptée à 23:42, impression lancée, bourrage, enregistrement abandonné */
async function soireeDuBourrage() {
  const r = await ventes([vente("S513-20261212-K7PX2M-1", h("23:43"), "offert", { carte_fin: "1234" })]);
  expect(r.body).toMatchObject({ creees: 1, rejetees: 0 });
  const p = await parcours("S513-20261212-K7PX2M", h("23:41"), h("23:45"), {
    etapes: { photo: h("23:41"), offre: h("23:42"), paiement: h("23:42"), paiement_demande: h("23:42"), impression: h("23:43") },
    paiement: { demandes: 1, statut: "offert", montant_ttc_centimes: 800, passages: [{ demande: h("23:42"), reponse: h("23:42"), statut: "accepte", enregistrement: { statut: "abandonne" } }] },
  });
  expect(p.body).toMatchObject({ crees: 1, rejetees: 0 });
  await signes([
    { horodatage: h("23:20"), logiciel_version: "2026.12.1", papier_restant: 300, imprimante_ok: true, module_paiement_ok: true, erreurs: [] }, // hors fenêtre
    { horodatage: h("23:40"), logiciel_version: "2026.12.1", papier_restant: 290, imprimante_ok: true, module_paiement_ok: true, erreurs: [] },
    { horodatage: h("23:45"), logiciel_version: "2026.12.1", papier_restant: 290, imprimante_ok: false, module_paiement_ok: true, erreurs: [BOURRAGE] },
    { horodatage: h("23:59"), logiciel_version: "2026.12.1", papier_restant: 289, imprimante_ok: true, module_paiement_ok: true, erreurs: [] }, // réparée, hors fenêtre
  ]);
  await prisma.evenementAppareil.createMany({
    data: [
      { type: "BORNE", identifiant: "S513", borneId, contenu: { type: "panne_imprimante", le: "2026-12-12T22:43:20Z", message: "Bourrage papier" }, recuLe: new Date(h("23:43")) },
      { type: "AGENT", identifiant: "S513", borneId, contenu: { type: "windows_redemarre", le: "2026-12-12T17:00:00Z" }, recuLe: new Date(h("18:00")) },
    ],
  });
}

describe("GET /api/assistance/seance", () => {
  it("le bourrage du 12/12 : non débité, impression lancée, imprimante en erreur à ce moment-là", async () => {
    await soireeDuBourrage();
    const r = await api.get("/api/assistance/seance?id=S513-20261212-K7PX2M").expect(200);
    expect(r.body.seance).toMatchObject({ identifiant: "S513-20261212-K7PX2M", borne: "S513", code: "K7PX2M", issue: "validee", lieu: { id: lieuId, enseigne: "Le Club" } });
    expect(r.body.paiement).toMatchObject({ verdict: "non_debite", raison: "accepte_non_enregistre", montantDebiteCents: 0, moyen: "SANS_CONTACT", carteAccepteeSansDebit: true });
    expect(r.body.paiement.paiements).toEqual([expect.objectContaining({ identifiant: "S513-20261212-K7PX2M-1", statut: "OFFERTE", montantCents: 800 })]);
    expect(r.body.impression).toMatchObject({ lancee: true, sortie: "inconnu", tirages: 1 });
    expect(r.body.borne.auMoment).toMatchObject({ connu: true, imprimanteEnErreur: true, terminalEnErreur: false, papierRestant: 290 });
    expect(r.body.borne.auMoment.erreurs).toEqual([{ ...BOURRAGE, le: new Date(h("23:45")).toISOString() }]);
    expect(r.body.borne.auMoment.evenements).toEqual([{ appareil: "borne", type: "panne_imprimante", le: new Date(h("23:43")).toISOString(), message: "Bourrage papier" }]);
    // Maintenant : le dernier signe de vie (imprimante réparée), borne muette depuis
    expect(r.body.borne.maintenant).toMatchObject({ enLigne: false, imprimanteOk: true, erreurs: [], papierRestant: 289, direct: null });
    expect(r.body.suite.code).toBe("rien");
    expect(r.body.resume).toBe(
      "Vous n'avez pas été débité : votre carte a été acceptée, mais le paiement n'a pas été enregistré. L'imprimante était en erreur à ce moment-là : erreur papier (bourrage)."
    );
    // Les 4 chiffres de la carte ne sortent jamais
    expect(JSON.stringify(r.body)).not.toContain("1234");
    // Par l'identifiant de la vente : la même fiche
    expect((await api.get("/api/assistance/seance?id=S513-20261212-K7PX2M-1").expect(200)).body).toEqual(r.body);
  });

  it("payé avec l'imprimante en erreur : débité, un geste à prévoir ; puis remboursé", async () => {
    await ventes([vente("S513-20261212-AAAAAA-1", h("21:02"), "accepte", { encaissement: "confirme" })]);
    await signes([{ horodatage: h("21:05"), logiciel_version: "1", imprimante_ok: false, erreurs: [{ code: "PRN_PAPIER_FIN", composant: "imprimante" }] }]);
    const r = (await api.get("/api/assistance/seance?id=S513-20261212-AAAAAA").expect(200)).body;
    expect(r.paiement).toMatchObject({ verdict: "debite", montantDebiteCents: 800 });
    expect(r.suite.code).toBe("geste_a_prevoir");
    expect(r.resume).toBe("Vous avez été débité de 8,00 €. L'imprimante était en erreur à ce moment-là : plus de papier.");

    const v = await prisma.transaction.findFirstOrThrow({ where: { transactionIdModule: "S513-20261212-AAAAAA-1" } });
    await api.post(`/api/ventes/${v.id}/remboursement`).send({ motif: "Tirage non sorti" }).expect(201);
    const apres = (await api.get("/api/assistance/seance?id=S513-20261212-AAAAAA").expect(200)).body;
    expect(apres.paiement).toMatchObject({ verdict: "rembourse", montantDebiteCents: 0, montantRembourseCents: 800 });
    expect(apres.paiement.paiements).toHaveLength(2);
    // Le remboursement, saisi des jours plus tard, n'élargit pas la fenêtre de la séance
    expect(apres.borne.auMoment.imprimanteEnErreur).toBe(true);
  });

  it("séance à cheval sur minuit : parcours daté du 12, vente du 13, une seule séance", async () => {
    await parcours("S513-20261212-ZZZZZZ", h("23:58"), h("00:03", "13"), {
      etapes: { photo: h("23:58"), paiement_demande: h("00:01", "13"), impression: h("00:02", "13") },
      paiement: { demandes: 1, statut: "accepte", montant_ttc_centimes: 800, passages: [{ statut: "accepte", enregistrement: { statut: "fait" } }] },
    });
    // Avant l'arrivée de la vente : le parcours dit « enregistré », on ne conclut pas
    expect((await api.get("/api/assistance/seance?id=S513-20261212-ZZZZZZ").expect(200)).body.paiement).toMatchObject({ verdict: "incertain", raison: "vente_manquante" });

    await ventes([vente("S513-20261213-ZZZZZZ-1", h("00:02", "13"), "accepte", { encaissement: "confirme" })]);
    const parLeParcours = (await api.get("/api/assistance/seance?id=S513-20261212-ZZZZZZ").expect(200)).body;
    const parLaVente = (await api.get("/api/assistance/seance?id=S513-20261213-ZZZZZZ-1").expect(200)).body;
    expect(parLeParcours.paiement).toMatchObject({ verdict: "debite", montantDebiteCents: 800 });
    expect(parLeParcours.seance.identifiant).toBe("S513-20261212-ZZZZZZ");
    expect(parLaVente).toEqual(parLeParcours);
  });

  it("rien reçu : fiche « inconnu » avec ce que la borne a envoyé en dernier ; borne ou identifiant inconnus", async () => {
    await signes([{ horodatage: h("23:40"), logiciel_version: "1" }]);
    const r = (await api.get("/api/assistance/seance?id=S513-20261212-QQQQQQ").expect(200)).body;
    expect(r.paiement).toMatchObject({ verdict: "inconnu", raison: "rien_recu", paiements: [] });
    expect(r.seance).toMatchObject({ identifiant: "S513-20261212-QQQQQQ", debut: null, lieu: null });
    expect(r.borne.auMoment.connu).toBe(false);
    expect(r.fraicheur).toEqual({ derniereVente: null, dernierSigneDeVie: new Date(h("23:40")).toISOString() });
    expect(r.suite.code).toBe("a_verifier");

    await api.get("/api/assistance/seance?id=S999-20261212-QQQQQQ").expect(404);
    expect((await api.get("/api/assistance/seance?id=n-importe-quoi").expect(400)).body.error).toBe("IDENTIFIANT_INVALIDE");
    await api.get("/api/assistance/seance").expect(400);
  });

  it("droits : paiements.view exigé, et seulement les séances de ses lieux", async () => {
    await soireeDuBourrage();
    const en = (email: string, droits: string) => api.get("/api/assistance/seance?id=S513-20261212-K7PX2M").set("X-Dev-Utilisateur", email).set("X-Dev-Droits", droits);
    await en("alice@test.fr", "app.access,lieux.view_own,paiements.view").expect(200);
    await en("bob@test.fr", "app.access,lieux.view_own,paiements.view").expect(404);
    await en("alice@test.fr", "app.access,lieux.view_own,ventes.view").expect(403);
    // Séance dont rien n'est arrivé : son lieu ne peut pas être vérifié, rien n'est dit à qui ne voit pas tout
    await api.get("/api/assistance/seance?id=S513-20261212-QQQQQQ").set("X-Dev-Utilisateur", "alice@test.fr").set("X-Dev-Droits", "app.access,lieux.view_own,paiements.view").expect(404);
    const bob = await api.get("/api/assistance/seances?borne=S513&vers=2026-12-12T23:40").set("X-Dev-Utilisateur", "bob@test.fr").set("X-Dev-Droits", "app.access,lieux.view_own,paiements.view").expect(200);
    expect(bob.body.seances).toEqual([]);
  });
});

describe("GET /api/assistance/seances", () => {
  it("« S513, samedi vers 23h40 » : les séances autour de l'heure, la plus proche d'abord, une fois chacune", async () => {
    await soireeDuBourrage();
    await ventes([vente("S513-20261212-BBBBBB-1", h("23:31"), "accepte", { encaissement: "confirme", carte_fin: "5678" })]);
    await parcours("S513-20261212-T220000", h("22:00"), h("22:01"), { etapes: { photo: h("22:00") }, tirages: 0, issue: "delai" });

    const r = (await api.get("/api/assistance/seances?borne=S513&vers=2026-12-12T23:40").expect(200)).body;
    expect(r.seances.map((s: { seance: { identifiant: string } }) => s.seance.identifiant)).toEqual(["S513-20261212-K7PX2M", "S513-20261212-BBBBBB"]);
    expect(r.seances[0].paiement.verdict).toBe("non_debite");
    expect(r.seances[1].paiement.verdict).toBe("debite");
    expect(r.fraicheur.derniereVente).not.toBeNull();

    // Même instant donné avec son fuseau ; marge élargie : la séance de 22 h entre
    const utc = (await api.get("/api/assistance/seances?borne=S513&vers=2026-12-12T22:40:00Z").expect(200)).body;
    expect(utc.seances).toHaveLength(2);
    const large = (await api.get("/api/assistance/seances?borne=S513&vers=2026-12-12T23:40&marge=120").expect(200)).body;
    expect(large.seances.map((s: { seance: { code: string } }) => s.seance.code)).toEqual(["K7PX2M", "BBBBBB", "T220000"]);
  });

  it("par les 4 derniers chiffres de la carte", async () => {
    await soireeDuBourrage();
    await ventes([vente("S513-20261212-BBBBBB-1", h("23:31"), "accepte", { encaissement: "confirme", carte_fin: "5678" })]);
    const avec = (carte: string) => api.get(`/api/assistance/seances?borne=S513&vers=2026-12-12T23:40&carte=${carte}`).expect(200);
    expect((await avec("1234")).body.seances.map((s: { seance: { code: string } }) => s.seance.code)).toEqual(["K7PX2M"]);
    expect((await avec("5678")).body.seances.map((s: { seance: { code: string } }) => s.seance.code)).toEqual(["BBBBBB"]);
    expect((await avec("0000")).body.seances).toEqual([]);
  });

  it("borne inconnue, paramètres invalides", async () => {
    await api.get("/api/assistance/seances?borne=S999&vers=2026-12-12T23:40").expect(404);
    await api.get("/api/assistance/seances?borne=S513").expect(400);
    await api.get("/api/assistance/seances?borne=S513&vers=samedi").expect(400);
    await api.get("/api/assistance/seances?borne=S513&vers=2026-12-12T23:40&carte=12").expect(400);
  });
});
