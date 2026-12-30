import crypto from "node:crypto";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { creerApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import creerRouteurAdminPanel from "../src/konitys/adminpanel/index.js";
import { configKeycloak } from "../src/konitys/adminpanel/auth.js";
import { db } from "../src/konitys/db.js";
import * as rabbitmq from "../src/konitys/rabbitmq-http.js";
import { appliquerEvent, decouvrirTables, demarrerRefSync, arreterRefSync, getSubscriptions, type Cibles } from "../src/konitys/refSync.js";
import { EVENTS_PUBLIES, lignePubliee, publier, TABLES_PUBLIEES } from "../src/konitys/publication.js";
import { viderBase } from "./aide.js";
import { purgerEventLogs, retentionJournal } from "../src/konitys/demarrage.js";

// Conformité à la plateforme Konitys (dossier de conformité, 01-CONFORMITE.md) : module /adminpanel/*, RabbitMQ par
// l'API HTTP de gestion (simulée ici : aucun appel réseau), journal event_logs, copies _ref.

const ISSUER = "https://keycloak.test/realms/konitys";
const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const clePublique = publicKey.export({ type: "spki", format: "pem" }).toString();
const jeton = (contenu: object, options: jwt.SignOptions = {}) =>
  jwt.sign({ sub: "u-1", email: "admin@test.fr", ...contenu }, privateKey, { algorithm: "RS256", issuer: ISSUER, expiresIn: "5m", keyid: "k1", ...options });
const ADMIN = jeton({ realm_access: { roles: ["admin"] } });

const publies = [{ table: "lieux", actions: ["inserted", "updated"] }];
const moduleSeul = express().use(
  creerRouteurAdminPanel({
    db,
    rabbitmq,
    appName: "regie",
    publishedEvents: publies,
    getSubscriptions,
    wsEndpoints: [],
    keycloak: { issuer: ISSUER, cle: async () => clePublique },
  })
);
const admin = {
  get: (url: string) => request(moduleSeul).get(url).set("Authorization", `Bearer ${ADMIN}`),
  post: (url: string, corps: object = {}) => request(moduleSeul).post(url).set("Authorization", `Bearer ${ADMIN}`).send(corps),
  delete: (url: string) => request(moduleSeul).delete(url).set("Authorization", `Bearer ${ADMIN}`),
};

const ENV = ["RABBITMQ_URL", "RABBITMQ_HTTP_URL", "RABBITMQ_ENABLED", "RABBITMQ_EXCHANGE", "APP_NAME"] as const;
const avant = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

/** API de gestion RabbitMQ simulée : garde les appels, répond comme elle */
function simulerRabbit({ overview = 200, messages = [] as object[] } = {}) {
  const appels: { methode: string; url: string; corps: Record<string, unknown> | null; auth: string }[] = [];
  const faux = vi.fn(async (url: string | URL, init: RequestInit = {}) => {
    const u = String(url);
    appels.push({ methode: init.method ?? "GET", url: u, corps: init.body ? JSON.parse(String(init.body)) : null, auth: String((init.headers as Record<string, string>)?.Authorization ?? "") });
    const json = (corps: unknown, status = 200) => new Response(JSON.stringify(corps), { status, headers: { "Content-Type": "application/json" } });
    if (u.endsWith("/api/overview")) return json({ rabbitmq_version: "3" }, overview);
    if (u.endsWith("/publish")) return json({ routed: true });
    if (u.endsWith("/get")) return json(messages.splice(0));
    return json({}, 201);
  });
  vi.stubGlobal("fetch", faux);
  return appels;
}

beforeAll(async () => {
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "konitys_essai_ref"`);
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "konitys_essai_ref" ("id" INTEGER PRIMARY KEY, "nom" TEXT, "actif" BOOLEAN, "nombre" INTEGER, "cree_le" TIMESTAMPTZ(3), "infos" JSONB, "etiquettes" TEXT[])`
  );
});
afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "konitys_essai_ref"`);
  await prisma.$disconnect();
});
beforeEach(async () => {
  await prisma.$executeRawUnsafe("DELETE FROM event_logs");
  await prisma.$executeRawUnsafe(`DELETE FROM "konitys_essai_ref"`);
  await prisma.$executeRawUnsafe("DELETE FROM ws_config");
});
afterEach(() => {
  arreterRefSync();
  rabbitmq.reinitialiser();
  vi.unstubAllGlobals();
  for (const k of ENV) {
    if (avant[k] === undefined) delete process.env[k];
    else process.env[k] = avant[k];
  }
});

describe("module /adminpanel monté dans l'API", () => {
  const app = creerApp();

  it("health et permissions-schema sont publics, avant toute authentification", async () => {
    const sante = await request(app).get("/adminpanel/health");
    expect(sante.status).toBe(200);
    expect(sante.body).toEqual({ status: "ok", app: "regie" });

    for (const chemin of ["/adminpanel/permissions-schema", "/api/adminpanel/permissions-schema"]) {
      const schema = await request(app).get(chemin);
      expect(schema.status).toBe(200);
      expect(schema.body.app).toBe("regie");
      expect(Array.isArray(schema.body.groups)).toBe(true);
    }
  });

  it("toutes les routes admin répondent 401 sans jeton, même sans Keycloak (développement)", async () => {
    for (const chemin of ["/adminpanel/db/tables", "/adminpanel/db/schema", "/adminpanel/events", "/adminpanel/events/published", "/adminpanel/events/subscriptions", "/adminpanel/events/stats", "/adminpanel/events/sources", "/adminpanel/ws/endpoints", "/adminpanel/ws/token", "/adminpanel/health/rabbitmq"]) {
      expect((await request(app).get(chemin)).status, chemin).toBe(401);
    }
    expect((await request(app).post("/adminpanel/db/query").send({ sql: "SELECT 1" })).status).toBe(401);
    expect((await request(app).delete("/adminpanel/events")).status).toBe(401);
    // Les en-têtes de développement de l'API n'ouvrent rien ici
    expect((await request(app).get("/adminpanel/db/tables").set("X-Dev-Droits", "*").set("X-Dev-Utilisateur", "admin@test.fr")).status).toBe(401);
    expect((await request(app).get("/adminpanel/db/tables").set("Authorization", "Bearer n-importe-quoi")).status).toBe(401);
  });
});

describe("jeton Keycloak des routes admin", () => {
  it("accepte un admin (rôle du realm ou d'un client), refuse les autres", async () => {
    expect((await admin.get("/adminpanel/ws/endpoints")).status).toBe(200);
    const parClient = jeton({ resource_access: { adminpanel: { roles: ["admin"] } } });
    expect((await request(moduleSeul).get("/adminpanel/ws/endpoints").set("Authorization", `Bearer ${parClient}`)).status).toBe(200);

    const sansRole = jeton({ realm_access: { roles: ["commercial"] } });
    expect((await request(moduleSeul).get("/adminpanel/ws/endpoints").set("Authorization", `Bearer ${sansRole}`)).status).toBe(403);
  });

  it("refuse un jeton d'un autre realm (clients de la Régie), expiré ou signé par une autre clé", async () => {
    const essayer = async (t: string) => (await request(moduleSeul).get("/adminpanel/db/tables").set("Authorization", `Bearer ${t}`)).status;
    expect(await essayer(jeton({ realm_access: { roles: ["admin"] } }, { issuer: "https://keycloak.test/realms/regie" }))).toBe(401);
    expect(await essayer(jeton({ realm_access: { roles: ["admin"] } }, { expiresIn: -10 }))).toBe(401);
    const autre = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    expect(await essayer(jwt.sign({ realm_access: { roles: ["admin"] } }, autre, { algorithm: "RS256", issuer: ISSUER }))).toBe(401);
    // Jeton non signé (alg none) ou signé en HS256 avec la clé publique
    expect(await essayer(jwt.sign({ realm_access: { roles: ["admin"] }, iss: ISSUER }, "", { algorithm: "none" }))).toBe(401);
    expect(await essayer(jwt.sign({ realm_access: { roles: ["admin"] }, iss: ISSUER }, clePublique, { algorithm: "HS256", allowInsecureKeySizes: true } as jwt.SignOptions))).toBe(401);
  });

  it("lit l'émetteur dans les variables Konitys, ou à défaut dans celles que l'API a déjà", () => {
    expect(configKeycloak({ KEYCLOAK_URL: "https://auth.test/", KEYCLOAK_REALM: "konitys" })).toEqual({
      issuer: "https://auth.test/realms/konitys",
      jwksUri: "https://auth.test/realms/konitys/protocol/openid-connect/certs",
    });
    expect(configKeycloak({ KEYCLOAK_URL: "https://auth.test", KEYCLOAK_ISSUER: "https://autre.test/realms/k", KEYCLOAK_JWKS_URL: "https://autre.test/certs" })).toEqual({
      issuer: "https://autre.test/realms/k",
      jwksUri: "https://autre.test/certs",
    });
    expect(configKeycloak({})).toEqual({ issuer: "", jwksUri: "" });
  });
});

describe("/adminpanel/db", () => {
  it("liste les tables, le schéma et la structure d'une table", async () => {
    const tables = await admin.get("/adminpanel/db/tables");
    expect(tables.status).toBe(200);
    const noms = tables.body.data.map((t: { name: string }) => t.name);
    expect(noms).toEqual(expect.arrayContaining(["lieux", "bornes", "event_logs", "ws_config"]));
    expect(tables.body.data.find((t: { name: string }) => t.name === "event_logs")).toMatchObject({ columns: 12, rows: 0 });

    const schema = await admin.get("/adminpanel/db/schema");
    expect(schema.status).toBe(200);
    expect(schema.body.data.tableCount).toBe(schema.body.data.tables.length);
    expect(schema.body.data.relationships).toEqual(expect.arrayContaining([expect.objectContaining({ source: "bornes", sourceColumn: "gamme_id", target: "gammes", targetColumn: "id" })]));
    const lieux = schema.body.data.tables.find((t: { name: string }) => t.name === "lieux");
    expect(lieux.primaryKey).toEqual(["id"]);
    expect(lieux.columns.find((c: { name: string }) => c.name === "id")).toMatchObject({ isPk: true, nullable: false });

    const structure = await admin.post("/adminpanel/db/table-structure", { table: "bornes" });
    expect(structure.status).toBe(200);
    expect(structure.body.data.primaryKey).toEqual(["id"]);
    expect(structure.body.data.columns.map((c: { column_name: string }) => c.column_name)).toContain("identifiant");
    expect(structure.body.data.foreignKeys).toEqual(expect.arrayContaining([expect.objectContaining({ column_name: "gamme_id", foreign_table: "gammes" })]));
    expect(structure.body.data.indexes.length).toBeGreaterThan(0);

    expect((await admin.post("/adminpanel/db/table-structure", { table: "inconnue" })).status).toBe(404);
    expect((await admin.post("/adminpanel/db/table-structure", {})).status).toBe(400);
  });

  it("rend les lignes d'une table par pages, sans accepter un nom de table inventé", async () => {
    for (let i = 1; i <= 5; i++) await prisma.$executeRawUnsafe(`INSERT INTO "konitys_essai_ref" (id, nom, cree_le, infos, etiquettes) VALUES (${i}, 'n${i}', now(), '{"a":1}', ARRAY['x','y'])`);
    const page = await admin.post("/adminpanel/db/table-data", { table: "konitys_essai_ref", page: 2, limit: 2, orderBy: "id", orderDir: "desc" });
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ total: 5, page: 2, limit: 2, totalPages: 3 });
    expect(page.body.data.map((l: { id: number }) => l.id)).toEqual([3, 2]);
    expect(page.body.data[0]).toMatchObject({ nom: "n3", infos: { a: 1 }, etiquettes: ["x", "y"] });

    expect((await admin.post("/adminpanel/db/table-data", { table: 'lieux"; DROP TABLE lieux; --' })).status).toBe(404);
    expect((await admin.post("/adminpanel/db/table-data", {})).status).toBe(400);
    // Colonne de tri inconnue : ignorée ; limite bornée à 500
    const large = await admin.post("/adminpanel/db/table-data", { table: "konitys_essai_ref", limit: 99999, orderBy: 'id"; DROP TABLE lieux; --' });
    expect(large.body).toMatchObject({ limit: 500, total: 5 });
  });

  it("console SQL : SELECT seulement, en lecture seule, bornée", async () => {
    await prisma.$executeRawUnsafe(`INSERT INTO "konitys_essai_ref" (id, nom, cree_le) VALUES (1, 'un', now()), (2, 'deux', now())`);
    // Les colonnes created_at / updated_at ne doivent pas être prises pour CREATE / UPDATE
    const lecture = await admin.post("/adminpanel/db/query", { sql: `SELECT id, nom, cree_le AS created_at, now() AS updated_at FROM "konitys_essai_ref" ORDER BY id;` });
    expect(lecture.status).toBe(200);
    expect(lecture.body).toMatchObject({ rowCount: 2, fields: ["id", "nom", "created_at", "updated_at"], truncated: false });
    expect(lecture.body.data[1]).toMatchObject({ id: 2, nom: "deux" });

    const avecCte = await admin.post("/adminpanel/db/query", { sql: `WITH t AS (SELECT count(*) AS n FROM "konitys_essai_ref") SELECT n FROM t` });
    expect(avecCte.status).toBe(200);
    expect(String(avecCte.body.data[0].n)).toBe("2");

    const beaucoup = await admin.post("/adminpanel/db/query", { sql: "SELECT g FROM generate_series(1, 5000) AS g" });
    expect(beaucoup.body).toMatchObject({ rowCount: 1000, truncated: true });

    expect((await admin.post("/adminpanel/db/query", { sql: "EXPLAIN SELECT 1" })).status).toBe(200);

    for (const sql of [`DELETE FROM "konitys_essai_ref"`, `SELECT 1; DROP TABLE "konitys_essai_ref"`, `WITH d AS (DELETE FROM "konitys_essai_ref" RETURNING id) SELECT * FROM d`, `UPDATE "konitys_essai_ref" SET nom = 'x'`]) {
      expect((await admin.post("/adminpanel/db/query", { sql })).status, sql).toBe(403);
    }
    // Écriture cachée dans une fonction : refusée par la transaction en lecture seule, pas par la liste de mots
    for (const sql of ["SELECT nextval('event_logs_id_seq')", `EXPLAIN ANALYZE DELETE FROM "konitys_essai_ref"`, "SELECT set_config('transaction_read_only', 'off', true), lo_create(0)"]) {
      const r = await admin.post("/adminpanel/db/query", { sql });
      expect(r.status, sql).toBe(400);
      expect(typeof r.body.error).toBe("string");
    }
    expect((await admin.post("/adminpanel/db/query", { sql: "SELECT colonne_inconnue FROM lieux" })).status).toBe(400);
    // Résultat trop lourd pour la mémoire de l'API : refusé avant d'être chargé
    const lourd = await admin.post("/adminpanel/db/query", { sql: "SELECT repeat('x', 30000000) AS gros" });
    expect(lourd.status).toBe(400);
    expect(lourd.body.error).toMatch(/trop volumineux/);
    expect((await admin.post("/adminpanel/db/query", {})).status).toBe(400);
    expect(Number((await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "konitys_essai_ref"`))[0].n)).toBe(2);
  });
});

