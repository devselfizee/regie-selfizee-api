import { randomBytes } from "node:crypto";
import { Prisma, type CarteLieu, type EffetCarteLieu, type UtilisationCarteLieu } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { jourEtHeureLocaux } from "../lib/temps.js";
import { lieuActuel } from "../codes/codes.js";
import { HttpError } from "../lib/http.js";
import { avecGrilleDuLieu, reglagesSchema } from "../config-evenement/reglages.js";
import { grilleEffective, type Grille } from "../tarifs/grille.js";

// Cartes sans contact du lieu (Mifare), avenant du 23/11/2026 (docs/avenant-cartes-lieu.md). La borne rend l'UID lu
// par le terminal ; la Régie décide tout : carte connue, lieu, validité, plafond du jour, solde. Refus par défaut :
// sans réponse de la Régie, la borne refuse la carte.

export type RaisonRefusCarte = "INCONNUE" | "DESACTIVEE" | "EXPIREE" | "LIEU" | "MONTANT" | "PLAFOND" | "SOLDE_INSUFFISANT" | "ANNULEE";

export const MESSAGES_REFUS_CARTE: Record<RaisonRefusCarte, string> = {
  INCONNUE: "Carte inconnue",
  DESACTIVEE: "Carte désactivée",
  EXPIREE: "Carte expirée",
  LIEU: "Carte d'un autre lieu",
  MONTANT: "Montant hors des tarifs",
  PLAFOND: "Plafond du jour atteint",
  SOLDE_INSUFFISANT: "Solde insuffisant",
  ANNULEE: "Utilisation annulée par la borne",
};

/** UID tel que le terminal le rend : hexadécimal, 4, 7 ou 10 octets. Ramené en majuscules ; null s'il est mal formé. */
export function normaliserUid(v: string): string | null {
  const u = v.trim().toUpperCase().replace(/[\s:-]/g, "");
  return /^[0-9A-F]{8}$|^[0-9A-F]{14}$|^[0-9A-F]{20}$/.test(u) ? u : null;
}

// Trois identifiants par carte (avenant « gestion des cartes » du 07/12/2026, § 1) : l'UID (dans la puce, jamais montré
// à un invité ni au lieu), le numéro imprimé au dos (SZ-004127, pour l'assistance) et le jeton du QR code (aléatoire,
// lu par le téléphone de l'invité). Ni le numéro ni le jeton ne permettent de retrouver l'UID : sinon, quiconque
// photographie la carte pourrait la copier.

/** Numéro imprimé : SZ- et 6 chiffres au moins (SZ-004127) */
export const formatNumero = (n: number) => `SZ-${String(n).padStart(6, "0")}`;

/** « SZ-004127 », « sz4127 », « 4127 » → 4127 ; null si ce n'est pas un numéro */
export function lireNumero(v: string): number | null {
  const m = /^(?:SZ-?)?(\d{1,9})$/i.exec(v.trim().replace(/\s/g, ""));
  const n = m ? Number(m[1]) : 0;
  return n > 0 ? n : null;
}

/** Jeton du QR code : 24 caractères base64url, 144 bits aléatoires, sans lien avec l'UID */
export const nouveauJeton = () => randomBytes(18).toString("base64url");

/** Jeton fourni par l'imprimeur (import CSV) : 20 à 64 caractères sûrs dans une adresse */
export const jetonValide = (v: string) => /^[A-Za-z0-9_-]{20,64}$/.test(v);

/**
 * Ce que le personnel du lieu saisit ou scanne pour retrouver une carte : le lien du QR code (…/c/<jeton>), le jeton
 * seul, ou le numéro imprimé (SZ-004127, 4127). null si ce n'est rien de tout ça.
 */
