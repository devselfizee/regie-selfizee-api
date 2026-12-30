// Synchronisation des copies *_ref (tables d'autres apps Konitys) par RabbitMQ — API HTTP, jamais amqplib.
// Port TypeScript du code de référence du dossier de conformité Konitys (01-CONFORMITE.md § 4.5, code/node/refSync.js) :
//  - les tables *_ref sont découvertes au démarrage ; une seule queue durable `{APP_NAME}.ref_sync`, liée à
//    `*.{table}.*` pour chacune ;
//  - les colonnes reçues absentes de la copie sont ignorées (on ne garde que les colonnes utiles : pas de secrets) ;
//  - anti-boucle : nos propres events sont ignorés ; chaque event est journalisé dans event_logs.
// Une copie _ref se crée par migration Prisma (id en clé primaire, colonnes nommées comme la source) et reste en
// lecture seule pour le code de la Régie : seul ce fichier y écrit.
// Écart voulu avec la référence : sans aucune table _ref, la queue n'est pas déclarée (la référence la lierait à
// « # », soit tous les events de la plateforme, lus pour rien).
import type { Db } from "./db.js";
import { appName, getStatus, idEntier, initRabbitMQ, startConsumer, stopConsumer, type MessageRecu } from "./rabbitmq-http.js";

/** Toujours préfixée par l'app : deux apps sur une même queue se volent leurs messages */
export const nomQueue = () => `${appName()}.ref_sync`;
const SUPPRESSIONS = ["deleted", "archived", "removed"];
const NOUVEL_ESSAI_MS = 60_000;

export interface Cible {
  refTable: string;
  colonnes: Set<string>;
  types: Record<string, string>;
}
export type Cibles = Map<string, Cible>;

let abonnements: { refTable: string; baseName: string; pattern: string; queueName: string; columns: number }[] = [];
let tables: Cibles = new Map();
let nouvelEssai: ReturnType<typeof setTimeout> | null = null;

async function journaliser(
  db: Db,
  e: { routingKey: string; table: string; action: string; refTable: string; source: string; id?: unknown; ok: boolean; erreur: string | null; event?: unknown }
) {
  try {
    await db.query(
      `INSERT INTO event_logs (routing_key, event_table, action, ref_table, source_app, entity_id, processed, error, event_data, direction)
       VALUES ($1, $2, $3, $4, $5, CAST($6 AS int4), $7, CAST($8 AS text), CAST($9 AS jsonb), 'received')`,
      [e.routingKey, e.table, e.action, e.refTable, e.source, idEntier(e.id), e.ok, e.erreur, e.event === undefined ? null : JSON.stringify(e.event)]
    );
  } catch (err) {
    console.error("[RefSync] journal :", (err as Error).message);
  }
}

export async function decouvrirTables(db: Db): Promise<Cibles> {
  const { rows } = await db.query(
    `SELECT table_name::text AS table_name FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name LIKE '%\\_ref' ESCAPE '\\' ORDER BY table_name`
  );
  const res: Cibles = new Map();
  for (const { table_name: refTable } of rows as { table_name: string }[]) {
    const { rows: cols } = await db.query(
      `SELECT column_name::text AS column_name, udt_name::text AS udt_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = $1`,
      [refTable]
    );
    res.set(refTable.replace(/_ref$/, ""), {
      refTable,
      colonnes: new Set(cols.map((c) => c.column_name as string)),
      types: Object.fromEntries(cols.map((c) => [c.column_name, c.udt_name])),
    });
  }
  return res;
}

// Deux formats coexistent : standard { table, action, data } et ancien { source, type, data(.current) }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function donnees(event: any): Record<string, unknown> | null {
  if (event?.table && event?.action && event?.data) return event.data;
  if (event?.source && event?.type && event?.data) return event.data?.data?.current ?? event.data?.current ?? event.data;
  return event && typeof event === "object" ? event : null;
}

function convertir(v: unknown, type: string): unknown {
  if (v === null || v === undefined) return null;
  switch (type) {
    case "int2":
    case "int4":
    case "int8":
      if (typeof v === "boolean") return v ? 1 : 0;
      if (typeof v === "string") {
        if (v === "true") return 1;
        if (v === "false") return 0;
        const n = parseInt(v, 10);
        return Number.isNaN(n) ? null : n;
      }
      return v;
    case "float4":
    case "float8":
    case "numeric":
      if (typeof v === "string") {
        const f = parseFloat(v);
        return Number.isNaN(f) ? null : f;
      }
      return v;
    case "bool":
      if (typeof v === "number") return v !== 0;
      if (typeof v === "string") return v === "true" || v === "1";
      return Boolean(v);
    case "json":
    case "jsonb":
      // Texte déjà en JSON : tel quel ; toute autre valeur est encodée
      if (typeof v === "string") {
        try {
          JSON.parse(v);
          return v;
        } catch {
          return JSON.stringify(v);
        }
      }
      return JSON.stringify(v);
    default:
      // Colonne texte ou date qui reçoit un objet : son JSON (un tableau reste un tableau, pour les colonnes _int4, _text…)
      return typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) ? JSON.stringify(v) : v;
  }
}

