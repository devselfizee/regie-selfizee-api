// Démarrage de la partie Konitys de l'API, après app.listen et jamais dans les tests (01-CONFORMITE.md § 5.3) :
// le journal event_logs d'abord, RabbitMQ ensuite. Sans RABBITMQ_URL, l'API tourne normalement, sans rien publier.
import { db } from "./db.js";
import { initEventLog } from "./rabbitmq-http.js";
import { demarrerRefSync } from "./refSync.js";

const JOUR = 86_400_000;

/** Jours de journal gardés (EVENT_LOGS_RETENTION_JOURS, 90 par défaut ; 0 : jamais purgé) */
export function retentionJournal(valeur = process.env.EVENT_LOGS_RETENTION_JOURS): number {
  const n = Number(valeur ?? "");
  return valeur !== undefined && valeur.trim() !== "" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 90;
}

/** Efface les lignes d'event_logs plus vieilles que la rétention : chaque ligne garde le contenu complet de l'event */
export async function purgerEventLogs(jours = retentionJournal()): Promise<number> {
  if (!jours) return 0;
  return (await db.query("DELETE FROM event_logs WHERE created_at < now() - make_interval(days => CAST($1 AS int4))", [jours])).rowCount;
}

export function demarrerKonitys() {
  initEventLog(db); // AVANT RabbitMQ : sans lui, l'onglet Events de l'Admin Panel reste vide
  demarrerRefSync(db).catch((e) => console.error("[RefSync]", (e as Error).message));
  const purge = () =>
    purgerEventLogs()
      .then((n) => n && console.log(`Konitys : ${n} ligne(s) du journal des events supprimée(s) (rétention)`))
      .catch((e) => console.error("Purge du journal des events :", (e as Error).message));
  setTimeout(purge, 2 * 60_000).unref();
  setInterval(purge, JOUR).unref();
}
