import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { creerApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { initialiserReferentiel } from "../src/referentiel/initial.js";
import { viderBase } from "./aide.js";

// Créneaux d'événements booth programmés sur un lieu (avenant du 18/11/2026) : routes de l'onglet Configuration.
// Base de test réelle. Sans Keycloak : X-Dev-Utilisateur désigne l'utilisateur, X-Dev-Droits simule ses droits.

const app = creerApp();
const en = (email?: string, droits?: string) => {
  const r = (req: request.Test) => (droits ? req.set("X-Dev-Droits", droits) : req);
  const u = (req: request.Test) => (email ? req.set("X-Dev-Utilisateur", email) : req);
  return {
    get: (url: string) => r(u(request(app).get(url))),
    post: (url: string) => r(u(request(app).post(url))),
    put: (url: string) => r(u(request(app).put(url))),
    delete: (url: string) => r(u(request(app).delete(url))),
  };
};
const admin = en();

let lieuA = 0;
let lieuB = 0;
const saisie = { code: "ab12", nom: "Soirée privée", dateDebut: "2026-11-20", dateFin: "2026-11-21", heureDebut: "20:00", heureFin: "06:00" };

beforeEach(async () => {
  await viderBase();
  await initialiserReferentiel();
  const bar = await prisma.refValeur.findFirstOrThrow({ where: { categorie: "TYPE_LIEU", code: "BAR" } });
  const [a, b] = await Promise.all([
    prisma.user.create({ data: { email: "alice@test.fr", nom: "Martin", prenom: "Alice", role: "COMMERCIAL" } }),
    prisma.user.create({ data: { email: "bob@test.fr", nom: "Durand", prenom: "Bob", role: "COMMERCIAL" } }),
  ]);
  lieuA = (await prisma.lieu.create({ data: { raisonSociale: "A", enseigne: "Le A", typeLieuId: bar.id, commercialId: a.id } })).id;
  lieuB = (await prisma.lieu.create({ data: { raisonSociale: "B", enseigne: "Le B", typeLieuId: bar.id, commercialId: b.id } })).id;
});

describe("créneaux booth d'un lieu", () => {
  it("création, liste, modification, suppression ; le code est gardé en majuscules, sans vérification", async () => {
    const c = await admin.post(`/api/lieux/${lieuA}/evenements-booth`).send(saisie).expect(201);
    expect(c.body).toMatchObject({ code: "AB12", nom: "Soirée privée", origine: "booth", dateDebut: "2026-11-20", dateFin: "2026-11-21", heureDebut: "20:00", heureFin: "06:00" });
    // Le même code sur un autre lieu : permis (pas d'unicité)
    await admin.post(`/api/lieux/${lieuB}/evenements-booth`).send(saisie).expect(201);
    await admin.post(`/api/lieux/${lieuA}/evenements-booth`).send({ code: "CD34", dateDebut: "2026-12-05", dateFin: "2026-12-05" }).expect(201);

    const liste = (await admin.get(`/api/lieux/${lieuA}/evenements-booth`).expect(200)).body;
    expect(liste.map((e: { code: string; nom: string | null }) => [e.code, e.nom])).toEqual([["CD34", null], ["AB12", "Soirée privée"]]);

    const m = await admin.put(`/api/lieux/${lieuA}/evenements-booth/${c.body.id}`).send({ ...saisie, nom: "", dateFin: "2026-11-22" }).expect(200);
    expect(m.body).toMatchObject({ id: c.body.id, nom: null, dateFin: "2026-11-22" });

    await admin.delete(`/api/lieux/${lieuA}/evenements-booth/${c.body.id}`).expect(204);
    expect((await admin.get(`/api/lieux/${lieuA}/evenements-booth`).expect(200)).body).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { entite: "evenement_booth" } })).toBe(5);
  });

  it("saisie refusée : code mal formé, fin avant le début, heure invalide ; créneau d'un autre lieu introuvable", async () => {
    await admin.post(`/api/lieux/${lieuA}/evenements-booth`).send({ ...saisie, code: "A-1" }).expect(400);
    await admin.post(`/api/lieux/${lieuA}/evenements-booth`).send({ ...saisie, code: "TROPLONG9" }).expect(400);
    await admin.post(`/api/lieux/${lieuA}/evenements-booth`).send({ ...saisie, dateFin: "2026-11-19" }).expect(400);
    await admin.post(`/api/lieux/${lieuA}/evenements-booth`).send({ ...saisie, heureDebut: "25:00" }).expect(400);
    await admin.post(`/api/lieux/${lieuA + lieuB + 1}/evenements-booth`).send(saisie).expect(404);
    const c = await admin.post(`/api/lieux/${lieuB}/evenements-booth`).send(saisie).expect(201);
    await admin.put(`/api/lieux/${lieuA}/evenements-booth/${c.body.id}`).send(saisie).expect(404);
    await admin.delete(`/api/lieux/${lieuA}/evenements-booth/${c.body.id}`).expect(404);
  });

  it("droits : lecture avec evenements.view, écriture avec evenements.edit ; périmètre du commercial", async () => {
    const lecteur = en("alice@test.fr", "evenements.view");
    const editeur = en("alice@test.fr", "evenements.view,evenements.edit");
    await lecteur.post(`/api/lieux/${lieuA}/evenements-booth`).send(saisie).expect(403);
    const c = await editeur.post(`/api/lieux/${lieuA}/evenements-booth`).send(saisie).expect(201);
    await lecteur.get(`/api/lieux/${lieuA}/evenements-booth`).expect(200);
    await en("alice@test.fr", "lieux.view").get(`/api/lieux/${lieuA}/evenements-booth`).expect(403);
    // Alice ne voit pas le lieu de Bob
    await editeur.get(`/api/lieux/${lieuB}/evenements-booth`).expect(404);
    await editeur.post(`/api/lieux/${lieuB}/evenements-booth`).send(saisie).expect(404);
    await lecteur.delete(`/api/lieux/${lieuA}/evenements-booth/${c.body.id}`).expect(403);
  });

  it("par défaut du lieu : un seul à la fois, hors programmation ; il ne bloque aucun créneau et retrouve ses dates quand on le retire", async () => {
    const url = `/api/lieux/${lieuA}/evenements-booth`;
    const eglise = (await admin.post(url).send({ code: "LIBM", nom: "Church défaut", dateDebut: "2026-11-28", dateFin: "2026-11-28", heureDebut: "11:00", heureFin: "18:00" }).expect(201)).body;
    expect(eglise.parDefaut).toBe(false);
    const d = await admin.put(`${url}/${eglise.id}/par-defaut`).send({ actif: true }).expect(200);
    expect(d.body).toMatchObject({ id: eglise.id, code: "LIBM", parDefaut: true });

    // Ses dates ne comptent plus : un autre booth peut être programmé dessus
    const soiree = (await admin.post(url).send({ code: "AB12", dateDebut: "2026-11-28", dateFin: "2026-11-28", heureDebut: "12:00", heureFin: "14:00" }).expect(201)).body;
    // Le retirer du par défaut le remettrait sur ce créneau occupé : refusé
    expect((await admin.put(`${url}/${eglise.id}/par-defaut`).send({ actif: false }).expect(409)).body.error).toBe("CRENEAU_OCCUPE");

    // Un autre devient le par défaut : le précédent doit pouvoir retrouver ses dates
    const noel = (await admin.post(url).send({ code: "CD34", dateDebut: "2026-12-24", dateFin: "2026-12-24" }).expect(201)).body;
    await admin.put(`${url}/${noel.id}/par-defaut`).send({ actif: true }).expect(409);
    await admin.delete(`${url}/${soiree.id}`).expect(204);
    await admin.put(`${url}/${noel.id}/par-defaut`).send({ actif: true }).expect(200);
    const liste = (await admin.get(url).expect(200)).body as { code: string; parDefaut: boolean }[];
    expect(liste.filter((e) => e.parDefaut).map((e) => e.code)).toEqual(["CD34"]);

    // Sans le droit d'écriture, ou sur le créneau d'un autre lieu : refusé
    await en("alice@test.fr", "app.access,lieux.view_own,evenements.view").put(`${url}/${noel.id}/par-defaut`).send({ actif: false }).expect(403);
    await admin.put(`/api/lieux/${lieuB}/evenements-booth/${noel.id}/par-defaut`).send({ actif: true }).expect(404);

    await admin.put(`${url}/${noel.id}/par-defaut`).send({ actif: false }).expect(200);
    expect(await prisma.evenementBooth.count({ where: { lieuId: lieuA, parDefaut: true } })).toBe(0);
  });

  it("un seul événement booth à la fois sur un lieu : chevauchement refusé, quel que soit le code ; se suivre, un autre lieu ou une autre date restent permis", async () => {
    const soiree = { code: "XDXD", nom: "Soirée", dateDebut: "2026-11-26", dateFin: "2026-11-26", heureDebut: "20:00", heureFin: "22:00" };
    const c = await admin.post(`/api/lieux/${lieuA}/evenements-booth`).send(soiree).expect(201);
    // Le même créneau une seconde fois, ou un autre code qui le recouvre en partie
    const doublon = await admin.post(`/api/lieux/${lieuA}/evenements-booth`).send({ ...soiree, heureFin: "21:00" }).expect(409);
    expect(doublon.body).toMatchObject({ error: "CRENEAU_OCCUPE" });
    expect(doublon.body.message).toContain("« Soirée » (XDXD), programmé le 26/11/2026 de 20:00 à 22:00");
    await admin.post(`/api/lieux/${lieuA}/evenements-booth`).send({ ...soiree, code: "AB12", heureDebut: "21:30", heureFin: "23:00" }).expect(409);
    // Toute la nuit à cheval sur deux jours, qui commence la veille : refusé aussi
    await admin.post(`/api/lieux/${lieuA}/evenements-booth`).send({ code: "AB12", dateDebut: "2026-11-25", dateFin: "2026-11-26", heureDebut: "22:00", heureFin: "20:30" }).expect(409);

    // Se suivre (22:00 → 23:00), le même code un autre jour, le même créneau sur un autre lieu : permis
    await admin.post(`/api/lieux/${lieuA}/evenements-booth`).send({ ...soiree, code: "AB12", heureDebut: "22:00", heureFin: "23:00" }).expect(201);
    await admin.post(`/api/lieux/${lieuA}/evenements-booth`).send({ ...soiree, dateDebut: "2026-12-03", dateFin: "2026-12-03" }).expect(201);
    await admin.post(`/api/lieux/${lieuB}/evenements-booth`).send(soiree).expect(201);

    // Modifier un créneau : il ne se gêne pas lui-même, mais ne peut pas empiéter sur le suivant
    await admin.put(`/api/lieux/${lieuA}/evenements-booth/${c.body.id}`).send({ ...soiree, heureDebut: "19:00" }).expect(200);
    await admin.put(`/api/lieux/${lieuA}/evenements-booth/${c.body.id}`).send({ ...soiree, heureFin: "22:30" }).expect(409);
    expect(await prisma.evenementBooth.count({ where: { lieuId: lieuA } })).toBe(3);
  });
});