/** Applique un message déjà décodé ({ routingKey, app, table, action, payload }) sur la copie _ref */
export async function appliquerEvent(db: Db, cibles: Cibles, msg: MessageRecu): Promise<{ ok?: true; ignore?: string; erreur?: string }> {
  const { routingKey, app: source, table, payload } = msg;
  const action: string = payload?.action ?? msg.action;
  const cible = cibles.get(table);
  if (!cible) return { ignore: "table non suivie" };
  const base = { routingKey, table, action, refTable: cible.refTable, source, event: payload };
  if (source === appName() || payload?.app === appName()) {
    await journaliser(db, { ...base, ok: true, erreur: "IGNORED_SELF" });
    return { ignore: "propre event" };
  }

  const data = donnees(payload);
  const id = data?.id ?? payload?.id;
  if (id === null || id === undefined || !data) {
    await journaliser(db, { ...base, ok: false, erreur: "id manquant" });
    return { erreur: "id manquant" };
  }
  // Prisma type les paramètres : chaque valeur est convertie vers le type de sa colonne (CAST), comme pg le ferait seul
  const versColonne = (colonne: string, n: number) => `CAST($${n} AS "${cible.types[colonne]}")`;
  try {
    if (SUPPRESSIONS.includes(action)) {
      await db.query(`DELETE FROM "${cible.refTable}" WHERE id = ${versColonne("id", 1)}`, [convertir(id, cible.types.id)]);
    } else {
      const cols = Object.keys(data).filter((c) => cible.colonnes.has(c));
      if (!cols.includes("id")) cols.unshift("id");
      const valeurs = cols.map((c) => convertir(c === "id" ? id : data[c], cible.types[c]));
      const maj = cols.filter((c) => c !== "id").map((c) => `"${c}" = EXCLUDED."${c}"`);
      await db.query(
        `INSERT INTO "${cible.refTable}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map((c, i) => versColonne(c, i + 1)).join(", ")})
         ON CONFLICT (id) DO ${maj.length ? `UPDATE SET ${maj.join(", ")}` : "NOTHING"}`,
        valeurs
      );
    }
    await journaliser(db, { ...base, id, ok: true, erreur: null });
    return { ok: true };
  } catch (e) {
    const message = (e as Error).message;
    console.error(`[RefSync] ${cible.refTable} :`, message);
    await journaliser(db, { ...base, id, ok: false, erreur: message });
    return { erreur: message };
  }
}

/**
 * Démarre RabbitMQ (publication) et, s'il y a des copies _ref, leur synchronisation. Sans RABBITMQ_URL : rien,
 * l'API tourne normalement. RabbitMQ injoignable au démarrage : nouvel essai toutes les minutes.
 */
export async function demarrerRefSync(db: Db): Promise<boolean> {
  tables = await decouvrirTables(db);
  const bindings = [...tables.keys()].map((t) => `*.${t}.*`);
  const queue = nomQueue();
  abonnements = [...tables.entries()].map(([base, c]) => ({ refTable: c.refTable, baseName: base, pattern: `*.${base}.*`, queueName: queue, columns: c.colonnes.size }));
  if (!process.env.RABBITMQ_URL) {
    console.log("[RefSync] RABBITMQ_URL absent : RabbitMQ éteint (publication et synchro inactives)");
    return false;
  }
  const ok = await initRabbitMQ(tables.size ? { queue, bindings } : {});
  if (!ok) {
    const { status, error } = getStatus();
    if (status === "disabled") return false;
    console.error(`[RefSync] RabbitMQ injoignable (${error}) : nouvel essai dans ${NOUVEL_ESSAI_MS / 1000} s`);
    nouvelEssai = setTimeout(() => void demarrerRefSync(db).catch((e) => console.error("[RefSync]", (e as Error).message)), NOUVEL_ESSAI_MS);
    nouvelEssai.unref?.();
    return false;
  }
  if (tables.size) {
    startConsumer(queue, (msg) => appliquerEvent(db, tables, msg));
    console.log(`[RefSync] ${tables.size} table(s) _ref suivie(s) sur la queue ${queue} : ${bindings.join(", ")}`);
  } else {
    console.log("[RefSync] RabbitMQ connecté (API HTTP) ; aucune table _ref, pas de queue à lire");
  }
  return true;
}

export function arreterRefSync() {
  if (nouvelEssai) clearTimeout(nouvelEssai);
  nouvelEssai = null;
  stopConsumer();
}

export function getSubscriptions() {
  return abonnements.map((s) => ({ ref_table: s.refTable, source_pattern: s.baseName, amqp_pattern: s.pattern, queue_name: s.queueName, columns_count: s.columns }));
}
