import { randomInt } from "node:crypto";
import type { CodeRemise, LotCodesRemise } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { jourEtHeureLocaux } from "../lib/temps.js";

// Codes de remise (demande de Sébastien, 02/11/2026) : impressions offertes ou remise en %, saisis par l'invité
// sur la borne. La borne vérifie un code (verifier) puis l'utilise pour n impressions (utiliser).

/** 5 caractères, chiffres et majuscules sans les ambigus à l'écran de la borne (0/O, 1/I/L) */
export const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const LONGUEUR = 5;

export function genererCode(tirer: (n: number) => number = randomInt): string {
  let c = "";
  for (let i = 0; i < LONGUEUR; i++) c += ALPHABET[tirer(ALPHABET.length)];
  return c;
}

/** Code tapé sur la borne : majuscules, sans espaces ni tirets */
export const normaliserCode = (saisi: string) => saisi.toUpperCase().replace(/[\s-]/g, "");

/** Code choisi à la main (« ENZO ») : 3 à 20 lettres ou chiffres une fois normalisé, la borne en accepte 20 */
export const CODE_CHOISI = /^[A-Z0-9]{3,20}$/;

export type RaisonRefus = "INCONNU" | "DESACTIVE" | "EXPIRE" | "EPUISE" | "AUTRE_LIEU";

export const MESSAGES_REFUS: Record<RaisonRefus, string> = {
  INCONNU: "Code inconnu",
  DESACTIVE: "Code désactivé",
  EXPIRE: "Code expiré",
  EPUISE: "Code déjà entièrement utilisé",
  AUTRE_LIEU: "Code valable dans un autre lieu seulement",
};

type CodeAvecLot = CodeRemise & { lot: LotCodesRemise };

/**
 * État d'un code pour une borne : utilisable (et ce qu'il reste) ou refusé avec la raison.
 * lieuBorne : lieu où la borne est installée maintenant (null : en stock).
 */
export function etatCode(c: CodeAvecLot | null, lieuBorne: number | null, maintenant = new Date()): { valide: true; restant: number } | { valide: false; raison: RaisonRefus } {
  if (!c) return { valide: false, raison: "INCONNU" };
  if (c.desactiveLe) return { valide: false, raison: "DESACTIVE" };
  // Valable jusqu'au jour d'expiration inclus, heure de Paris
  if (jourEtHeureLocaux(maintenant).jour.getTime() > c.lot.expireLe.getTime()) return { valide: false, raison: "EXPIRE" };
  if (c.lot.seulementLieu && c.lot.lieuId !== null && c.lot.lieuId !== lieuBorne) return { valide: false, raison: "AUTRE_LIEU" };
  const restant = c.lot.quantite - c.utilise;
  if (restant <= 0) return { valide: false, raison: "EPUISE" };
  return { valide: true, restant };
}

/** Ce que la borne reçoit d'un code valable */
export const descriptionCode = (c: CodeAvecLot, restant: number) => ({
  code: c.code,
  type: c.lot.type === "OFFERT" ? ("offert" as const) : ("pourcentage" as const),
  pourcentage: c.lot.type === "POURCENTAGE" ? c.lot.pourcentage : null,
  // Ce que comptent quantite et restant : des impressions offertes, ou des utilisations du code en % (sur toute la commande)
  sur: c.lot.type === "OFFERT" ? ("impressions" as const) : ("commande" as const),
  quantite: c.lot.quantite,
  restant,
  // La borne montre ou non au client ce qu'il reste sur son code (pack de photos acheté) : réglé sur le lot
  afficher_restant: c.lot.afficherRestant,
  expire_le: c.lot.expireLe.toISOString().slice(0, 10),
});