export function lireReferenceCarte(v: string): { jeton: string } | { numero: number } | null {
  const t = v.trim();
  const lien = /\/c\/([A-Za-z0-9_-]+)/.exec(t);
  if (lien) return jetonValide(lien[1]) ? { jeton: lien[1] } : null;
  if (jetonValide(t)) return { jeton: t };
  const numero = lireNumero(t);
  return numero ? { numero } : null;
}

export interface LigneCsvCarte {
  ligne: number;
  uid: string;
  numero: number | null;
  jeton: string | null;
}

/**
 * Fichier CSV d'un lot (§ 2) : UID, numéro de carte, jeton du QR, fourni par l'imprimeur ou produit à l'encodage.
 * Séparateur « ; », « , » ou tabulation. En-tête facultatif (colonnes reconnues par leur nom : uid, numéro, jeton ou qr) ;
 * sans en-tête, les colonnes sont dans cet ordre. Numéro et jeton sont facultatifs : la Régie les génère.
 * Doublons dans le fichier signalés ici ; ceux déjà dans la base, à l'enregistrement.
 */
export function lireCsvCartes(texte: string): { lignes: LigneCsvCarte[]; erreurs: { ligne: number; message: string }[] } {
  const brutes = texte.replace(/^﻿/, "").split(/\r?\n/);
  const premiere = brutes.find((l) => l.trim()) ?? "";
  const sep = premiere.includes(";") ? ";" : premiere.includes("\t") ? "\t" : ",";
  const cellules = (l: string) => l.split(sep).map((c) => c.trim().replace(/^"(.*)"$/, "$1").trim());
  let cols = { uid: 0, numero: 1, jeton: 2 };
  let debut = 0;
  const entete = cellules(premiere).map((c) => c.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, ""));
  if (entete.some((c) => c.includes("uid"))) {
    const uid = entete.findIndex((c) => c.includes("uid"));
    const trouver = (...noms: string[]) => entete.findIndex((c, i) => i !== uid && noms.some((n) => c.includes(n)));
    cols = { uid, numero: trouver("numero", "carte"), jeton: trouver("jeton", "qr", "token") };
    debut = brutes.indexOf(premiere) + 1;
  }
  const lignes: LigneCsvCarte[] = [];
  const erreurs: { ligne: number; message: string }[] = [];
  const vus = { uid: new Set<string>(), numero: new Set<number>(), jeton: new Set<string>() };
  brutes.forEach((l, i) => {
    if (i < debut || !l.trim()) return;
    const ligne = i + 1;
    const c = cellules(l);
    const cel = (k: number) => (k >= 0 ? (c[k] ?? "") : "");
    const uid = normaliserUid(cel(cols.uid));
    if (!uid) return erreurs.push({ ligne, message: `UID invalide : « ${cel(cols.uid)} »` });
    const numero = cel(cols.numero) ? lireNumero(cel(cols.numero)) : null;
    if (cel(cols.numero) && !numero) return erreurs.push({ ligne, message: `Numéro de carte invalide : « ${cel(cols.numero)} »` });
    const jeton = cel(cols.jeton) || null;
    if (jeton && !jetonValide(jeton)) return erreurs.push({ ligne, message: "Jeton du QR invalide : 20 à 64 caractères (lettres, chiffres, - et _)" });
    if (vus.uid.has(uid)) return erreurs.push({ ligne, message: `UID ${uid} en double dans le fichier` });
    if (numero && vus.numero.has(numero)) return erreurs.push({ ligne, message: `Numéro ${formatNumero(numero)} en double dans le fichier` });
    if (jeton && vus.jeton.has(jeton)) return erreurs.push({ ligne, message: "Jeton du QR en double dans le fichier" });
    vus.uid.add(uid);
    if (numero) vus.numero.add(numero);
    if (jeton) vus.jeton.add(jeton);
    lignes.push({ ligne, uid, numero, jeton });
  });
  return { lignes, erreurs };
}

