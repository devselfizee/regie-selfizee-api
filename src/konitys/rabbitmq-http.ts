// RabbitMQ de la plateforme Konitys, par l'API HTTP de gestion — JAMAIS amqplib ni le port 5672.
// Port TypeScript du code de référence du dossier de conformité Konitys (01-CONFORMITE.md § 4, code/node/rabbitmq-http.js) :
// sur l'infrastructure Konitys (Coolify), AMQP échoue en silence à la publication comme à la lecture.
//
//   - publier   : POST /api/exchanges/{vhost}/{exchange}/publish
//   - consommer : POST /api/queues/{vhost}/{queue}/get   (lecture toutes les 3 s)
//   - déclarer  : PUT  /api/exchanges|queues … + POST /api/bindings …
//
// Variables (Coolify seulement, jamais dans le code) :
//   RABBITMQ_URL=amqp://user:pass@host:5672/vhost   sert à donner l'hôte, le compte et le vhost ; aucune connexion AMQP
//   RABBITMQ_EXCHANGE=konitysevents
//   APP_NAME=regie              préfixe des clés de routage {app}.{table}.{action}
//   RABBITMQ_ENABLED=true|false
//   RABBITMQ_MGMT_PORT=15672    (facultatif)
//   RABBITMQ_HTTP_URL=…         (facultatif) adresse complète de l'API de gestion, prioritaire : à renseigner si l'API
//                               de la Régie n'est pas sur le Coolify Konitys (son IP doit alors être autorisée)
// Sans RABBITMQ_URL (poste du développeur, tests) : tout est éteint, l'API tourne normalement.
import { APP_KEY } from "../permissions/schema.js";
import type { Db } from "./db.js";

const actif = () => String(process.env.RABBITMQ_ENABLED ?? "true") !== "false";
const adresse = () => (process.env.RABBITMQ_URL || "").trim();
export const exchange = () => process.env.RABBITMQ_EXCHANGE || "konitysevents";
/** Clé canonique de l'app : celle du schéma des droits (`regie`), qui ne change jamais */
export const appName = () => (process.env.APP_NAME || APP_KEY).trim();

export type Action = "inserted" | "updated" | "deleted" | "archived" | "restored";
export interface Acteur {
  id?: number | string | null;
  email?: string | null;
}
export interface MessageRecu {
  routingKey: string;
  app: string;
  table: string;
  action: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: any;
}

type Etat = "disconnected" | "disabled" | "connecting" | "connected" | "error";
let etat: Etat = "disconnected";
let erreur: string | null = null;
let minuteur: ReturnType<typeof setInterval> | null = null;
let lectureEnCours = false;
let journal: ((sql: string, params: unknown[]) => Promise<unknown>) | null = null;