/** Lieu où la borne est installée maintenant */
/** « 1 impression offerte », « −30 % sur la commande » (code en % : sur toute la commande, quantite = utilisations) */
export function libelleRemise(l: Pick<LotCodesRemise, "type" | "quantite" | "pourcentage">): string {
  if (l.type === "POURCENTAGE") return `−${l.pourcentage ?? 0} % sur la commande${l.quantite > 1 ? `, ${l.quantite} utilisations` : ""}`;
  return `${l.quantite} impression${l.quantite > 1 ? "s" : ""} offerte${l.quantite > 1 ? "s" : ""}`;
}

/** Ligne de timeline d'un lot : « 10 codes de remise créés (1 impression offerte, lot « Offre lancement », valables jusqu'au 03/11/2027, ce lieu seulement) » */
export function titreLotCodes(l: Pick<LotCodesRemise, "type" | "quantite" | "pourcentage" | "libelle" | "nbCodes" | "expireLe" | "seulementLieu">): string {
  const jour = l.expireLe.toISOString().slice(0, 10).split("-").reverse().join("/");
  const details = [libelleRemise(l), l.libelle ? `lot « ${l.libelle} »` : null, `valable${l.nbCodes > 1 ? "s" : ""} jusqu'au ${jour}`, l.seulementLieu ? "dans ce lieu seulement" : "sur toutes les bornes"];
  return `${l.nbCodes} code${l.nbCodes > 1 ? "s" : ""} de remise créé${l.nbCodes > 1 ? "s" : ""} (${details.filter(Boolean).join(", ")})`;
}

export async function lieuActuel(borneId: number, maintenant = new Date()): Promise<number | null> {
  const a = await prisma.affectationBorne.findFirst({
    where: { borneId, debut: { lte: maintenant }, OR: [{ fin: null }, { fin: { gt: maintenant } }] },
    select: { lieuId: true },
  });
  return a?.lieuId ?? null;
}

export async function verifierCode(borneId: number, saisi: string) {
  const c = await prisma.codeRemise.findUnique({ where: { code: normaliserCode(saisi) }, include: { lot: true } });
  const e = etatCode(c, await lieuActuel(borneId));
  return e.valide ? { valide: true as const, ...descriptionCode(c!, e.restant) } : { valide: false as const, raison: e.raison, message: MESSAGES_REFUS[e.raison] };
}

/**
 * Utilise un code pour `demandees` impressions. S'il en reste moins, accorde ce qui reste et le dit.
 * Le code est verrouillé le temps du décompte (deux bornes en même temps ne dépassent pas la quantité) ;
 * un renvoi de la même utilisation (borne, utilisationId) renvoie le premier résultat sans décompter.
 */
export async function utiliserCode(borneId: number, saisi: string, demandees: number, utilisationId: string | null) {
  const lieuId = await lieuActuel(borneId);
  return prisma.$transaction(async (db) => {
    const [verrou] = await db.$queryRaw<{ id: number }[]>`SELECT id FROM codes_remise WHERE code = ${normaliserCode(saisi)} FOR UPDATE`;
    const c = verrou ? await db.codeRemise.findUnique({ where: { id: verrou.id }, include: { lot: true } }) : null;

    if (c && utilisationId) {
      const deja = await db.utilisationCodeRemise.findUnique({ where: { borneId_utilisationId: { borneId, utilisationId } } });
      if (deja) {
        const restant = Math.max(0, c.lot.quantite - c.utilise);
        if (c.lot.type === "POURCENTAGE") return reponseCommande(c.lot.pourcentage ?? 0, deja.demandees, restant, true);
        return reponseUtilisation(deja.demandees, deja.accordees, restant, true);
      }
    }

    const e = etatCode(c, lieuId);
    if (!e.valide) return { ok: false, accordees: 0, demandees, restant: 0, raison: e.raison, message: MESSAGES_REFUS[e.raison] };

    // Remise en % : sur toute la commande (retour de Sébastien du 16/11), une utilisation de moins quel que soit le nombre d'impressions
    if (c!.lot.type === "POURCENTAGE") {
      await db.codeRemise.update({ where: { id: c!.id }, data: { utilise: { increment: 1 } } });
      await db.utilisationCodeRemise.create({ data: { codeId: c!.id, borneId, lieuId, demandees, accordees: demandees, utilisationId } });
      return reponseCommande(c!.lot.pourcentage ?? 0, demandees, e.restant - 1, false);
    }
    const accordees = Math.min(e.restant, demandees);
    await db.codeRemise.update({ where: { id: c!.id }, data: { utilise: { increment: accordees } } });
    await db.utilisationCodeRemise.create({ data: { codeId: c!.id, borneId, lieuId, demandees, accordees, utilisationId } });
    return reponseUtilisation(demandees, accordees, e.restant - accordees, false);
  });
}

