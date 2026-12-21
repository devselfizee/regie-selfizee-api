import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import {
  analyserIdentifiantSeance,
  APRES_SEANCE_MS,
  AVANT_SEANCE_MS,
  etatBorneAuMoment,
  etatImpression,
  identifiantsVoisins,
  resumer,
  suiteADonner,
  verdictPaiement,
  type BorneAuMoment,
  type ErreurBorne,
  type Impression,
  type Paiement,
  type ParcoursSeance,
  type PassageTerminal,
  type Suite,
  type VenteSeance,
} from "./verdict.js";

// Fiche d'assistance d'une séance : rassemble ce que la borne a envoyé à la Régie (ventes, parcours, signes de vie,
// événements MQTT) et le conclut avec les règles de verdict.ts. Lecture seule. Les 4 derniers chiffres de la carte
// servent à retrouver une séance, ils ne sont jamais rendus.

/** Périmètre des lieux de l'utilisateur (perimetreLieux) ; null : tous les lieux */
export type PerimetreSeances = { lieuIds?: number[]; commercialId?: number } | null;

// En ligne : signe de vie depuis moins de 15 minutes, comme le monitoring live (routes/supervision.ts)
const EN_LIGNE_MS = 15 * 60_000;
const MAX_EVENEMENTS = 30;

export interface FicheSeance {
  seance: {
    /** Identifiant du parcours quand il est reçu, sinon celui demandé (sans n° de paiement) */
    identifiant: string;
    borne: string;
    code: string;
    debut: Date | null;
    fin: Date | null;
    issue: string | null;
    lieu: { id: number; enseigne: string } | null;
  };
  paiement: Paiement & {
    /** Chaque passage par un moyen de paiement et chaque remboursement, dans l'ordre */
    paiements: {
      identifiant: string;
      le: Date;
      statut: VenteSeance["statut"];
      montantCents: number;
      moyen: string;
      encaissement: VenteSeance["encaissement"];
      motif: VenteSeance["motif"];
      gratuite: string | null;
      test: boolean;
    }[];
  };
  impression: Impression;
  borne: {
    auMoment: BorneAuMoment & { evenements: { appareil: string; type: string | null; le: Date; message: string | null }[] };
    maintenant: {
      enLigne: boolean;
      imprimanteOk: boolean | null;
      terminalOk: boolean | null;
      erreurs: ErreurBorne[];
      papierRestant: number | null;
      /** Heure du signe de vie d'où viennent ces valeurs */
      le: Date | null;
      /** État publié en direct par l'appli de la borne (MQTT), s'il existe */
      direct: { enLigne: boolean; statut: string | null; imprimante: string | null; recuLe: Date | null } | null;
    };
  };
  /** Ce que la borne a envoyé en dernier : une séance « inconnue » sur une borne muette n'est qu'en retard */
  fraicheur: { derniereVente: Date | null; dernierSigneDeVie: Date | null };
  suite: Suite;
  resume: string;
}

const filtreLieu = (p: PerimetreSeances) => (!p ? {} : p.lieuIds ? { lieuId: { in: p.lieuIds } } : { lieu: { commercialId: p.commercialId } });

const texte = (v: unknown) => (typeof v === "string" && v ? v : null);
const passagesDe = (v: Prisma.JsonValue | null): PassageTerminal[] =>
  Array.isArray(v) ? (v.filter((p) => p && typeof p === "object" && !Array.isArray(p)) as unknown as PassageTerminal[]) : [];

/**
 * Fiche d'une séance par son identifiant (ou celui d'une de ses ventes). null : identifiant illisible, borne inconnue,
 * ou séance hors du périmètre de l'utilisateur. Rien reçu pour une séance d'une borne connue : fiche « inconnu » pour
 * qui voit tous les lieux, null sinon (son lieu ne peut pas être vérifié).
 */
