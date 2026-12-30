// Accès base du module Konitys (/adminpanel/*, journal event_logs, copies _ref).
// Le code de référence attend un objet `db.query(sql, params)` qui rend `{ rows }`, comme un pool pg : ici un
// adaptateur sur le client Prisma de l'API (une seule réserve de connexions, pas de dépendance en plus).
// Différence avec pg : Prisma type les paramètres (une chaîne est un `text`), d'où les CAST explicites dans le SQL
// du module quand la colonne n'est pas du texte.
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Ligne = Record<string, any>;
export interface Resultat {
  rows: Ligne[];
  rowCount: number;
}

export interface Db {
  query(sql: string, params?: unknown[]): Promise<Resultat>;
  /** Exécute `fn` dans une transaction en lecture seule, bornée dans le temps (console SQL de l'Admin Panel) */
  lectureSeule<T>(fn: (db: Db) => Promise<T>, delaiMs?: number): Promise<T>;
}

type Client = Pick<Prisma.TransactionClient, "$queryRawUnsafe" | "$executeRawUnsafe">;

// Une requête qui rend des lignes passe par $queryRawUnsafe, les autres (INSERT, DELETE, TRUNCATE…) par $executeRawUnsafe
const REND_DES_LIGNES = /^\s*(select|with|explain|show|values|table)\b/i;

function requete(client: Client) {
  return async (sql: string, params: unknown[] = []): Promise<Resultat> => {
    if (REND_DES_LIGNES.test(sql) || /\breturning\b/i.test(sql)) {
      const rows = await client.$queryRawUnsafe<Ligne[]>(sql, ...params);
      return { rows, rowCount: rows.length };
    }
    const n = await client.$executeRawUnsafe(sql, ...params);
    return { rows: [], rowCount: n };
  };
}

export const db: Db = {
  query: requete(prisma),
  lectureSeule(fn, delaiMs = 15_000) {
    return prisma.$transaction(
      async (tx) => {
        // Première instruction de la transaction : plus aucune écriture possible, quel que soit le SQL reçu
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.round(delaiMs)}`);
        const enLecture: Db = { query: requete(tx), lectureSeule: (f) => f(enLecture) };
        return fn(enLecture);
      },
      { timeout: delaiMs + 5_000, maxWait: 5_000 }
    );
  },
};

/** Message d'une erreur SQL, sans l'habillage de Prisma (affiché à l'admin dans la console SQL) */
export function messageSql(err: unknown): string {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const m = (err.meta as { message?: unknown } | undefined)?.message;
    if (typeof m === "string" && m) return m;
  }
  const brut = err instanceof Error ? err.message : String(err);
  return brut.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? brut;
}