/** Configuration de l'API de gestion, tirée de RABBITMQ_URL (et de RABBITMQ_HTTP_URL si elle est renseignée) */
function gestion() {
  let hote = "rabbitmq";
  let user = "";
  let pass = "";
  let vhost = "plateform";
  try {
    const u = new URL(adresse());
    hote = u.hostname || hote;
    user = decodeURIComponent(u.username);
    pass = decodeURIComponent(u.password);
    vhost = decodeURIComponent(u.pathname.replace(/^\//, "")) || vhost;
  } catch {
    /* adresse absente ou illisible : valeurs par défaut, l'appel échouera et l'état passera en erreur */
  }
  const http = (process.env.RABBITMQ_HTTP_URL || "").trim().replace(/\/+$/, "").replace(/\/api$/, "");
  return {
    baseUrl: http ? `${http}/api` : `http://${hote}:${process.env.RABBITMQ_MGMT_PORT || "15672"}/api`,
    auth: "Basic " + Buffer.from(`${user}:${pass}`).toString("base64"),
    vhost: encodeURIComponent(vhost),
  };
}

async function mgmtGet(chemin: string): Promise<{ error?: string }> {
  const m = gestion();
  try {
    const res = await fetch(`${m.baseUrl}${chemin}`, { headers: { Authorization: m.auth }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { error: `${res.status} ${res.statusText}` };
    return (await res.json()) as { error?: string };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
async function mgmtPut(chemin: string, corps: unknown): Promise<boolean> {
  const m = gestion();
  try {
    const res = await fetch(`${m.baseUrl}${chemin}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: m.auth },
      body: JSON.stringify(corps),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
function mgmtPost(chemin: string, corps: unknown): Promise<Response> {
  const m = gestion();
  return fetch(`${m.baseUrl}${chemin}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: m.auth },
    body: JSON.stringify(corps),
    signal: AbortSignal.timeout(10_000),
  });
}

/** Identifiant d'entité pour event_logs.entity_id (INTEGER) : null s'il n'est pas un entier qui y tient */
export function idEntier(id: unknown): number | null {
  const n = Number(id);
  return id !== null && id !== undefined && id !== "" && Number.isInteger(n) && Math.abs(n) <= 2_147_483_647 ? n : null;
}

/**
 * Journal event_logs (obligatoire : sans lui, l'onglet Events de l'Admin Panel reste vide alors que RabbitMQ marche).
 * À appeler au démarrage, AVANT initRabbitMQ. La table est créée par migration Prisma (modèle EventLog).
 */
export function initEventLog(db: Db) {
  journal = (sql, params) => db.query(sql, params).catch((e) => console.error("[event_logs]", (e as Error).message));
}

async function tracerPublication(routingKey: string, table: string, action: string, id: unknown, ok: boolean, err: string | null, payload: unknown) {
  if (!journal) return;
  await journal(
    `INSERT INTO event_logs (routing_key, event_table, action, source_app, entity_id, processed, error, event_data, direction)
     VALUES ($1, $2, $3, $4, CAST($5 AS int4), $6, CAST($7 AS text), CAST($8 AS jsonb), 'published')`,
    [routingKey, table, action, appName(), idEntier(id), ok, err, JSON.stringify(payload)]
  );
}

/** Vérifie la connexion et déclare l'exchange ; avec `queue`, déclare aussi la queue et ses liaisons */
export async function initRabbitMQ({ queue, bindings }: { queue?: string; bindings?: string[] } = {}): Promise<boolean> {
  if (!actif() || !adresse()) {
    etat = "disabled";
    return false;
  }
  etat = "connecting";
  const m = gestion();
  const ov = await mgmtGet("/overview");
  if (ov.error) {
    etat = "error";
    erreur = ov.error;
    return false;
  }
  const ex = encodeURIComponent(exchange());
  await mgmtPut(`/exchanges/${m.vhost}/${ex}`, { type: "topic", durable: true, auto_delete: false });
  if (queue) {
    await mgmtPut(`/queues/${m.vhost}/${encodeURIComponent(queue)}`, { durable: true, auto_delete: false });
    for (const rk of bindings?.length ? bindings : ["#"]) {
      await mgmtPost(`/bindings/${m.vhost}/e/${ex}/q/${encodeURIComponent(queue)}`, { routing_key: rk }).catch(() => undefined);
    }
  }
  etat = "connected";
  erreur = null;
  return true;
}

/**
 * Publie un event `{app}.{table}.{action}` avec la ligne complète (les consommateurs font un upsert, pas un patch).
 * Ne lève jamais : rend false si rien n'est parti. `routed: false` n'est pas un échec (personne n'est encore abonné).
 */
export async function publishEvent(table: string, action: Action, data: Record<string, unknown> = {}, acteur: Acteur | null = null): Promise<boolean> {
  const app = appName();
  const routingKey = `${app}.${table}.${action}`;
  if (etat !== "connected") {
    // Éteint (pas de RABBITMQ_URL) : silence. Sinon l'event est perdu, on le dit.
    if (etat !== "disabled" && etat !== "disconnected") console.warn(`RabbitMQ : event perdu (état ${etat}) — ${routingKey}`);
    return false;
  }
  const m = gestion();
  const payload = {
    id: (data && (data.id ?? data.uuid)) ?? null,
    table,
    action,
    app,
    data,
    timestamp: new Date().toISOString(),
    actor: acteur ? { id: acteur.id ?? null, email: acteur.email ?? null } : null,
  };
  try {
    const res = await mgmtPost(`/exchanges/${m.vhost}/${encodeURIComponent(exchange())}/publish`, {
      routing_key: routingKey,
      payload: JSON.stringify(payload),
      payload_encoding: "string",
      properties: { delivery_mode: 2, content_type: "application/json", app_id: app },
    });
    if (!res.ok) {
      console.error(`RabbitMQ : publication ${routingKey} → HTTP ${res.status}`);
      await tracerPublication(routingKey, table, action, payload.id, false, `HTTP ${res.status}`, payload);
      return false;
    }
    const r = (await res.json()) as { routed?: boolean };
    await tracerPublication(routingKey, table, action, payload.id, true, null, payload);
    return !!r.routed;
  } catch (e) {
    const message = (e as Error).message;
    console.error(`RabbitMQ : publication ${routingKey} en échec : ${message}`);
    await tracerPublication(routingKey, table, action, payload.id, false, message, payload);
    return false;
  }
}

function decoder(msg: { routing_key?: string; payload?: unknown }): MessageRecu {
  const rk = msg.routing_key || "";
  let payload = msg.payload;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      /* texte brut */
    }
  }
  const parties = rk.split(".");
  return { routingKey: rk, app: parties[0], table: parties[1], action: parties.slice(2).join("."), payload };
}

/** Lecture de la queue par intervalle (remplace le consume d'amqplib). Un seul minuteur par app. */
export function startConsumer(queue: string, traiter: (msg: MessageRecu) => Promise<unknown>, { interval = 3000, batch = 10 } = {}) {
  if (minuteur) return;
  const lire = async () => {
    if (lectureEnCours) return;
    lectureEnCours = true;
    try {
      const m = gestion();
      const res = await mgmtPost(`/queues/${m.vhost}/${encodeURIComponent(queue)}/get`, { count: batch, ackmode: "ack_requeue_false", encoding: "auto" });
      if (res.ok) {
        const msgs = (await res.json()) as { routing_key?: string; payload?: unknown }[];
        for (const msg of msgs) {
          try {
            await traiter(decoder(msg));
          } catch {
            /* un message en erreur ne bloque pas la lecture */
          }
        }
      }
    } catch {
      /* nouvelle tentative au prochain tour */
    } finally {
      lectureEnCours = false;
    }
  };
  minuteur = setInterval(lire, interval);
  void lire();
}
export function stopConsumer() {
  if (minuteur) {
    clearInterval(minuteur);
    minuteur = null;
  }
}

export function getStatus() {
  return { connected: etat === "connected", status: etat, error: erreur, exchange: exchange(), app: appName(), mode: "http-api (publish + consume)", eventLog: !!journal };
}

/**
 * Auto-test réel (le « vert » du contrat) : publie un event sonde sur une queue temporaire, puis le relit.
 * Prouve que la publication ET la lecture marchent par l'API HTTP.
 */
export async function selfTest(): Promise<{ ok: boolean; routed?: boolean; consumed?: boolean; exchange?: string; app?: string; reason?: string }> {
  if (!actif() || !adresse()) return { ok: false, reason: "disabled" };
  const m = gestion();
  const app = appName();
  const ex = encodeURIComponent(exchange());
  const sonde = encodeURIComponent(`${app}.__probe__`);
  const nonce = `probe-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  try {
    await mgmtPut(`/exchanges/${m.vhost}/${ex}`, { type: "topic", durable: true, auto_delete: false });
    await mgmtPut(`/queues/${m.vhost}/${sonde}`, { durable: false, auto_delete: true });
    await mgmtPost(`/bindings/${m.vhost}/e/${ex}/q/${sonde}`, { routing_key: `${app}.__probe__.#` });
    const pub = await mgmtPost(`/exchanges/${m.vhost}/${ex}/publish`, {
      routing_key: `${app}.__probe__.ping`,
      payload: JSON.stringify({ nonce }),
      payload_encoding: "string",
      properties: { content_type: "application/json" },
    });
    const corps = pub.ok ? ((await pub.json()) as { routed?: boolean }) : null;
    await new Promise((r) => setTimeout(r, 600));
    let consumed = false;
    const lu = await mgmtPost(`/queues/${m.vhost}/${sonde}/get`, { count: 10, ackmode: "ack_requeue_false", encoding: "auto" });
    if (lu.ok) consumed = ((await lu.json()) as { payload?: unknown }[]).some((x) => String(x.payload).includes(nonce));
    await fetch(`${m.baseUrl}/queues/${m.vhost}/${sonde}`, { method: "DELETE", headers: { Authorization: m.auth }, signal: AbortSignal.timeout(5000) }).catch(() => undefined);
    return { ok: !!(pub.ok && corps?.routed && consumed), routed: !!corps?.routed, consumed, exchange: exchange(), app };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

/** Tests seulement : remet le module dans son état de départ */
export function reinitialiser() {
  stopConsumer();
  etat = "disconnected";
  erreur = null;
  journal = null;
  lectureEnCours = false;
}