describe("/adminpanel/db et colonnes binaires", () => {
  it("ne rend jamais le contenu d'une image : sa taille seulement", async () => {
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "konitys_essai_images"`);
    await prisma.$executeRawUnsafe(`CREATE TABLE "konitys_essai_images" ("id" INTEGER PRIMARY KEY, "nom" TEXT, "image" BYTEA)`);
    try {
      await prisma.$executeRawUnsafe(`INSERT INTO "konitys_essai_images" VALUES (1, 'a', decode(repeat('ab', 5000), 'hex')), (2, 'b', NULL)`);
      const page = await admin.post("/adminpanel/db/table-data", { table: "konitys_essai_images", orderBy: "id" });
      expect(page.body.data).toEqual([{ id: 1, nom: "a", image: "<binaire, 5000 octets>" }, { id: 2, nom: "b", image: null }]);
      const requete = await admin.post("/adminpanel/db/query", { sql: `SELECT id, image FROM "konitys_essai_images" ORDER BY id` });
      expect(requete.body.data).toEqual([{ id: 1, image: "<binaire, 5000 octets>" }, { id: 2, image: null }]);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "konitys_essai_images"`);
    }
  });
});

describe("RabbitMQ par l'API HTTP de gestion", () => {
  it("sans RABBITMQ_URL : éteint, aucun appel réseau, rien n'est publié", async () => {
    delete process.env.RABBITMQ_URL;
    const appels = simulerRabbit();
    rabbitmq.initEventLog(db);
    expect(await demarrerRefSync(db)).toBe(false);
    expect(await rabbitmq.publishEvent("lieux", "updated", { id: 1 })).toBe(false);
    expect(await rabbitmq.selfTest()).toEqual({ ok: false, reason: "disabled" });
    expect(appels).toHaveLength(0);
    expect(rabbitmq.getStatus()).toMatchObject({ connected: false, mode: "http-api (publish + consume)" });
  });

  it("publie regie.{table}.{action} par HTTP, jamais par AMQP, et journalise", async () => {
    process.env.RABBITMQ_URL = "amqp://regie:m%40t@rabbitmq:5672/plateform";
    const appels = simulerRabbit();
    rabbitmq.initEventLog(db);
    expect(await rabbitmq.initRabbitMQ()).toBe(true);
    expect(await rabbitmq.publishEvent("lieux", "updated", { id: 42, nom: "Camping" }, { id: 7, email: "a@test.fr" })).toBe(true);

    // Réseau interne Coolify : API de gestion sur le port 15672 de l'hôte de RABBITMQ_URL, jamais le 5672
    expect(appels.every((a) => a.url.startsWith("http://rabbitmq:15672/api/"))).toBe(true);
    expect(appels[0].auth).toBe("Basic " + Buffer.from("regie:m@t").toString("base64"));
    expect(appels.find((a) => a.methode === "PUT")).toMatchObject({ url: "http://rabbitmq:15672/api/exchanges/plateform/konitysevents", corps: { type: "topic", durable: true, auto_delete: false } });
    const pub = appels.find((a) => a.url.endsWith("/publish"))!;
    expect(pub.url).toBe("http://rabbitmq:15672/api/exchanges/plateform/konitysevents/publish");
    expect(pub.corps).toMatchObject({ routing_key: "regie.lieux.updated", payload_encoding: "string", properties: { delivery_mode: 2, content_type: "application/json", app_id: "regie" } });
    expect(JSON.parse(String(pub.corps!.payload))).toMatchObject({ id: 42, table: "lieux", action: "updated", app: "regie", data: { id: 42, nom: "Camping" }, actor: { id: 7, email: "a@test.fr" } });

    const journal = await admin.get("/adminpanel/events?direction=published");
    expect(journal.body.pagination.total).toBe(1);
    expect(journal.body.data[0]).toMatchObject({ routing_key: "regie.lieux.updated", event_table: "lieux", action: "updated", source_app: "regie", entity_id: 42, processed: true, direction: "published", event_data: { data: { nom: "Camping" } } });
  });

  it("RABBITMQ_HTTP_URL (API hébergée hors du Coolify Konitys) est prioritaire ; une panne est tracée, jamais levée", async () => {
    process.env.RABBITMQ_URL = "amqp://regie:secret@rabbitmqprod:5672/plateformprod";
    process.env.RABBITMQ_HTTP_URL = "https://plateform-rabbitmq.orkessi.com/api/";
    const appels = simulerRabbit();
    rabbitmq.initEventLog(db);
    expect(await rabbitmq.initRabbitMQ()).toBe(true);
    expect(appels[0].url).toBe("https://plateform-rabbitmq.orkessi.com/api/overview");

    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("réseau coupé"); }));
    expect(await rabbitmq.publishEvent("bornes", "inserted", { id: 3 })).toBe(false);
    const { rows } = await db.query("SELECT processed, error, direction FROM event_logs");
    expect(rows).toEqual([{ processed: false, error: "réseau coupé", direction: "published" }]);
  });

  it("RabbitMQ injoignable au démarrage : état en erreur, l'event est perdu sans faire échouer l'appelant", async () => {
    process.env.RABBITMQ_URL = "amqp://regie:secret@rabbitmq:5672/plateform";
    simulerRabbit({ overview: 403 });
    expect(await demarrerRefSync(db)).toBe(false);
    expect(rabbitmq.getStatus()).toMatchObject({ connected: false, status: "error" });
    expect(await rabbitmq.publishEvent("lieux", "updated", { id: 1 })).toBe(false);
  });

  it("auto-test réel : publie une sonde sur une queue temporaire puis la relit", async () => {
    process.env.RABBITMQ_URL = "amqp://regie:secret@rabbitmq:5672/plateform";
    const appels: string[] = [];
    let sonde = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init: RequestInit = {}) => {
        const u = String(url);
        appels.push(`${init.method ?? "GET"} ${u.replace("http://rabbitmq:15672/api", "")}`);
        if (u.endsWith("/publish")) sonde = String(JSON.parse(String(init.body)).payload);
        const corps = u.endsWith("/publish") ? { routed: true } : u.endsWith("/get") ? [{ payload: sonde }] : {};
        return new Response(JSON.stringify(corps), { status: 200 });
      })
    );
    const r = await admin.get("/adminpanel/health/rabbitmq");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, routed: true, consumed: true, exchange: "konitysevents", app: "regie" });
    expect(appels).toEqual([
      "PUT /exchanges/plateform/konitysevents",
      "PUT /queues/plateform/regie.__probe__",
      "POST /bindings/plateform/e/konitysevents/q/regie.__probe__",
      "POST /exchanges/plateform/konitysevents/publish",
      "POST /queues/plateform/regie.__probe__/get",
      "DELETE /queues/plateform/regie.__probe__",
    ]);
  });
});

