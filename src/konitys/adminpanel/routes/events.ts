// Admin Panel — journal des events RabbitMQ (routes montées sous /adminpanel/events, réservées aux admins Konitys).
// Port du code de référence (dossier de conformité Konitys, code/node/adminpanel/routes/events.js), mêmes formes de
// réponse. L'onglet Bus & Events charge published, subscriptions, stats et sources ENSEMBLE : un seul 404 le vide.
import { Router, type NextFunction, type Request, type Response } from "express";
import type { Db } from "../../db.js";

export interface EventPublie {
  table: string;
  actions: string[];
}
export interface ConfigEvents {
  db: Db;
  appName: string;
  rabbitmq?: { getStatus: () => { connected: boolean; exchange: string; error: string | null; mode: string; eventLog: boolean } };
  publishedEvents?: EventPublie[];
  getSubscriptions?: () => unknown[];
}

const COLONNES = "id, routing_key, event_table, action, ref_table, source_app, entity_id, processed, error, event_data, direction, created_at";
const texte = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** Clause WHERE des filtres du journal (statut, sens, table, app source, dates) */
function filtres(q: Request["query"]) {
  const conditions: string[] = [];
  const params: unknown[] = [];
  const param = (v: unknown) => `$${params.push(v)}`;

  if (q.status === "success") conditions.push("processed = true");
  else if (q.status === "failed") conditions.push("processed = false");
  if (q.direction === "published" || q.direction === "received") conditions.push(`direction = ${param(q.direction)}`);
  const source = texte(q.source);
  if (source) conditions.push(`source_app = ${param(source)}`);
  const table = texte(q.table);
  if (table) {
    const p = param(`%${table}%`);
    conditions.push(`(event_table ILIKE ${p} OR ref_table ILIKE ${p})`);
  }
  // Dates reçues en texte : conversion explicite, une date illisible ne filtre pas
  const de = texte(q.date_from);
  if (de && !Number.isNaN(Date.parse(de))) conditions.push(`created_at >= CAST(${param(de)} AS timestamptz)`);
  const a = texte(q.date_to);
  if (a && !Number.isNaN(Date.parse(a))) conditions.push(`created_at < (CAST(${param(a)} AS date) + interval '1 day')`);
  return { clause: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "", params };
}

export default function creerRouteurEvents({ db, rabbitmq, appName, publishedEvents, getSubscriptions }: ConfigEvents) {
  const router = Router();
  const route = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

  // GET /adminpanel/events/published
  router.get("/published", (_req, res) => {
    const data: Record<string, unknown> = { events: publishedEvents || [], appName };
    if (rabbitmq) {
      const st = rabbitmq.getStatus();
      Object.assign(data, { connected: st.connected, exchange: st.exchange, lastError: st.error, mode: st.mode, eventLog: !!st.eventLog });
    }
    res.json({ data });
  });

  // GET /adminpanel/events/subscriptions
  router.get("/subscriptions", (_req, res) => {
    res.json({ data: { subscriptions: getSubscriptions ? getSubscriptions() : [] } });
  });

  // GET /adminpanel/events — journal paginé et filtrable
  router.get(
    "/",
    route(async (req, res) => {
      const limit = Math.min(Math.max(1, parseInt(String(req.query.limit)) || 30), 200);
      const offset = Math.max(0, parseInt(String(req.query.offset)) || 0);
      const { clause, params } = filtres(req.query);
      const [logs, compte] = await Promise.all([
        db.query(`SELECT ${COLONNES} FROM event_logs ${clause} ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]),
        db.query(`SELECT COUNT(*) AS total FROM event_logs ${clause}`, params),
      ]);
      res.json({ data: logs.rows, pagination: { total: parseInt(String(compte.rows[0].total)), limit, offset } });
    })
  );

  // GET /adminpanel/events/sources
  router.get(
    "/sources",
    route(async (_req, res) => {
      const { rows } = await db.query("SELECT DISTINCT source_app FROM event_logs WHERE source_app IS NOT NULL ORDER BY source_app");
      res.json({ data: rows.map((r) => r.source_app) });
    })
  );

  // GET /adminpanel/events/stats
  router.get(
    "/stats",
    route(async (_req, res) => {
      const { rows } = await db.query(`
        SELECT
          COUNT(*) AS total,
          COUNT(*) FILTER (WHERE direction = 'published') AS published,
          COUNT(*) FILTER (WHERE direction = 'received') AS received,
          COUNT(*) FILTER (WHERE processed = false) AS errors
        FROM event_logs
      `);
      // Comptes en chaînes, comme le rend pg dans les autres apps
      res.json({ data: { totals: Object.fromEntries(Object.entries(rows[0]).map(([k, v]) => [k, String(v)])) } });
    })
  );

  // GET /adminpanel/events/:id
  router.get(
    "/:id",
    route(async (req, res) => {
      const id = Number(req.params.id);
      const { rows } = Number.isInteger(id) && id > 0 && id <= 2_147_483_647 ? await db.query("SELECT * FROM event_logs WHERE id = $1", [id]) : { rows: [] };
      if (rows.length === 0) return res.status(404).json({ error: "Log non trouvé" });
      res.json({ data: rows[0] });
    })
  );

  // DELETE /adminpanel/events — vider le journal
  router.delete(
    "/",
    route(async (_req, res) => {
      await db.query("TRUNCATE TABLE event_logs RESTART IDENTITY");
      res.json({ message: "Logs vidés" });
    })
  );

  // (Facultatif dans le contrat) GET /export/:format : export Excel / PDF du journal, non repris.

  return router;
}