/** Réponse d'un code en % : toute la commande est remisée ; restant = utilisations restantes */
const reponseCommande = (pourcentage: number, impressions: number, restant: number, dejaEnregistree: boolean) => ({
  ok: true,
  accordees: impressions,
  demandees: impressions,
  restant,
  ...(dejaEnregistree ? { deja_enregistree: true } : {}),
  message: `Remise de ${pourcentage} % sur la commande (${impressions} impression${impressions > 1 ? "s" : ""})`,
});

const reponseUtilisation = (demandees: number, accordees: number, restant: number, dejaEnregistree: boolean) => ({
  ok: accordees === demandees,
  accordees,
  demandees,
  restant,
  ...(dejaEnregistree ? { deja_enregistree: true } : {}),
  message:
    accordees === demandees
      ? `${accordees} impression${accordees > 1 ? "s" : ""} accordée${accordees > 1 ? "s" : ""}`
      : `Il ne restait que ${accordees} impression${accordees > 1 ? "s" : ""} sur ce code : ${accordees} accordée${accordees > 1 ? "s" : ""} sur ${demandees} demandée${demandees > 1 ? "s" : ""}`,
});

/** Séance d'une vente : son identifiant sans le n° de paiement ni de remboursement (S180-20261016-Z95FN7-1 → S180-20261016-Z95FN7) */
export const seanceDeVente = (transactionIdModule: string) => transactionIdModule.replace(/-RMB\d+$/, "").replace(/-\d+$/, "");

const JOUR_MS = 86_400_000;
const jourIdentifiant = (t: number) => {
  const d = new Date(t);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
};

/**
 * Identifiants possibles du parcours d'une vente, le plus probable d'abord. La borne date le parcours au début de la
 * séance et la vente au paiement : une séance commencée un jour et payée le lendemain a un parcours de la veille
 * (C260, 05/12/2026 : parcours C260-20261204-VEVNQF commencé le 04/12 à 13:16, ventes C260-20261205-VEVNQF-1…7 payées
 * à 00:43). `decalages` : jours d'écart essayés (positif : identifiant daté avant celui de la vente). Identifiant d'une
 * autre forme : la séance seule.
 */
export function seancesPossibles(transactionIdModule: string, decalages: number[] = [0, 1, 2]): string[] {
  const seance = seanceDeVente(transactionIdModule);
  const m = /^(.+)-(\d{8})-([A-Za-z0-9]+)$/.exec(seance);
  const jour = m ? Date.UTC(+m[2].slice(0, 4), +m[2].slice(4, 6) - 1, +m[2].slice(6, 8)) : NaN;
  if (!m || Number.isNaN(jour) || jourIdentifiant(jour) !== m[2]) return [seance];
  return [...new Set(decalages.map((n) => `${m[1]}-${jourIdentifiant(jour - n * JOUR_MS)}-${m[3]}`))];
}

/** Parcours de la séance d'une vente, parmi des parcours indexés « borne|parcours_id » : voir seancesPossibles. */
export function parcoursDeVente<P>(parcours: Map<string, P>, v: { borneId: number; transactionIdModule: string }): P | undefined {
  for (const id of seancesPossibles(v.transactionIdModule)) {
    const cle = `${v.borneId}|${id}`;
    if (parcours.has(cle)) return parcours.get(cle);
  }
  return undefined;
}