export async function ficheSeance(identifiant: string, perimetre: PerimetreSeances, maintenant = new Date()): Promise<FicheSeance | null> {
  const s = analyserIdentifiantSeance(identifiant);
  if (!s) return null;
  const borne = await prisma.borne.findFirst({
    where: { identifiant: s.borne, supprimeLe: null },
    select: { id: true, identifiant: true, dernierHeartbeat: true, derniereVente: true },
  });
  if (!borne) return null;
  const lieu = filtreLieu(perimetre);

  // Parcours : daté du début de la séance, donc du jour demandé ou d'avant (identifiant d'une vente payée après minuit)
  const idsParcours = identifiantsVoisins(s, [0, -1, -2]);
  const parcoursTrouves = await prisma.parcours.findMany({
    where: { borneId: borne.id, parcoursId: { in: idsParcours }, ...lieu },
    select: {
      parcoursId: true, lieuId: true, debut: true, fin: true, issue: true, etapes: true, tirages: true,
      paiementStatut: true, paiementPassages: true, upsellPassages: true,
    },
  });
  const p = idsParcours.map((id) => parcoursTrouves.find((x) => x.parcoursId === id)).find((x) => !!x) ?? null;
  const base = p ? analyserIdentifiantSeance(p.parcoursId)! : s;

  // Ventes : datées du paiement, donc du jour du parcours ou d'après
  const lignes = await prisma.transaction.findMany({
    where: {
      borneId: borne.id,
      OR: identifiantsVoisins(base, [0, 1, 2]).map((id) => ({ transactionIdModule: { startsWith: `${id}-` } })),
      ...lieu,
    },
    orderBy: { horodatage: "asc" },
    select: {
      transactionIdModule: true, lieuId: true, horodatage: true, statut: true, montantTtcCents: true, moyenPaiement: true,
      encaissement: true, motif: true, gratuite: true, test: true, nbTirages: true,
    },
  });
  if (!p && !lignes.length && perimetre) return null;

  const ventes: VenteSeance[] = lignes;
  const parcours: ParcoursSeance | null = p && {
    debut: p.debut,
    fin: p.fin,
    issue: p.issue,
    etapes: (p.etapes ?? {}) as Record<string, string>,
    tirages: p.tirages,
    paiementStatut: p.paiementStatut,
    passages: [...passagesDe(p.paiementPassages), ...passagesDe(p.upsellPassages)],
  };

  // Fenêtre de la séance : du début du parcours au dernier paiement (les remboursements, saisis plus tard, n'en sont pas)
  const instants = [...(p ? [p.debut, p.fin] : []), ...ventes.filter((v) => v.statut !== "REMBOURSEE").map((v) => v.horodatage)].map((d) => d.getTime());
  const fenetre = instants.length ? { gte: new Date(Math.min(...instants) - AVANT_SEANCE_MS), lte: new Date(Math.max(...instants) + APRES_SEANCE_MS) } : null;
  const lieuId = p?.lieuId ?? lignes.find((v) => v.lieuId !== null)?.lieuId ?? null;

  const [signes, evenements, dernier, direct, lieuSeance] = await Promise.all([
    fenetre
      ? prisma.heartbeat.findMany({
          where: { borneId: borne.id, horodatage: fenetre },
          orderBy: { horodatage: "asc" },
          select: { horodatage: true, imprimanteOk: true, modulePaiementOk: true, erreurs: true, papierRestant: true },
        })
      : [],
    fenetre
      ? prisma.evenementAppareil.findMany({
          where: { borneId: borne.id, recuLe: fenetre },
          orderBy: { recuLe: "asc" },
          take: MAX_EVENEMENTS,
          select: { type: true, contenu: true, recuLe: true },
        })
      : [],
    prisma.heartbeat.findFirst({
      where: { borneId: borne.id },
      orderBy: { horodatage: "desc" },
      select: { horodatage: true, imprimanteOk: true, modulePaiementOk: true, erreurs: true, papierRestant: true },
    }),
    prisma.etatAppareil.findFirst({ where: { borneId: borne.id, type: "BORNE" }, select: { enLigne: true, etat: true, etatRecuLe: true } }),
    lieuId ? prisma.lieu.findUnique({ where: { id: lieuId }, select: { id: true, enseigne: true } }) : null,
  ]);

  const paiement = verdictPaiement(ventes, parcours);
  const impression = etatImpression(ventes, parcours);
  const auMoment = etatBorneAuMoment(signes.map((h) => ({ ...h, erreurs: h.erreurs as ErreurBorne[] | null })));
  const etatDirect = direct?.etat && typeof direct.etat === "object" && !Array.isArray(direct.etat) ? (direct.etat as Record<string, unknown>) : {};

  return {
    seance: {
      identifiant: p?.parcoursId ?? `${s.borne}-${s.jour}-${s.code}`,
      borne: borne.identifiant,
      code: s.code,
      debut: p?.debut ?? null,
      fin: p?.fin ?? null,
      issue: p?.issue ?? null,
      lieu: lieuSeance,
    },
    paiement: {
      ...paiement,
      paiements: ventes.map((v) => ({
        identifiant: v.transactionIdModule,
        le: v.horodatage,
        statut: v.statut,
        montantCents: v.montantTtcCents,
        moyen: v.moyenPaiement,
        encaissement: v.encaissement,
        motif: v.motif,
        gratuite: v.gratuite,
        test: v.test,
      })),
    },
    impression,
    borne: {
      auMoment: {
        ...auMoment,
        evenements: evenements.map((e) => {
          const c = (e.contenu ?? {}) as Record<string, unknown>;
          return { appareil: e.type.toLowerCase(), type: texte(c.type), le: e.recuLe, message: texte(c.message) };
        }),
      },
      maintenant: {
        enLigne: !!borne.dernierHeartbeat && maintenant.getTime() - borne.dernierHeartbeat.getTime() < EN_LIGNE_MS,
        imprimanteOk: dernier?.imprimanteOk ?? null,
        terminalOk: dernier?.modulePaiementOk ?? null,
        erreurs: (dernier?.erreurs as ErreurBorne[] | null) ?? [],
        papierRestant: dernier?.papierRestant ?? null,
        le: dernier?.horodatage ?? null,
        direct: direct && {
          enLigne: direct.enLigne,
          statut: texte(etatDirect.statut),
          imprimante: texte((etatDirect.imprimante as Record<string, unknown> | undefined)?.etat),
          recuLe: direct.etatRecuLe,
        },
      },
    },
    fraicheur: { derniereVente: borne.derniereVente, dernierSigneDeVie: borne.dernierHeartbeat },
    suite: suiteADonner(paiement, impression, auMoment),
    resume: resumer(paiement, impression, auMoment),
  };
}