/**
 * Nuit d'exploitation (avenant v2, § 2 bis) : de 12 h à 12 h, heure de Paris (décidé le 08/12/2026, avenant « gestion
 * des cartes » § 0 point 6 ; c'était 6 h). Une soirée qui passe minuit reste sur la
 * nuit du jour où elle a commencé. Rendue à minuit UTC, comme une colonne @db.Date. La requête des plafonds
 * (utiliserCarte) et la fiche de la carte reprennent HEURE_BASCULE_NUIT. Propre aux cartes : les statistiques et la
 * supervision gardent leur journée de 6 h à 6 h.
 */
export const HEURE_BASCULE_NUIT = 12;
export const nuitExploitation = (instant: Date) => jourEtHeureLocaux(new Date(instant.getTime() - HEURE_BASCULE_NUIT * 3_600_000)).jour;

export type UniteValidite = "NUITS" | "MOIS";

/**
 * Dernière nuit de validité d'une durée relative qui commence à `debut` (avenant « gestion des cartes », point 9) :
 * « 1 nuit » est la soirée du départ ; « 12 mois » va jusqu'à la même date un an plus tard, nuit comprise (un 31 devient
 * le dernier jour d'un mois plus court).
 */
export function finValiditeRelative(debut: Date, duree: number, unite: UniteValidite): Date {
  const nuit = nuitExploitation(debut);
  if (unite === "NUITS") return new Date(nuit.getTime() + (duree - 1) * 86_400_000);
  const an = nuit.getUTCFullYear();
  const mois = nuit.getUTCMonth() + duree;
  const dernierDuMois = new Date(Date.UTC(an, mois + 1, 0)).getUTCDate();
  return new Date(Date.UTC(an, mois, Math.min(nuit.getUTCDate(), dernierDuMois)));
}

/** Fin de validité effective : la plus proche de la date fixe et de la fin de la durée relative (si elle a commencé) */
export function finValidite(c: { expireLe: Date | null; validiteFinLe: Date | null }): Date | null {
  if (c.expireLe && c.validiteFinLe) return c.expireLe < c.validiteFinLe ? c.expireLe : c.validiteFinLe;
  return c.expireLe ?? c.validiteFinLe;
}

/**
 * Montant le plus haut qu'une commande de nb tirages peut coûter avec ces grilles : nb fois le prix unitaire le plus
 * haut (premier palier, la grille étant dégressive, ou « +1 »). La borne ne vide pas une carte avec un montant inventé.
 */
export const montantMaxCommande = (grilles: Pick<Grille, "paliers" | "plusUnCents">[], nb: number) =>
  nb * Math.max(0, ...grilles.flatMap((g) => [g.paliers[0]?.prixCents ?? 0, g.plusUnCents]));

/** Les 4 derniers caractères d'un UID (journal, écrans où l'UID complet n'est pas utile) */
export const finUid = (uid: string) => `…${uid.slice(-4)}`;

type CarteDecision = Pick<CarteLieu, "lieuId" | "zone" | "effet" | "soldeCents" | "soldeOffertCents" | "plafondJourCents" | "plafondJourTirages" | "plafondJourUtilisations" | "expireLe" | "validiteFinLe" | "activationRequise" | "activeeLe" | "desactiveLe"> & {
  // Mode F : tirages restants du forfait (vide : pas de forfait)
  tiragesRestants?: number | null;
  // Entreprise du lieu d'origine de la carte (zone GROUPE)
  entrepriseLieu?: number | null;
};

export type ZoneCarte = "LIEU" | "GROUPE" | "RESEAU";

/**
 * Zone de validité (avenant « gestion des cartes », § 4 bis) : la carte marche aux bornes de son lieu d'origine (LIEU),
 * des lieux de la même entreprise (GROUPE : chaîne, franchise) ou de tout le réseau (RESEAU). Une borne en stock (sans
 * lieu) refuse toujours. Un lieu d'origine sans entreprise : GROUPE revient à LIEU.
 */