type VenteCode = { id: bigint; borneId: number; transactionIdModule: string; codeRemise: string | null; codeUtilisationId: string | null };

/** Utilisations d'une vente : code_utilisation_id envoyé avec elle (avenant ventes n° 4), ou la séance, ou la vente elle-même */
const utilisationsDeVente = (v: VenteCode) => [v.codeUtilisationId, seanceDeVente(v.transactionIdModule), v.transactionIdModule].filter((x): x is string => !!x);

/** Une utilisation du code est-elle celle de cette vente ? */
export const utilisationDeVente = (u: { borneId: number; utilisationId: string | null }, v: VenteCode) =>
  !!u.utilisationId && u.borneId === v.borneId && (u.utilisationId === v.codeUtilisationId || u.utilisationId === v.transactionIdModule || v.transactionIdModule.startsWith(`${u.utilisationId}-`));

/**
 * Codes de remise de chaque vente (retour de Sébastien du 13/11) : le code_remise envoyé avec la vente, et les codes
 * dont l'utilisation_id est le code_utilisation_id de la vente, sa séance ou la vente (ventes reçues sans code_remise).
 */
export async function codesDesVentes(ventes: VenteCode[]): Promise<Map<bigint, string[]>> {
  const parBorne = new Map<number, Set<string>>();
  for (const v of ventes) {
    const ids = parBorne.get(v.borneId) ?? new Set<string>();
    for (const u of utilisationsDeVente(v)) ids.add(u);
    parBorne.set(v.borneId, ids);
  }
  const utilisations = parBorne.size
    ? await prisma.utilisationCodeRemise.findMany({
        where: { OR: [...parBorne].map(([borneId, ids]) => ({ borneId, utilisationId: { in: [...ids] } })) },
        select: { borneId: true, utilisationId: true, code: { select: { code: true } } },
      })
    : [];
  return new Map(
    ventes.map((v) => {
      const ids = utilisationsDeVente(v);
      const parUtilisation = utilisations.filter((u) => u.borneId === v.borneId && !!u.utilisationId && ids.includes(u.utilisationId)).map((u) => u.code.code);
      return [v.id, [...new Set([...(v.codeRemise ? [v.codeRemise] : []), ...parUtilisation])]];
    })
  );
}

/** Ventes faites avec un code : code_remise de la vente, ou séance d'une utilisation du code sur la même borne */
export async function ventesDuCode(code: string, utilisations: { borneId: number; utilisationId: string | null }[]) {
  return prisma.transaction.findMany({
    where: {
      statut: { not: "REMBOURSEE" },
      OR: [
        { codeRemise: code },
        ...utilisations
          .filter((u) => u.utilisationId)
          .flatMap((u) => [
            { borneId: u.borneId, codeUtilisationId: u.utilisationId! },
            { borneId: u.borneId, transactionIdModule: u.utilisationId! },
            { borneId: u.borneId, transactionIdModule: { startsWith: `${u.utilisationId}-` } },
          ]),
      ],
    },
    orderBy: { horodatage: "desc" },
    take: 200,
    select: {
      id: true, borneId: true, transactionIdModule: true, codeRemise: true, codeUtilisationId: true, horodatage: true, statut: true, montantTtcCents: true, moyenPaiement: true, nbTirages: true, produitLibelle: true,
      borne: { select: { id: true, identifiant: true } },
      lieu: { select: { id: true, enseigne: true } },
    },
  });
}

/** Crée n codes uniques pour un lot (nouveau tirage en cas de collision) */
export async function creerCodes(lotId: number, n: number, tirer: (n: number) => number = randomInt): Promise<number> {
  let crees = 0;
  for (let essai = 0; crees < n && essai < 10; essai++) {
    const lot = new Set<string>();
    while (lot.size < n - crees) lot.add(genererCode(tirer));
    const r = await prisma.codeRemise.createMany({ data: [...lot].map((code) => ({ code, lotId })), skipDuplicates: true });
    crees += r.count;
  }
  return crees;
}