const MAX_SEANCES = 10;

/**
 * Séances d'une borne autour d'une heure (« S513, samedi vers 23h40 »), la plus proche d'abord, pour qui n'a pas le
 * code. `carte` : 4 derniers chiffres, ne garde que les séances payées (ou tentées) avec cette carte. null : borne
 * inconnue.
 */
export async function seancesVers(
  borneIdentifiant: string,
  vers: Date,
  options: { margeMin: number; carte?: string },
  perimetre: PerimetreSeances,
  maintenant = new Date()
): Promise<{ seances: FicheSeance[]; fraicheur: FicheSeance["fraicheur"] } | null> {
  const borne = await prisma.borne.findFirst({
    where: { identifiant: borneIdentifiant, supprimeLe: null },
    select: { id: true, dernierHeartbeat: true, derniereVente: true },
  });
  if (!borne) return null;
  const marge = options.margeMin * 60_000;
  const [du, au] = [new Date(vers.getTime() - marge), new Date(vers.getTime() + marge)];
  const lieu = filtreLieu(perimetre);

  const [parcours, ventes] = await Promise.all([
    options.carte
      ? []
      : prisma.parcours.findMany({ where: { borneId: borne.id, debut: { lte: au }, fin: { gte: du }, ...lieu }, select: { parcoursId: true, debut: true } }),
    prisma.transaction.findMany({
      where: { borneId: borne.id, horodatage: { gte: du, lte: au }, statut: { not: "REMBOURSEE" }, ...(options.carte ? { carteFin: options.carte } : {}), ...lieu },
      select: { transactionIdModule: true, horodatage: true },
    }),
  ]);
  // Une séance peut sortir deux fois (son parcours et une vente datée du lendemain) : dédoublonnée sur la fiche
  const candidats = [
    ...parcours.map((p) => ({ id: p.parcoursId, t: p.debut.getTime() })),
    ...ventes.map((v) => ({ id: v.transactionIdModule, t: v.horodatage.getTime() })),
  ].sort((a, b) => Math.abs(a.t - vers.getTime()) - Math.abs(b.t - vers.getTime()));

  const seances = await fichesDe(candidats, MAX_SEANCES, perimetre, maintenant);
  return { seances, fraicheur: { derniereVente: borne.derniereVente, dernierSigneDeVie: borne.dernierHeartbeat } };
}

