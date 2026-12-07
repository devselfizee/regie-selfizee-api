// Droits d'un profil de l'Admin Panel, pour les comptes clients de la Régie (realm « regie », option 2 du 20/11/2026).
// Le gateway ne connaît pas ces comptes : la Régie lit, avec son compte de service, les droits « regie » du profil
// attribué au compte. Cache 5 min. Refus par défaut : null en cas de doute.
//
// Réponse du gateway (confirmée par la plateforme le 23/11/2026) pour GET /api/permissions/profiles/:id/permissions :
//   { data: { direct:    { <app_key>: { <clé>: true | false } },
//             inherited: { <app_key>: { <clé>: [ { id, name } ] } } } }
// - direct : droits posés sur le profil (false = refus explicite) ;
// - inherited : droits accordés par les profils inclus, déjà calculés sur toute la descendance (que des accords).
// Un droit est effectif s'il vaut true dans direct ou s'il est présent dans inherited. `?app_key=` est ignoré par le
// gateway : on lit data.direct.regie et data.inherited.regie. Profil inexistant : direct {} (pas de 404) → aucun droit.

import { jetonService, serviceDroits } from "../lib/keycloakService.js";
import { APP_KEY } from "./schema.js";

const GATEWAY_URL = () => (process.env.KONITYS_GATEWAY_URL || "").trim().replace(/\/+$/, "");
const TTL_MS = 5 * 60_000;

const cache = new Map<number, { at: number; droits: Record<string, boolean> }>();

const deData = (corps: unknown): unknown => (corps && typeof corps === "object" && "data" in corps ? (corps as { data: unknown }).data : corps);
const objet = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** Droits « regie » effectifs d'après la réponse de GET /api/permissions/profiles/:id/permissions (voir en-tête) */
export function grantsRegie(corps: unknown, app = APP_KEY): Record<string, boolean> {
  const d = objet(deData(corps));
  if (!d) return {};
  const droits: Record<string, boolean> = {};
  for (const [cle, v] of Object.entries(objet(objet(d.direct)?.[app]) ?? {})) if (v === true) droits[cle] = true;
  for (const [cle, v] of Object.entries(objet(objet(d.inherited)?.[app]) ?? {})) if (v === true || (Array.isArray(v) && v.length)) droits[cle] = true;
  return droits;
}

async function lireJson(chemin: string, jeton: string): Promise<unknown> {
  const r = await fetch(`${GATEWAY_URL()}${chemin}`, { headers: { Authorization: `Bearer ${jeton}` }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`${chemin} : HTTP ${r.status}`);
  return r.json();
}

/** Pourquoi les droits d'un profil n'ont pas pu être lus (le compte n'a alors aucun droit) */
export type RaisonDroitsNonLus = "GATEWAY_NON_CONFIGURE" | "JETON_NON_OBTENU" | "LECTURE_ECHOUEE";
export type LectureDroits = { droits: Record<string, boolean>; raison?: undefined; detail?: undefined } | { droits: null; raison: RaisonDroitsNonLus; detail?: string };

/**
 * Droits « regie » accordés par ce profil (hérités compris), ou la raison pour laquelle on ne peut pas les lire :
 * la Régie refuse alors tout au compte, et l'écran « Accès non accordé » explique pourquoi. `lecteur` remplaçable
 * pour les tests.
 */
export async function lireDroitsDuProfil(
  profilId: number,
  lecteur?: (chemin: string) => Promise<unknown>,
  maintenant = Date.now()
): Promise<LectureDroits> {
  const enCache = cache.get(profilId);
  if (enCache && maintenant - enCache.at < TTL_MS) return { droits: enCache.droits };
  let lire = lecteur;
  if (!lire) {
    if (!GATEWAY_URL()) return { droits: null, raison: "GATEWAY_NON_CONFIGURE" };
    const identifiants = serviceDroits();
    const jeton = await jetonService(identifiants);
    if (!jeton) return { droits: null, raison: "JETON_NON_OBTENU", detail: identifiants ? "Keycloak a refusé ou n'a pas répondu" : "KONITYS_DROITS_CLIENT_ID / _SECRET absents" };
    lire = (chemin) => lireJson(chemin, jeton);
  }
  try {
    const droits = grantsRegie(await lire(`/api/permissions/profiles/${profilId}/permissions`));
    cache.set(profilId, { at: maintenant, droits });
    return { droits };
  } catch (e) {
    console.warn(`[perms] droits du profil ${profilId} non lus (compte régie : aucun droit) :`, (e as Error).message);
    return { droits: null, raison: "LECTURE_ECHOUEE", detail: (e as Error).message };
  }
}

/** Droits du profil, ou null si on ne peut pas les lire (voir lireDroitsDuProfil) */
export async function droitsDuProfil(profilId: number, lecteur?: (chemin: string) => Promise<unknown>, maintenant = Date.now()): Promise<Record<string, boolean> | null> {
  return (await lireDroitsDuProfil(profilId, lecteur, maintenant)).droits;
}

/** Libellés des profils (id → nom) lus avec le compte de service ; vide si indisponible */
export async function libellesProfilsService(): Promise<Record<number, string>> {
  if (!GATEWAY_URL()) return {};
  const jeton = await jetonService(serviceDroits());
  if (!jeton) return {};
  try {
    return libellesDe(await lireJson("/api/permissions/profiles", jeton));
  } catch {
    return {};
  }
}

/** Réponse de GET /api/permissions/profiles (ou /composition : { id, nom, alias }) → id → nom */
export function libellesDe(corps: unknown): Record<number, string> {
  const d = deData(corps);
  const liste = (Array.isArray(d) ? d : []) as Record<string, unknown>[];
  const nom = (p: Record<string, unknown>) => [p.libelle, p.label, p.nom, p.name, p.titre].find((v) => typeof v === "string" && v.trim()) as string | undefined;
  return Object.fromEntries(liste.filter((p) => p && Number.isInteger(Number(p.id)) && nom(p)).map((p) => [Number(p.id), nom(p)!]));
}

/** Profils qu'on peut attribuer à un compte client : REGIE_PROFILS_CLIENTS (ids séparés par des virgules) */
export function profilsClientsAutorises(valeur = process.env.REGIE_PROFILS_CLIENTS): number[] {
  return [...new Set((valeur ?? "").split(/[,;\s]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
}

/**
 * Profil des apporteurs d'affaires invités dans le realm « regie » (03/12/2026) : REGIE_PROFIL_APPORTEUR (un id), sinon
 * null. Un compte régie sans entreprise n'entre qu'avec ce profil.
 */
export function profilApporteur(valeur = process.env.REGIE_PROFIL_APPORTEUR): number | null {
  const n = Number((valeur ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function viderCacheProfils() {
  cache.clear();
}
