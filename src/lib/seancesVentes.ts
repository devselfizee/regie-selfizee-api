import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";
import { parcoursDeVente, seancesPossibles } from "../codes/codes.js";

// Lien entre les ventes et les séances (photo_uuid PikCloud), commun à la galerie, à la fiche d'un média et à la page
// Paiements, pour qu'elles disent toutes la même chose (retour de Seb du 04/12 : « on ne sait plus qui est payé ») :
// 1. le photo_uuid envoyé avec la vente (transactions.pikcloud_uuid) ;
// 2. sinon le parcours de la séance : même borne, identifiant de vente = code de séance + « -n »
//    (S352-20261204-ZURV9N-2 → parcours S352-20261204-ZURV9N ; daté d'un jour plus tôt pour une séance payée après
//    minuit, voir seancesPossibles), dont le photo_uuid est celui de la photo (pour un événement booth sans photo_uuid
//    envoyé : retrouvé chez Booth par l'heure, voir lib/photosBooth.ts) ;
// 3. sinon, par la borne et l'heure (approximatif) : voir rapprocherParHeure.

/** Vraie vente d'une séance : acceptée, débitée, hors cartes de test, pas à 0 € */
export const VENTE_REELLE = { statut: "ACCEPTEE", test: false, montantTtcCents: { gt: 0 }, moyenPaiement: { not: "AUCUN" } } as const;

export const estVenteReelle = (v: { statut: string; test: boolean; montantTtcCents: number; moyenPaiement: string }) =>
  v.statut === "ACCEPTEE" && !v.test && v.montantTtcCents > 0 && v.moyenPaiement !== "AUCUN";

/** Champs d'une vente utiles aux séances (galerie, fiche d'un média) */
export const SELECTION_VENTE_SEANCE = {
  id: true,
  borneId: true,
  transactionIdModule: true,
  horodatage: true,
  statut: true,
  test: true,
  montantTtcCents: true,
  moyenPaiement: true,
  nbTirages: true,
  produitLibelle: true,
  gratuite: true,
  pikcloudUuid: true,
} as const;
export type VenteDeSeance = Prisma.TransactionGetPayload<{ select: typeof SELECTION_VENTE_SEANCE }>;

const MARGE_PARCOURS_MS = 60 * 60_000;

const parBorne = <T extends { borneId: number }>(lignes: T[]) => {
  const groupes = new Map<number, T[]>();
  for (const l of lignes) groupes.set(l.borneId, [...(groupes.get(l.borneId) ?? []), l]);
  return groupes;
};

/** photo_uuid de la séance de chaque vente : celui envoyé avec la vente, sinon celui du parcours de sa séance. Clé : id de la vente. */
export async function photoUuidsDesVentes(ventes: { id: bigint; borneId: number; transactionIdModule: string; pikcloudUuid: string | null }[]): Promise<Map<bigint, string>> {
  const resultat = new Map<bigint, string>();
  const sans = ventes.filter((v) => {
    if (v.pikcloudUuid) resultat.set(v.id, v.pikcloudUuid);
    return !v.pikcloudUuid;
  });
  if (!sans.length) return resultat;
  const parcours = await prisma.parcours.findMany({
    where: { OR: [...parBorne(sans)].map(([borneId, vs]) => ({ borneId, parcoursId: { in: [...new Set(vs.flatMap((v) => seancesPossibles(v.transactionIdModule)))] } })) },
    select: { borneId: true, parcoursId: true, photoUuid: true },
  });
  const seances = new Map(parcours.map((p) => [`${p.borneId}|${p.parcoursId}`, p.photoUuid]));
  for (const v of sans) {
    const u = parcoursDeVente(seances, v);
    if (u) resultat.set(v.id, u);
  }
  return resultat;
}

/**
 * Ventes des séances de ces photo_uuid (par l'un ou l'autre lien), chacune une fois, avec le photo_uuid de sa séance.
 * `where` : filtre en plus (périmètre des lieux, vraies ventes…).
 */
export async function ventesDesSeances(photoUuids: string[], where: Prisma.TransactionWhereInput): Promise<(VenteDeSeance & { photoUuid: string })[]> {
  const uuids = [...new Set(photoUuids)];
  if (!uuids.length) return [];
  const [directes, parcours] = await Promise.all([
    prisma.transaction.findMany({ where: { AND: [where, { pikcloudUuid: { in: uuids } }] }, select: SELECTION_VENTE_SEANCE }),
    prisma.parcours.findMany({ where: { photoUuid: { in: uuids } }, select: { borneId: true, parcoursId: true, photoUuid: true, debut: true, fin: true } }),
  ]);
  const vues = new Set<bigint>();
  const resultat: (VenteDeSeance & { photoUuid: string })[] = [];
  for (const v of directes) {
    vues.add(v.id);
    resultat.push({ ...v, photoUuid: v.pikcloudUuid! });
  }
  if (parcours.length) {
    const seances = new Map(parcours.map((p) => [`${p.borneId}|${p.parcoursId}`, p.photoUuid!]));
    // Fenêtre de chaque borne : du début du premier parcours à la fin du dernier (une séance payée après minuit a un
    // parcours daté de la veille, retrouvé par parcoursDeVente)
    const ventes = await prisma.transaction.findMany({
      where: {
        AND: [
          where,
          {
            OR: [...parBorne(parcours)].map(([borneId, ps]) => ({
              borneId,
              horodatage: { gte: new Date(Math.min(...ps.map((p) => p.debut.getTime())) - MARGE_PARCOURS_MS), lte: new Date(Math.max(...ps.map((p) => p.fin.getTime())) + MARGE_PARCOURS_MS) },
            })),
          },
        ],
      },
      select: SELECTION_VENTE_SEANCE,
    });
    for (const v of ventes) {
      if (vues.has(v.id)) continue;
      const u = parcoursDeVente(seances, v);
      // Vente qui porte un autre photo_uuid que celui du parcours : c'est le sien qui compte
      if (!u || (v.pikcloudUuid && v.pikcloudUuid !== u)) continue;
      vues.add(v.id);
      resultat.push({ ...v, photoUuid: u });
    }
  }
  return resultat.sort((a, b) => a.horodatage.getTime() - b.horodatage.getTime());
}

