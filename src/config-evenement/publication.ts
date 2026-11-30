import { prisma } from "../lib/prisma.js";
import { GRILLE_DEFAUT, grilleSchema, type Grille } from "../tarifs/grille.js";
import { genererConfig, type HoraireOuverture } from "./generation.js";
import { avecGrilleDuLieu, avecInfosDuLieu, infosDuLieu, reglagesSchema, type Reglages } from "./reglages.js";

// « À republier » : ce que la borne recevrait aujourd'hui diffère-t-il de ce qui a été publié ?
//
// Le config.json d'un événement ne dépend pas que de sa fiche : il reprend les tarifs du lieu (ou de base, s'il en
// hérite), les infos du lieu pour la borne (nom affiché, avis, réseaux, assistance) et ses horaires. Jusqu'au
// 30/11/2026, seule une modification de la fiche de l'événement le faisait passer « à publier » : corriger les tarifs
// de base ou le contact d'assistance d'un lieu ne proposait rien, et les bornes gardaient l'ancienne version.
//
// La règle ne dépend d'aucun « pense à prévenir les événements » dans les écrans de saisie : on régénère le
// config.json et on le compare à celui figé à la publication. Tout ce qui entre dans le config.json est donc suivi,
// y compris ce qu'on y ajoutera plus tard. Conséquence voulue : quand la Régie apprend à écrire un nouveau réglage
// dans le config.json, les événements publiés avant passent « à publier » (la borne ne l'a pas encore).
//
// Les cadres du studio sont laissés hors de la comparaison (leurs dessins sont lourds à charger pour une liste) : un
// cadre modifié avance déjà la date de l'événement (toucher, acces.ts), comme une modification de sa fiche.

/** Ce qu'un événement reprend de son lieu pour son config.json. */
export interface ContexteLieu {
  tarifsLieu: { grille: Grille };
  infosLieu: ReturnType<typeof infosDuLieu>;
  horaires: HoraireOuverture[];
}

/** Réglages enregistrés, avec la grille et les infos du lieu (ce que la borne recevra). */
export const reglagesEffectifs = (brut: unknown, { tarifsLieu, infosLieu }: Pick<ContexteLieu, "tarifsLieu" | "infosLieu">): Reglages =>
  avecInfosDuLieu(avecGrilleDuLieu(reglagesSchema.parse(brut), tarifsLieu.grille), infosLieu);

/** Valeur JSON aux clés triées : deux config.json égaux s'écrivent pareil (PostgreSQL ne garde pas l'ordre des clés). */
function canonique(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonique);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonique((v as Record<string, unknown>)[k])]));
  }
  return v;
}

/** Le config.json sans ce qui change à chaque publication (la date) ni les cadres du studio. */
function comparable(config: unknown): string {
  const c = JSON.parse(JSON.stringify(config ?? null)) as { event?: Record<string, unknown>; compositions?: unknown } | null;
  if (!c || typeof c !== "object") return "null";
  delete c.compositions;
  if (c.event && typeof c.event === "object") delete c.event.updateDate;
  return JSON.stringify(canonique(c));
}

/** Vrai si ces deux config.json diraient la même chose à la borne (cadres du studio et date de publication à part). */
export const memeConfig = (a: unknown, b: unknown) => comparable(a) === comparable(b);

export interface EvenementPublie {
  code: string;
  motDePasseTableau: string;
  habituel: boolean;
  nom: string | null;
  reglages: unknown;
  publieeLe: Date | null;
  updatedAt: Date;
  configPubliee: unknown;
}

/**
 * L'événement est-il à (re)publier ? Jamais publié, modifié depuis (fiche, cadres, photos d'exemple), ou son
 * config.json ne serait plus le même : tarifs de base ou du lieu, infos et contacts du lieu, horaires.
 */
export function aRepublier(e: EvenementPublie, lieu: ContexteLieu): boolean {
  if (e.publieeLe === null || e.updatedAt > e.publieeLe) return true;
  if (e.configPubliee == null) return false;
  try {
    const config = genererConfig({
      code: e.code, motDePasseTableau: e.motDePasseTableau, reglages: reglagesEffectifs(e.reglages, lieu), horaires: lieu.horaires,
      maintenant: e.publieeLe, nomEvenement: e.habituel ? null : e.nom,
    });
    return !memeConfig(config, e.configPubliee);
  } catch (err) {
    // Réglages d'un ancien format : on ne sait pas comparer, on n'invente pas une modification
    console.error(`Événement ${e.code} : comparaison avec la version publiée impossible`, err);
    return false;
  }
}

const hhmm = (d: Date) => d.toISOString().slice(11, 16);

/**
 * Le contexte de plusieurs lieux en quatre requêtes (liste de tous les événements). Même résultat que la fiche d'un
 * événement : tarifs du lieu sinon de base sinon d'usine ; infos du lieu enregistrées, sinon celles de son événement
 * par défaut ; horaires de toute l'année.
 */
export async function contextesLieux(lieuIds: number[]): Promise<Map<number, ContexteLieu>> {
  const ids = [...new Set(lieuIds)];
  if (!ids.length) return new Map();
  const [lieux, grilles, habituels] = await Promise.all([
    prisma.lieu.findMany({
      where: { id: { in: ids } },
      select: { id: true, enseigne: true, ville: true, infosBorne: true, horaires: { where: { saisonId: null }, select: { jourSemaine: true, ouverture: true, fermeture: true } } },
    }),
    prisma.grilleTarifs.findMany({ where: { OR: [{ lieuId: null }, { lieuId: { in: ids } }] }, select: { lieuId: true, grille: true } }),
    prisma.configEvenement.findMany({ where: { lieuId: { in: ids }, habituel: true }, select: { lieuId: true, reglages: true } }),
  ]);
  const grille = (lieuId: number | null) => {
    const g = grilles.find((x) => x.lieuId === lieuId);
    return g ? grilleSchema.parse(g.grille) : null;
  };
  const base = grille(null) ?? GRILLE_DEFAUT;
  return new Map(
    lieux.map((l) => [
      l.id,
      {
        tarifsLieu: { grille: grille(l.id) ?? base },
        infosLieu: l.infosBorne ? infosDuLieu(l.infosBorne, l) : infosDuLieu(null, l, habituels.find((h) => h.lieuId === l.id)?.reglages),
        horaires: l.horaires.map((h) => ({ jourSemaine: h.jourSemaine, ouverture: hhmm(h.ouverture), fermeture: hhmm(h.fermeture) })),
      },
    ])
  );
}