export function dansLaZone(carte: { lieuId: number | null; zone: ZoneCarte; entrepriseLieu?: number | null }, lieuBorne: number | null, entrepriseBorne?: number | null): boolean {
  if (lieuBorne == null || carte.lieuId == null) return false;
  if (carte.lieuId === lieuBorne || carte.zone === "RESEAU") return true;
  return carte.zone === "GROUPE" && carte.entrepriseLieu != null && carte.entrepriseLieu === entrepriseBorne;
}

/**
 * Crédit payé et crédit offert tenus à part (§ 4 bis : pas de commission sur le crédit offert). soldeOffertCents est la
 * part offerte du solde. Ordre de consommation (à confirmer par l'exploitant) : le crédit payé d'abord. Rend la part
 * offerte d'un débit ou d'un retrait de montantCents.
 */
export const PAYE_D_ABORD = true;
export function partOffert(soldeCents: number, soldeOffertCents: number, montantCents: number): number {
  const offert = Math.min(Math.max(soldeOffertCents, 0), soldeCents);
  if (PAYE_D_ABORD) return Math.min(offert, Math.max(0, montantCents - (soldeCents - offert)));
  return soldeCents > 0 ? Math.round((montantCents * offert) / soldeCents) : 0;
}

/** Lieux où marche une carte de zone GROUPE : ceux de l'entreprise de son lieu d'origine (vide sans entreprise) */
export async function groupeDuLieu(lieuId: number): Promise<{ entreprise: string; lieux: string[] } | null> {
  const l = await prisma.lieu.findUnique({ where: { id: lieuId }, select: { entreprise: { select: { nom: true, lieux: { where: { supprimeLe: null }, select: { enseigne: true }, orderBy: { enseigne: "asc" } } } } } });
  return l?.entreprise ? { entreprise: l.entreprise.nom, lieux: l.entreprise.lieux.map((x) => x.enseigne) } : null;
}

/** Un crédit offert ou de test entre dans la part offerte ; un crédit vendu, dans la part payée */
export const estOffert = (origine: "VENDU" | "OFFERT" | "TEST" | "REPORT" | null | undefined) => origine === "OFFERT" || origine === "TEST";

// tiragesForfait : tirages décomptés du forfait (mode F), absent sans forfait
export type Decision = { ok: true; effet: EffetCarteLieu; debitCents: number; offertCents: number; tiragesForfait?: number } | { ok: false; raison: RaisonRefusCarte };

/**
 * Décision pour une présentation de carte. `dejaJour` : ce que la carte a déjà servi pendant la nuit d'exploitation
 * en cours, utilisations acceptées et non annulées. `montantMax` : plus haut montant possible d'après les tarifs (null :
 * pas de contrôle). Pas de débit partiel : un solde trop court est un refus.
 */
