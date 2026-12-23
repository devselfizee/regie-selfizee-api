import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/lib/prisma.js";
import { ecrireBuffer } from "../src/lib/stockage.js";
import { initialiserReferentiel } from "../src/referentiel/initial.js";
import { signature } from "../src/souvenir/jeton.js";
import { cheminBooth, codeAffiche, jetonPhoto, finAnnoncee, galerieOuverte, normaliserCodeGalerie, nouveauCode } from "../src/galeries/galerie.js";
import { oublierListesBooth } from "../src/lib/photosBooth.js";
import { viderBase } from "./aide.js";

// Galerie client d'un événement (galerie.selfizee.fr, docs/galerie-client.md) : création et partage depuis la Régie,
// accès par code, galerie vue par le serveur de la page souvenir, fichiers sur URL signée. Base de test réelle ;
// les mails ne partent pas (envoi simulé).

const mails = vi.hoisted(() => ({ envois: [] as { a: string; sujet: string; html: string; texte?: string }[], reponse: null as string | null }));
vi.mock("../src/lib/envoi.js", () => ({
  emailConfigure: () => true,
  envoyerEmail: async (a: string, sujet: string, html: string, _pj: unknown[] = [], options: { texte?: string } = {}) => {
    mails.envois.push({ a, sujet, html, texte: options.texte });
    return mails.reponse;
  },
}));

const { creerApp } = await import("../src/app.js");
const app = creerApp();
const SECRET = "secret-de-test-souvenir";
const DROIT = "app.access,medias.galerie_partager";

const en = (email: string | null, droits?: string) => {
  const r = (req: request.Test) => {
    if (email) req.set("X-Dev-Utilisateur", email);
    return droits ? req.set("X-Dev-Droits", droits) : req;
  };
  return {
    get: (url: string) => r(request(app).get(url)),
    post: (url: string) => r(request(app).post(url)),
    patch: (url: string) => r(request(app).patch(url)),
  };
};
const admin = en(null);
const alice = en("alice@test.fr", DROIT);
// Serveur de la page souvenir (galerie.selfizee.fr) : secret partagé
const serveur = {
  get: (url: string) => request(app).get(url).set("X-Souvenir-Token", SECRET),
  post: (url: string) => request(app).post(url).set("X-Souvenir-Token", SECRET),
};

/** Jour de Paris dans n jours (AAAA-MM-JJ) */
const dansJours = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date(Date.now() + n * 86_400_000));

let dossier: string;
let photoJpeg: Buffer;
const video = Buffer.alloc(2048, 9);
let lieuA: number;
let lieuB: number;
let evtA: number;
let evtNoel: number;
let evtB: number;
const ids: Record<string, string> = {};

beforeAll(async () => {
  dossier = await mkdtemp(join(tmpdir(), "regie-galeries-"));
  process.env.MEDIAS_DIR = dossier;
  process.env.SOUVENIR_API_SECRET = SECRET;
  photoJpeg = await sharp({ create: { width: 2400, height: 1800, channels: 3, background: "#3366cc" } }).jpeg().toBuffer();
});
afterAll(async () => {
  await rm(dossier, { recursive: true, force: true });
  await prisma.$disconnect();
});

type Fichier = "image" | "video" | "gif" | "aucun";
async function media(nom: string, o: { evtId: number; lieuId: number; code: string; type: string; datePhoto: string; fichier?: Fichier; test?: boolean }) {
  const lot = await prisma.importLot.create({ data: { source: "API", type: "MEDIAS", payloadSha256: "0".repeat(64), payload: {}, statut: "OK" } });
  const fichier = o.fichier ?? "image";
  const m = await prisma.media.create({
    data: {
      codeEvent: o.code, filename: `2026_12_19_22_00_00_${nom}`, configEvenementId: o.evtId, lieuId: o.lieuId, borneIdentifiant: "S12", typeMedia: o.type,
      importId: lot.id, test: o.test ?? false, datePhoto: new Date(o.datePhoto), dataStatut: "TELECHARGE", mediaStatut: fichier === "aucun" ? "A_TELECHARGER" : "TELECHARGE",
    },
  });
  if (fichier !== "aucun") {
    const d = m.uuid.slice(0, 2);
    const ext = fichier === "video" ? "mp4" : fichier === "gif" ? "gif" : "jpg";
    await ecrireBuffer(`${d}/${m.uuid}.${ext}`, fichier === "video" ? video : photoJpeg);
    const vignette = fichier === "video" ? null : `${d}/${m.uuid}.vignette.jpg`;
    if (vignette) await ecrireBuffer(vignette, await sharp(photoJpeg).resize({ width: 480 }).jpeg().toBuffer());
    await prisma.media.update({ where: { id: m.id }, data: { mediaChemin: `${d}/${m.uuid}.${ext}`, vignetteChemin: vignette } });
  }
  ids[nom] = m.uuid;
}

