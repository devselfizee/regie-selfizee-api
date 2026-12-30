// Tables de la Régie publiées sur le bus Konitys (RabbitMQ, clé de routage regie.{table}.{action}).
// Une table est « possédée » quand la Régie en est la source de vérité. La liste est validée par le développeur avant
// toute publication (01-CONFORMITE.md § 5.4), en particulier pour les données personnelles : rien n'est publié
// tant qu'une table n'est pas inscrite ici.
import { db } from "./db.js";
import { getStatus, publishEvent, type Acteur, type Action } from "./rabbitmq-http.js";

export interface TablePubliee {
  table: string;
  actions: Action[];
  /** Colonnes jamais publiées : secrets, données inutiles aux autres apps */
  exclues?: string[];
}

export const TABLES_PUBLIEES: TablePubliee[] = [];

/** Liste rendue à l'Admin Panel (GET /adminpanel/events/published) */
export const EVENTS_PUBLIES = TABLES_PUBLIEES.map(({ table, actions }) => ({ table, actions }));

/** Ligne publiée : la ligne de la base (noms de colonnes de la base), sans les colonnes exclues */
export function lignePubliee(t: TablePubliee, ligne: Record<string, unknown>): Record<string, unknown> {
  const exclues = new Set(t.exclues ?? []);
  return Object.fromEntries(Object.entries(ligne).filter(([c]) => !exclues.has(c)));
}

/**
 * À appeler après une écriture validée en base (après le commit) sur une table publiée : relit la ligne complète et
 * la publie. Ne bloque ni ne fait échouer la requête : rien n'est attendu, une erreur est seulement tracée.
 * Table absente de TABLES_PUBLIEES, action non déclarée ou RabbitMQ éteint : rien.
 */
export function publier(table: string, action: Action, id: number | string, acteur: Acteur | null = null): void {
  const t = TABLES_PUBLIEES.find((x) => x.table === table);
  if (!t || !t.actions.includes(action) || !getStatus().connected) return;
  void (async () => {
    let ligne: Record<string, unknown> = { id };
    if (action !== "deleted") {
      const { rows } = await db.query(`SELECT * FROM "${t.table}" WHERE id = $1`, [id]);
      if (!rows.length) return;
      ligne = lignePubliee(t, rows[0]);
    }
    await publishEvent(t.table, action, ligne, acteur);
  })().catch((e) => console.error(`Konitys : publication ${table}.${action} :`, (e as Error).message));
}