export function deciderCarte(
  carte: CarteDecision | null,
  c: { lieuBorne: number | null; entrepriseBorne?: number | null; montantCents: number; nb: number; dejaJour: { cents: number; tirages: number; utilisations: number }; montantMax?: number | null; maintenant?: Date }
): Decision {
  // Carte en stock (chez nous, à aucun lieu) : refusée comme une carte inconnue (avenant « gestion des cartes », § 2 ;
  // la raison STOCK attend l'accord de l'équipe borne)
  if (!carte || carte.lieuId == null) return { ok: false, raison: "INCONNUE" };
  // Carte à activer (mode B) pas encore activée par le lieu : de même, en attendant la raison NON_ACTIVEE
  if (carte.activationRequise && !carte.activeeLe) return { ok: false, raison: "INCONNUE" };
  if (carte.desactiveLe) return { ok: false, raison: "DESACTIVEE" };
  const fin = finValidite(carte);
  if (fin && nuitExploitation(c.maintenant ?? new Date()).getTime() > fin.getTime()) return { ok: false, raison: "EXPIREE" };
  // Borne en stock (aucun lieu) ou installée hors de la zone de validité de la carte
  if (!dansLaZone(carte, c.lieuBorne, c.entrepriseBorne)) return { ok: false, raison: "LIEU" };
  if (c.montantMax != null && c.montantCents > c.montantMax) return { ok: false, raison: "MONTANT" };
  if (carte.plafondJourUtilisations != null && c.dejaJour.utilisations + 1 > carte.plafondJourUtilisations) return { ok: false, raison: "PLAFOND" };
  if (carte.effet === "OFFERT") {
    if (carte.plafondJourTirages != null && c.dejaJour.tirages + c.nb > carte.plafondJourTirages) return { ok: false, raison: "PLAFOND" };
    // Mode F : le forfait couvre toute la commande, sinon refus (l'invité paie alors par carte bancaire), pas de partiel
    if (carte.tiragesRestants != null) {
      if (carte.tiragesRestants < c.nb) return { ok: false, raison: "SOLDE_INSUFFISANT" };
      return { ok: true, effet: "OFFERT", debitCents: 0, offertCents: 0, tiragesForfait: c.nb };
    }
    return { ok: true, effet: "OFFERT", debitCents: 0, offertCents: 0 };
  }
  if (carte.plafondJourCents != null && c.dejaJour.cents + c.montantCents > carte.plafondJourCents) return { ok: false, raison: "PLAFOND" };
  if (carte.soldeCents < c.montantCents) return { ok: false, raison: "SOLDE_INSUFFISANT" };
  return { ok: true, effet: "DEBITE", debitCents: c.montantCents, offertCents: partOffert(carte.soldeCents, carte.soldeOffertCents, c.montantCents) };
}

type UtilisationReponse = Pick<UtilisationCarteLieu, "accepte" | "effet" | "montantDebiteCents" | "raison" | "annuleeLe">;

/**
 * Réponse à la borne pour une utilisation enregistrée : la même au premier appel et à un renvoi (même utilisation_id).
 * Une utilisation déjà annulée par la borne n'est plus jamais rendue acceptée : rien ne doit être servi après coup.
 */
export function reponseUtilisation(u: UtilisationReponse, libelle: string | null) {
  if (u.accepte && !u.annuleeLe) {
    return {
      ok: true as const,
      effet: u.effet === "OFFERT" ? ("offert" as const) : ("debite" as const),
      // Pas de solde restant : la borne n'en a pas besoin et il aiderait à sonder une carte (avenant v2, § 2 bis)
      ...(u.effet === "DEBITE" ? { montant_debite_centimes: u.montantDebiteCents } : {}),
      ...(libelle ? { libelle } : {}),
    };
  }
  const raison = (u.annuleeLe ? "ANNULEE" : (u.raison ?? "INCONNUE")) as RaisonRefusCarte;
  return { ok: false as const, raison, message: MESSAGES_REFUS_CARTE[raison] ?? "Carte non acceptée" };
}

/**
 * Limite d'essais par borne (avenant v2, § 2 bis) : au-delà de 5 refus en une minute, la route répond 429, pour
 * qu'elle ne serve pas à énumérer les UID de 4 octets. Gardé en mémoire : une seule instance de l'API.
 */
const refusRecents = new Map<number, number[]>();
export const LIMITE_REFUS_MINUTE = 5;

export function tropDeRefus(borneId: number, maintenant = Date.now()): boolean {
  const l = (refusRecents.get(borneId) ?? []).filter((t) => maintenant - t < 60_000);
  if (l.length) refusRecents.set(borneId, l);
  else refusRecents.delete(borneId);
  return l.length >= LIMITE_REFUS_MINUTE;
}

export function noterRefus(borneId: number, maintenant = Date.now()) {
  refusRecents.set(borneId, [...(refusRecents.get(borneId) ?? []), maintenant]);
}

