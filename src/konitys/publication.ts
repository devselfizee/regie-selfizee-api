// Tables de la Régie publiées sur le bus Konitys (RabbitMQ, clé de routage regie.{table}.{action}).
// Une table est « possédée » quand la Régie en est la source de vérité. Liste validée par le développeur le
// 30/12/2026 (01-CONFORMITE.md § 5.4) : le référentiel seulement. Aucun contact, aucune vente, aucun invité, aucun
// compte. Ne pas inscrire une table qui contient des données personnelles sans le lui demander.
import type { Request } from "express";
import type { UtilisateurRequest } from "../middleware/utilisateur.js";
import { db } from "./db.js";
import { getStatus, publishEvent, type Acteur, type Action } from "./rabbitmq-http.js";

export interface TablePubliee {
  table: string;
  actions: Action[];
  /** Colonnes jamais publiées : secrets, textes libres, données inutiles aux autres apps */
  exclues?: string[];
}

export const TABLES_PUBLIEES = [
  // Lieu supprimé (supprime_le) : « archived », la ligne reste en base. Sans les notes, la localisation des clés,
  // la disponibilité des contacts ni les infos de la borne sur place (codes d'accès, wifi…).
  { table: "lieux", actions: ["inserted", "updated", "archived"], exclues: ["notes", "concurrence_photo_notes", "infos_borne", "localisation_cles", "disponibilite_contacts"] },
  // Sans la clé d'API, les coûts, ni l'état relevé à chaque heartbeat ou vente (il changerait toutes les 5 minutes)
  {
    table: "bornes",
    actions: ["inserted", "updated", "archived"],
    exclues: ["api_key_hash", "api_key_prefix", "api_key_cree_le", "cout_achat_cents", "duree_amortissement_mois", "logiciel_version", "dernier_heartbeat", "derniere_vente"],
  },
  { table: "affectations_borne", actions: ["inserted", "updated", "deleted"], exclues: ["emplacement_notes"] },
  { table: "entreprises", actions: ["inserted", "updated"], exclues: ["notes"] },
  { table: "gammes", actions: ["inserted", "updated"] },
  { table: "ref_valeurs", actions: ["inserted", "updated"] },
] as const satisfies readonly TablePubliee[];

export type NomTablePubliee = (typeof TABLES_PUBLIEES)[number]["table"];

/** Liste rendue à l'Admin Panel (GET /adminpanel/events/published) */
export const EVENTS_PUBLIES = TABLES_PUBLIEES.map(({ table, actions }) => ({ table, actions: [...actions] }));

/** Ligne publiée : la ligne de la base (noms de colonnes de la base), sans les colonnes exclues */
export function lignePubliee(t: TablePubliee, ligne: Record<string, unknown>): Record<string, unknown> {
  const exclues = new Set(t.exclues ?? []);
  return Object.fromEntries(Object.entries(ligne).filter(([c]) => !exclues.has(c)));
}

/** Celui qui agit, pour le champ `actor` de l'event : le salarié connecté à la place d'un client, sinon l'utilisateur */
export function acteurDe(req: Request): Acteur | null {
  const r = req as UtilisateurRequest;
  const u = r.connectePar ?? r.utilisateur;
  return u ? { id: u.id, email: u.email } : null;
}

/**
 * À appeler après une écriture validée en base (après le commit, jamais dans une transaction) sur une table publiée :
 * relit chaque ligne complète et la publie. Ne bloque ni ne fait échouer l'appelant : rien n'est attendu, une erreur
 * est seulement tracée. RabbitMQ éteint ou action non déclarée : rien. Les données de démonstration (demo) ne sont
 * jamais publiées.
 */
export function publier(table: NomTablePubliee, action: Action, ids: number | readonly number[], acteur: Acteur | null = null): void {
  const t: TablePubliee | undefined = TABLES_PUBLIEES.find((x) => x.table === table);
  const liste = [...new Set(typeof ids === "number" ? [ids] : ids)].filter((id) => Number.isInteger(id));
  if (!t || !t.actions.includes(action) || !liste.length || !getStatus().connected) return;
  void (async () => {
    for (const id of liste) {
      let ligne: Record<string, unknown> = { id };
      if (action !== "deleted") {
        const { rows } = await db.query(`SELECT * FROM "${t.table}" WHERE id = $1`, [id]);
        if (!rows.length || rows[0].demo === true) continue;
        ligne = lignePubliee(t, rows[0]);
      }
      await publishEvent(t.table, action, ligne, acteur);
    }
  })().catch((e) => console.error(`Konitys : publication ${table}.${action} :`, (e as Error).message));
}
