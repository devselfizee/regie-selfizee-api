// Admin Panel — API WS (routes montées sous /adminpanel/ws, réservées aux admins Konitys).
// Port du code de référence (dossier de conformité Konitys, code/node/adminpanel/routes/ws.js).
// La Régie n'a pas d'API WS pour les autres apps aujourd'hui : la liste des endpoints est vide. Le jeton existe
// parce que le contrat demande la route ; il ne donne accès à rien tant qu'aucune route WS ne le vérifie.
// La table ws_config est créée par migration Prisma (modèle WsConfig).
import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Db } from "../../db.js";

export interface EndpointWs {
  method: string;
  path: string;
  description?: string;
}

export default function creerRouteurWs({ db, wsEndpoints, invalidateWsTokenCache }: { db: Db; wsEndpoints?: EndpointWs[]; invalidateWsTokenCache?: () => void }) {
  const router = Router();
  const route = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

  // GET /adminpanel/ws/endpoints
  router.get("/endpoints", (_req, res) => {
    res.json({ data: wsEndpoints || [] });
  });

  // GET /adminpanel/ws/token
  router.get(
    "/token",
    route(async (_req, res) => {
      const { rows } = await db.query("SELECT value, updated_at FROM ws_config WHERE key = 'ws_api_token'");
      if (!rows.length) return res.json({ token: null, updated_at: null });
      res.json({ token: rows[0].value, updated_at: rows[0].updated_at });
    })
  );

  // POST /adminpanel/ws/token — nouveau jeton (remplace le précédent)
  router.post(
    "/token",
    route(async (_req, res) => {
      const token = crypto.randomBytes(32).toString("hex");
      await db.query(
        `INSERT INTO ws_config (key, value, updated_at) VALUES ('ws_api_token', $1, CURRENT_TIMESTAMP)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
        [token]
      );
      invalidateWsTokenCache?.();
      res.json({ token, updated_at: new Date().toISOString() });
    })
  );

  return router;
}