describe("copies _ref (refSync)", () => {
  let cibles: Cibles;
  const msg = (app: string, action: string, payload: unknown) => ({ routingKey: `${app}.konitys_essai.${action}`, app, table: "konitys_essai", action, payload });
  const copie = () => db.query(`SELECT * FROM "konitys_essai_ref" ORDER BY id`).then((r) => r.rows);

  beforeEach(async () => {
    cibles = await decouvrirTables(db);
  });

  it("découvre seul les tables *_ref et leurs colonnes", () => {
    expect([...cibles.keys()]).toContain("konitys_essai");
    expect(cibles.get("konitys_essai")).toMatchObject({ refTable: "konitys_essai_ref", types: { id: "int4", nom: "text", actif: "bool", cree_le: "timestamptz", infos: "jsonb", etiquettes: "_text" } });
    // Une table qui ne finit pas par _ref n'est pas une copie (le « _ » de LIKE est échappé)
    expect([...cibles.keys()].some((t) => ["lieux", "bornes", "ref_valeurs"].includes(t))).toBe(false);
  });

  it("format standard : insère puis met à jour la copie, ignore les colonnes inconnues, convertit les types", async () => {
    const r = await appliquerEvent(db, cibles, msg("bornes", "inserted", {
      id: 7, table: "konitys_essai", action: "inserted", app: "bornes",
      data: { id: 7, nom: "S476", actif: "1", nombre: "12", cree_le: "2026-12-30T10:00:00.000Z", infos: { gamme: "Spherik" }, etiquettes: ["a", "b"], mot_de_passe: "secret", colonne_inconnue: 1 },
    }));
    expect(r).toEqual({ ok: true });
    expect(await copie()).toEqual([{ id: 7, nom: "S476", actif: true, nombre: 12, cree_le: new Date("2026-12-30T10:00:00.000Z"), infos: { gamme: "Spherik" }, etiquettes: ["a", "b"] }]);

    await appliquerEvent(db, cibles, msg("bornes", "updated", { id: 7, table: "konitys_essai", action: "updated", app: "bornes", data: { id: 7, nom: "S476 bis", actif: false, infos: null } }));
    expect(await copie()).toMatchObject([{ id: 7, nom: "S476 bis", actif: false, nombre: 12, infos: null }]);

    const journal = await admin.get("/adminpanel/events?direction=received&table=essai");
    expect(journal.body.pagination.total).toBe(2);
    expect(journal.body.data[0]).toMatchObject({ routing_key: "bornes.konitys_essai.updated", ref_table: "konitys_essai_ref", source_app: "bornes", entity_id: 7, processed: true, error: null });
  });

  it("ancien format { source, type, data.current } : met la copie à jour", async () => {
    const r = await appliquerEvent(db, cibles, msg("crm", "updated", { source: "crm", type: "konitys_essai.updated", data: { current: { id: 9, nom: "Ancien", actif: true } } }));
    expect(r).toEqual({ ok: true });
    expect(await copie()).toMatchObject([{ id: 9, nom: "Ancien", actif: true }]);
  });

  it("deleted, archived et removed suppriment la ligne de la copie", async () => {
    for (const [id, action] of [[1, "deleted"], [2, "archived"], [3, "removed"]] as const) {
      await appliquerEvent(db, cibles, msg("bornes", "inserted", { id, table: "konitys_essai", action: "inserted", app: "bornes", data: { id, nom: "x" } }));
      await appliquerEvent(db, cibles, msg("bornes", action, { id, table: "konitys_essai", action, app: "bornes", data: { id } }));
    }
    expect(await copie()).toEqual([]);
  });

  it("anti-boucle : un event de la Régie elle-même est ignoré ; un event sans id ou d'une table non suivie aussi", async () => {
    expect(await appliquerEvent(db, cibles, msg("regie", "inserted", { id: 1, table: "konitys_essai", action: "inserted", app: "regie", data: { id: 1, nom: "moi" } }))).toEqual({ ignore: "propre event" });
    expect(await appliquerEvent(db, cibles, msg("bornes", "inserted", { table: "konitys_essai", action: "inserted", app: "bornes", data: { nom: "sans id" } }))).toEqual({ erreur: "id manquant" });
    expect(await appliquerEvent(db, cibles, { routingKey: "bornes.autre.inserted", app: "bornes", table: "autre", action: "inserted", payload: { id: 1 } })).toEqual({ ignore: "table non suivie" });
    expect(await copie()).toEqual([]);

    const stats = await admin.get("/adminpanel/events/stats");
    expect(stats.body.data.totals).toEqual({ total: "2", published: "0", received: "2", errors: "1" });
    expect((await admin.get("/adminpanel/events/sources")).body.data).toEqual(["bornes", "regie"]);
    expect((await admin.get("/adminpanel/events?status=failed")).body.data).toMatchObject([{ error: "id manquant", processed: false }]);
  });

  it("une valeur impossible à ranger est journalisée en erreur, sans lever", async () => {
    const r = await appliquerEvent(db, cibles, msg("bornes", "updated", { id: 4, table: "konitys_essai", action: "updated", app: "bornes", data: { id: 4, cree_le: "pas une date" } }));
    expect(r.erreur).toBeTruthy();
    expect((await admin.get("/adminpanel/events?status=failed")).body.pagination.total).toBe(1);
  });

  it("au démarrage : une seule queue regie.ref_sync, liée à *.{table}.* pour chaque copie, puis lecture par HTTP", async () => {
    process.env.RABBITMQ_URL = "amqp://regie:secret@rabbitmq:5672/plateform";
    const appels = simulerRabbit({ messages: [{ routing_key: "bornes.konitys_essai.inserted", payload: JSON.stringify({ id: 5, table: "konitys_essai", action: "inserted", app: "bornes", data: { id: 5, nom: "lue" } }) }] });
    rabbitmq.initEventLog(db);
    expect(await demarrerRefSync(db)).toBe(true);

    expect(appels.find((a) => a.url.includes("/queues/") && a.methode === "PUT")).toMatchObject({ url: "http://rabbitmq:15672/api/queues/plateform/regie.ref_sync", corps: { durable: true, auto_delete: false } });
    const liaisons = appels.filter((a) => a.url.includes("/bindings/"));
    expect(liaisons.map((a) => a.corps!.routing_key)).toContain("*.konitys_essai.*");
    expect(liaisons.every((a) => a.url === "http://rabbitmq:15672/api/bindings/plateform/e/konitysevents/q/regie.ref_sync" && a.corps!.routing_key !== "#")).toBe(true);
    expect(getSubscriptions()).toEqual(expect.arrayContaining([{ ref_table: "konitys_essai_ref", source_pattern: "konitys_essai", amqp_pattern: "*.konitys_essai.*", queue_name: "regie.ref_sync", columns_count: 7 }]));

    await vi.waitFor(async () => expect(await copie()).toMatchObject([{ id: 5, nom: "lue" }]), { timeout: 5000 });
    expect(appels.find((a) => a.url.endsWith("/get"))).toMatchObject({ url: "http://rabbitmq:15672/api/queues/plateform/regie.ref_sync/get", corps: { count: 10, ackmode: "ack_requeue_false", encoding: "auto" } });

    const abonnements = await admin.get("/adminpanel/events/subscriptions");
    expect(abonnements.body.data.subscriptions.map((s: { ref_table: string }) => s.ref_table)).toContain("konitys_essai_ref");
  });
});