/** Une vraie vente (CB, 7,31 €) de la borne au lieu donné ; pikcloudUuid : le photo_uuid de la séance, s'il est envoyé */
async function vente(borneId: number, id: string, horodatage: string, pikcloudUuid: string | null, lieuId: number) {
  const typeModule = await prisma.typeModulePaiement.findFirstOrThrow();
  const lot = await prisma.importLot.create({ data: { source: "API", type: "TRANSACTIONS", payloadSha256: "1".repeat(64), payload: {}, statut: "OK" } });
  await prisma.transaction.create({
    data: {
      borneId, transactionIdModule: id, lieuId, horodatage: new Date(horodatage), offsetMinutes: 60, jourLocal: new Date(`${horodatage.slice(0, 10)}T00:00:00Z`),
      montantTtcCents: 731, tauxTvaBp: 2000, montantHtCents: 609, statut: "ACCEPTEE", typeModuleId: typeModule.id, moyenPaiement: "CB",
      pikcloudUuid, produitCode: "PHOTO", nbTirages: 1, logicielVersion: "1.9.5", importId: lot.id,
    },
  });
}

beforeEach(async () => {
  mails.envois = [];
  mails.reponse = null;
  await viderBase();
  await initialiserReferentiel();
  const bar = await prisma.refValeur.findFirstOrThrow({ where: { categorie: "TYPE_LIEU", code: "BAR" } });
  const [a, b] = await Promise.all([
    prisma.user.create({ data: { email: "alice@test.fr", nom: "Martin", prenom: "Alice", role: "COMMERCIAL" } }),
    prisma.user.create({ data: { email: "bob@test.fr", nom: "Durand", prenom: "Bob", role: "COMMERCIAL" } }),
  ]);
  lieuA = (await prisma.lieu.create({ data: { raisonSociale: "A", enseigne: "Le Grand Salon", ville: "Bordeaux", typeLieuId: bar.id, commercialId: a.id } })).id;
  lieuB = (await prisma.lieu.create({ data: { raisonSociale: "B", enseigne: "Le B", typeLieuId: bar.id, commercialId: b.id } })).id;
  evtA = (await prisma.configEvenement.create({ data: { lieuId: lieuA, code: "RAAA", motDePasseTableau: "1", reglages: {} } })).id;
  evtNoel = (await prisma.configEvenement.create({ data: { lieuId: lieuA, habituel: false, nom: "Soirée de Noël 2026", code: "RAAB", motDePasseTableau: "1", reglages: {} } })).id;
  evtB = (await prisma.configEvenement.create({ data: { lieuId: lieuB, code: "RBBB", motDePasseTableau: "1", reglages: {} } })).id;

  await media("photo1", { evtId: evtNoel, lieuId: lieuA, code: "RAAB", type: "photo", datePhoto: "2026-12-19T21:00:00Z" });
  await media("multi2", { evtId: evtNoel, lieuId: lieuA, code: "RAAB", type: "multipose", datePhoto: "2026-12-20T00:47:00Z" });
  await media("video3", { evtId: evtNoel, lieuId: lieuA, code: "RAAB", type: "video", datePhoto: "2026-12-19T22:00:00Z", fichier: "video" });
  await media("gif4", { evtId: evtNoel, lieuId: lieuA, code: "RAAB", type: "gif-multipose", datePhoto: "2026-12-19T23:00:00Z", fichier: "gif" });
  await media("test5", { evtId: evtNoel, lieuId: lieuA, code: "RAAB", type: "photo", datePhoto: "2026-12-19T21:30:00Z", test: true });
  await media("attente6", { evtId: evtNoel, lieuId: lieuA, code: "RAAB", type: "photo", datePhoto: "2026-12-19T21:40:00Z", fichier: "aucun" });
  await media("habituel7", { evtId: evtA, lieuId: lieuA, code: "RAAA", type: "photo", datePhoto: "2026-12-18T21:00:00Z" });
  await media("b8", { evtId: evtB, lieuId: lieuB, code: "RBBB", type: "photo", datePhoto: "2026-12-18T21:00:00Z" });
});

const url = (id = evtNoel, sorte = "evenement") => `/api/galeries/${sorte}/${id}`;
/** Crée la galerie de l'événement de Noël ; rend la vue de la Régie et la clé du lien */
async function creer() {
  const g = (await admin.post(url()).expect(201)).body.galerie;
  return { g, cle: g.lien.split("/g/")[1] as string };
}

