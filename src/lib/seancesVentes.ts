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

// ——— Séances payées des médias (galerie de la Régie et galerie client) ———

/**
 * Ventes des médias sans vente reliée à leur séance (ni photo_uuid envoyé avec la vente, ni parcours) : chaque vente
 * qui ne retrouve pas sa séance va au média de la même borne dont la prise de vue est la plus proche, dans
 * [paiement − 10 min, paiement + 1 min], choisi parmi tous les médias de la borne (pas seulement ceux des filtres :
 * la galerie, la fiche d'un média et la page Paiements font le même choix). Une séance à plusieurs médias (photo,
 * vidéo) : la vente vaut pour chacun. Clé : id du média ; `ventes` : ids des ventes rapprochées.
 */
export async function ventesParBorneEtHeure(
  base: Prisma.MediaWhereInput,
  payees: Map<string, VenteSeance>,
  portee: Prisma.TransactionWhereInput
): Promise<Map<bigint, { seance: VenteSeance; ventes: bigint[] }>> {
  const resultat = new Map<bigint, { seance: VenteSeance; ventes: bigint[] }>();
  const cibles = await prisma.media.findMany({
    where: { AND: [base, { borneId: { not: null }, datePhoto: { not: null } }, { OR: [{ photoUuid: null }, { photoUuid: { notIn: [...payees.keys()] } }] }] },
    select: { id: true, borneId: true, datePhoto: true },
  });
  if (!cibles.length) return resultat;
  const bornes = [...new Set(cibles.map((m) => m.borneId!))];
  const instants = cibles.map((m) => m.datePhoto!.getTime());
  const ventes = await prisma.transaction.findMany({
    where: {
      ...portee,
      ...VENTE_REELLE,
      borneId: { in: bornes },
      horodatage: { gte: new Date(Math.min(...instants) - APRES_PAIEMENT_MS), lte: new Date(Math.max(...instants) + AVANT_PAIEMENT_MS) },
    },
    select: SELECTION_VENTE_SEANCE,
    orderBy: { horodatage: "asc" },
  });
  if (!ventes.length) return resultat;
  // Une vente reliée à sa séance (photo_uuid ou parcours) dont la séance a un média est déjà à sa place : pas de rapprochement
  const seanceDe = await photoUuidsDesVentes(ventes);
  const seancesVues = [...new Set(seanceDe.values())];
  const avecMedia = new Set(
    seancesVues.length ? (await prisma.media.findMany({ where: { photoUuid: { in: seancesVues } }, select: { photoUuid: true }, distinct: ["photoUuid"] })).map((m) => m.photoUuid!) : []
  );
  const libres = ventes.filter((v) => !avecMedia.has(seanceDe.get(v.id) ?? ""));
  if (!libres.length) return resultat;
  const paiements = libres.map((v) => v.horodatage.getTime());
  const payes = [...new Set([...payees.keys(), ...avecMedia])];
  const candidats = (
    await prisma.media.findMany({
      where: {
        borneId: { in: bornes },
        datePhoto: { gte: new Date(Math.min(...paiements) - AVANT_PAIEMENT_MS), lte: new Date(Math.max(...paiements) + APRES_PAIEMENT_MS) },
        OR: [{ photoUuid: null }, { photoUuid: { notIn: payes } }],
      },
      select: { id: true, borneId: true, datePhoto: true, photoUuid: true },
    })
  ).map((m) => ({ id: m.id, borneId: m.borneId!, instant: m.datePhoto!.getTime(), photoUuid: m.photoUuid }));
  const choix = rapprocherParHeure(
    libres.map((v) => ({ cle: v, borneId: v.borneId, instant: v.horodatage.getTime() })),
    candidats
  );
  const parMedia = new Map<bigint, typeof libres>();
  for (const [v, m] of choix) {
    for (const c of m.photoUuid ? candidats.filter((x) => x.photoUuid === m.photoUuid) : [m]) parMedia.set(c.id, [...(parMedia.get(c.id) ?? []), v]);
  }
  const voulus = new Set(cibles.map((m) => m.id));
  for (const [id, vs] of parMedia) {
    const seance = cumulerVentes(
      vs.map((v) => ({ ...v, cle: 0 })),
      true
    ).get(0);
    if (voulus.has(id) && seance) resultat.set(id, { seance, ventes: vs.map((v) => v.id) });
  }
  return resultat;
}

/**
 * Séances payées des médias, par photo_uuid : ventes acceptées, débitées et réelles (hors cartes de test), reliées à la
 * séance par le photo_uuid envoyé avec la vente ou par le parcours de la séance. Une séance à 0 € (gratuite, code à
 * 100 %, sans moyen de paiement) n'est pas payée (retour du 13/11 : « Payée · 0,00 € ») ; une tentative sans réponse
 * du terminal non plus.
 */
export async function seancesPayees(uuids: string[], portee: Prisma.TransactionWhereInput): Promise<Map<string, VenteSeance>> {
  const ventes = await ventesDesSeances(uuids, { ...portee, ...VENTE_REELLE });
  return cumulerVentes(ventes.map((v) => ({ ...v, cle: v.photoUuid })));
}

/**
 * Médias achetés parmi ceux de `base` : séance payée par son lien (photo_uuid) ou média rapproché d'une vente par l'heure
 * (même règle et mêmes fonctions que la galerie de la Régie). `portee` : les ventes à relier (le lieu).
 */
export async function mediasAchetes(base: Prisma.MediaWhereInput, portee: Prisma.TransactionWhereInput): Promise<{ uuids: string[]; ids: bigint[] }> {
  const uuidsBase = (await prisma.media.findMany({ where: { AND: [base, { photoUuid: { not: null } }] }, select: { photoUuid: true }, distinct: ["photoUuid"] })).map((x) => x.photoUuid!);
  const payees = await seancesPayees(uuidsBase, portee);
  const approches = await ventesParBorneEtHeure(base, payees, portee);
  return { uuids: [...payees.keys()], ids: [...approches.keys()] };
}