describe("/adminpanel/events et /adminpanel/ws", () => {
  it("published : tables déclarées et état de RabbitMQ ; détail, filtre par date et vidage du journal", async () => {
    const pub = await admin.get("/adminpanel/events/published");
    expect(pub.body.data).toMatchObject({ events: publies, appName: "regie", connected: false, exchange: "konitysevents", mode: "http-api (publish + consume)" });

    await prisma.$executeRawUnsafe(`INSERT INTO event_logs (routing_key, direction, processed, created_at) VALUES ('a.b.c', 'received', true, '2026-12-01T10:00:00Z'), ('d.e.f', 'published', true, '2026-12-20T10:00:00Z')`);
    const filtre = await admin.get("/adminpanel/events?date_from=2026-12-10&date_to=2026-12-20");
    expect(filtre.body.data.map((l: { routing_key: string }) => l.routing_key)).toEqual(["d.e.f"]);
    expect((await admin.get("/adminpanel/events?limit=1&offset=1")).body).toMatchObject({ data: [{ routing_key: "a.b.c" }], pagination: { total: 2, limit: 1, offset: 1 } });

    const id = filtre.body.data[0].id;
    expect((await admin.get(`/adminpanel/events/${id}`)).body.data).toMatchObject({ id, routing_key: "d.e.f" });
    expect((await admin.get("/adminpanel/events/999999")).status).toBe(404);
    expect((await admin.get("/adminpanel/events/abc")).status).toBe(404);

    expect((await admin.delete("/adminpanel/events")).body).toEqual({ message: "Logs vidés" });
    expect((await admin.get("/adminpanel/events")).body.pagination.total).toBe(0);
  });

  it("ws : pas d'endpoint aujourd'hui ; le jeton se crée et se relit", async () => {
    expect((await admin.get("/adminpanel/ws/endpoints")).body).toEqual({ data: [] });
    expect((await admin.get("/adminpanel/ws/token")).body).toEqual({ token: null, updated_at: null });
    const cree = await admin.post("/adminpanel/ws/token");
    expect(cree.body.token).toMatch(/^[0-9a-f]{64}$/);
    expect((await admin.get("/adminpanel/ws/token")).body.token).toBe(cree.body.token);
    const autre = await admin.post("/adminpanel/ws/token");
    expect(autre.body.token).not.toBe(cree.body.token);
  });
});

