// Admin Panel — base de données (routes montées sous /adminpanel/db, réservées aux admins Konitys).
// Port du code de référence (dossier de conformité Konitys, code/node/adminpanel/routes/db.js), mêmes formes de réponse.
// Écarts voulus : la console SQL s'exécute dans une transaction en lecture seule, bornée à 15 s, 1 000 lignes et
// 20 Mo (une lecture de toute la table des ventes ne doit pas faire tomber l'API qui reçoit les bornes), et les mots
// interdits sont cherchés en mots entiers (sinon `created_at` et `updated_at` bloquent presque toute requête).
// Les colonnes binaires (images des illustrations, jusqu'à 15 Mo chacune) ne sont jamais rendues : leur taille seule.
import { Router, type NextFunction, type Request, type Response } from "express";
import { messageSql, type Db, type Ligne } from "../../db.js";

const LIGNES_MAX_REQUETE = 1000;
const OCTETS_MAX_REQUETE = 20 * 1024 * 1024;
const binaire = (octets: number) => `<binaire, ${octets} octets>`;

/** Valeurs binaires d'une ligne remplacées par leur taille (du JSON de plusieurs Mo par image sinon) */
function sansBinaire(ligne: Ligne): Ligne {
  for (const [c, v] of Object.entries(ligne)) if (v instanceof Uint8Array) ligne[c] = binaire(v.byteLength);
  return ligne;
}
const entier = (v: unknown) => parseInt(String(v ?? ""), 10);

const tableExiste = async (db: Db, table: unknown) =>
  typeof table === "string" &&
  (await db.query("SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1", [table])).rows.length > 0;