describe("galerie client : la Régie", () => {
  it("création idempotente : lien à clé longue, code de 8 caractères, message proposé ; tracée", async () => {
    expect((await admin.get(url()).expect(200)).body).toEqual({ galerie: null });
    const { g, cle } = await creer();
    expect(cle).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(g).toMatchObject({
      lien: `https://galerie-dev.selfizee.fr/g/${cle}`, active: true, ouverte: true, finLe: null, visites: 0, telechargements: 0, envois: [],
      sujet: "Vos photos : Soirée de Noël 2026",
    });
    expect(g.code).toMatch(/^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    expect(g.messageParDefaut).toContain("« Soirée de Noël 2026 » sont en ligne");
    // Deuxième clic : la même galerie
    expect((await admin.post(url()).expect(200)).body.galerie.lien).toBe(g.lien);
    expect((await admin.get(url()).expect(200)).body.galerie.code).toBe(g.code);
    expect(await prisma.auditLog.count({ where: { entite: "galerie_client", action: "CREATION" } })).toBe(1);
  });

  it("droits : medias.galerie_partager, sur les lieux de son périmètre ; événement inconnu introuvable", async () => {
    await en("alice@test.fr", "app.access,medias.view,medias.manage").post(url()).expect(403);
    await en("alice@test.fr", "app.access,medias.view").get(url()).expect(403);
    await alice.post(url()).expect(201);
    await alice.get(url(evtB)).expect(404);
    await alice.post(url(evtB)).expect(404);
    await admin.post(url(evtB + evtA + evtNoel)).expect(404);
    await admin.get("/api/galeries/autre/1").expect(404);
  });

  it("date de fin (pas dans le passé), désactivation, nouveau lien et nouveau code", async () => {
    const { g, cle } = await creer();
    await admin.patch(url()).send({ finLe: dansJours(-1) }).expect(400);
    expect((await admin.patch(url()).send({ finLe: dansJours(30) }).expect(200)).body.galerie).toMatchObject({ finLe: dansJours(30), ouverte: true });
    expect((await admin.patch(url()).send({ active: false }).expect(200)).body.galerie).toMatchObject({ active: false, ouverte: false, finLe: dansJours(30) });
    expect((await admin.patch(url()).send({ active: true, finLe: null }).expect(200)).body.galerie).toMatchObject({ active: true, finLe: null });

    const r = (await admin.post(`${url()}/renouveler`).expect(200)).body.galerie;
    expect(r.lien).not.toBe(g.lien);
    expect(r.code).not.toBe(g.code);
    // Les anciens ne mènent plus nulle part
    await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(404);
    await serveur.post("/souvenir/v1/galeries/acces").send({ code: g.code }).expect(404);
    await admin.patch(url(evtA)).send({ active: false }).expect(404); // pas encore de galerie
  });

  it("partage par e-mail : un mail par adresse, copie à l'expéditeur, envoi gardé ; galerie fermée : refusé", async () => {
    const { g } = await creer();
    const message = "Bonjour,\r\n\r\nVoici vos photos <b>!</b>\r\nÀ bientôt";
    const r = await alice
      .post(`${url()}/envois`)
      .send({ destinataires: ["CSE@exemple.fr", "marie@exemple.fr", "cse@exemple.fr"], message, copie: true })
      .expect(201);
    expect(r.body.echecs).toBe(0);
    expect(mails.envois.map((m) => m.a)).toEqual(["cse@exemple.fr", "marie@exemple.fr", "alice@test.fr"]);
    const m = mails.envois[0];
    expect(m.sujet).toBe("Vos photos : Soirée de Noël 2026");
    expect(m.html).toContain(g.lien);
    expect(m.html).toContain(g.code);
    expect(m.html).toContain("Voici vos photos &lt;b&gt;!&lt;/b&gt;<br>À bientôt");
    expect(m.html).not.toContain("conservés 90 jours");
    expect(m.texte).toContain(`Voir la galerie : ${g.lien}`);
    expect(r.body.galerie.envois).toEqual([expect.objectContaining({ destinataires: ["cse@exemple.fr", "marie@exemple.fr"], erreur: null, par: "Alice Martin" })]);

    // Date de fin : rappelée dans le mail
    mails.envois = [];
    await admin.patch(url()).send({ finLe: "2099-12-28" }).expect(200);
    await admin.post(`${url()}/envois`).send({ destinataires: ["cse@exemple.fr"], message: "Bonjour" }).expect(201);
    expect(mails.envois).toHaveLength(1);
    expect(mails.envois[0].html).toContain("Disponible jusqu&#39;au 28 décembre 2099.");

    // Rien n'est parti : 502, l'échec est gardé
    mails.reponse = "Mailjet 401";
    await admin.post(`${url()}/envois`).send({ destinataires: ["cse@exemple.fr"], message: "Bonjour" }).expect(502);
    const envois = await prisma.galerieEnvoi.findMany({ orderBy: { id: "asc" } });
    expect(envois).toHaveLength(3);
    expect(envois[2].erreur).toBe("cse@exemple.fr : Mailjet 401");

    await admin.post(`${url()}/envois`).send({ destinataires: [], message: "Bonjour" }).expect(400);
    await admin.post(`${url()}/envois`).send({ destinataires: ["pas-une-adresse"], message: "Bonjour" }).expect(400);
    await admin.post(`${url()}/envois`).send({ destinataires: ["a@b.fr"], message: "   " }).expect(400);
    await admin.patch(url()).send({ active: false }).expect(200);
    await admin.post(`${url()}/envois`).send({ destinataires: ["a@b.fr"], message: "Bonjour" }).expect(409);
  });
});

describe("galerie client : le visiteur (serveur de galerie.selfizee.fr)", () => {
  it("code d'accès : secret exigé, saisie tolérante ; inconnu 404, galerie fermée 410", async () => {
    const { g, cle } = await creer();
    await request(app).post("/souvenir/v1/galeries/acces").send({ code: g.code }).expect(401);
    expect((await serveur.post("/souvenir/v1/galeries/acces").send({ code: ` ${g.code.replace("-", "").toLowerCase()} ` }).expect(200)).body).toEqual({ cle });
    await serveur.post("/souvenir/v1/galeries/acces").send({ code: "AAAA-AAAA" }).expect(404);
    await serveur.post("/souvenir/v1/galeries/acces").send({ code: "RAAB" }).expect(404); // le code de l'événement n'ouvre rien
    await admin.patch(url()).send({ active: false }).expect(200);
    await serveur.post("/souvenir/v1/galeries/acces").send({ code: g.code }).expect(410);
  });

  it("la galerie : titre, lieu, compteurs, médias visibles seulement, plus récents d'abord ; filtre par type ; ordre", async () => {
    const { cle } = await creer();
    await request(app).get(`/souvenir/v1/galeries/${cle}`).expect(401);
    const r = (await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(200)).body;
    expect(r).toMatchObject({
      galerie: { titre: "Soirée de Noël 2026", lieu: "Le Grand Salon", ville: "Bordeaux", code: "RAAB", booth: false, finLe: null },
      total: 4, page: 1, parPage: 48, compteurs: { photo: 2, video: 1, gif: 1 }, du: "2026-12-19", au: "2026-12-20",
    });
    expect(r.medias.map((m: { id: string }) => m.id)).toEqual([ids.multi2, ids.gif4, ids.video3, ids.photo1]);
    expect(r.medias.map((m: { type: string }) => m.type)).toEqual(["photo", "gif", "video", "photo"]);
    const videoM = r.medias[2];
    expect(videoM.vignette).toBeNull(); // la page montre la vidéo elle-même
    expect(videoM.ecran).toMatch(new RegExp(`/souvenir/v1/galeries/f/\\d+/${ids.video3}/e\\?exp=\\d+&sig=`));
    expect(JSON.stringify(r.medias)).not.toContain(cle); // la clé de la galerie n'est dans aucune adresse de fichier

    const v = (await serveur.get(`/souvenir/v1/galeries/${cle}?type=video`).expect(200)).body;
    expect(v).toMatchObject({ total: 1, compteurs: { photo: 2, video: 1, gif: 1 } });
    const a = (await serveur.get(`/souvenir/v1/galeries/${cle}?ordre=ancien&type=photo`).expect(200)).body;
    expect(a.medias.map((m: { id: string }) => m.id)).toEqual([ids.photo1, ids.multi2]);
    await serveur.get(`/souvenir/v1/galeries/${cle}?type=tout`).expect(400);

    // Habituel du lieu, sans nom : le nom du lieu
    const h = (await admin.post(url(evtA)).expect(201)).body.galerie;
    expect((await serveur.get(`/souvenir/v1/galeries/${h.lien.split("/g/")[1]}`).expect(200)).body.galerie.titre).toBe("Le Grand Salon");
  });

  it("date de fin annoncée à 7 jours ; passée ou galerie désactivée : 410 ; clé inconnue : 404", async () => {
    const { cle } = await creer();
    await admin.patch(url()).send({ finLe: dansJours(10) }).expect(200);
    expect((await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(200)).body.galerie.finLe).toBeNull();
    await admin.patch(url()).send({ finLe: dansJours(7) }).expect(200);
    expect((await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(200)).body.galerie.finLe).toBe(dansJours(7));
    await admin.patch(url()).send({ finLe: dansJours(0) }).expect(200);
    await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(200); // dernier jour : encore ouverte
    await prisma.galerieClient.updateMany({ data: { finLe: new Date(`${dansJours(-1)}T00:00:00Z`) } });
    await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(410);
    await prisma.galerieClient.updateMany({ data: { finLe: null, active: false } });
    await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(410);
    await serveur.get(`/souvenir/v1/galeries/${"x".repeat(22)}`).expect(404);
    await serveur.get("/souvenir/v1/galeries/court").expect(404);
  });

  it("visites comptées à la demande de la page", async () => {
    const { cle } = await creer();
    await serveur.post(`/souvenir/v1/galeries/${cle}/visite`).expect(204);
    await serveur.post(`/souvenir/v1/galeries/${cle}/visite`).expect(204);
    const g = (await admin.get(url()).expect(200)).body.galerie;
    expect(g.visites).toBe(2);
    expect(g.derniereVisite).not.toBeNull();
  });

  it("fichiers signés : vignette, grand format réduit, vidéo par morceaux, téléchargement compté ; rien hors de la galerie", async () => {
    const { cle } = await creer();
    const r = (await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(200)).body;
    const chemin = (u: string) => u.replace(/^https?:\/\/[^/]+/, "");
    const photo = r.medias.find((m: { id: string }) => m.id === ids.photo1);
    const videoM = r.medias.find((m: { id: string }) => m.id === ids.video3);

    const vign = await request(app).get(chemin(photo.vignette)).buffer(true).expect(200);
    expect(vign.headers["content-type"]).toBe("image/jpeg");
    expect(vign.headers["x-robots-tag"]).toBe("noindex");
    expect(vign.headers["access-control-allow-origin"]).toBe("*"); // partage de la photo depuis la page
    const ecran = await request(app).get(chemin(photo.ecran)).buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on("data", (c: Buffer) => b.push(c)); res.on("end", () => cb(null, Buffer.concat(b))); }).expect(200);
    expect((await sharp(ecran.body as Buffer).metadata()).width).toBe(1600);

    const morceau = await request(app).get(chemin(videoM.ecran)).set("Range", "bytes=0-99").expect(206);
    expect(morceau.headers["content-type"]).toBe("video/mp4");
    expect(morceau.headers["content-range"]).toBe(`bytes 0-99/${video.length}`);

    const t = await request(app).get(chemin(photo.telechargement)).expect(200);
    expect(t.headers["content-disposition"]).toBe(`attachment; filename="selfizee-RAAB-2026_12_19_22_00_00_photo1.jpg"`);
    await request(app).get(chemin(videoM.telechargement)).set("Range", "bytes=100-").expect(206); // suite : pas recomptée
    expect((await admin.get(url()).expect(200)).body.galerie.telechargements).toBe(1);

    // Signature faussée, média d'un autre événement (même bien signé), test, galerie désactivée : 404
    await request(app).get(chemin(photo.ecran).replace(/sig=[^&]+/, "sig=faux")).expect(404);
    const gid = (await prisma.galerieClient.findUniqueOrThrow({ where: { cle } })).id;
    const signe = (uuid: string) => {
      const c = `/galeries/f/${gid}/${uuid}/e`;
      const { exp, sig } = signature(c, 60);
      return `/souvenir/v1${c}?exp=${exp}&sig=${sig}`;
    };
    await request(app).get(signe(ids.habituel7)).expect(404);
    await request(app).get(signe(ids.b8)).expect(404);
    await request(app).get(signe(ids.test5)).expect(404);
    await request(app).get(signe(ids.photo1)).expect(200);
    await admin.patch(url()).send({ active: false }).expect(200);
    await request(app).get(signe(ids.photo1)).expect(404);
  });
});