export interface DemandeUtilisation {
  uid: string;
  typeCarte: string | null;
  montantCents: number;
  nb: number;
  utilisationId: string;
  sessionCode: string | null;
  evenementCode: string | null;
}

/**
 * Renvoi d'un utilisation_id déjà connu : il doit porter la même carte et la même commande, sinon 400 (avenant v2,
 * § 3.1). Une ligne posée par une annulation arrivée la première n'a pas d'UID : rien à comparer.
 */
export function verifierRenvoi(u: Pick<UtilisationCarteLieu, "uid" | "montantCents" | "nb">, d: Pick<DemandeUtilisation, "uid" | "montantCents" | "nb">) {
  if (u.uid == null) return;
  if (u.uid !== d.uid || u.montantCents !== d.montantCents || u.nb !== d.nb)
    throw new HttpError(400, "UTILISATION_DIFFERENTE", "Cet utilisation_id a déjà servi pour une autre carte ou une autre commande");
}

const estDoublon = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

/** Une utilisation déjà enregistrée pour cette borne, avec le libellé actuel de sa carte */
async function rejouer(borneId: number, d: DemandeUtilisation) {
  const u = await prisma.utilisationCarteLieu.findUnique({
    where: { borneId_utilisationId: { borneId, utilisationId: d.utilisationId } },
    include: { carte: { select: { libelle: true } } },
  });
  if (!u) return null;
  verifierRenvoi(u, d);
  return reponseUtilisation(u, u.carte?.libelle ?? null);
}

/** Montant maximal d'une commande sur cette borne : tarifs du lieu et, s'il est de ce lieu, de l'événement annoncé */
async function montantMax(lieuId: number, evenementCode: string | null, nb: number) {
  const lieu = (await grilleEffective(lieuId)).grille;
  const grilles: Pick<Grille, "paliers" | "plusUnCents">[] = [lieu];
  if (evenementCode) {
    const e = await prisma.configEvenement.findFirst({ where: { code: evenementCode, lieuId }, select: { reglages: true } });
    const r = e ? reglagesSchema.safeParse(e.reglages) : null;
    if (r?.success) grilles.push(avecGrilleDuLieu(r.data, lieu).tarifs);
  }
  return montantMaxCommande(grilles, nb);
}

/**
 * POST ingest/v1/cartes/utiliser : vérifie la carte et l'utilise dans le même appel. La carte est verrouillée le temps
 * du débit (deux bornes en même temps ne dépassent ni le solde ni le plafond) ; un renvoi du même utilisation_id rend
 * la première réponse sans rien débiter.
 */
