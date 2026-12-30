// Module de découverte /adminpanel/* de la plateforme Konitys : l'Admin Panel administre la Régie par ces routes,
// sans connaître son code (base de données, Bus & Events, API WS, auto-test RabbitMQ).
// Port du code de référence (dossier de conformité Konitys, 01-CONFORMITE.md § 3, code/node/adminpanel/index.js).
//
// À monter AVANT toute autre authentification de l'API : il a sa propre protection (jeton Keycloak du realm Konitys
// avec le rôle admin) et son propre express.json(). `health` est public par contrat ; `permissions-schema`, public
// lui aussi, est déclaré dans app.ts juste avant ce module (il y était avant lui, sur ses deux chemins).
import express, { Router } from "express";
import type { Db } from "../db.js";
import { creerExigerAdmin, type ConfigKeycloak } from "./auth.js";
import creerRouteurDb from "./routes/db.js";
import creerRouteurEvents, { type ConfigEvents } from "./routes/events.js";
import creerRouteurWs, { type EndpointWs } from "./routes/ws.js";

export interface ConfigAdminPanel {
  db: Db;
  /** Clé canonique de l'app (APP_NAME, = permissions-schema.app) */
  appName: string;
  rabbitmq?: ConfigEvents["rabbitmq"] & { selfTest?: () => Promise<unknown> };
  /** Tables possédées publiées sur le bus : { table, actions } */
  publishedEvents?: ConfigEvents["publishedEvents"];
  getSubscriptions?: ConfigEvents["getSubscriptions"];
  wsEndpoints?: EndpointWs[];
  keycloak: ConfigKeycloak;
}

export default function creerRouteurAdminPanel(config: ConfigAdminPanel) {
  const router = Router();

  // Public (contrat plateforme) : sert à savoir si l'app est joignable, appelé sans jeton
  router.get("/adminpanel/health", (_req, res) => {
    res.json({ status: "ok", app: config.appName });
  });

  const admin = Router();
  admin.use(creerExigerAdmin(config.keycloak), express.json({ limit: "1mb" }));
  admin.use("/events", creerRouteurEvents(config));
  admin.use("/ws", creerRouteurWs(config));
  admin.use("/db", creerRouteurDb(config));

  // Auto-test RabbitMQ réel (publication puis lecture par l'API HTTP)
  admin.get("/health/rabbitmq", async (_req, res) => {
    if (!config.rabbitmq?.selfTest) return res.status(501).json({ ok: false, reason: "selfTest non disponible" });
    try {
      res.json(await config.rabbitmq.selfTest());
    } catch (e) {
      res.status(500).json({ ok: false, reason: (e as Error).message });
    }
  });

  router.use("/adminpanel", admin);
  return router;
}