describe("tables publiées sur le bus (référentiel validé le 30/12/2026)", () => {
  const api = creerApp();
  type Publie = { routing_key: string; payload: { id: number; table: string; action: string; app: string; data: Record<string, unknown>; actor: { email?: string } | null } };
  /** RabbitMQ simulé et connecté ; rend les events publiés, décodés */
  async function brancher() {
    process.env.RABBITMQ_URL = "amqp://regie:secret@rabbitmq:5672/plateform";
    const appels = simulerRabbit();
    rabbitmq.initEventLog(db);
    expect(await rabbitmq.initRabbitMQ()).toBe(true);
    return (): Publie[] => appels.filter((a) => a.url.endsWith("/publish")).map((a) => ({ routing_key: String(a.corps!.routing_key), payload: JSON.parse(String(a.corps!.payload)) }));
  }
  const attendre = (publies: () => Publie[], cles: string[]) => vi.waitFor(() => expect(publies().map((e) => e.routing_key)).toEqual(cles), { timeout: 5000 });

  beforeEach(viderBase);

  it("déclare le référentiel, et seulement lui : aucune table de personnes, de ventes ou d'invités", () => {
    expect(EVENTS_PUBLIES.map((e) => e.table)).toEqual(["lieux", "bornes", "affectations_borne", "entreprises", "gammes", "ref_valeurs"]);
    for (const e of EVENTS_PUBLIES) expect(e.actions.every((x) => ["inserted", "updated", "deleted", "archived", "restored"].includes(x))).toBe(true);
  });

  it("les colonnes exclues existent bien en base (une colonne renommée ne redevient pas publique en silence)", async () => {
    for (const t of TABLES_PUBLIEES) {
      const { rows } = await db.query("SELECT column_name::text AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1", [t.table]);
      const colonnes = rows.map((r) => r.c);
      expect(colonnes, t.table).toContain("id");
      for (const c of "exclues" in t ? t.exclues : []) expect(colonnes, `${t.table}.${c}`).toContain(c);
    }
    // Aucune colonne qui ressemble à un secret ne reste publiable
    for (const t of TABLES_PUBLIEES) {
      const { rows } = await db.query("SELECT column_name::text AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1", [t.table]);
      const publiees = Object.keys(lignePubliee(t, Object.fromEntries(rows.map((r) => [r.c, 1]))));
      expect(publiees.filter((c) => /key|hash|secret|token|jeton|passe|password|email|telephone|notes|cles/i.test(c)), t.table).toEqual([]);
    }
  });

  it("une écriture par l'API publie la ligne de la base, sans ses colonnes secrètes, après l'écriture", async () => {
    const publies = await brancher();
    await prisma.user.create({ data: { email: "admin@test.fr", nom: "Admin", prenom: "Ada", role: "ADMIN" } });
    const dev = (r: request.Test) => r.set("X-Dev-Utilisateur", "admin@test.fr").set("X-Dev-Droits", "*");

    const gamme = (await dev(request(api).post("/api/referentiel/gammes")).send({ code: "MA_TROMBINE", libelle: "Ma Trombine" }).expect(201)).body;
    const type = (await dev(request(api).post("/api/referentiel/valeurs")).send({ categorie: "TYPE_LIEU", code: "CAMPING", libelle: "Camping" }).expect(201)).body;
    await attendre(publies, ["regie.gammes.inserted", "regie.ref_valeurs.inserted"]);
    expect(publies()[0].payload).toMatchObject({ id: gamme.id, table: "gammes", action: "inserted", app: "regie", data: { id: gamme.id, code: "MA_TROMBINE", libelle: "Ma Trombine", actif: true }, actor: { email: "admin@test.fr" } });

    const borne = (await dev(request(api).post("/api/bornes")).send({ identifiant: "S476", gammeId: gamme.id, coutAchatCents: 500000 }).expect(201)).body;
    const lieu = (await dev(request(api).post("/api/lieux")).send({ enseigne: "Camping des Pins", typeLieuId: type.id, notes: "code du portail 1234" }).expect(201)).body;
    await attendre(publies, ["regie.gammes.inserted", "regie.ref_valeurs.inserted", "regie.bornes.inserted", "regie.lieux.inserted"]);
    const b = publies()[2].payload.data;
    // Noms de colonnes de la base (une copie _ref ailleurs porte les mêmes), jamais la clé d'API ni les coûts
    expect(b).toMatchObject({ id: borne.id, identifiant: "S476", gamme_id: gamme.id, statut: "EN_STOCK", demo: false });
    for (const c of ["api_key_hash", "api_key_prefix", "api_key_cree_le", "cout_achat_cents", "dernier_heartbeat", "apiKeyHash"]) expect(b, c).not.toHaveProperty(c);
    const l = publies()[3].payload.data;
    expect(l).toMatchObject({ id: lieu.id, enseigne: "Camping des Pins", type_lieu_id: type.id, statut: expect.any(String) });
    for (const c of ["notes", "infos_borne", "localisation_cles", "disponibilite_contacts"]) expect(l, c).not.toHaveProperty(c);
    expect(JSON.stringify(publies())).not.toContain("1234");

    // Affectation : la nouvelle, et la borne dont le statut passe à « installée »
    const aff = (await dev(request(api).post("/api/affectations")).send({ borneId: borne.id, lieuId: lieu.id, debut: "2026-12-01T00:00:00Z" }).expect(201)).body;
    await vi.waitFor(() => expect(publies().slice(4).map((e) => e.routing_key).sort()).toEqual(["regie.affectations_borne.inserted", "regie.bornes.updated"]), { timeout: 5000 });
    expect(publies().find((e) => e.routing_key === "regie.affectations_borne.inserted")!.payload.data).toMatchObject({ id: aff.id, borne_id: borne.id, lieu_id: lieu.id });
    expect(publies().find((e) => e.routing_key === "regie.bornes.updated")!.payload.data).toMatchObject({ statut: "INSTALLEE" });

    await dev(request(api).delete(`/api/affectations/${aff.id}`)).expect(204);
    await vi.waitFor(() => expect(publies().at(-1)).toMatchObject({ routing_key: "regie.affectations_borne.deleted", payload: { id: aff.id, data: { id: aff.id } } }), { timeout: 5000 });

    // Tout est journalisé pour l'onglet Bus & Events
    await vi.waitFor(async () => expect((await admin.get("/adminpanel/events/stats")).body.data.totals).toMatchObject({ published: "7", errors: "0" }), { timeout: 5000 });
  });

  it("les données de démonstration et les actions non déclarées ne partent pas ; RabbitMQ éteint : rien, sans erreur", async () => {
    const gamme = await prisma.gamme.create({ data: { code: "DEMO", libelle: "Démo" } });
    const demo = await prisma.borne.create({ data: { identifiant: "DEMO-1", gammeId: gamme.id, demo: true } });
    const vraie = await prisma.borne.create({ data: { identifiant: "S477", gammeId: gamme.id } });

    // Éteint : aucun appel réseau
    const eteint = simulerRabbit();
    publier("bornes", "updated", vraie.id);
    await new Promise((r) => setTimeout(r, 100));
    expect(eteint).toHaveLength(0);

    const publies = await brancher();
    publier("bornes", "updated", [demo.id, vraie.id, vraie.id, 999_999]);
    publier("gammes", "deleted" as never, gamme.id);
    await attendre(publies, ["regie.bornes.updated"]);
    await new Promise((r) => setTimeout(r, 150));
    expect(publies()).toHaveLength(1);
    expect(publies()[0].payload.data).toMatchObject({ id: vraie.id, identifiant: "S477" });
  });
});

describe("publication et journal", () => {
  it("les colonnes exclues ne partent jamais dans un event", () => {
    expect(lignePubliee({ table: "bornes", actions: ["updated"], exclues: ["api_key_hash", "api_key_prefix"] }, { id: 1, identifiant: "S476", api_key_hash: "h", api_key_prefix: "p" })).toEqual({ id: 1, identifiant: "S476" });
  });

  it("le journal est purgé après la rétention (90 jours par défaut, 0 : jamais)", async () => {
    expect(retentionJournal(undefined)).toBe(90);
    expect(retentionJournal("30")).toBe(30);
    expect(retentionJournal("0")).toBe(0);
    expect(retentionJournal("n'importe quoi")).toBe(90);
    await prisma.$executeRawUnsafe(`INSERT INTO event_logs (routing_key, created_at) VALUES ('vieux', now() - interval '100 days'), ('recent', now() - interval '10 days')`);
    expect(await purgerEventLogs(0)).toBe(0);
    expect(await purgerEventLogs(90)).toBe(1);
    expect((await db.query("SELECT routing_key FROM event_logs")).rows).toEqual([{ routing_key: "recent" }]);
  });
});