export async function utiliserCarte(borneId: number, d: DemandeUtilisation, maintenant = new Date()) {
  const premiere = await rejouer(borneId, d);
  if (premiere) return premiere;
  const lieuBorne = await lieuActuel(borneId, maintenant);
  const max = lieuBorne != null ? await montantMax(lieuBorne, d.evenementCode, d.nb) : null;
  // Entreprise du lieu de la borne : une carte de zone GROUPE marche dans tous les lieux de son entreprise
  const entrepriseBorne = lieuBorne != null ? ((await prisma.lieu.findUnique({ where: { id: lieuBorne }, select: { entrepriseId: true } }))?.entrepriseId ?? null) : null;
  try {
    return await prisma.$transaction(async (db) => {
      const [verrou] = await db.$queryRaw<{ id: number }[]>`SELECT id FROM cartes_lieu WHERE uid = ${d.uid} FOR UPDATE`;
      const trouvee = verrou ? await db.carteLieu.findUnique({ where: { id: verrou.id }, include: { lieu: { select: { entrepriseId: true } } } }) : null;
      const carte = trouvee ? { ...trouvee, entrepriseLieu: trouvee.lieu?.entrepriseId ?? null } : null;
      // Même utilisation arrivée pendant l'attente du verrou (renvoi de la borne) : la première réponse
      const deja = await db.utilisationCarteLieu.findUnique({ where: { borneId_utilisationId: { borneId, utilisationId: d.utilisationId } } });
      if (deja) {
        verifierRenvoi(deja, d);
        return reponseUtilisation(deja, carte?.libelle ?? null);
      }

      let dejaJour = { cents: 0, tirages: 0, utilisations: 0 };
      if (carte && (carte.plafondJourCents != null || carte.plafondJourTirages != null || carte.plafondJourUtilisations != null)) {
        // Nuit d'exploitation en cours : de 12 h à 12 h, heure de Paris (nuitExploitation)
        const nuit = nuitExploitation(maintenant).toISOString().slice(0, 10);
        const [s] = await db.$queryRaw<{ cents: bigint | null; tirages: bigint | null; utilisations: bigint }[]>`
          SELECT sum(montant_debite_cents) cents, sum(nb) tirages, count(*) utilisations FROM utilisations_carte_lieu
          WHERE carte_id = ${carte.id} AND accepte AND annulee_le IS NULL
            AND ((horodatage AT TIME ZONE 'Europe/Paris') - make_interval(hours => ${HEURE_BASCULE_NUIT}::int))::date = ${nuit}::date`;
        dejaJour = { cents: Number(s?.cents ?? 0), tirages: Number(s?.tirages ?? 0), utilisations: Number(s?.utilisations ?? 0) };
      }

      const decision = deciderCarte(carte, { lieuBorne, entrepriseBorne, montantCents: d.montantCents, nb: d.nb, dejaJour, montantMax: max, maintenant });
      let soldeApres: number | null = carte?.effet === "DEBITE" ? carte.soldeCents : null;
      if (decision.ok && decision.debitCents > 0) {
        const maj = await db.carteLieu.update({ where: { id: carte!.id }, data: { soldeCents: { decrement: decision.debitCents }, soldeOffertCents: { decrement: decision.offertCents } }, select: { soldeCents: true } });
        soldeApres = maj.soldeCents;
      }
      if (decision.ok && decision.tiragesForfait) await db.carteLieu.update({ where: { id: carte!.id }, data: { tiragesRestants: { decrement: decision.tiragesForfait } } });
      const u = await db.utilisationCarteLieu.create({
        data: {
          carteId: carte?.id ?? null,
          uid: d.uid,
          typeCarte: d.typeCarte,
          borneId,
          lieuId: lieuBorne,
          utilisationId: d.utilisationId,
          montantCents: d.montantCents,
          nb: d.nb,
          sessionCode: d.sessionCode,
          evenementCode: d.evenementCode,
          accepte: decision.ok,
          effet: decision.ok ? decision.effet : null,
          montantDebiteCents: decision.ok ? decision.debitCents : 0,
          montantOffertCents: decision.ok ? decision.offertCents : 0,
          tiragesForfait: decision.ok ? (decision.tiragesForfait ?? 0) : 0,
          soldeApresCents: soldeApres,
          raison: decision.ok ? null : decision.raison,
          horodatage: maintenant,
        },
      });
      return reponseUtilisation(u, carte?.libelle ?? null);
    });
  } catch (e) {
    // Carte inconnue (pas de verrou) ou annulation arrivée entre-temps : la ligne existe, sa réponse fait foi
    if (estDoublon(e)) {
      const r = await rejouer(borneId, d);
      if (r) return r;
    }
    throw e;
  }
}

export const RAISONS_ANNULATION = ["tirage_non_sorti", "sans_reponse", "reponse_invalide", "reponse_tardive", "arret_borne"] as const;
export type RaisonAnnulation = (typeof RAISONS_ANNULATION)[number];

/** Une annulation n'est plus acceptée 7 jours après l'utilisation (avenant v2, § 3.2) */
export const annulationHorsDelai = (horodatage: Date, maintenant: Date) => maintenant.getTime() - horodatage.getTime() > 7 * 86_400_000;