describe("galerie client : lien de partage d'une photo", () => {
  const chemin = (u: string) => u.replace(/^https?:\/\/[^/]+/, "");

  it("cette photo seule, sans la clé de la galerie ; refusé si faussé, d'un autre événement, après un nouveau lien ; 410 galerie fermée", async () => {
    const { cle } = await creer();
    const g = await prisma.galerieClient.findUniqueOrThrow({ where: { cle } });
    const photo = (await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(200)).body.medias.find((m: { id: string }) => m.id === ids.photo1);
    expect(photo.partage).toMatch(/^[0-9a-z]+\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{22}$/);
    expect(photo.partage).not.toContain(cle);

    const p = (await serveur.get(`/souvenir/v1/galeries/photo/${photo.partage}`).expect(200)).body;
    expect(p).toMatchObject({ galerie: { titre: "Soirée de Noël 2026" }, media: { id: ids.photo1, type: "photo", partage: photo.partage } });
    expect(Object.keys(p.galerie).sort()).toEqual(["lieu", "titre", "ville"]);
    expect(JSON.stringify(p)).not.toContain(cle);
    await request(app).get(chemin(p.media.ecran)).expect(200); // ses fichiers s'ouvrent

    const [n, id] = photo.partage.split(".");
    await request(app).get(`/souvenir/v1/galeries/photo/${photo.partage}`).expect(401); // seul le serveur de la page
    await serveur.get(`/souvenir/v1/galeries/photo/${n}.${id}.${"A".repeat(22)}`).expect(404);
    await serveur.get(`/souvenir/v1/galeries/photo/${jetonPhoto(g, ids.b8)}`).expect(404); // bien signé, mais pas dans cet événement
    await serveur.get(`/souvenir/v1/galeries/photo/n'importe-quoi`).expect(404);

    // Nouveau lien dans la Régie : les photos partagées avant ne s'ouvrent plus
    await admin.post(`${url()}/renouveler`).expect(200);
    await serveur.get(`/souvenir/v1/galeries/photo/${photo.partage}`).expect(404);
    const g2 = await prisma.galerieClient.findUniqueOrThrow({ where: { id: g.id } });
    const jeton = jetonPhoto(g2, ids.photo1)!;
    await serveur.get(`/souvenir/v1/galeries/photo/${jeton}`).expect(200);
    await admin.patch(url()).send({ active: false }).expect(200);
    await serveur.get(`/souvenir/v1/galeries/photo/${jeton}`).expect(410);
  });
});

