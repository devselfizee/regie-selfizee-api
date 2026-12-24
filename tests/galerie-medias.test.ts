import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { creerApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { ecrireBuffer } from "../src/lib/stockage.js";
import { initialiserReferentiel } from "../src/referentiel/initial.js";
import { viderBase } from "./aide.js";

// Galerie des médias PikCloud : liste par lieu et événement, filtres, droits par rôle, fichiers servis derrière le jeton.
const app = creerApp();
// Sans Keycloak : X-Dev-Utilisateur désigne l'utilisateur, X-Dev-Droits simule ses droits Konitys (contrôle actif) ;
// sans X-Dev-Droits, tout est permis (admin de la plateforme)
const VOIT_MEDIAS = "app.access,pages.lieux.view,lieux.view_own,medias.view";
const en = (email: string | null, droits?: string) => {
  const r = (req: request.Test) => (droits ? req.set("X-Dev-Droits", droits) : req);
  return {
    post: (url: string) => r(email ? request(app).post(url).set("X-Dev-Utilisateur", email) : request(app).post(url)),
    get: (url: string) => r(email ? request(app).get(url).set("X-Dev-Utilisateur", email) : request(app).get(url)),
  };
};
const admin = en(null);
const alice = en("alice@test.fr", VOIT_MEDIAS);
const bob = en("bob@test.fr", VOIT_MEDIAS);
const paul = en("paul@test.fr", VOIT_MEDIAS);
const tech = en("tech@test.fr", "app.access,pages.bornes.view,bornes.view"); // sans medias.view

let dossier: string;
let photoJpeg: Buffer;
let vignetteJpeg: Buffer;
const video = Buffer.alloc(2048, 9);
let lieuA: number;
let lieuB: number;
let evtA: number;
let evtAPonctuel: number;
const ids: Record<string, string> = {}; // nom → uuid
let borneS12: number;

beforeAll(async () => {
  dossier = await mkdtemp(join(tmpdir(), "regie-galerie-"));
  process.env.MEDIAS_DIR = dossier;
  photoJpeg = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#3366cc" } }).jpeg().toBuffer();
  vignetteJpeg = await sharp(photoJpeg).resize({ width: 480 }).jpeg().toBuffer();
});
afterAll(async () => {
  await rm(dossier, { recursive: true, force: true });
  await prisma.$disconnect();
});

type Fichier = "image" | "video" | "aucun";
async function media(nom: string, o: { lieuId: number | null; evtId: number | null; code: string; type: string; datePhoto: string | null; fichier?: Fichier; test?: boolean; photoUuid?: string; nbTirages?: number }) {
  const lot = await prisma.importLot.create({ data: { source: "API", type: "MEDIAS", payloadSha256: "0".repeat(64), payload: {}, statut: "OK" } });
  const m = await prisma.media.create({
    data: {
      codeEvent: o.code,
      filename: `2026_11_01_00_00_00_${nom}`,
      configEvenementId: o.evtId,
      lieuId: o.lieuId,
      borneIdentifiant: "S12",
      borneId: borneS12,
      typeMedia: o.type,
      importId: lot.id,
      test: o.test ?? false,
      photoUuid: o.photoUuid ?? null,
      datePhoto: o.datePhoto ? new Date(o.datePhoto) : null,
      nbTirages: o.nbTirages ?? null,
      dataStatut: o.datePhoto ? "TELECHARGE" : "A_TELECHARGER",
      mediaStatut: (o.fichier ?? "image") === "aucun" ? "A_TELECHARGER" : "TELECHARGE",
    },
  });
  const fichier = o.fichier ?? "image";
  if (fichier !== "aucun") {
    const d = m.uuid.slice(0, 2);
    const chemin = fichier === "video" ? `${d}/${m.uuid}.mp4` : `${d}/${m.uuid}.jpg`;
    await ecrireBuffer(chemin, fichier === "video" ? video : photoJpeg);
    let vignetteChemin: string | null = null;
    if (fichier === "image") {
      vignetteChemin = `${d}/${m.uuid}.vignette.jpg`;
      await ecrireBuffer(vignetteChemin, vignetteJpeg);
    }
    await prisma.media.update({ where: { id: m.id }, data: { mediaChemin: chemin, vignetteChemin, tailleOctets: fichier === "video" ? video.length : photoJpeg.length, telechargeLe: new Date() } });
  }
  ids[nom] = m.uuid;
  return m;
}

beforeEach(async () => {
  await viderBase();
  await initialiserReferentiel();
  const bar = await prisma.refValeur.findFirstOrThrow({ where: { categorie: "TYPE_LIEU", code: "BAR" } });
  const [a, b] = await Promise.all([
    prisma.user.create({ data: { email: "alice@test.fr", nom: "Martin", prenom: "Alice", role: "COMMERCIAL" } }),
    prisma.user.create({ data: { email: "bob@test.fr", nom: "Durand", prenom: "Bob", role: "COMMERCIAL" } }),
    prisma.user.create({ data: { email: "tech@test.fr", nom: "Tech", prenom: "T", role: "TECHNICIEN" } }),
  ]);
  lieuA = (await prisma.lieu.create({ data: { raisonSociale: "A", enseigne: "Le A", typeLieuId: bar.id, commercialId: a.id } })).id;
  lieuB = (await prisma.lieu.create({ data: { raisonSociale: "B", enseigne: "Le B", typeLieuId: bar.id, commercialId: b.id } })).id;
  await prisma.user.create({ data: { email: "paul@test.fr", nom: "Partenaire", prenom: "Paul", role: "PARTENAIRE", accesLieux: { create: { lieuId: lieuA } } } });
  evtA = (await prisma.configEvenement.create({ data: { lieuId: lieuA, code: "RAAA", motDePasseTableau: "1", reglages: {} } })).id;
  evtAPonctuel = (await prisma.configEvenement.create({ data: { lieuId: lieuA, habituel: false, nom: "Halloween", code: "RAAB", motDePasseTableau: "1", reglages: {} } })).id;
  const evtB = (await prisma.configEvenement.create({ data: { lieuId: lieuB, code: "RBBB", motDePasseTableau: "1", reglages: {} } })).id;
  const gamme = await prisma.gamme.findUniqueOrThrow({ where: { code: "SPHERIK" } });
  borneS12 = (await prisma.borne.create({ data: { identifiant: "S12", gammeId: gamme.id } })).id;

  await media("photo1", { lieuId: lieuA, evtId: evtA, code: "RAAA", type: "photo", datePhoto: "2026-11-04T21:00:00Z", photoUuid: "3f9c2a7e-5b1d-4c8a-9e21-7d4b0c6a1f53", nbTirages: 2 });
  await media("multi2", { lieuId: lieuA, evtId: evtAPonctuel, code: "RAAB", type: "multipose", datePhoto: "2026-11-05T21:00:00Z" });
  await media("video3", { lieuId: lieuA, evtId: evtA, code: "RAAA", type: "video", datePhoto: "2026-11-01T21:00:00Z", fichier: "video" });
  await media("test4", { lieuId: lieuA, evtId: evtA, code: "RAAA", type: "photo", datePhoto: "2026-11-03T21:00:00Z", test: true });
  await media("attente5", { lieuId: lieuA, evtId: evtA, code: "RAAA", type: "photo", datePhoto: null, fichier: "aucun" });
  await media("b6", { lieuId: lieuB, evtId: evtB, code: "RBBB", type: "photo", datePhoto: "2026-11-02T21:00:00Z" });
  await media("sanslieu7", { lieuId: null, evtId: null, code: "RZZZ", type: "photo", datePhoto: "2026-11-02T21:00:00Z" });

  // Les ventes de la borne : T1 porte le photo_uuid de photo1 ; T2 et T3 n'ont pas d'identifiant PikCloud
  // (T2 payée 3 min après la prise de vue de multi2, T3 une heure après : sans séance proche)
  const typeModule = await prisma.typeModulePaiement.findFirstOrThrow();
  const lot = await prisma.importLot.create({ data: { source: "API", type: "TRANSACTIONS", payloadSha256: "1".repeat(64), payload: {}, statut: "OK" } });
  const vente = (id: string, horodatage: string, pikcloudUuid: string | null) => ({
    borneId: borneS12, transactionIdModule: id, lieuId: lieuA, horodatage: new Date(horodatage), offsetMinutes: 60, jourLocal: new Date(horodatage.slice(0, 10) + "T00:00:00Z"),
    montantTtcCents: 500, tauxTvaBp: 2000, montantHtCents: 417, statut: "ACCEPTEE" as const, typeModuleId: typeModule.id, moyenPaiement: "CB" as const,
    pikcloudUuid, produitCode: "PHOTO", nbTirages: 2, logicielVersion: "1.9.5", importId: lot.id,
  });
  await prisma.transaction.createMany({
    data: [vente("T1", "2026-11-04T21:01:00Z", "3f9c2a7e-5b1d-4c8a-9e21-7d4b0c6a1f53"), vente("T2", "2026-11-05T21:03:00Z", null), vente("T3", "2026-11-05T22:00:00Z", null)],
  });
});

const venteId = async (id: string) => (await prisma.transaction.findUniqueOrThrow({ where: { borneId_transactionIdModule: { borneId: borneS12, transactionIdModule: id } } })).id.toString();

const noms = (r: { body: { medias: { uuid: string }[] } }) => r.body.medias.map((m) => Object.entries(ids).find(([, u]) => u === m.uuid)?.[0]);

describe("galerie : liste du lieu", () => {
  it("renvoie les médias du lieu, les plus récents d'abord, séances de test exclues, vignettes en data URL", async () => {
    const r = await admin.get(`/api/lieux/${lieuA}/medias`).expect(200);
    expect(r.body).toMatchObject({ total: 4, page: 1, parPage: 48 });
    // Sans date (JSON pas encore reçu) en tête, puis par date de prise de vue décroissante
    expect(noms(r)).toEqual(["attente5", "multi2", "photo1", "video3"]);
    const [attente, multi, photo, video] = r.body.medias;
    expect(attente).toMatchObject({ statut: "A_TELECHARGER", vignette: null, jsonRecu: false, datePhoto: null });
    expect(multi.evenement).toMatchObject({ id: evtAPonctuel, code: "RAAB", nom: "Halloween", habituel: false });
    expect(photo).toMatchObject({ type: "photo", video: false, extension: "jpg", nbTirages: 2, test: false, statut: "TELECHARGE", jsonRecu: true, borne: "S12" });
    expect(photo.vignette).toMatch(/^data:image\/jpeg;base64,/);
    expect(video).toMatchObject({ type: "video", video: true, extension: "mp4", vignette: null, taille: 2048 });
  });

  it("filtre par événement, type, période, séances de test, et pagine", async () => {
    expect(noms(await admin.get(`/api/lieux/${lieuA}/medias?evenement=${evtAPonctuel}`).expect(200))).toEqual(["multi2"]);
    expect(noms(await admin.get(`/api/lieux/${lieuA}/medias?type=video`).expect(200))).toEqual(["video3"]);
    // Jours locaux Paris : le 04/11 à 22 h Paris = 21 h UTC
    expect(noms(await admin.get(`/api/lieux/${lieuA}/medias?du=2026-11-04`).expect(200))).toEqual(["multi2", "photo1"]);
    expect(noms(await admin.get(`/api/lieux/${lieuA}/medias?au=2026-11-04`).expect(200))).toEqual(["photo1", "video3"]);
    expect(noms(await admin.get(`/api/lieux/${lieuA}/medias?du=2026-11-04&au=2026-11-04`).expect(200))).toEqual(["photo1"]);
    expect((await admin.get(`/api/lieux/${lieuA}/medias?tests=1`).expect(200)).body.total).toBe(5);
    const p2 = await admin.get(`/api/lieux/${lieuA}/medias?parPage=3&page=2`).expect(200);
    expect(p2.body).toMatchObject({ total: 4, page: 2, parPage: 3 });
    expect(noms(p2)).toEqual(["video3"]);
    await admin.get(`/api/lieux/${lieuA}/medias?du=hier`).expect(400);
  });

  it("résumé : compteurs par événement (tous les événements du lieu) et par type", async () => {
    const r = await admin.get(`/api/lieux/${lieuA}/medias/resume`).expect(200);
    expect(r.body.total).toBe(4);
    expect(r.body.derniere).toBe("2026-11-05T21:00:00.000Z");
    expect(r.body.parEvenement).toEqual([
      { id: evtA, code: "RAAA", nom: null, habituel: true, total: 3 },
      { id: evtAPonctuel, code: "RAAB", nom: "Halloween", habituel: false, total: 1 },
    ]);
    expect(r.body.parType).toEqual([
      { type: "photo", total: 2 },
      { type: "multipose", total: 1 },
      { type: "video", total: 1 },
    ]);
  });
});

// Retour du 11/12 : voir les photos achetées et imprimées, et celles payées dont le tirage n'est pas sorti. Tirages
// imprimés : count_print des JSON de la séance, ou tirages du parcours ; tirages payés : nb_tirages des ventes réelles.
describe("galerie : impression des séances", () => {
  const liste = async (filtres = "") => (await admin.get(`/api/lieux/${lieuA}/medias${filtres}`).expect(200)).body;
  const impressionDe = (body: { medias: { uuid: string; impression: unknown }[] }, nom: string) => body.medias.find((m) => m.uuid === ids[nom])?.impression;
  const filtre = async (filtres: string) => noms({ body: await liste(filtres) });

  it("imprimée : tirages de la séance ; sans JSON ni parcours, inconnue ; filtre « imprimées »", async () => {
    const r = await liste();
    expect(impressionDe(r, "photo1")).toEqual({ tirages: 2, manquants: 0 });
    expect(impressionDe(r, "multi2")).toEqual({ tirages: null, manquants: 0 });
    expect(r.medias.find((m: { uuid: string }) => m.uuid === ids.photo1).venteSeance).toMatchObject({ montantTtcCents: 500, tirages: 2 });
    expect(r.ventes).toMatchObject({ seancesPayees: 2, tiragesManquants: 0 });
    expect(await filtre("?impression=imprimee")).toEqual(["photo1"]);
    expect(await filtre("?impression=manquants")).toEqual([]);
    // La vidéo de la même séance, sans count_print dans son JSON : imprimée avec la séance
    await media("video8", { lieuId: lieuA, evtId: evtA, code: "RAAA", type: "video", datePhoto: "2026-11-04T21:00:00Z", fichier: "video", photoUuid: "3f9c2a7e-5b1d-4c8a-9e21-7d4b0c6a1f53" });
    const v = await liste("?impression=imprimee");
    expect(noms({ body: v })).toEqual(expect.arrayContaining(["photo1", "video8"]));
    expect(impressionDe(v, "video8")).toEqual({ tirages: 2, manquants: 0 });
    await admin.get(`/api/lieux/${lieuA}/medias?impression=erreur`).expect(400);
  });

  it("payée, pas imprimée : tirages manquants, dans la liste, le compteur, le filtre et la fiche", async () => {
    await prisma.media.update({ where: { uuid: ids.photo1 }, data: { nbTirages: 0 } });
    const r = await liste();
    expect(impressionDe(r, "photo1")).toEqual({ tirages: 0, manquants: 2 });
    expect(r.ventes.tiragesManquants).toBe(1);
    expect(await filtre("?impression=manquants")).toEqual(["photo1"]);
    expect(await filtre("?impression=manquants&vente=sans")).toEqual([]);
    expect(await filtre("?impression=imprimee")).toEqual([]);
    expect((await admin.get(`/api/medias/${ids.photo1}`).expect(200)).body).toMatchObject({ impression: { tirages: 0, manquants: 2 }, imprimante: null });

    // Une partie seulement : 1 tirage sorti sur 2 payés
    await prisma.media.update({ where: { uuid: ids.photo1 }, data: { nbTirages: 1, printerModel: "DNP DS620" } });
    expect(impressionDe(await liste(), "photo1")).toEqual({ tirages: 1, manquants: 1 });
    expect((await admin.get(`/api/medias/${ids.photo1}`).expect(200)).body.imprimante).toBe("DNP DS620");

    // Achat numérique seul : rien à imprimer
    await prisma.media.update({ where: { uuid: ids.photo1 }, data: { nbTirages: 0, numeriqueSeul: true } });
    expect(impressionDe(await liste(), "photo1")).toEqual({ tirages: 0, manquants: 0 });
  });

  it("le parcours de la séance dit aussi les tirages partis à l'imprimante", async () => {
    await prisma.media.update({ where: { uuid: ids.photo1 }, data: { nbTirages: null } });
    const lot = await prisma.importLot.create({ data: { source: "API", type: "PARCOURS", payloadSha256: "3".repeat(64), payload: {}, statut: "OK" } });
    const debut = new Date("2026-11-04T20:59:00Z");
    const p = await prisma.parcours.create({
      data: {
        borneId: borneS12, parcoursId: "S12-20261104-IMPR01", importId: lot.id, lieuId: lieuA, evenement: "RAAA", kit: "nightlife",
        photoUuid: "3f9c2a7e-5b1d-4c8a-9e21-7d4b0c6a1f53", debut, fin: new Date(debut.getTime() + 90_000), jourLocal: new Date("2026-11-04T00:00:00Z"),
        heureLocale: 22, dureeS: 90, issue: "validee", etapes: {}, photos: 1, tirages: 0, brut: {},
      },
    });
    expect(impressionDe(await liste(), "photo1")).toEqual({ tirages: 0, manquants: 2 });
    await prisma.parcours.update({ where: { id: p.id }, data: { tirages: 2 } });
    expect(impressionDe(await liste(), "photo1")).toEqual({ tirages: 2, manquants: 0 });
    expect(await filtre("?impression=imprimee")).toEqual(["photo1"]);
  });

  it("séance payée rapprochée par l'heure : ses tirages manquants aussi", async () => {
    // multi2 n'a pas de photo_uuid : T2 (2 tirages), payée 3 minutes après sur la même borne
    await prisma.media.update({ where: { uuid: ids.multi2 }, data: { nbTirages: 0 } });
    const r = await liste();
    expect(impressionDe(r, "multi2")).toEqual({ tirages: 0, manquants: 2 });
    expect(r.ventes.tiragesManquants).toBe(1);
    expect(await filtre("?impression=manquants")).toEqual(["multi2"]);
    expect(await filtre("?impression=manquants&vente=payee")).toEqual(["multi2"]);
  });
});

describe("galerie : droits", () => {
  it("commercial : ses lieux seulement ; partenaire : son lieu ; technicien : rien", async () => {
    expect((await alice.get(`/api/lieux/${lieuA}/medias`).expect(200)).body.total).toBe(4);
    await alice.get(`/api/lieux/${lieuB}/medias`).expect(404);
    await alice.get(`/api/lieux/${lieuB}/medias/resume`).expect(404);
    expect((await bob.get(`/api/lieux/${lieuB}/medias`).expect(200)).body.total).toBe(1);
    expect((await paul.get(`/api/lieux/${lieuA}/medias`).expect(200)).body.total).toBe(4);
    await paul.get(`/api/lieux/${lieuB}/medias`).expect(404);
    // Technicien sans lieux.view_any : le lieu est hors de son périmètre (404, avant même le droit medias.view) ;
    // un média directement : refus du droit (403)
    await tech.get(`/api/lieux/${lieuA}/medias`).expect(404);
    await tech.get(`/api/medias/${ids.photo1}/fichier`).expect(403);
  });

  it("un média : visible par ceux qui voient son lieu ; sans lieu, par l'admin seulement", async () => {
    await alice.get(`/api/medias/${ids.photo1}`).expect(200);
    await bob.get(`/api/medias/${ids.photo1}`).expect(404);
    await bob.get(`/api/medias/${ids.photo1}/fichier`).expect(404);
    await admin.get(`/api/medias/${ids.sanslieu7}`).expect(200);
    await alice.get(`/api/medias/${ids.sanslieu7}`).expect(404);
    await admin.get(`/api/medias/pas-un-uuid`).expect(404);
    await admin.get(`/api/medias/00000000-0000-4000-8000-000000000000`).expect(404);
  });
});

describe("galerie : un média", () => {
  it("détail : la séance, sa vente par photo_uuid, pas de parcours", async () => {
    const r = await admin.get(`/api/medias/${ids.photo1}`).expect(200);
    expect(r.body).toMatchObject({ codeEvent: "RAAA", type: "photo", photoUuid: "3f9c2a7e-5b1d-4c8a-9e21-7d4b0c6a1f53", lieuId: lieuA, nbTirages: 2 });
    expect(r.body.vente).toMatchObject({ montantTtcCents: 500, statut: "ACCEPTEE", moyenPaiement: "CB", nbTirages: 2 });
    expect(r.body.parcours).toBeNull();
    // Page souvenir : base du QR (SOUVENIR_QR_BASE_URL du .env, quel qu'il soit) + code d'événement + photo_uuid
    expect(r.body.pageSouvenir).toMatch(/^https:\/\/[^/]+\/p\/RAAA-3f9c2a7e5b1d4c8a9e217d4b0c6a1f53$/);
    expect((await admin.get(`/api/medias/${ids.attente5}`).expect(200)).body.pageSouvenir).toBeNull();
    // multi2 n'a pas de photo_uuid : la vente T2 de la même borne, 3 minutes après la prise de vue, par l'heure
    const multi2 = (await admin.get(`/api/medias/${ids.multi2}`).expect(200)).body;
    expect(multi2.vente).toMatchObject({ montantTtcCents: 500, approximatif: true });
    expect(multi2.vente.horodatage).toBe("2026-11-05T21:03:00.000Z");
    // video3 (11-01 21:00) : aucune vente dans les 10 minutes
    expect((await admin.get(`/api/medias/${ids.video3}`).expect(200)).body.vente).toBeNull();
  });

  it("sert le fichier et la vignette derrière le jeton, en ligne ou en téléchargement", async () => {
    const f = await admin.get(`/api/medias/${ids.photo1}/fichier`).expect(200);
    expect(f.headers["content-type"]).toBe("image/jpeg");
    expect(f.headers["content-length"]).toBe(String(photoJpeg.length));
    expect(f.headers["content-disposition"]).toBe('inline; filename="RAAA-2026_11_01_00_00_00_photo1.jpg"');
    expect(Buffer.from(f.body).equals(photoJpeg)).toBe(true);

    const t = await admin.get(`/api/medias/${ids.photo1}/fichier?telecharger=1`).expect(200);
    expect(t.headers["content-disposition"]).toMatch(/^attachment; /);

    // Avec le nom donné par PikCloud, c'est lui qui sert, préfixé du code d'événement
    await prisma.media.update({ where: { uuid: ids.photo1 }, data: { nomFichier: "2026_11_01_00_00_00_photo1.jpg" } });
    const n = await admin.get(`/api/medias/${ids.photo1}/fichier`).expect(200);
    expect(n.headers["content-disposition"]).toBe('inline; filename="RAAA-2026_11_01_00_00_00_photo1.jpg"');
    expect((await admin.get(`/api/medias/${ids.photo1}`).expect(200)).body.nomFichier).toBe("2026_11_01_00_00_00_photo1.jpg");

    const v = await admin.get(`/api/medias/${ids.photo1}/vignette`).expect(200);
    expect(v.headers["content-type"]).toBe("image/jpeg");
    expect(Buffer.from(v.body).equals(vignetteJpeg)).toBe(true);

    const vid = await admin.get(`/api/medias/${ids.video3}/fichier`).expect(200);
    expect(vid.headers["content-type"]).toBe("video/mp4");
    await admin.get(`/api/medias/${ids.video3}/vignette`).expect(404);
  });

  it("média pas encore téléchargé : 404 FICHIER_ABSENT, la ligne reste listée", async () => {
    const r = await admin.get(`/api/medias/${ids.attente5}/fichier`).expect(404);
    expect(r.body.error).toBe("FICHIER_ABSENT");
    expect((await admin.get(`/api/medias/${ids.attente5}`).expect(200)).body.statut).toBe("A_TELECHARGER");
  });
});

describe("galerie : relance des téléchargements", () => {
  it("remet en attente les fichiers en erreur d'un média, puis de tout le lieu ; admin seulement", async () => {
    await prisma.media.update({ where: { uuid: ids.attente5 }, data: { mediaUrl: "https://apidev.pikcloud.io/x.jpg", mediaStatut: "ERREUR", tentatives: 5, derniereErreur: "HTTP 404" } });
    await prisma.media.update({ where: { uuid: ids.photo1 }, data: { dataUrl: "https://apidev.pikcloud.io/x.json", dataStatut: "ERREUR", tentatives: 5 } });

    const resume = await admin.get(`/api/lieux/${lieuA}/medias/resume`).expect(200);
    // attente5 : média en erreur, et son JSON toujours en attente
    expect(resume.body).toMatchObject({ enAttente: 1, enErreur: 2 });

    await alice.post(`/api/medias/${ids.attente5}/relancer`).expect(403);
    const r = await admin.post(`/api/medias/${ids.attente5}/relancer`).expect(200);
    expect(r.body.relances).toBe(1);
    expect(r.body.media).toMatchObject({ statut: "A_TELECHARGER" });
    expect(await prisma.media.findUniqueOrThrow({ where: { uuid: ids.attente5 } })).toMatchObject({ mediaStatut: "A_TELECHARGER", tentatives: 0, derniereErreur: null });

    // Un média déjà reçu n'est pas touché
    expect((await admin.post(`/api/medias/${ids.multi2}/relancer`).expect(200)).body.relances).toBe(0);

    await alice.post(`/api/lieux/${lieuA}/medias/relancer`).expect(403);
    expect((await admin.post(`/api/lieux/${lieuA}/medias/relancer`).expect(200)).body.relances).toBe(2);
    expect(await prisma.media.findUniqueOrThrow({ where: { uuid: ids.photo1 } })).toMatchObject({ dataStatut: "A_TELECHARGER", mediaStatut: "TELECHARGE", tentatives: 0 });
    expect((await admin.get(`/api/lieux/${lieuA}/medias/resume`).expect(200)).body).toMatchObject({ enAttente: 2, enErreur: 0 });
  });
});

describe("ventes : photo de la séance", () => {
  it("par photo_uuid quand la borne l'envoie, sinon par la borne et l'heure de prise de vue", async () => {
    const t1 = (await admin.get(`/api/ventes/${await venteId("T1")}`).expect(200)).body;
    expect(t1.media).toMatchObject({ uuid: ids.photo1, video: false });
    expect(t1.media.approximatif).toBeUndefined();
    expect(t1.photoUrl).toMatch(/^data:image\/jpeg;base64,/);

    // T2 : pas de photo_uuid, mais multi2 a été prise 3 minutes avant sur la même borne
    const t2 = (await admin.get(`/api/ventes/${await venteId("T2")}`).expect(200)).body;
    expect(t2.photoUuid).toBeNull();
    expect(t2.media).toMatchObject({ uuid: ids.multi2, approximatif: true });
    expect(t2.photoUrl).toMatch(/^data:image\/jpeg;base64,/);

    // T3 : aucune séance de la borne dans les 10 minutes précédentes
    const t3 = (await admin.get(`/api/ventes/${await venteId("T3")}`).expect(200)).body;
    expect(t3.media).toBeNull();
    expect(t3.photoUrl).toBeNull();

    // Même chose dans la liste des paiements
    const liste = (await admin.get(`/api/ventes?lieuId=${lieuA}&type=tout&cartes=toutes`).expect(200)).body;
    const ligne = (id: string) => liste.lignes.find((l: { transactionIdModule: string }) => l.transactionIdModule === id);
    expect(ligne("T1").photoUrl).toMatch(/^data:image/);
    expect(ligne("T2").photoUrl).toMatch(/^data:image/);
    expect(ligne("T3").photoUrl).toBeNull();
  });

  // Événement booth (docs/photos-booth-dans-regie.md) : la photo reste chez Booth, la Régie donne l'adresse publique de sa
  // vignette et de sa page, d'après le code et le photo_uuid du parcours de la séance
  it("événement booth : vignette et page chez Booth, jamais de rapprochement par l'heure", async () => {
    const avant = process.env.BOOTH_URL;
    process.env.BOOTH_URL = "https://booth.exemple.fr/";
    try {
      const empreinte = "a1b2".repeat(16); // la borne envoie une empreinte de 64 caractères, que pikcloud_uuid refuse
      const lot = await prisma.importLot.create({ data: { source: "API", type: "PARCOURS", payloadSha256: "2".repeat(64), payload: {}, statut: "OK" } });
      const parcours = (parcoursId: string, evenement: string, debut: string, photoUuid: string | null) => ({
        borneId: borneS12, parcoursId, importId: lot.id, lieuId: lieuA, evenement, kit: "nightlife", photoUuid,
        debut: new Date(debut), fin: new Date(new Date(debut).getTime() + 90_000), jourLocal: new Date(debut.slice(0, 10) + "T00:00:00Z"),
        heureLocale: 22, dureeS: 90, issue: "validee", etapes: {}, photos: 1, tirages: 1, brut: {},
      });
      await prisma.parcours.createMany({
        data: [
          parcours("S12-20261105-BOOTH1", "LIBM", "2026-11-05T21:02:00Z", empreinte), // code booth
          parcours("S12-20261105-REGIE1", "raab", "2026-11-05T21:01:00Z", "f".repeat(64)), // événement de la Régie (RAAB), casse différente
        ],
      });
      const typeModule = await prisma.typeModulePaiement.findFirstOrThrow();
      const base = { borneId: borneS12, lieuId: lieuA, offsetMinutes: 60, jourLocal: new Date("2026-11-05T00:00:00Z"), montantTtcCents: 350, tauxTvaBp: 2000, montantHtCents: 292,
        statut: "ACCEPTEE" as const, typeModuleId: typeModule.id, moyenPaiement: "CB" as const, produitCode: "PHOTO", nbTirages: 1, logicielVersion: "2.0.3195", importId: lot.id };
      await prisma.transaction.createMany({
        data: [
          // payée 4 min après multi2 : sans le code booth, elle prendrait cette photo par l'heure
          { ...base, transactionIdModule: "S12-20261105-BOOTH1-2", horodatage: new Date("2026-11-05T21:04:00Z") },
          { ...base, transactionIdModule: "S12-20261105-REGIE1-1", horodatage: new Date("2026-11-05T21:05:00Z") },
        ],
      });

      const d = (await admin.get(`/api/ventes/${await venteId("S12-20261105-BOOTH1-2")}`).expect(200)).body;
      expect(d.media).toBeNull();
      expect(d.photoBooth).toBe(true);
      expect(d.photoUrl).toBe(`https://booth.exemple.fr/p-vignette/LIBM/${empreinte}`);
      expect(d.lienBooth).toBe(`https://booth.exemple.fr/p/LIBM/${empreinte}`);
      expect(d.raisonSansPhoto).toBe("Photo pas trouvée chez Booth (événement booth LIBM)");

      // Séance d'un événement de la Régie : pas Booth
      const r = (await admin.get(`/api/ventes/${await venteId("S12-20261105-REGIE1-1")}`).expect(200)).body;
      expect(r.photoBooth).toBe(false);
      expect(r.lienBooth).toBeNull();

      const liste = (await admin.get(`/api/ventes?lieuId=${lieuA}&type=tout&cartes=toutes`).expect(200)).body;
      const ligne = (id: string) => liste.lignes.find((l: { transactionIdModule: string }) => l.transactionIdModule === id);
      expect(ligne("S12-20261105-BOOTH1-2")).toMatchObject({ photoBooth: true, photoUrl: `https://booth.exemple.fr/p-vignette/LIBM/${empreinte}` });
      expect(ligne("S12-20261105-REGIE1-1").photoBooth).toBe(false);
      expect(ligne("T2").photoUrl).toMatch(/^data:image/); // multi2 reste à T2

      // Sans BOOTH_URL : pas d'adresse, la raison le dit
      delete process.env.BOOTH_URL;
      const sans = (await admin.get(`/api/ventes/${await venteId("S12-20261105-BOOTH1-2")}`).expect(200)).body;
      expect(sans.photoUrl).toBeNull();
      expect(sans.lienBooth).toBeNull();
      expect(sans.raisonSansPhoto).toBe("Photo chez Booth (événement booth LIBM), pas affichable ici");

      // Sans medias.view (commerciale du lieu) : rien de Booth non plus, ce sont des photos de personnes
      process.env.BOOTH_URL = "https://booth.exemple.fr";
      const sansMedias = en("alice@test.fr", "app.access,pages.lieux.view,lieux.view_own,paiements.view");
      const a = (await sansMedias.get(`/api/ventes/${await venteId("S12-20261105-BOOTH1-2")}`).expect(200)).body;
      expect(a.photoUrl).toBeNull();
      expect(a.photoBooth).toBe(false);
    } finally {
      if (avant === undefined) delete process.env.BOOTH_URL;
      else process.env.BOOTH_URL = avant;
    }
  });
});

// Galerie d'un créneau booth (docs/photos-booth-dans-regie.md) : la liste est lue chez Booth, rien n'est copié
describe("galerie : créneau booth", () => {
  const empreinte = "c3d4".repeat(16);
  let creneau: number;
  let appels: { url: URL; jeton: string | null }[];
  const reponseBooth = (corps: unknown, status = 200) => {
    appels = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
        appels.push({ url: new URL(url), jeton: init.headers["X-Regie-Token"] ?? null });
        return new Response(typeof corps === "string" ? corps : JSON.stringify(corps), { status });
      })
    );
  };
  const env = { url: process.env.BOOTH_URL, jeton: process.env.BOOTH_API_TOKEN };

  beforeEach(async () => {
    process.env.BOOTH_URL = "https://booth.exemple.fr";
    process.env.BOOTH_API_TOKEN = "secret-booth";
    await prisma.affectationBorne.create({ data: { borneId: borneS12, lieuId: lieuA, debut: new Date("2026-01-01T00:00:00Z") } });
    creneau = (
      await prisma.evenementBooth.create({
        data: { lieuId: lieuA, code: "LIBM", nom: "Church", dateDebut: new Date("2026-11-05"), dateFin: new Date("2026-11-06"), heureDebut: "20:00", heureFin: "06:00" },
      })
    ).id;
    // Une vraie vente de la séance de la première photo (lien par le parcours : empreinte de 64 caractères)
    const lot = await prisma.importLot.create({ data: { source: "API", type: "PARCOURS", payloadSha256: "3".repeat(64), payload: {}, statut: "OK" } });
    await prisma.parcours.create({
      data: {
        borneId: borneS12, parcoursId: "S12-20261105-BTH001", importId: lot.id, lieuId: lieuA, evenement: "LIBM", kit: "nightlife", photoUuid: empreinte,
        debut: new Date("2026-11-05T21:14:00Z"), fin: new Date("2026-11-05T21:16:00Z"), jourLocal: new Date("2026-11-05T00:00:00Z"),
        heureLocale: 22, dureeS: 120, issue: "validee", etapes: {}, photos: 1, tirages: 1, brut: {},
      },
    });
    const typeModule = await prisma.typeModulePaiement.findFirstOrThrow();
    await prisma.transaction.create({
      data: {
        borneId: borneS12, transactionIdModule: "S12-20261105-BTH001-1", lieuId: lieuA, horodatage: new Date("2026-11-05T21:16:00Z"), offsetMinutes: 60,
        jourLocal: new Date("2026-11-05T00:00:00Z"), montantTtcCents: 350, tauxTvaBp: 2000, montantHtCents: 292, statut: "ACCEPTEE", typeModuleId: typeModule.id,
        moyenPaiement: "CB", produitCode: "PHOTO", nbTirages: 1, logicielVersion: "2.0.3195", importId: lot.id,
      },
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    if (env.url === undefined) delete process.env.BOOTH_URL;
    else process.env.BOOTH_URL = env.url;
    if (env.jeton === undefined) delete process.env.BOOTH_API_TOKEN;
    else process.env.BOOTH_API_TOKEN = env.jeton;
  });

  it("le résumé de la galerie liste les créneaux booth du lieu", async () => {
    const r = (await alice.get(`/api/lieux/${lieuA}/medias/resume`).expect(200)).body;
    expect(r.booth).toEqual([expect.objectContaining({ id: creneau, code: "LIBM", nom: "Church", parDefaut: false, dateDebut: "2026-11-05", dateFin: "2026-11-06" })]);
  });

  it("lit la liste chez Booth : code, bornes du lieu, période du créneau, secret ; photos vendues marquées", async () => {
    reponseBooth({
      total: 2, page: 1, par_page: 48,
      photos: [
        { uuid: empreinte, borne: "S12", date_photo: "2026-11-05 22:15:12", type_media: "photo", url_photo: "https://cdn.exemple.fr/1.jpg", url_vignette: "https://cdn.exemple.fr/t1.jpg", count_print: 1, test: false },
        { uuid: null, borne: "S12", date_photo: null, type_media: "video", url_photo: "https://cdn.exemple.fr/2.mp4", url_vignette: "https://cdn.exemple.fr/t2.jpg", count_print: null, test: true },
      ],
    });
    const r = (await alice.get(`/api/lieux/${lieuA}/medias/booth/${creneau}`).expect(200)).body;
    expect(appels).toHaveLength(1);
    const { url, jeton } = appels[0];
    expect(`${url.origin}${url.pathname}`).toBe("https://booth.exemple.fr/api/regie/photos");
    expect(Object.fromEntries(url.searchParams)).toEqual({ code: "LIBM", bornes: "S12", du: "2026-11-05 20:00:00", au: "2026-11-06 06:00:00", page: "1", par_page: "48" });
    expect(jeton).toBe("secret-booth");
    expect(r).toMatchObject({ total: 2, page: 1, du: "2026-11-05 20:00:00", au: "2026-11-06 06:00:00", bornes: ["S12"] });
    // Séances payées et montant de l'événement sur la période : la vente de la séance BTH001 (parcours du code LIBM)
    expect(r.ventes).toEqual({ seancesPayees: 1, montantTtcCents: 350 });
    // Une séance commencée avant le créneau (19:50, heure de Paris) et finie dedans (20:05) compte aussi
    await seanceSansUuid("BTH009", "2026-11-05T18:50:00Z", 900);
    expect((await alice.get(`/api/lieux/${lieuA}/medias/booth/${creneau}`).expect(200)).body.ventes).toEqual({ seancesPayees: 2, montantTtcCents: 700 });
    expect(r.photos[0]).toEqual({
      uuid: empreinte, borne: "S12", datePhoto: "2026-11-05T21:15:12.000Z", video: false, urlPhoto: "https://cdn.exemple.fr/1.jpg", urlVignette: "https://cdn.exemple.fr/t1.jpg",
      nbTirages: 1, test: false, vendue: true, lienBooth: `https://booth.exemple.fr/p/LIBM/${empreinte}`,
    });
    expect(r.photos[1]).toMatchObject({ uuid: null, datePhoto: null, video: true, test: true, vendue: false, lienBooth: null });

    // Jours choisis dans la galerie : la période se réduit ; hors du créneau, rien n'est demandé à Booth
    reponseBooth({ total: 0, page: 1, par_page: 48, photos: [] });
    const le6 = (await alice.get(`/api/lieux/${lieuA}/medias/booth/${creneau}?du=2026-11-06&page=2`).expect(200)).body;
    expect(Object.fromEntries(appels[0].url.searchParams)).toMatchObject({ du: "2026-11-06 00:00:00", au: "2026-11-06 06:00:00", page: "2" });
    // Les séances payées se sont terminées le 05/11 : hors de cette période
    expect(le6.ventes).toEqual({ seancesPayees: 0, montantTtcCents: 0 });
    reponseBooth({ total: 0, page: 1, par_page: 48, photos: [] });
    expect((await alice.get(`/api/lieux/${lieuA}/medias/booth/${creneau}?du=2026-11-10`).expect(200)).body).toMatchObject({ total: 0, photos: [] });
    expect(appels).toHaveLength(0);
  });

  // Retour du 24/12 : un lieu en booth donnait une page « Photos » vide, sans rien qui dise ce qui était lu
  it("page Photos (tous lieux) : annonce les événements booth de la période, dans le périmètre ; leurs photos ne sont pas dans la liste", async () => {
    await prisma.evenementBooth.create({ data: { lieuId: lieuB, code: "DEFB", parDefaut: true, dateDebut: new Date("2026-01-01"), dateFin: new Date("2026-01-01") } });
    await prisma.evenementBooth.create({ data: { lieuId: lieuA, code: "VIEUX", dateDebut: new Date("2026-10-01"), dateFin: new Date("2026-10-02") } });
    const annonces = async (qui: typeof admin, q: string) => {
      const r = (await qui.get(`/api/medias?${q}`).expect(200)).body;
      return { total: r.boothTotal, codes: r.booth.map((b: { code: string; lieu: { enseigne: string } }) => `${b.lieu.enseigne} · ${b.code}`), premier: r.booth[0] };
    };
    // Période qui touche le créneau LIBM (05/11 → 06/11) ; le booth par défaut de B tourne hors programmation, sans dates
    const tous = await annonces(admin, "du=2026-11-06&au=2026-11-12");
    expect(tous).toMatchObject({ total: 2, codes: ["Le A · LIBM", "Le B · DEFB"] });
    expect(tous.premier).toEqual({
      id: creneau, code: "LIBM", nom: "Church", parDefaut: false, dateDebut: "2026-11-05", dateFin: "2026-11-06", heureDebut: "20:00", heureFin: "06:00",
      lieu: { id: lieuA, enseigne: "Le A", ville: null },
    });
    // Période sans créneau : le booth par défaut seul ; lieu choisi : les siens ; commerciale de A : pas ceux de B
    expect(await annonces(admin, "du=2026-11-07&au=2026-11-12")).toMatchObject({ total: 1, codes: ["Le B · DEFB"] });
    expect(await annonces(admin, `du=2026-11-01&au=2026-11-30&lieuId=${lieuA}`)).toMatchObject({ total: 1, codes: ["Le A · LIBM"] });
    expect(await annonces(alice, "du=2026-10-01&au=2026-11-30")).toMatchObject({ total: 2, codes: ["Le A · LIBM", "Le A · VIEUX"] });

    // Total des événements booth de la période (la page l'ajoute à celui des événements de la Régie) : la séance payée
    // BTH001 du code LIBM. Côté Régie (`ventes`) : les séances payées de photo1 et de multi2
    const ventes = async (qui: typeof admin, q: string) => {
      const r = (await qui.get(`/api/medias?${q}`).expect(200)).body;
      return { regie: r.ventes.seancesPayees, booth: r.ventesBooth };
    };
    expect(await ventes(admin, "du=2026-11-01&au=2026-11-30")).toEqual({ regie: 2, booth: { seancesPayees: 1, montantTtcCents: 350 } });
    // Deux événements du lieu avec le même code sur la même période : la séance compte une fois ; code du parcours en
    // minuscules : reconnu quand même
    await prisma.evenementBooth.create({ data: { lieuId: lieuA, code: "LIBM", nom: "Church bis", dateDebut: new Date("2026-11-05"), dateFin: new Date("2026-11-06") } });
    await prisma.parcours.updateMany({ where: { parcoursId: "S12-20261105-BTH001" }, data: { evenement: "libm" } });
    expect(await ventes(admin, `du=2026-11-01&au=2026-11-30&lieuId=${lieuA}`)).toEqual({ regie: 2, booth: { seancesPayees: 1, montantTtcCents: 350 } });
    // Jours hors des créneaux, ou lieux hors du périmètre (bob ne voit pas le lieu A) : rien
    expect((await ventes(admin, "du=2026-11-07&au=2026-11-12")).booth).toEqual({ seancesPayees: 0, montantTtcCents: 0 });
    expect((await ventes(bob, "du=2026-11-01&au=2026-11-30")).booth).toEqual({ seancesPayees: 0, montantTtcCents: 0 });
    // Photo de la Régie sans vente, 4 minutes avant le paiement de la séance booth : la galerie lui attribue cette vente
    // par la borne et l'heure. Elle est comptée côté Régie, pas une seconde fois côté booth : le total reste de 3
    await media("avant8", { lieuId: lieuA, evtId: evtA, code: "RAAA", type: "photo", datePhoto: "2026-11-05T21:12:00Z" });
    expect(await ventes(admin, "du=2026-11-01&au=2026-11-30")).toEqual({ regie: 3, booth: { seancesPayees: 0, montantTtcCents: 0 } });
  });

  // Bouton « Télécharger » du récap d'une commande (retour du 24/12) : le fichier d'origine, relayé depuis Booth
  it("récap d'une vente booth : la photo se télécharge, retrouvée chez Booth par la borne et l'heure puis relayée ; droits, périmètre, photo absente", async () => {
    const id = await venteId("S12-20261105-BTH001-1");
    const photo = (uuid: string, fichier: string) => ({
      uuid, borne: "S12", date_photo: "2026-11-05 22:15:12", type_media: "photo", url_photo: `https://cdn.exemple.fr/${fichier}`, url_vignette: null, count_print: 1, test: false,
    });
    let lus: URL[] = [];
    const booth = (photos: unknown[]) => {
      lus = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const u = new URL(url);
          lus.push(u);
          if (u.pathname === "/api/regie/photos") return new Response(JSON.stringify({ total: photos.length, page: 1, par_page: 100, photos }));
          if (u.href === "https://cdn.exemple.fr/1.jpg") return new Response(new Uint8Array(photoJpeg), { headers: { "Content-Type": "image/jpeg", "Content-Length": String(photoJpeg.length) } });
          return new Response("absent", { status: 404 });
        })
      );
    };
    const comptable = "app.access,pages.lieux.view,lieux.view_own,paiements.view";

    booth([photo("aaaa".repeat(16), "autre.jpg"), photo(empreinte, "1.jpg")]);
    expect((await admin.get(`/api/ventes/${id}`).expect(200)).body).toMatchObject({ photoBooth: true, photoBoothTelechargeable: true });
    expect(lus).toHaveLength(0);

    const r = await en("alice@test.fr", `${comptable},medias.view`).get(`/api/ventes/${id}/photo-booth`).expect(200);
    expect(r.headers["content-type"]).toBe("image/jpeg");
    expect(r.headers["content-disposition"]).toBe('attachment; filename="selfizee-LIBM-2026_11_05_22_15_12.jpg"');
    expect(Buffer.compare(r.body, photoJpeg)).toBe(0);
    // Liste demandée sur la période du parcours (22:14 → 22:16, heure de Paris), à 10 minutes près, puis le fichier
    expect(lus.map((u) => `${u.origin}${u.pathname}`)).toEqual(["https://booth.exemple.fr/api/regie/photos", "https://cdn.exemple.fr/1.jpg"]);
    expect(Object.fromEntries(lus[0].searchParams)).toEqual({ code: "LIBM", bornes: "S12", du: "2026-11-05 22:04:00", au: "2026-11-05 22:26:00", page: "1", par_page: "100" });

    // Sans le droit de voir les photos : refusé ; vente d'un lieu hors du périmètre : introuvable. Rien n'est demandé à Booth
    booth([photo(empreinte, "1.jpg")]);
    await en("alice@test.fr", comptable).get(`/api/ventes/${id}/photo-booth`).expect(403);
    await en("bob@test.fr", `${comptable},medias.view`).get(`/api/ventes/${id}/photo-booth`).expect(404);
    expect(lus).toHaveLength(0);

    // Photo que Booth n'a pas (ou plus) dans sa liste, ou dont le fichier a disparu
    booth([photo("aaaa".repeat(16), "autre.jpg")]);
    expect((await admin.get(`/api/ventes/${id}/photo-booth`).expect(404)).body.error).toBe("PHOTO_INTROUVABLE");
    booth([photo(empreinte, "disparu.jpg")]);
    await admin.get(`/api/ventes/${id}/photo-booth`).expect(404);

    // Lecture de Booth pas configurée : le récap ne propose pas le téléchargement
    delete process.env.BOOTH_API_TOKEN;
    expect((await admin.get(`/api/ventes/${id}`).expect(200)).body).toMatchObject({ photoBooth: true, photoBoothTelechargeable: false });
  });

  // La borne (logiciel 2.0) n'envoie pas toujours le photo_uuid d'une séance booth (C95, LIBM, 06/12/2026) : retrouvé chez
  // Booth par la borne et l'heure du parcours, puis gardé dans le parcours
  const seanceSansUuid = async (code: string, debut: string, secondes: number) => {
    const lot = await prisma.importLot.create({ data: { source: "API", type: "PARCOURS", payloadSha256: "4".repeat(64), payload: {}, statut: "OK" } });
    const parcoursId = `S12-20261105-${code}`;
    const fin = new Date(new Date(debut).getTime() + secondes * 1000);
    await prisma.parcours.create({
      data: {
        borneId: borneS12, parcoursId, importId: lot.id, lieuId: lieuA, evenement: "LIBM", kit: "nightlife", photoUuid: null,
        debut: new Date(debut), fin, jourLocal: new Date("2026-11-05T00:00:00Z"), heureLocale: 22, dureeS: secondes, issue: "validee", etapes: {}, photos: 4, tirages: 1, brut: {},
      },
    });
    const typeModule = await prisma.typeModulePaiement.findFirstOrThrow();
    await prisma.transaction.create({
      data: {
        borneId: borneS12, transactionIdModule: `${parcoursId}-1`, lieuId: lieuA, horodatage: fin, offsetMinutes: 60, jourLocal: new Date("2026-11-05T00:00:00Z"),
        montantTtcCents: 350, tauxTvaBp: 2000, montantHtCents: 292, statut: "ACCEPTEE", typeModuleId: typeModule.id, moyenPaiement: "CB", produitCode: "PHOTO", nbTirages: 1,
        logicielVersion: "2.0.3495", importId: lot.id,
      },
    });
    return { parcoursId, venteId: await venteId(`${parcoursId}-1`) };
  };
  const photoBooth = (uuid: string, borne: string, date: string, type = "photo") => ({ uuid, borne, date_photo: date, type_media: type, url_photo: null, url_vignette: null, count_print: 1, test: false });

  it("vente booth sans photo_uuid : retrouvé chez Booth par l'heure du parcours, gardé dans le parcours, demandé une seule fois", async () => {
    const trouvee = "e5f6".repeat(16);
    const avec = await seanceSansUuid("BTH002", "2026-11-05T21:30:00Z", 90);
    const sans = await seanceSansUuid("BTH003", "2026-11-05T21:40:00Z", 60);
    const liste = {
      total: 4, page: 1, par_page: 100,
      photos: [
        photoBooth("aaaa".repeat(16), "S12", "2026-11-05 22:30:45", "video"), // même séance, mais la photo passe avant
        photoBooth(trouvee, "S12", "2026-11-05 22:30:40"), // dans la séance BTH002 (22:30:00 → 22:31:30, heure de Paris)
        photoBooth("bbbb".repeat(16), "S12", "2026-11-05 22:35:00"), // entre deux séances
        photoBooth("cccc".repeat(16), "S99", "2026-11-05 22:40:10"), // autre borne pendant BTH003
      ],
    };

    reponseBooth(liste);
    const d = (await admin.get(`/api/ventes/${avec.venteId}`).expect(200)).body;
    expect(d).toMatchObject({ photoBooth: true, photoUuid: trouvee, photoUrl: `https://booth.exemple.fr/p-vignette/LIBM/${trouvee}`, lienBooth: `https://booth.exemple.fr/p/LIBM/${trouvee}` });
    expect(appels).toHaveLength(1);
    expect(Object.fromEntries(appels[0].url.searchParams)).toEqual({ code: "LIBM", bornes: "S12", du: "2026-11-05 22:30:00", au: "2026-11-05 22:31:30", page: "1", par_page: "100" });
    expect(appels[0].jeton).toBe("secret-booth");
    expect((await prisma.parcours.findFirstOrThrow({ where: { parcoursId: avec.parcoursId } })).photoUuid).toBe(trouvee);

    // Séance sans photo chez Booth : reste une séance booth (jamais rapprochée d'une photo de la Régie), la raison le dit
    reponseBooth(liste);
    const s = (await admin.get(`/api/ventes/${sans.venteId}`).expect(200)).body;
    expect(s).toMatchObject({ photoBooth: true, photoUrl: null, lienBooth: null, media: null, raisonSansPhoto: "Photo pas trouvée chez Booth (événement booth LIBM)" });
    expect(appels).toHaveLength(1);
    expect((await prisma.parcours.findFirstOrThrow({ where: { parcoursId: sans.parcoursId } })).photoUuid).toBeNull();

    // Ensuite, plus d'appel : l'une est gardée dans le parcours, l'autre n'est redemandée qu'après 10 minutes
    reponseBooth(liste);
    const lignes = (await admin.get(`/api/ventes?lieuId=${lieuA}&type=tout&cartes=toutes`).expect(200)).body.lignes;
    const ligne = (id: string) => lignes.find((l: { transactionIdModule: string }) => l.transactionIdModule === id);
    expect(ligne(`${avec.parcoursId}-1`)).toMatchObject({ photoBooth: true, photoUrl: `https://booth.exemple.fr/p-vignette/LIBM/${trouvee}` });
    expect(ligne(`${sans.parcoursId}-1`)).toMatchObject({ photoBooth: true, photoUrl: null, raisonSansPhoto: "Photo pas trouvée chez Booth (événement booth LIBM)" });
    expect(appels).toHaveLength(0);
  });

  it("Booth en panne pendant la recherche : la vente s'affiche quand même, sans photo", async () => {
    const v = await seanceSansUuid("BTH004", "2026-11-05T21:45:00Z", 60);
    reponseBooth("erreur", 500);
    const d = (await admin.get(`/api/ventes/${v.venteId}`).expect(200)).body;
    expect(d).toMatchObject({ photoBooth: true, photoUrl: null, raisonSansPhoto: "Photo pas trouvée chez Booth (événement booth LIBM)" });
    expect(appels).toHaveLength(1);
    // Pas configuré (secret absent) : aucun appel
    delete process.env.BOOTH_API_TOKEN;
    const autre = await seanceSansUuid("BTH005", "2026-11-05T21:50:00Z", 60);
    reponseBooth({ total: 0, page: 1, par_page: 100, photos: [] });
    expect((await admin.get(`/api/ventes/${autre.venteId}`).expect(200)).body.photoBooth).toBe(true);
    expect(appels).toHaveLength(0);
  });

  it("sans photo_uuid, un code qui n'est pas programmé comme booth (événement de la Régie supprimé) n'est pas cherché chez Booth", async () => {
    const v = await seanceSansUuid("BTH007", "2026-11-05T21:55:00Z", 60);
    await prisma.parcours.updateMany({ where: { parcoursId: v.parcoursId }, data: { evenement: "RZZZ" } });
    reponseBooth({ total: 0, page: 1, par_page: 100, photos: [] });
    const d = (await admin.get(`/api/ventes/${v.venteId}`).expect(200)).body;
    expect(d.photoBooth).toBe(false);
    expect(d.raisonSansPhoto).not.toMatch(/Booth/);
    expect(appels).toHaveLength(0);
  });

  // C260 (08/12/2026) : la borne envoie un UUID de 32 hexadécimaux sans tirets, que Booth garde ainsi. Avec tirets, Booth
  // répond 404 (la case « ? » restait affichée) : la Régie le garde donc sans tirets, elle aussi.
  // C260 (05/12/2026) : la borne date le parcours au début de la séance et la vente au paiement. Séance commencée à 13:16
  // et payée après minuit : parcours de la veille (…-20261105-…), ventes du lendemain (…-20261106-…-1, -2).
  it("séance payée après minuit : la vente retrouve le parcours daté de la veille (aperçu, paiements, galerie)", async () => {
    const uuid = "341db0754939443092c9bc77ef2ec6dd";
    const lot = await prisma.importLot.create({ data: { source: "API", type: "PARCOURS", payloadSha256: "5".repeat(64), payload: {}, statut: "OK" } });
    await prisma.parcours.create({
      data: {
        borneId: borneS12, parcoursId: "S12-20261105-VEVNQF", importId: lot.id, lieuId: lieuA, evenement: "LIBM", kit: "nightlife", photoUuid: uuid,
        debut: new Date("2026-11-05T12:16:35Z"), fin: new Date("2026-11-05T23:46:05Z"), jourLocal: new Date("2026-11-05T00:00:00Z"), heureLocale: 13,
        dureeS: 41370, issue: "validee", etapes: {}, photos: 1, tirages: 2, brut: {},
      },
    });
    const typeModule = await prisma.typeModulePaiement.findFirstOrThrow();
    for (const [n, h] of [[1, "2026-11-05T23:43:10Z"], [2, "2026-11-05T23:45:40Z"]] as const)
      await prisma.transaction.create({
        data: {
          borneId: borneS12, transactionIdModule: `S12-20261106-VEVNQF-${n}`, lieuId: lieuA, horodatage: new Date(h), offsetMinutes: 60, jourLocal: new Date("2026-11-06T00:00:00Z"),
          montantTtcCents: 350, tauxTvaBp: 2000, montantHtCents: 292, statut: "ACCEPTEE", typeModuleId: typeModule.id, moyenPaiement: "CB", produitCode: "PHOTO", nbTirages: 1,
          logicielVersion: "2.0.3495", importId: lot.id,
        },
      });
    const d = (await admin.get(`/api/ventes/${await venteId("S12-20261106-VEVNQF-2")}`).expect(200)).body;
    expect(d).toMatchObject({
      photoBooth: true, photoUrl: `https://booth.exemple.fr/p-vignette/LIBM/${uuid}`,
      parcours: { parcoursId: "S12-20261105-VEVNQF", evenement: "LIBM", photoUuid: uuid },
    });
    expect(d.seance.paiements.map((p: { transactionIdModule: string }) => p.transactionIdModule)).toEqual(["S12-20261106-VEVNQF-1", "S12-20261106-VEVNQF-2"]);
    expect(appels).toHaveLength(0);

    // Galerie : la photo de Booth est marquée vendue
    reponseBooth({ total: 1, page: 1, par_page: 48, photos: [photoBooth(uuid, "S12", "2026-11-06 00:42:55")] });
    const g = (await alice.get(`/api/lieux/${lieuA}/medias/booth/${creneau}`).expect(200)).body;
    expect(g.photos[0]).toMatchObject({ uuid, vendue: true });
  });

  it("UUID de 32 caractères : gardé sans tirets comme chez Booth (aperçu, photo retrouvée, galerie)", async () => {
    const compact = "25895771d5874da9a0dd8ef131153e88";
    const autre = "0f8c1c2e5b7a4c1e9d2a3f4b5c6d7e8f";
    const photos = [photoBooth(compact, "S12", "2026-11-05 23:00:20"), photoBooth(autre, "S12", "2026-11-05 23:10:20")];

    // photo_uuid envoyé par la borne, enregistré tel quel (sans tirets) dans la vente et le parcours
    const envoye = await seanceSansUuid("BTH008", "2026-11-05T22:00:00Z", 60);
    await prisma.parcours.updateMany({ where: { parcoursId: envoye.parcoursId }, data: { photoUuid: compact } });
    await prisma.transaction.updateMany({ where: { transactionIdModule: `${envoye.parcoursId}-1` }, data: { pikcloudUuid: compact } });
    reponseBooth({ total: 0, page: 1, par_page: 100, photos: [] });
    expect((await admin.get(`/api/ventes/${envoye.venteId}`).expect(200)).body).toMatchObject({
      photoBooth: true, photoUrl: `https://booth.exemple.fr/p-vignette/LIBM/${compact}`, lienBooth: `https://booth.exemple.fr/p/LIBM/${compact}`,
    });
    expect(appels).toHaveLength(0);

    // Retrouvé chez Booth par l'heure : écrit sans tirets dans le parcours
    const retrouve = await seanceSansUuid("BTH009", "2026-11-05T22:10:00Z", 60);
    reponseBooth({ total: 2, page: 1, par_page: 100, photos });
    expect((await admin.get(`/api/ventes/${retrouve.venteId}`).expect(200)).body.photoUrl).toBe(`https://booth.exemple.fr/p-vignette/LIBM/${autre}`);
    expect((await prisma.parcours.findFirstOrThrow({ where: { parcoursId: retrouve.parcoursId } })).photoUuid).toBe(autre);

    // Galerie : les photos de Booth (sans tirets) retrouvent leurs ventes
    reponseBooth({ total: 2, page: 1, par_page: 48, photos });
    const g = (await alice.get(`/api/lieux/${lieuA}/medias/booth/${creneau}`).expect(200)).body;
    expect(g.photos.map((p: { uuid: string; vendue: boolean; lienBooth: string }) => [p.uuid, p.vendue, p.lienBooth])).toEqual([
      [compact, true, `https://booth.exemple.fr/p/LIBM/${compact}`],
      [autre, true, `https://booth.exemple.fr/p/LIBM/${autre}`],
    ]);
  });

  it("galerie : une photo relie la séance sans photo_uuid de sa vente, marquée vendue", async () => {
    const v = await seanceSansUuid("BTH006", "2026-11-05T21:50:00Z", 60);
    const uuid = "d7e8".repeat(16);
    reponseBooth({ total: 1, page: 1, par_page: 48, photos: [photoBooth(uuid, "S12", "2026-11-05 22:50:30")] });
    const r = (await alice.get(`/api/lieux/${lieuA}/medias/booth/${creneau}`).expect(200)).body;
    expect(r.photos[0]).toMatchObject({ uuid, vendue: true });
    expect((await prisma.parcours.findFirstOrThrow({ where: { parcoursId: v.parcoursId } })).photoUuid).toBe(uuid);
  });

  it("Booth pas à jour, en panne ou pas configuré : erreur claire ; créneau d'un autre lieu, lieu hors périmètre ou sans medias.view : 404", async () => {
    reponseBooth("<html>Page introuvable</html>", 404);
    expect((await alice.get(`/api/lieux/${lieuA}/medias/booth/${creneau}`).expect(502)).body.error).toBe("BOOTH_INDISPONIBLE");
    reponseBooth({ photos: "pas une liste" });
    expect((await alice.get(`/api/lieux/${lieuA}/medias/booth/${creneau}`).expect(502)).body.error).toBe("BOOTH_INDISPONIBLE");
    delete process.env.BOOTH_API_TOKEN;
    expect((await alice.get(`/api/lieux/${lieuA}/medias/booth/${creneau}`).expect(503)).body.error).toBe("BOOTH_NON_CONFIGURE");

    await bob.get(`/api/lieux/${lieuA}/medias/booth/${creneau}`).expect(404); // pas son lieu : introuvable pour lui
    await alice.get(`/api/lieux/${lieuB}/medias/booth/${creneau}`).expect(404); // lieu B : pas à Alice
    await admin.get(`/api/lieux/${lieuB}/medias/booth/${creneau}`).expect(404); // créneau du lieu A demandé sur le lieu B
    await tech.get(`/api/lieux/${lieuA}/medias/booth/${creneau}`).expect(404); // comme la galerie du lieu
  });
});