/**
 * POST ingest/v1/cartes/annuler : rend le montant débité à la carte. Idempotente : une utilisation inconnue ou déjà
 * annulée répond annulee à false. Une annulation qui arrive avant son utilisation (réponse perdue, requête encore en
 * route) laisse une ligne « annulée » : l'utilisation qui arriverait ensuite est refusée sans rien débiter.
 */
export async function annulerUtilisation(borneId: number, utilisationId: string, raison: RaisonAnnulation, maintenant = new Date()): Promise<{ ok: true; annulee: boolean }> {
  for (let essai = 0; essai < 2; essai++) {
    try {
      return await prisma.$transaction(async (db) => {
        const [ligne] = await db.$queryRaw<{ id: bigint }[]>`
          SELECT id FROM utilisations_carte_lieu WHERE borne_id = ${borneId} AND utilisation_id = ${utilisationId} FOR UPDATE`;
        if (!ligne) {
          await db.utilisationCarteLieu.create({
            data: { borneId, utilisationId, montantCents: 0, nb: 0, accepte: false, raison: "ANNULEE", annuleeLe: maintenant, annulationRaison: raison, horodatage: maintenant },
          });
          return { ok: true as const, annulee: false };
        }
        const u = await db.utilisationCarteLieu.findUniqueOrThrow({ where: { id: ligne.id } });
        if (u.annuleeLe || !u.accepte) return { ok: true as const, annulee: false };
        if (annulationHorsDelai(u.horodatage, maintenant)) {
          console.warn(`[cartes] annulation refusée, plus de 7 jours après l'utilisation : borne ${borneId}, utilisation ${u.id}`);
          return { ok: true as const, annulee: false };
        }
        if (u.carteId && (u.montantDebiteCents > 0 || u.tiragesForfait > 0)) {
          // Carte remplacée depuis (perdue, volée) : le montant revient à la carte qui la remplace, tracé sur celle-ci
          let cible = u.carteId;
          for (let i = 0; i < 20; i++) {
            const [c] = await db.$queryRaw<{ remplacee_par_id: number | null }[]>`SELECT remplacee_par_id FROM cartes_lieu WHERE id = ${cible} FOR UPDATE`;
            if (!c?.remplacee_par_id) break;
            cible = c.remplacee_par_id;
          }
          const apres = await db.carteLieu.update({
            where: { id: cible },
            data: {
              soldeCents: { increment: u.montantDebiteCents },
              soldeOffertCents: { increment: u.montantOffertCents },
              // Forfait : les tirages reviennent (une carte remplacée a passé son forfait à la nouvelle)
              ...(u.tiragesForfait > 0 ? { tiragesRestants: { increment: u.tiragesForfait } } : {}),
            },
            select: { soldeCents: true, tiragesRestants: true },
          });
          if (cible !== u.carteId) {
            const origine = await db.carteLieu.findUniqueOrThrow({ where: { id: u.carteId }, select: { numero: true } });
            await db.mouvementCarteLieu.create({
              data: {
                carteId: cible,
                montantCents: u.montantDebiteCents,
                soldeApresCents: apres.soldeCents,
                ...(u.tiragesForfait > 0 ? { tirages: u.tiragesForfait, tiragesApres: apres.tiragesRestants } : {}),
                origine: "REPORT",
                note: `Tirage annulé par la borne sur ${formatNumero(origine.numero)} (carte remplacée)`, createdAt: maintenant },
            });
          }
        }
        await db.utilisationCarteLieu.update({ where: { id: u.id }, data: { annuleeLe: maintenant, annulationRaison: raison } });
        return { ok: true as const, annulee: true };
      });
    } catch (e) {
      // L'utilisation a été créée pendant qu'on posait la ligne d'annulation : on recommence, elle sera annulée
      if (!estDoublon(e) || essai > 0) throw e;
    }
  }
  return { ok: true, annulee: false };
}