describe("galerie client : photos achetées", () => {
  it("pastille et filtre « Achetées » : séance payée par son lien ou par l'heure, ventes du lieu seulement, jamais le prix", async () => {
    const { cle } = await creer();
    const gamme = await prisma.gamme.findUniqueOrThrow({ where: { code: "SPHERIK" } });
    const borne = (await prisma.borne.create({ data: { identifiant: "S12", gammeId: gamme.id } })).id;
    const uuid1 = "a1b2".repeat(8);
    const uuid2 = "c3d4".repeat(8);
    await prisma.media.update({ where: { uuid: ids.photo1 }, data: { photoUuid: uuid1, borneId: borne } });
    await prisma.media.update({ where: { uuid: ids.multi2 }, data: { photoUuid: uuid2, borneId: borne } });
    await prisma.media.update({ where: { uuid: ids.gif4 }, data: { borneId: borne } });
    // photo1 : vente reliée par le photo_uuid ; gif4 : vente sans photo_uuid, 2 min après la prise de vue sur la même
    // borne (rapprochée par l'heure) ; multi2 : vente d'un autre lieu, pas pour cette galerie
    await vente(borne, "S12-20261219-AAAAAA-1", "2026-12-19T21:03:00Z", uuid1, lieuA);
    await vente(borne, "S12-20261219-BBBBBB-1", "2026-12-19T23:02:00Z", null, lieuA);
    await vente(borne, "S12-20261220-CCCCCC-1", "2026-12-20T00:49:00Z", uuid2, lieuB);

    const r = (await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(200)).body;
    expect(r).toMatchObject({ total: 4, achetees: 2 });
    expect(Object.fromEntries(r.medias.map((m: { id: string; achetee: boolean }) => [m.id, m.achetee]))).toEqual({
      [ids.multi2]: false, [ids.gif4]: true, [ids.video3]: false, [ids.photo1]: true,
    });
    expect(JSON.stringify(r)).not.toMatch(/montant|prix|cents|tirages/i);

    const f = (await serveur.get(`/souvenir/v1/galeries/${cle}?achetees=1`).expect(200)).body;
    expect(f).toMatchObject({ total: 2, achetees: 2, compteurs: { photo: 2, video: 1, gif: 1 } });
    expect(f.medias.map((m: { id: string }) => m.id)).toEqual([ids.gif4, ids.photo1]);
    const fp = (await serveur.get(`/souvenir/v1/galeries/${cle}?achetees=1&type=photo`).expect(200)).body;
    expect(fp.medias.map((m: { id: string }) => m.id)).toEqual([ids.photo1]);

    // Photo partagée seule : rien sur l'achat
    const jeton = r.medias.find((m: { id: string }) => m.id === ids.photo1).partage;
    expect((await serveur.get(`/souvenir/v1/galeries/photo/${jeton}`).expect(200)).body.media).not.toHaveProperty("achetee");
  });
});