/** Vente d'une séance dans la galerie : total encaissé (une séance peut avoir plusieurs paiements) et moyen. */
export interface VenteSeance {
  montantTtcCents: number;
  paiements: number;
  moyenPaiement: string;
  /** Tirages payés (nb_tirages des ventes, « +1 » compris ; 0 pour un achat numérique seul) */
  tirages: number;
  /** Rapprochée par borne et heure, faute de lien entre la vente et la séance */
  approximatif?: boolean;
}

/** Cumul des vraies ventes, par clé (photo_uuid ou id de média) ; les tentatives sans réponse, refusées, annulées ne comptent pas */
export function cumulerVentes<K>(
  ventes: { cle: K; statut: string; test: boolean; montantTtcCents: number; moyenPaiement: string; nbTirages: number }[],
  approximatif = false
): Map<K, VenteSeance> {
  const resultat = new Map<K, VenteSeance>();
  for (const v of ventes) {
    if (!estVenteReelle(v)) continue;
    const s = resultat.get(v.cle);
    if (s) {
      s.montantTtcCents += v.montantTtcCents;
      s.paiements++;
      s.tirages += v.nbTirages;
    } else
      resultat.set(v.cle, {
        montantTtcCents: v.montantTtcCents,
        paiements: 1,
        moyenPaiement: v.moyenPaiement,
        tirages: v.nbTirages,
        ...(approximatif ? { approximatif: true } : {}),
      });
  }
  return resultat;
}

/**
 * Vente à afficher pour une séance (fiche d'un média) : s'il y a eu un paiement accepté, celui-ci avec le total des
 * paiements acceptés de la séance (une tentative sans réponse du terminal suivie d'un paiement accepté = payée) ;
 * sinon la dernière tentative, avec son statut. Ventes triées par heure.
 */
export function venteAffichee<V extends { statut: string; test: boolean; montantTtcCents: number; moyenPaiement: string; nbTirages: number | null }>(
  ventes: V[]
): (V & { paiements: number; tentatives: number }) | null {
  if (!ventes.length) return null;
  const reelles = ventes.filter(estVenteReelle);
  if (!reelles.length) return { ...ventes[ventes.length - 1], paiements: 0, tentatives: ventes.length };
  const somme = (f: (v: V) => number) => reelles.reduce((t, v) => t + f(v), 0);
  return {
    ...reelles[reelles.length - 1],
    montantTtcCents: somme((v) => v.montantTtcCents),
    nbTirages: reelles.some((v) => v.nbTirages !== null) ? somme((v) => v.nbTirages ?? 0) : null,
    paiements: reelles.length,
    tentatives: ventes.length,
  };
}

// Une séance : la prise de vue précède le paiement de quelques secondes à quelques minutes (choix du cadre,
// révélation, offre, « +1 pour un pote »). Au-delà de 10 minutes, ce n'est plus la même séance.
export const AVANT_PAIEMENT_MS = 10 * 60_000;
export const APRES_PAIEMENT_MS = 60_000;

/**
 * Rapprochement par la borne et l'heure, quand rien ne relie la vente à sa séance : chaque vente va au média de la même
 * borne dont la prise de vue est la plus proche du paiement, dans [paiement − 10 min, paiement + 1 min] ; à écart égal,
 * celui que `prefere` désigne. Clé : clé de la vente → id du média.
 */
export function rapprocherParHeure<K, M extends { id: bigint; borneId: number; instant: number }>(
  ventes: { cle: K; borneId: number; instant: number }[],
  medias: M[],
  prefere: (actuel: M, autre: M) => boolean = () => false
): Map<K, M> {
  const resultat = new Map<K, M>();
  for (const v of ventes) {
    let choisi: M | undefined;
    let ecart = Infinity;
    for (const m of medias) {
      if (m.borneId !== v.borneId) continue;
      const delai = v.instant - m.instant; // positif : prise de vue avant le paiement
      if (delai < -APRES_PAIEMENT_MS || delai > AVANT_PAIEMENT_MS) continue;
      const e = Math.abs(delai);
      if (e < ecart || (e === ecart && choisi && prefere(choisi, m))) {
        choisi = m;
        ecart = e;
      }
    }
    if (choisi) resultat.set(v.cle, choisi);
  }
  return resultat;
}