export default function creerRouteurDb({ db }: { db: Db }) {
  const router = Router();
  const route = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

  // GET /adminpanel/db/tables — tables et nombre de lignes
  router.get(
    "/tables",
    route(async (_req, res) => {
      const { rows } = await db.query(`
        SELECT
          t.tablename::text AS table_name,
          (SELECT COUNT(*) FROM information_schema.columns c WHERE c.table_name = t.tablename AND c.table_schema = 'public') AS column_count,
          s.n_live_tup AS row_estimate
        FROM pg_tables t
        LEFT JOIN pg_stat_user_tables s ON s.relname = t.tablename AND s.schemaname = t.schemaname
        WHERE t.schemaname = 'public'
        ORDER BY t.tablename
      `);
      // Compte exact pour les petites tables, estimation pour les grandes
      const tables = [];
      for (const ligne of rows) {
        let lignes = entier(ligne.row_estimate) || 0;
        if (lignes < 10_000) {
          try {
            lignes = entier((await db.query(`SELECT COUNT(*) AS count FROM "${ligne.table_name}"`)).rows[0].count);
          } catch {
            /* on garde l'estimation */
          }
        }
        tables.push({ name: ligne.table_name, columns: entier(ligne.column_count), rows: lignes });
      }
      res.json({ data: tables });
    })
  );

  // POST /adminpanel/db/table-structure — colonnes, clé primaire, clés étrangères, index
  router.post(
    "/table-structure",
    route(async (req, res) => {
      const { table } = req.body ?? {};
      if (!table) return res.status(400).json({ error: "Table name required" });
      if (!(await tableExiste(db, table))) return res.status(404).json({ error: "Table not found" });

      const [columns, pk, indexes, fk] = await Promise.all([
        db.query(
          `SELECT column_name::text AS column_name, data_type::text AS data_type, character_maximum_length, numeric_precision,
                  is_nullable::text AS is_nullable, column_default::text AS column_default, udt_name::text AS udt_name
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1
           ORDER BY ordinal_position`,
          [table]
        ),
        db.query(
          `SELECT a.attname::text AS column_name
           FROM pg_index i
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
           WHERE i.indrelid = CAST(quote_ident($1) AS regclass) AND i.indisprimary`,
          [table]
        ),
        db.query(`SELECT indexname::text AS indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1`, [table]),
        db.query(
          `SELECT tc.constraint_name::text AS constraint_name, kcu.column_name::text AS column_name,
                  ccu.table_name::text AS foreign_table, ccu.column_name::text AS foreign_column
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name
           JOIN information_schema.constraint_column_usage ccu ON tc.constraint_name = ccu.constraint_name
           WHERE tc.table_name = $1 AND tc.constraint_type = 'FOREIGN KEY'`,
          [table]
        ),
      ]);

      res.json({ data: { columns: columns.rows, primaryKey: pk.rows.map((r) => r.column_name), indexes: indexes.rows, foreignKeys: fk.rows } });
    })
  );

  // POST /adminpanel/db/table-data — lignes d'une table, par pages de 500 au plus
  router.post(
    "/table-data",
    route(async (req, res) => {
      const { table, page = 1, limit = 50, orderBy, orderDir = "ASC" } = req.body ?? {};
      if (!table) return res.status(400).json({ error: "Table name required" });
      // Le nom de table doit exister (pas d'injection SQL par le nom)
      if (!(await tableExiste(db, table))) return res.status(404).json({ error: "Table not found" });

      const safeLimit = Math.min(Math.max(1, entier(limit) || 50), 500);
      const safePage = Math.max(1, entier(page) || 1);
      const offset = (safePage - 1) * safeLimit;
      const safeDir = String(orderDir).toUpperCase() === "DESC" ? "DESC" : "ASC";

      let tri = "ORDER BY 1";
      if (typeof orderBy === "string" && orderBy) {
        const col = await db.query(`SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`, [table, orderBy]);
        if (col.rows.length > 0) tri = `ORDER BY "${orderBy.replace(/"/g, '""')}" ${safeDir}`;
      }

      // Colonnes binaires : on ne lit que leur taille (500 images de 15 Mo ne passent pas par la mémoire de l'API)
      const colonnes = await db.query(
        `SELECT column_name::text AS nom, udt_name::text AS type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
        [table]
      );
      const liste = colonnes.rows
        .map(({ nom, type }) => {
          const c = `"${String(nom).replace(/"/g, '""')}"`;
          return type === "bytea" ? `CASE WHEN ${c} IS NULL THEN NULL ELSE '<binaire, ' || octet_length(${c}) || ' octets>' END AS ${c}` : c;
        })
        .join(", ");

      const [donnees, compte] = await Promise.all([
        db.query(`SELECT ${liste || "*"} FROM "${table}" ${tri} LIMIT $1 OFFSET $2`, [safeLimit, offset]),
        db.query(`SELECT COUNT(*) AS total FROM "${table}"`),
      ]);
      const total = entier(compte.rows[0].total);
      res.json({ data: donnees.rows, total, page: safePage, limit: safeLimit, totalPages: Math.ceil(total / safeLimit) });
    })
  );

  // POST /adminpanel/db/query — SELECT uniquement
  router.post(
    "/query",
    route(async (req, res) => {
      const { sql } = req.body ?? {};
      if (!sql || typeof sql !== "string") return res.status(400).json({ error: "SQL query required" });

      const requete = sql.trim().replace(/;+\s*$/, "");
      const debut = requete.toUpperCase();
      if (!["SELECT", "WITH", "EXPLAIN"].some((kw) => new RegExp(`^${kw}\\b`).test(debut))) {
        return res.status(403).json({ error: "Seules les requetes SELECT sont autorisees" });
      }
      if (!debut.startsWith("EXPLAIN")) {
        for (const kw of ["INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "TRUNCATE", "CREATE", "GRANT", "REVOKE"]) {
          if (new RegExp(`\\b${kw}\\b`).test(debut)) return res.status(403).json({ error: `Mot-cle interdit: ${kw}` });
        }
      }

      const depart = Date.now();
      try {
        // Lecture seule garantie par la transaction (même pour EXPLAIN ANALYZE) ; une ligne de plus pour savoir s'il en restait
        const lignes = await db.lectureSeule(async (lecture) => {
          if (debut.startsWith("EXPLAIN")) return (await lecture.query(requete)).rows;
          const bornee = `SELECT * FROM (${requete}\n) AS _requete LIMIT ${LIGNES_MAX_REQUETE + 1}`;
          // Poids du résultat mesuré dans la base avant de le charger dans la mémoire de l'API
          const poids = Number((await lecture.query(`SELECT COALESCE(SUM(pg_column_size(_r)), 0) AS octets FROM (${bornee}) AS _r`)).rows[0].octets);
          if (poids > OCTETS_MAX_REQUETE) {
            throw new Error(`Résultat trop volumineux (${Math.round(poids / 1024 / 1024)} Mo, 20 au plus) : choisir moins de colonnes (pas les colonnes binaires) ou ajouter un LIMIT`);
          }
          return (await lecture.query(bornee)).rows;
        });
        const tronquee = lignes.length > LIGNES_MAX_REQUETE;
        const data = (tronquee ? lignes.slice(0, LIGNES_MAX_REQUETE) : lignes).map(sansBinaire);
        res.json({ data, rowCount: data.length, fields: data.length ? Object.keys(data[0]) : [], duration: Date.now() - depart, truncated: tronquee });
      } catch (e) {
        // Erreur de la requête de l'admin (syntaxe, colonne inconnue, délai dépassé) : son message, pas un 500 muet
        res.status(400).json({ error: messageSql(e) });
      }
    })
  );

  // GET /adminpanel/db/schema — schéma complet (tables, colonnes, relations)
  router.get(
    "/schema",
    route(async (_req, res) => {
      const [tablesR, colonnesR, fkR, pkR] = await Promise.all([
        db.query(`
          SELECT t.tablename::text AS name, s.n_live_tup AS row_estimate
          FROM pg_tables t
          LEFT JOIN pg_stat_user_tables s ON s.relname = t.tablename AND s.schemaname = t.schemaname
          WHERE t.schemaname = 'public'
          ORDER BY t.tablename
        `),
        db.query(`
          SELECT table_name::text AS table_name, column_name::text AS column_name, data_type::text AS data_type, udt_name::text AS udt_name,
                 is_nullable::text AS is_nullable, column_default::text AS column_default, ordinal_position
          FROM information_schema.columns
          WHERE table_schema = 'public'
          ORDER BY table_name, ordinal_position
        `),
        db.query(`
          SELECT tc.table_name::text AS source_table, kcu.column_name::text AS source_column,
                 ccu.table_name::text AS target_table, ccu.column_name::text AS target_column, tc.constraint_name::text AS constraint_name
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
          JOIN information_schema.constraint_column_usage ccu ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
          WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'
          ORDER BY tc.table_name
        `),
        db.query(`
          SELECT tc.table_name::text AS table_name, kcu.column_name::text AS column_name
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
          WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public'
        `),
      ]);

      const pkMap: Record<string, string[]> = {};
      for (const r of pkR.rows) (pkMap[r.table_name] ??= []).push(r.column_name);

      const colMap: Record<string, unknown[]> = {};
      for (const r of colonnesR.rows) {
        (colMap[r.table_name] ??= []).push({
          name: r.column_name,
          type: r.udt_name || r.data_type,
          nullable: r.is_nullable === "YES",
          default: r.column_default,
          isPk: (pkMap[r.table_name] || []).includes(r.column_name),
        });
      }

      const tables = tablesR.rows.map((t) => ({ name: t.name, rows: entier(t.row_estimate) || 0, columns: colMap[t.name] || [], primaryKey: pkMap[t.name] || [] }));
      const relationships = fkR.rows.map((r) => ({ source: r.source_table, sourceColumn: r.source_column, target: r.target_table, targetColumn: r.target_column, constraint: r.constraint_name }));
      const nom = (await db.query("SELECT current_database()::text AS nom")).rows[0]?.nom || "unknown";

      res.json({ data: { name: nom, tables, relationships, tableCount: tables.length } });
    })
  );

  return router;
}