describe("galerie client : événement booth", () => {
  const env = { url: process.env.BOOTH_URL, jeton: process.env.BOOTH_API_TOKEN };
  let creneau: number;
  /** Appels à la liste de Booth (les fichiers relayés ne sont pas comptés ici) */
  let appels: URL[];
  let listeBooth: object[];
  let jpeg: Buffer;
  const videoBooth = Buffer.alloc(1000, 7);
  const photoBooth = (uuid: string, date: string, type: string, url: string | null, vignette: string | null, test = false) =>
    ({ uuid, borne: "S12", date_photo: date, type_media: type, url_photo: url, url_vignette: vignette, count_print: null, test });
  /** Corps reçu en entier, en Buffer */
  const binaire = (t: request.Test) =>
    t.buffer(true).parse((res, cb) => {
      const b: Buffer[] = [];
      res.on("data", (c: Buffer) => b.push(c));
      res.on("end", () => cb(null, Buffer.concat(b)));
    });
  const chemin = (u: string) => u.replace(/^https?:\/\/[^/]+/, "");

  beforeAll(async () => {
    jpeg = await sharp({ create: { width: 2400, height: 1600, channels: 3, background: "#c03" } }).jpeg().toBuffer();
  });
  beforeEach(async () => {
    process.env.BOOTH_URL = "https://booth.exemple.fr";
    process.env.BOOTH_API_TOKEN = "secret-booth";
    oublierListesBooth();
    const gamme = await prisma.gamme.findUniqueOrThrow({ where: { code: "SPHERIK" } });
    const borne = await prisma.borne.create({ data: { identifiant: "S12", gammeId: gamme.id } });
    await prisma.affectationBorne.create({ data: { borneId: borne.id, lieuId: lieuA, debut: new Date("2026-01-01T00:00:00Z") } });
    creneau = (
      await prisma.evenementBooth.create({ data: { lieuId: lieuA, code: "LIBM", nom: "Mariage Julie & Tom", dateDebut: new Date("2026-12-19"), dateFin: new Date("2026-12-20"), heureDebut: "18:00", heureFin: "04:00" } })
    ).id;
    appels = [];
    listeBooth = [
      photoBooth("c3d4".repeat(16), "2026-12-19 22:15:12", "photo", "https://cdn.exemple.fr/1.jpg", "https://cdn.exemple.fr/t1.jpg"),
      photoBooth("d4e5".repeat(16), "2026-12-19 23:00:00", "video", "https://cdn.exemple.fr/2.mp4", "https://cdn.exemple.fr/t2.jpg"),
      photoBooth("e5f6".repeat(16), "2026-12-19 23:10:00", "photo", "https://cdn.exemple.fr/3.jpg", null, true),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (entree: string | URL, init?: RequestInit) => {
        const u = new URL(String(entree));
        if (u.pathname === "/api/regie/photos") {
          appels.push(u);
          const page = Number(u.searchParams.get("page"));
          const parPage = Number(u.searchParams.get("par_page"));
          const photos = listeBooth.slice((page - 1) * parPage, page * parPage);
          return new Response(JSON.stringify({ total: listeBooth.length, page, par_page: parPage, photos }), { status: 200 });
        }
        if (u.href === "https://cdn.exemple.fr/1.jpg") return new Response(new Uint8Array(jpeg), { status: 200, headers: { "Content-Type": "image/jpeg", "Content-Length": String(jpeg.length) } });
        if (u.href === "https://cdn.exemple.fr/2.mp4") {
          const range = (init?.headers as Record<string, string> | undefined)?.Range;
          const debut = range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
          const enTetes: Record<string, string> = { "Content-Type": "video/mp4", "Content-Length": String(videoBooth.length - debut), "Accept-Ranges": "bytes" };
          if (range) enTetes["Content-Range"] = `bytes ${debut}-${videoBooth.length - 1}/${videoBooth.length}`;
          return new Response(new Uint8Array(videoBooth.subarray(debut)), { status: range ? 206 : 200, headers: enTetes });
        }
        return new Response("absent", { status: 404 });
      })
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    if (env.url === undefined) delete process.env.BOOTH_URL;
    else process.env.BOOTH_URL = env.url;
    if (env.jeton === undefined) delete process.env.BOOTH_API_TOKEN;
    else process.env.BOOTH_API_TOKEN = env.jeton;
  });

  const creerBooth = async () => {
    const g = (await alice.post(url(creneau, "booth")).expect(201)).body.galerie;
    return { g, cle: g.lien.split("/g/")[1] as string };
  };

  it("créée depuis le créneau ; liste entière lue chez Booth sur la période du créneau, sans les séances de test ; tri, filtres, compteurs", async () => {
    const { g, cle } = await creerBooth();
    expect(g.sujet).toBe("Vos photos : Mariage Julie & Tom");
    await en("bob@test.fr", DROIT).get(url(creneau, "booth")).expect(404);
    const r = (await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(200)).body;
    expect(Object.fromEntries(appels[0].searchParams)).toMatchObject({ code: "LIBM", bornes: "S12", du: "2026-12-19 18:00:00", au: "2026-12-20 04:00:00", page: "1", par_page: "100" });
    expect(r).toMatchObject({ galerie: { titre: "Mariage Julie & Tom", code: "LIBM", booth: true }, total: 2, compteurs: { photo: 1, video: 1, gif: 0 }, du: "2026-12-19", au: "2026-12-19" });
    // Les plus récentes d'abord : la vidéo de 23 h, puis la photo de 22 h 15 (la séance de test de 23 h 10 est retirée)
    expect(r.medias.map((m: { id: string; type: string }) => [m.id, m.type])).toEqual([["d4e5".repeat(16), "video"], ["c3d4".repeat(16), "photo"]]);
    const [videoB, photoB] = r.medias;
    expect(photoB).toMatchObject({ prisLe: "2026-12-19T21:15:12.000Z", vignette: "https://cdn.exemple.fr/t1.jpg" });
    expect(photoB.ecran).toMatch(/\/souvenir\/v1\/galeries\/b\/\d+\/[A-Za-z0-9_-]+\/e\?exp=\d+&sig=/);
    expect(photoB.telechargement).toMatch(/\/souvenir\/v1\/galeries\/b\/\d+\/[A-Za-z0-9_-]+\/t\?exp=\d+&sig=/);
    expect(JSON.stringify(r.medias)).not.toContain(cle);
    // Vidéo lue chez Booth, téléchargée par la Régie
    expect(videoB).toMatchObject({ vignette: "https://cdn.exemple.fr/t2.jpg", ecran: "https://cdn.exemple.fr/2.mp4" });
    expect(videoB.telechargement).toMatch(/\/b\/\d+\/[A-Za-z0-9_-]+\/t\?exp=/);
    // Une photo booth se partage seule, elle aussi
    const seule = (await serveur.get(`/souvenir/v1/galeries/photo/${photoB.partage}`).expect(200)).body;
    expect(seule.media).toMatchObject({ id: "c3d4".repeat(16), type: "photo", vignette: "https://cdn.exemple.fr/t1.jpg" });
    expect(seule.media.ecran).toContain("/souvenir/v1/galeries/b/");
    expect(JSON.stringify(r)).not.toContain("secret-booth");

    const ancien = (await serveur.get(`/souvenir/v1/galeries/${cle}?ordre=ancien`).expect(200)).body;
    expect(ancien.medias.map((m: { type: string }) => m.type)).toEqual(["photo", "video"]);
    const videos = (await serveur.get(`/souvenir/v1/galeries/${cle}?type=video`).expect(200)).body;
    expect(videos).toMatchObject({ total: 1, compteurs: { photo: 1, video: 1, gif: 0 } });
    expect(videos.medias).toHaveLength(1);
    expect((await serveur.get(`/souvenir/v1/galeries/${cle}?type=gif`).expect(200)).body.total).toBe(0);
    // Liste gardée 2 minutes : un seul appel à Booth pour ces quatre lectures
    expect(appels).toHaveLength(1);
  });

  it("plus de 100 photos chez Booth : toutes ses pages lues, puis 48 par page ici", async () => {
    const heure = (i: number) => `2026-12-19 ${String(18 + Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00`;
    listeBooth = Array.from({ length: 230 }, (_, i) => photoBooth(i.toString(16).padStart(32, "0"), heure(i), "photo", `https://cdn.exemple.fr/${i}.jpg`, `https://cdn.exemple.fr/t${i}.jpg`));
    const { cle } = await creerBooth();
    const p5 = (await serveur.get(`/souvenir/v1/galeries/${cle}?page=5`).expect(200)).body;
    expect(appels.map((u) => u.searchParams.get("page")).sort()).toEqual(["1", "2", "3"]);
    expect(p5).toMatchObject({ total: 230, page: 5, parPage: 48, compteurs: { photo: 230, video: 0, gif: 0 } });
    expect(p5.medias).toHaveLength(230 - 4 * 48);
    expect(p5.medias.at(-1).id).toBe("0".repeat(32)); // la plus ancienne en dernier
  });

  it("fichiers relayés depuis Booth : photo réduite, pièce jointe comptée, vidéo par morceaux ; rien d'autre", async () => {
    const { cle } = await creerBooth();
    const [videoB, photoB] = (await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(200)).body.medias;

    const ecran = await binaire(request(app).get(chemin(photoB.ecran))).expect(200);
    expect(ecran.headers["content-type"]).toBe("image/jpeg");
    expect(ecran.headers["access-control-allow-origin"]).toBe("*"); // partage de la photo depuis le téléphone
    expect((await sharp(ecran.body as Buffer).metadata()).width).toBe(1600);

    const t = await binaire(request(app).get(chemin(photoB.telechargement))).expect(200);
    expect(t.headers["content-disposition"]).toBe(`attachment; filename="selfizee-LIBM-2026_12_19_22_15_12.jpg"`);
    expect((t.body as Buffer).equals(jpeg)).toBe(true);
    const morceau = await binaire(request(app).get(chemin(videoB.telechargement)).set("Range", "bytes=100-")).expect(206);
    expect(morceau.headers["content-range"]).toBe("bytes 100-999/1000");
    expect(morceau.headers["content-disposition"]).toBe(`attachment; filename="selfizee-LIBM-2026_12_19_23_00_00.mp4"`);
    expect((morceau.body as Buffer).length).toBe(900);
    expect((await alice.get(url(creneau, "booth")).expect(200)).body.galerie.telechargements).toBe(1); // la suite n'est pas recomptée

    // Signature faussée ; adresse changée dans le chemin ; vidéo demandée en grand format ; fichier plus chez Booth : 404
    await request(app).get(chemin(photoB.ecran).replace(/sig=[^&]+/, "sig=faux")).expect(404);
    const autre = Buffer.from(JSON.stringify({ u: "http://169.254.169.254/", d: null, v: false })).toString("base64url");
    await request(app).get(chemin(photoB.telechargement).replace(/\/b\/(\d+)\/[A-Za-z0-9_-]+\//, `/b/$1/${autre}/`)).expect(404);
    const gid = (await prisma.galerieClient.findUniqueOrThrow({ where: { cle } })).id;
    const signe = (s: { u: string; d: string | null; v: boolean }, format: "e" | "t") => {
      const c = cheminBooth(gid, s, format);
      const { exp, sig } = signature(c, 60);
      return `/souvenir/v1${c}?exp=${exp}&sig=${sig}`;
    };
    await request(app).get(signe({ u: "https://cdn.exemple.fr/2.mp4", d: null, v: true }, "e")).expect(404);
    await request(app).get(signe({ u: "https://cdn.exemple.fr/absent.jpg", d: null, v: false }, "t")).expect(404);
    await request(app).get(signe({ u: "https://cdn.exemple.fr/1.jpg", d: null, v: false }, "t")).expect(200);
    // Galerie désactivée : plus rien
    await alice.patch(url(creneau, "booth")).send({ active: false }).expect(200);
    await request(app).get(chemin(photoB.ecran)).expect(404);
  });

  it("photos achetées : ventes du lieu reliées à la séance Booth", async () => {
    const { cle } = await creerBooth();
    const borne = await prisma.borne.findFirstOrThrow({ where: { identifiant: "S12" } });
    await vente(borne.id, "S12-20261219-BOOTH1-1", "2026-12-19T21:16:00Z", "c3d4".repeat(16), lieuA);
    const r = (await serveur.get(`/souvenir/v1/galeries/${cle}`).expect(200)).body;
    expect(r.achetees).toBe(1);
    expect(r.medias.map((m: { id: string; achetee: boolean }) => [m.id, m.achetee])).toEqual([["d4e5".repeat(16), false], ["c3d4".repeat(16), true]]);
    const f = (await serveur.get(`/souvenir/v1/galeries/${cle}?achetees=1`).expect(200)).body;
    expect(f).toMatchObject({ total: 1, achetees: 1 });
    expect(f.medias.map((m: { id: string }) => m.id)).toEqual(["c3d4".repeat(16)]);
  });
});

describe("galerie client : règles", () => {
  it("codes : alphabet sans caractères ambigus, saisie normalisée", () => {
    for (let i = 0; i < 200; i++) expect(nouveauCode()).toMatch(/^[A-HJKMNP-Z2-9]{8}$/);
    expect(codeAffiche("K7PX2M9Q")).toBe("K7PX-2M9Q");
    expect(normaliserCodeGalerie(" k7px-2m9q ")).toBe("K7PX2M9Q");
    expect(normaliserCodeGalerie("K7PX 2M9Q")).toBe("K7PX2M9Q");
    expect(normaliserCodeGalerie("K7PX-2M90")).toBeNull(); // 0 : pas dans l'alphabet
    expect(normaliserCodeGalerie("RAAB")).toBeNull();
  });

  it("ouverture et fin annoncée en jours de Paris", () => {
    const fin = (j: string) => ({ active: true, finLe: new Date(`${j}T00:00:00Z`) });
    // 28/12 à 23 h 30 à Paris (22 h 30 UTC) : encore le 28, ouverte ; le 29 à 0 h 30 (23 h 30 UTC le 28) : fermée
    expect(galerieOuverte(fin("2026-12-28"), new Date("2026-12-28T22:30:00Z"))).toBe(true);
    expect(galerieOuverte(fin("2026-12-28"), new Date("2026-12-28T23:30:00Z"))).toBe(false);
    expect(galerieOuverte({ active: false, finLe: null })).toBe(false);
    expect(finAnnoncee(fin("2026-12-28"), new Date("2026-12-21T10:00:00Z"))).toBe("2026-12-28");
    expect(finAnnoncee(fin("2026-12-28"), new Date("2026-12-20T10:00:00Z"))).toBeNull();
    expect(finAnnoncee({ finLe: null })).toBeNull();
  });
});