/** Les fiches des séances candidates, dans leur ordre, chacune une seule fois (parcours et ventes d'une même séance). */
async function fichesDe(candidats: { id: string }[], max: number, perimetre: PerimetreSeances, maintenant: Date): Promise<FicheSeance[]> {
  const seances = new Map<string, FicheSeance>();
  const vus = new Set<string>();
  for (const c of candidats) {
    if (seances.size >= max) break;
    const s = analyserIdentifiantSeance(c.id);
    const cle = s ? `${s.jour}-${s.code}` : c.id;
    if (!s || vus.has(cle)) continue;
    vus.add(cle);
    const fiche = await ficheSeance(c.id, perimetre, maintenant);
    if (fiche && !seances.has(fiche.seance.identifiant)) seances.set(fiche.seance.identifiant, fiche);
  }
  return [...seances.values()];
}

/**
 * Les dernières séances d'une borne, la plus récente d'abord : pour l'invité qui est encore devant la borne et n'a pas
 * le code de sa séance (QR code fixe de la page d'assistance du logiciel). Il n'a rien à saisir, il touche la sienne.
 * null : borne inconnue.
 */
export async function dernieresSeances(
  borneIdentifiant: string,
  options: { heures: number; max: number },
  perimetre: PerimetreSeances,
  maintenant = new Date()
): Promise<FicheSeance[] | null> {
  const borne = await prisma.borne.findFirst({ where: { identifiant: borneIdentifiant, supprimeLe: null }, select: { id: true } });
  if (!borne) return null;
  // Une borne dont l'horloge avance un peu date ses séances dans le futur : vingt minutes de marge
  const [du, au] = [new Date(maintenant.getTime() - options.heures * 3_600_000), new Date(maintenant.getTime() + 20 * 60_000)];
  const lieu = filtreLieu(perimetre);
  const combien = options.max * 4;
  const [parcours, ventes] = await Promise.all([
    prisma.parcours.findMany({ where: { borneId: borne.id, debut: { gte: du, lte: au }, ...lieu }, orderBy: { debut: "desc" }, take: combien, select: { parcoursId: true, debut: true } }),
    prisma.transaction.findMany({
      where: { borneId: borne.id, horodatage: { gte: du, lte: au }, statut: { not: "REMBOURSEE" }, ...lieu },
      orderBy: { horodatage: "desc" },
      take: combien,
      select: { transactionIdModule: true, horodatage: true },
    }),
  ]);
  const candidats = [
    ...parcours.map((p) => ({ id: p.parcoursId, t: p.debut.getTime() })),
    ...ventes.map((v) => ({ id: v.transactionIdModule, t: v.horodatage.getTime() })),
  ].sort((a, b) => b.t - a.t);
  return fichesDe(candidats, options.max, perimetre, maintenant);
}
