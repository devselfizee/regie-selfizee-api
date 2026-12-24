import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { departement } from "../lib/departement.js";
import { asynchrone } from "../lib/http.js";
import { perimetreLieux, verifierAccesLieu, type UtilisateurRequest } from "../middleware/utilisateur.js";
import { conditionsLieu, conditionsVentes, et, lireFiltres, periodesComparaison, ymd, type Filtres } from "../stats/filtres.js";
import { jourOuvert, joursOuverts, type OuvertureLieu } from "../alertes/ouverture.js";
import { jourEtHeureLocaux } from "../lib/temps.js";
import { disponibilite } from "../stats/disponibilite.js";
import { apercusCadres, entonnoir, parcoursParTranche, photosPrisesParcours, photosPrisesParcoursParJour } from "../stats/parcours.js";
import { userCan } from "../middleware/permissions.js";
import { apercusParBorneEtHeure, apercusSeances, raisonsSansPhoto } from "../lib/apercusMedias.js";
import { raisonBooth, seancesBooth, vignetteBooth, type SeanceBooth } from "../lib/photosBooth.js";
import { urlPhoto } from "../lib/photos.js";
import { privatisationsOffertes, privatisationsParLieu, seriePrivatisations, totauxPrivatisations } from "../stats/privatisations.js";

/** Filtres de la requête, restreints au périmètre de l'utilisateur (ses lieux pour un commercial). */
export function filtresAutorises(req: UtilisateurRequest): Filtres {
  const f = lireFiltres(req.query);
  const p = perimetreLieux(req.utilisateur);
  if (p?.commercialId !== undefined) f.commercialId = [p.commercialId];
  // Client : ses lieux ; s'il en a choisi, seulement ceux-là (un lieu hors périmètre ne donne rien : id impossible)
  if (p?.lieuIds) {
    const siens = p.lieuIds;
    const choisis = f.lieuId?.filter((id) => siens.includes(id)) ?? [];
    f.lieuId = f.lieuId?.length ? (choisis.length ? choisis : [-1]) : siens;
  }
  return f;
}

export const statsRouter = Router();

const GRANULARITES = { jour: "day", semaine: "week", mois: "month", annee: "year" } as const;
const granularite = z.enum(Object.keys(GRANULARITES) as [keyof typeof GRANULARITES]).default("jour");

// Les sommes PostgreSQL sont des bigint : converties en number (exact jusqu'à 2^53)
const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));

const FROM_AGG = Prisma.sql`FROM agg_jour a JOIN lieux l ON l.id = a.lieu_id JOIN bornes b ON b.id = a.borne_id`;
const FROM_TRANSACTIONS = Prisma.sql`FROM transactions a JOIN lieux l ON l.id = a.lieu_id JOIN bornes b ON b.id = a.borne_id`;
// Vraie vente : acceptée et débitée (ni gratuite, ni offerte, ni expirée…)
const VENDUE = Prisma.sql`(a.statut = 'ACCEPTEE' AND a.moyen_paiement <> 'AUCUN' AND a.montant_ttc_cents > 0)`;
// Séance photo : l'identifiant de transaction sans son n° de paiement (S180-20261016-Z95FN7-1 → S180-20261016-Z95FN7),
// pour ne pas compter deux fois le « +1 pour un pote » d'une même séance
const SEANCE = Prisma.sql`(a.borne_id::text || ':' || regexp_replace(a.transaction_id_module, '-[0-9]+$', ''))`;

/**
 * Activité photo : séances arrivées au paiement (« photos prises » : la borne ne transmet pas les séances
 * abandonnées avant l'offre), séances payées, impressions payées et versions numériques vendues.
 */
async function activite(f: Filtres) {
  const [r] = await prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT count(DISTINCT ${SEANCE}) FILTER (WHERE a.statut <> 'REMBOURSEE') prises,
           count(DISTINCT ${SEANCE}) FILTER (WHERE ${VENDUE}) achetees,
           coalesce(sum(a.nb_tirages) FILTER (WHERE ${VENDUE}), 0) impressions,
           count(*) FILTER (WHERE ${VENDUE} AND a.produit_code = 'NUMERIQUE') numeriques
    ${FROM_TRANSACTIONS}
    WHERE ${et([...conditionsVentes(f, "a.jour_local"), ...conditionsLieu(f)])}`;
  // Avec les parcours invité (avenant du 26/10/2026), « photos prises » compte vraiment les photos prises,
  // abandons avant l'offre compris ; sinon, les séances arrivées au paiement
  const parcours = await photosPrisesParcours(f);
  const prises = parcours ?? n(r.prises);
  const achetees = n(r.achetees);
  return {
    photosPrises: prises,
    sourcePhotosPrises: parcours === null ? ("paiement" as const) : ("parcours" as const),
    photosAchetees: achetees,
    impressionsPayantes: n(r.impressions),
    versionsNumeriques: n(r.numeriques),
    tauxConversion: prises ? achetees / prises : 0,
  };
}

async function kpis(f: Filtres) {
  const photo = activite(f);
  const privatisations = totauxPrivatisations(f);
  // Ventes des cartes de test : hors chiffres, montrées à part
  const tests = prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT count(*) FILTER (WHERE ${VENDUE}) nb, coalesce(sum(a.montant_ttc_cents) FILTER (WHERE ${VENDUE}), 0) ca
    ${FROM_TRANSACTIONS}
    WHERE ${et([...conditionsVentes(f, "a.jour_local", true), ...conditionsLieu(f)])}`;
  const [r] = await prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT sum(a.ca_ttc_cents) ca_ttc, sum(a.ca_ht_cents) ca_ht, sum(a.nb_acceptees) nb,
           sum(a.nb_refusees) refus, sum(a.nb_annulees) annul, sum(a.rembourse_ttc_cents) rembourse,
           sum(a.nb_expirees) expirees, sum(a.nb_offertes) offertes, sum(a.nb_gratuites) gratuites,
           sum(a.tirages_non_factures) tirages_non_factures, sum(a.nb_incertaines) incertaines, sum(a.ca_incertain_ttc_cents) ca_incertain,
           count(DISTINCT a.lieu_id) FILTER (WHERE a.nb_acceptees > 0) lieux_actifs
    ${FROM_AGG}
    WHERE ${et([...conditionsVentes(f), ...conditionsLieu(f)])}`;
  const nb = n(r.nb);
  const refus = n(r.refus);
  const a = await photo;
  const [t] = await tests;
  const priv = await privatisations;
  return {
    ...a,
    // Panier moyen par photo achetée (séance payée, « +1 pour un pote » compris)
    panierPhotoTtcCents: a.photosAchetees ? Math.round(n(r.ca_ttc) / a.photosAchetees) : 0,
    panierPhotoHtCents: a.photosAchetees ? Math.round(n(r.ca_ht) / a.photosAchetees) : 0,
    caTtcCents: n(r.ca_ttc),
    caHtCents: n(r.ca_ht),
    nbVentes: nb,
    panierMoyenCents: nb ? Math.round(n(r.ca_ttc) / nb) : 0,
    rembourseTtcCents: n(r.rembourse),
    nbRefusees: refus,
    nbAnnulees: n(r.annul),
    tauxRefus: nb + refus ? refus / (nb + refus) : 0,
    // Schéma 1.1 : expirées (terminal muet, hors taux de refus), offertes (imprimées sans débit), séances gratuites
    nbExpirees: n(r.expirees),
    nbOffertes: n(r.offertes),
    nbGratuites: n(r.gratuites),
    tiragesNonFactures: n(r.tirages_non_factures),
    nbIncertaines: n(r.incertaines),
    caIncertainTtcCents: n(r.ca_incertain),
    lieuxAvecVentes: n(r.lieux_actifs),
    tests: { nbVentes: n(t.nb), caTtcCents: n(t.ca) },
    // caTtcCents / caHtCents : ventes d'impression seules (bornes). Privatisations à part, et total des deux
    privatisations: priv,
    caTotalTtcCents: n(r.ca_ttc) + priv.caTtcCents,
    caTotalHtCents: n(r.ca_ht) + priv.caHtCents,
  };
}

async function serie(f: Filtres, gran: keyof typeof GRANULARITES, decalageAns = 0) {
  const privatisations = seriePrivatisations(f, GRANULARITES[gran], decalageAns);
  const rows = await prisma.$queryRaw<{ periode: Date; ca: unknown; ca_ht: unknown; nb: unknown }[]>`
    SELECT (date_trunc(${GRANULARITES[gran]}, a.jour::timestamp) + make_interval(years => ${decalageAns}::int))::date periode,
           sum(a.ca_ttc_cents) ca, sum(a.ca_ht_cents) ca_ht, sum(a.nb_acceptees) nb
    ${FROM_AGG}
    WHERE ${et([...conditionsVentes(f), ...conditionsLieu(f)])}
    GROUP BY 1 ORDER BY 1`;
  const priv = await privatisations;
  const points = new Map(rows.map((r) => [ymd(r.periode), { caTtcCents: n(r.ca), caHtCents: n(r.ca_ht), nbVentes: n(r.nb) }]));
  for (const cle of priv.keys()) if (!points.has(cle)) points.set(cle, { caTtcCents: 0, caHtCents: 0, nbVentes: 0 });
  return [...points.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([periode, v]) => {
      const p = priv.get(periode);
      return {
        periode,
        ...v,
        ...(p ? { privatisationTtcCents: p.caTtcCents, privatisationHtCents: p.caHtCents, nbPrivatisations: p.nb, nbPrivatisationsOffertes: p.nbOffertes } : {}),
      };
    });
}

/**
 * Récap jour par jour de la période (retour de Sébastien du 11/12) : encaissé, ventes, impressions, photos prises, conversion.
 * Du plus récent au plus ancien, sans les jours à venir. Avec l'ouverture d'un lieu : ses jours d'ouverture, plus les jours
 * de fermeture où il s'est quand même passé quelque chose ; sans (plusieurs lieux) : les jours avec de l'activité.
 * Avant la date d'installation du lieu (retour du 24/12 : des jours à 0 % de conversion avant l'installation, essais de
 * la borne compris) : rien, sauf un jour où il y a eu une vente ou une privatisation.
 */
export async function recapJours(f: Filtres, ouverture?: OuvertureLieu & { dateInstallation?: Date | null }) {
  const [s, rows, parcours] = await Promise.all([
    serie(f, "jour"),
    prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT a.jour_local jour,
             count(DISTINCT ${SEANCE}) FILTER (WHERE a.statut <> 'REMBOURSEE') prises,
             count(DISTINCT ${SEANCE}) FILTER (WHERE ${VENDUE}) achetees,
             coalesce(sum(a.nb_tirages) FILTER (WHERE ${VENDUE}), 0) impressions
      ${FROM_TRANSACTIONS}
      WHERE ${et([...conditionsVentes(f, "a.jour_local"), ...conditionsLieu(f)])}
      GROUP BY 1`,
    photosPrisesParcoursParJour(f),
  ]);
  const ventes = new Map(s.map((p) => [p.periode, p]));
  const activite = new Map(rows.map((r) => [ymd(r.jour as Date), r]));
  const fin = Math.min(f.au.getTime(), jourEtHeureLocaux(new Date()).jour.getTime());
  const jours = [];
  for (let t = fin; t >= f.du.getTime(); t -= 86_400_000) {
    const jour = new Date(t);
    const cle = ymd(jour);
    const v = ventes.get(cle);
    const a = activite.get(cle);
    // Comme les chiffres du haut : les parcours invités quand la borne en envoie, sinon les séances arrivées au paiement
    const parcoursJour = parcours.get(cle);
    const prises = parcoursJour ?? n(a?.prises);
    const achetees = n(a?.achetees);
    const caTtc = v?.caTtcCents ?? 0;
    const caHt = v?.caHtCents ?? 0;
    const privTtc = v?.privatisationTtcCents ?? 0;
    const privHt = v?.privatisationHtCents ?? 0;
    const actif = caTtc > 0 || privTtc > 0 || (v?.nbVentes ?? 0) > 0 || prises > 0 || (v?.nbPrivatisations ?? 0) > 0;
    const ouvert = ouverture ? jourOuvert(ouverture, jour) : true;
    if (ouverture ? !ouvert && !actif : !actif) continue;
    const argent = caTtc > 0 || privTtc > 0 || (v?.nbVentes ?? 0) > 0 || (v?.nbPrivatisations ?? 0) > 0;
    if (ouverture?.dateInstallation && t < ouverture.dateInstallation.getTime() && !argent) continue;
    jours.push({
      jour: cle,
      ouvert,
      caTtcCents: caTtc,
      caHtCents: caHt,
      caTotalTtcCents: caTtc + privTtc,
      caTotalHtCents: caHt + privHt,
      nbPrivatisations: v?.nbPrivatisations ?? 0,
      nbVentes: v?.nbVentes ?? 0,
      impressionsPayantes: n(a?.impressions),
      photosPrises: prises,
      sourcePhotosPrises: parcoursJour === undefined ? ("paiement" as const) : ("parcours" as const),
      photosAchetees: achetees,
      tauxConversion: prises ? achetees / prises : 0,
    });
  }
  return jours;
}

/** Ouverture d'un lieu (saisons, horaires, fermetures), pour le récap jour par jour. */
const ouvertureLieu = (id: number) =>
  prisma.lieu.findUnique({ where: { id }, select: { saisonnalite: true, horaires: true, saisons: true, fermetures: true, dateInstallation: true } });

async function comparaisons(f: Filtres) {
  const { precedente, n1 } = periodesComparaison(f);
  const [courant, prec, anN1] = await Promise.all([kpis(f), kpis({ ...f, ...precedente }), kpis({ ...f, ...n1 })]);
  return { courant, precedente: { ...prec, ...periode(precedente) }, n1: { ...anN1, ...periode(n1) } };
}

const periode = (p: { du: Date; au: Date }) => ({ du: ymd(p.du), au: ymd(p.au) });

// Début du jour `du` et fin du jour `au` (heure de Paris), en timestamptz
const debutParis = (d: Date) => Prisma.sql`(${ymd(d)}::date::timestamp AT TIME ZONE 'Europe/Paris')`;
const finParis = (d: Date) => Prisma.sql`((${ymd(d)}::date + 1)::timestamp AT TIME ZONE 'Europe/Paris')`;

export async function classement(f: Filtres) {
  const privatisations = privatisationsParLieu(f);
  const rows = await prisma.$queryRaw<Record<string, unknown>[]>`
    WITH ventes AS (
      SELECT a.lieu_id, sum(a.ca_ttc_cents) ca, sum(a.ca_ht_cents) ca_ht, sum(a.nb_acceptees) nb,
             count(DISTINCT a.jour) FILTER (WHERE a.nb_acceptees > 0) jours
      ${FROM_AGG}
      WHERE ${et(conditionsVentes(f))}
      GROUP BY a.lieu_id
    )
    SELECT l.id, l.enseigne, l.ville, tl.libelle type_lieu,
           coalesce(v.ca, 0) ca, coalesce(v.ca_ht, 0) ca_ht, coalesce(v.nb, 0) nb, coalesce(v.jours, 0) jours
    FROM lieux l
    JOIN ref_valeurs tl ON tl.id = l.type_lieu_id
    LEFT JOIN ventes v ON v.lieu_id = l.id
    WHERE l.statut = 'ACTIF' AND ${et(conditionsLieu(f))}
    ORDER BY ca DESC, l.enseigne`;
  const priv = await privatisations;
  return rows
    .map((r) => {
      const p = priv.get(n(r.id));
      return {
        lieuId: n(r.id),
        enseigne: r.enseigne as string,
        ville: r.ville as string | null,
        typeLieu: r.type_lieu as string,
        caTtcCents: n(r.ca),
        caHtCents: n(r.ca_ht),
        nbVentes: n(r.nb),
        joursAvecVente: n(r.jours),
        caParJourVenteCents: n(r.jours) ? Math.round(n(r.ca) / n(r.jours)) : 0,
        // Privatisations du lieu sur la période (hors CA par jour de vente)
        privatisationTtcCents: p?.caTtcCents ?? 0,
        privatisationHtCents: p?.caHtCents ?? 0,
        nbPrivatisations: p?.nb ?? 0,
        caTotalTtcCents: n(r.ca) + (p?.caTtcCents ?? 0),
        caTotalHtCents: n(r.ca_ht) + (p?.caHtCents ?? 0),
      };
    })
    .sort((a, b) => b.caTotalTtcCents - a.caTotalTtcCents || a.enseigne.localeCompare(b.enseigne));
}

async function parc(f: Filtres) {
  const rows = await prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT b.id, b.identifiant, b.derniere_vente, b.dernier_heartbeat, l.id lieu_id, l.enseigne,
           EXISTS (
             SELECT 1 FROM agg_jour a
             WHERE a.borne_id = b.id AND a.nb_acceptees > 0 AND ${et(conditionsVentes(f))}
           ) active
    FROM bornes b
    JOIN affectations_borne af ON af.borne_id = b.id AND af.fin IS NULL
    JOIN lieux l ON l.id = af.lieu_id
    WHERE ${et([
      ...conditionsLieu(f),
      ...(f.gammeId?.length ? [Prisma.sql`b.gamme_id IN (${Prisma.join(f.gammeId)})`] : []),
    ])}
    ORDER BY b.identifiant`;
  const [{ count: nonAffectees }] = await prisma.$queryRaw<{ count: bigint }[]>`
    SELECT count(*) FROM bornes b
    WHERE b.statut <> 'REFORMEE' AND NOT EXISTS (SELECT 1 FROM affectations_borne af WHERE af.borne_id = b.id AND af.fin IS NULL)`;
  const bornes = rows.map((r) => ({
    borneId: n(r.id),
    identifiant: r.identifiant as string,
    lieuId: n(r.lieu_id),
    lieu: r.enseigne as string,
    derniereVente: r.derniere_vente as Date | null,
    dernierHeartbeat: r.dernier_heartbeat as Date | null,
    active: Boolean(r.active),
  }));
  return {
    bornesAffectees: bornes.length,
    actives: bornes.filter((b) => b.active).length,
    inactives: bornes.filter((b) => !b.active),
    bornesNonAffectees: n(nonAffectees),
  };
}

/** CA par heure de la journée sur la période (une seule journée : la courbe de la journée). */
async function parHeure(f: Filtres) {
  const rows = await prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT h.heure, sum(h.ca_ttc_cents) ca, sum(h.nb_acceptees) nb
    FROM agg_heure h JOIN lieux l ON l.id = h.lieu_id JOIN bornes b ON b.id = h.borne_id
    WHERE h.jour BETWEEN ${ymd(f.du)}::date AND ${ymd(f.au)}::date
      ${f.gammeId?.length ? Prisma.sql`AND b.gamme_id IN (${Prisma.join(f.gammeId)})` : Prisma.empty}
      AND ${et(conditionsLieu(f))}
    GROUP BY 1 ORDER BY 1`;
  const parH = new Map(rows.map((r) => [n(r.heure), r]));
  // agg_heure n'a que le TTC : HT à 20 % de TVA (taux des ventes en régie)
  return Array.from({ length: 24 }, (_, heure) => {
    const r = parH.get(heure);
    return { heure, caTtcCents: n(r?.ca), caHtCents: Math.round(n(r?.ca) / 1.2), nbVentes: n(r?.nb) };
  });
}

/** Les dernières vraies ventes (débitées) dans le périmètre et les filtres ; avecPhotos : vignette de la séance (medias.view). */
async function dernieresVentes(f: Filtres, avecPhotos: boolean) {
  const rows = await prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT a.id, a.horodatage, a.montant_ttc_cents, a.montant_ht_cents, a.produit_code, a.produit_libelle, a.nb_tirages,
           a.moyen_paiement::text moyen, a.pikcloud_uuid::text pikcloud_uuid, a.transaction_id_module, l.id lieu_id, l.enseigne, b.id borne_id, b.identifiant
    ${FROM_TRANSACTIONS}
    WHERE ${VENDUE} AND ${et([...conditionsVentes(f, "a.jour_local"), ...conditionsLieu(f)])}
    ORDER BY a.horodatage DESC LIMIT 10`;
  // Vignette d'après la table medias, comme la liste des paiements (retour du 13/11) : ce sont des photos de personnes
  const apercus = avecPhotos ? await apercusSeances(rows.map((r) => r.pikcloud_uuid as string | null)) : new Map();
  // Sans photo reliée par photo_uuid (borne qui ne l'envoie pas, JSON pas encore reçu) : par borne et heure, comme les Paiements
  const sansPhoto = rows.filter((r) => !(r.pikcloud_uuid && apercus.get(r.pikcloud_uuid as string)?.vignette));
  // Séance d'un événement booth : photo chez Booth, vignette chargée par le navigateur (docs/photos-booth-dans-regie.md)
  const booth = avecPhotos
    ? await seancesBooth(
        sansPhoto.map((r) => ({
          id: BigInt(r.id as bigint),
          borneId: n(r.borne_id),
          transactionIdModule: r.transaction_id_module as string,
          pikcloudUuid: (r.pikcloud_uuid as string | null) ?? null,
        }))
      )
    : new Map<bigint, SeanceBooth>();
  const sansPhotoRegie = sansPhoto.filter((r) => !booth.has(BigInt(r.id as bigint)));
  const approches = avecPhotos
    ? await apercusParBorneEtHeure(sansPhotoRegie.map((r) => ({ id: BigInt(r.id as bigint), borneId: n(r.borne_id), horodatage: r.horodatage as Date, transactionIdModule: r.transaction_id_module as string })))
    : new Map<bigint, never>();
  // Toujours sans photo : pourquoi (retour de Seb du 07/12 : « à cause de quoi ? »)
  const raisons = avecPhotos
    ? await raisonsSansPhoto(
        sansPhotoRegie
          .filter((r) => !approches.get(BigInt(r.id as bigint))?.vignette)
          .map((r) => ({
            id: BigInt(r.id as bigint),
            borneId: n(r.borne_id),
            borneIdentifiant: r.identifiant as string,
            horodatage: r.horodatage as Date,
            transactionIdModule: r.transaction_id_module as string,
            pikcloudUuid: (r.pikcloud_uuid as string | null) ?? null,
          }))
      )
    : new Map<bigint, string>();
  return rows.map((r) => {
    const b = booth.get(BigInt(r.id as bigint));
    return {
      // Photo chez Booth : la raison ne s'affiche que si sa vignette ne se charge pas (404 chez Booth)
      raisonSansPhoto: b ? raisonBooth(b) : (raisons.get(BigInt(r.id as bigint)) ?? null),
      photoUrl:
        (r.pikcloud_uuid ? apercus.get(r.pikcloud_uuid as string)?.vignette : null) ||
        (b && vignetteBooth(b)) ||
        approches.get(BigInt(r.id as bigint))?.vignette ||
        urlPhoto(r.pikcloud_uuid as string | null),
      photoBooth: !!b,
      id: String(r.id),
      horodatage: r.horodatage as Date,
      montantTtcCents: n(r.montant_ttc_cents),
      montantHtCents: n(r.montant_ht_cents),
      produitCode: r.produit_code as string,
      produitLibelle: r.produit_libelle as string | null,
      nbTirages: n(r.nb_tirages),
      moyenPaiement: r.moyen as string,
      lieuId: n(r.lieu_id),
      lieu: r.enseigne as string,
      borne: r.identifiant as string,
    };
  });
}

/** Commissions des périodes calculées comprises dans la période affichée (réservé admin). */
async function commissionsPeriode(f: Filtres) {
  const [r] = await prisma.$queryRaw<Record<string, unknown>[]>`
    SELECT coalesce(sum(r.montant_a_reverser_cents), 0)::float8 montant, count(*)::int nb,
           count(*) FILTER (WHERE r.statut IN ('A_CALCULER', 'CALCULE'))::int a_valider
    FROM reversements r JOIN lieux l ON l.id = r.lieu_id
    WHERE r.periode_debut >= ${ymd(f.du)}::date AND r.periode_fin <= ${ymd(f.au)}::date AND ${et(conditionsLieu(f))}`;
  return { montantCents: n(r.montant), nbPeriodes: n(r.nb), nbAValider: n(r.a_valider) };
}

// GET /api/stats/carte?du=&au=&<filtres> — lieux sur la carte, avec leur performance (CDC §8)
statsRouter.get(
  "/carte",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const f = filtresAutorises(req);
    const { precedente } = periodesComparaison(f);
    const [courant, avant] = await Promise.all([classement(f), classement({ ...f, ...precedente })]);
    const caAvant = new Map(avant.map((l) => [l.lieuId, l.caTtcCents]));

    // Jours d'ouverture sur la période : CA par jour ouvert, comparable entre lieux saisonniers et annuels
    const lieux = await prisma.lieu.findMany({
      where: { id: { in: courant.map((l) => l.lieuId) } },
      select: { id: true, codePostal: true, latitude: true, longitude: true, saisonnalite: true, horaires: true, saisons: true, fermetures: true },
    });
    const parId = new Map(lieux.map((l) => [l.id, l]));
    // Lieux équipés d'une borne pendant la période : sans borne ni vente, un lieu n'a rien à montrer (retour de Sébastien du 10/11)
    const equipes = new Set(
      (
        await prisma.affectationBorne.findMany({
          where: { lieuId: { in: lieux.map((l) => l.id) }, debut: { lte: f.au }, OR: [{ fin: null }, { fin: { gte: f.du } }] },
          select: { lieuId: true },
        })
      ).map((a) => a.lieuId)
    );

    res.json({
      periode: { du: ymd(f.du), au: ymd(f.au) },
      lieux: courant.map((l) => {
        const lieu = parId.get(l.lieuId)!;
        const jo = joursOuverts(lieu, f.du, f.au);
        const precedent = caAvant.get(l.lieuId) ?? 0;
        return {
          ...l,
          latitude: lieu.latitude === null ? null : Number(lieu.latitude),
          longitude: lieu.longitude === null ? null : Number(lieu.longitude),
          // Moyennes par département sous la carte (retour de Sébastien)
          departement: departement(lieu.codePostal),
          joursOuverts: jo,
          equipe: equipes.has(l.lieuId),
          caParJourOuvertCents: jo ? Math.round(l.caTtcCents / jo) : null,
          caPrecedentCents: precedent,
          evolution: precedent ? (l.caTtcCents - precedent) / precedent : null,
        };
      }),
    });
  })
);

// GET /api/stats/global?du=&au=&granularite=&<filtres>
statsRouter.get(
  "/global",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const f = filtresAutorises(req);
    const gran = granularite.parse(req.query.granularite);
    const { n1 } = periodesComparaison(f);

    const [kpi, s, sN1, offertes, cl, p, commissions, heures, dernieres, recap] = await Promise.all([
      comparaisons(f),
      serie(f, gran),
      serie({ ...f, ...n1 }, gran, 1),
      privatisationsOffertes(f),
      classement(f),
      parc(f),
      (await userCan(req, "ventes.marges_view")) ? commissionsPeriode(f) : Promise.resolve(null),
      parHeure(f),
      userCan(req, "medias.view").then((voit) => dernieresVentes(f, voit)),
      // Récap jour par jour, sur plus d'un jour ; un seul lieu choisi : d'après ses jours d'ouverture
      ymd(f.du) === ymd(f.au)
        ? Promise.resolve([])
        : (f.lieuId?.length === 1 ? ouvertureLieu(f.lieuId[0]) : Promise.resolve(null)).then((o) => recapJours(f, o ?? undefined)),
    ]);

    res.json({
      periode: periode(f),
      granularite: gran,
      kpis: kpi,
      serie: s,
      serieN1: sN1,
      // Offertes : à 0 €, invisibles dans la série ; le graphique en fait des bandes
      privatisationsOffertes: offertes,
      classement: cl,
      parc: perimetreLieux(req.utilisateur) ? { ...p, bornesNonAffectees: 0 } : p,
      commissions,
      parHeure: heures,
      dernieresVentes: dernieres,
      recapJours: recap,
    });
  })
);

// GET /api/stats/lieux/:id?du=&au=&granularite=&gammeId=&typeModuleId=&moyenPaiement=
statsRouter.get(
  "/lieux/:id",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const lieuId = Number(req.params.id);
    await verifierAccesLieu(req.utilisateur, lieuId);
    const f: Filtres = { ...lireFiltres(req.query), lieuId: [lieuId] };
    const gran = granularite.parse(req.query.granularite);
    const ventes = et([...conditionsVentes(f), ...conditionsLieu(f)]);
    const ventesTx = et([...conditionsVentes(f, "a.jour_local"), ...conditionsLieu(f)]);
    const FROM_TX = Prisma.sql`FROM transactions a JOIN lieux l ON l.id = a.lieu_id JOIN bornes b ON b.id = a.borne_id`;

    const [kpi, s, heatmap, joursSemaine, meilleuresDates, moyens, modules, formules, montants, bornes] =
      await Promise.all([
        comparaisons(f),
        serie(f, gran),
        // agg_heure n'a pas les dimensions module / moyen de paiement : seuls période et gamme s'appliquent
        prisma.$queryRaw<Record<string, unknown>[]>`
          SELECT extract(isodow FROM h.jour)::int dow, h.heure, sum(h.nb_acceptees) nb, sum(h.ca_ttc_cents) ca
          FROM agg_heure h JOIN bornes b ON b.id = h.borne_id
          WHERE h.lieu_id = ${lieuId} AND h.jour BETWEEN ${ymd(f.du)}::date AND ${ymd(f.au)}::date
            ${f.gammeId?.length ? Prisma.sql`AND b.gamme_id IN (${Prisma.join(f.gammeId)})` : Prisma.empty}
          GROUP BY 1, 2`,
        prisma.$queryRaw<Record<string, unknown>[]>`
          SELECT extract(isodow FROM a.jour)::int dow, sum(a.ca_ttc_cents) ca, sum(a.nb_acceptees) nb,
                 count(DISTINCT a.jour) FILTER (WHERE a.nb_acceptees > 0) jours
          ${FROM_AGG} WHERE ${ventes} GROUP BY 1`,
        prisma.$queryRaw<Record<string, unknown>[]>`
          SELECT a.jour, sum(a.ca_ttc_cents) ca, sum(a.nb_acceptees) nb
          ${FROM_AGG} WHERE ${ventes} GROUP BY 1 HAVING sum(a.nb_acceptees) > 0 ORDER BY ca DESC LIMIT 10`,
        prisma.$queryRaw<Record<string, unknown>[]>`
          SELECT a.moyen_paiement::text moyen, sum(a.ca_ttc_cents) ca, sum(a.nb_acceptees) nb, sum(a.nb_refusees) refus
          ${FROM_AGG} WHERE ${ventes} GROUP BY 1 ORDER BY ca DESC`,
        prisma.$queryRaw<Record<string, unknown>[]>`
          SELECT tm.libelle, sum(a.ca_ttc_cents) ca, sum(a.nb_acceptees) nb, sum(a.nb_refusees) refus
          ${FROM_AGG} JOIN types_module_paiement tm ON tm.id = a.type_module_id
          WHERE ${ventes} GROUP BY 1 ORDER BY ca DESC`,
        prisma.$queryRaw<Record<string, unknown>[]>`
          -- Une ligne par formule (produit et nombre de tirages) ET par montant payé : « Formules vendues » et
          -- « Montants payés » réunis (retour de Sébastien), des plus vendues aux moins vendues
          SELECT a.produit_code code, a.nb_tirages tirages, a.montant_ttc_cents montant, max(a.produit_libelle) libelle, count(*) nb, sum(a.montant_ttc_cents) ca
          ${FROM_TX} WHERE ${VENDUE} AND ${ventesTx} GROUP BY 1, 2, 3 ORDER BY nb DESC, ca DESC`,
        prisma.$queryRaw<Record<string, unknown>[]>`
          SELECT a.montant_ttc_cents montant, count(*) nb
          ${FROM_TX} WHERE a.statut = 'ACCEPTEE' AND a.montant_ttc_cents > 0 AND ${ventesTx} GROUP BY 1 ORDER BY 1`,
        prisma.$queryRaw<Record<string, unknown>[]>`
          SELECT b.id, b.identifiant, g.libelle gamme, af.debut, af.fin, b.dernier_heartbeat, b.derniere_vente,
                 -- Dernier niveau de papier remonté par la borne, et quand
                 (SELECT hb.papier_restant FROM heartbeats hb WHERE hb.borne_id = b.id AND hb.papier_restant IS NOT NULL ORDER BY hb.horodatage DESC LIMIT 1) papier,
                 (SELECT hb.horodatage FROM heartbeats hb WHERE hb.borne_id = b.id AND hb.papier_restant IS NOT NULL ORDER BY hb.horodatage DESC LIMIT 1) papier_le,
                 (SELECT count(*) FROM heartbeats hb
                  WHERE hb.borne_id = b.id
                    AND hb.horodatage >= greatest(af.debut, ${debutParis(f.du)})
                    AND hb.horodatage <  least(coalesce(af.fin, 'infinity'), ${finParis(f.au)})
                 ) heartbeats
          FROM affectations_borne af JOIN bornes b ON b.id = af.borne_id JOIN gammes g ON g.id = b.gamme_id
          WHERE af.lieu_id = ${lieuId}
            AND af.debut < ${finParis(f.au)}
            AND (af.fin IS NULL OR af.fin > ${debutParis(f.du)})
          ORDER BY af.debut DESC`,
      ]);

    // Nombre d'occurrences de chaque jour de semaine dans la période (pour les moyennes)
    const occurrences = Array(8).fill(0);
    for (let d = f.du.getTime(); d <= f.au.getTime(); d += 86_400_000) {
      occurrences[((new Date(d).getUTCDay() + 6) % 7) + 1]++;
    }

    // Interventions SAV sur les bornes du lieu : repères sur la courbe de CA (CDC §8)
    const interventions = await prisma.$queryRaw<{ date: Date; motif: string; identifiant: string }[]>`
      SELECT i.date, i.motif, b.identifiant
      FROM interventions i
      JOIN bornes b ON b.id = i.borne_id
      JOIN affectations_borne a ON a.borne_id = i.borne_id AND a.lieu_id = ${lieuId}
        AND i.date >= a.debut AND (a.fin IS NULL OR i.date < a.fin)
      WHERE i.date >= ${debutParis(f.du)} AND i.date < ${finParis(f.au)}
      ORDER BY i.date`;

    // Disponibilité de chaque borne : temps en ligne pendant l'ouverture, coupures, pannes déclarées
    const ouverture = await prisma.lieu.findUniqueOrThrow({
      where: { id: lieuId },
      select: { saisonnalite: true, horaires: true, saisons: true, fermetures: true, dateInstallation: true },
    });
    // Récap jour par jour de la période (jours d'ouverture du lieu), sur plus d'un jour
    const recap = ymd(f.du) === ymd(f.au) ? Promise.resolve([]) : recapJours(f, ouverture);
    const debutPeriode = new Date(f.du.getTime() - 86_400_000);
    const finPeriode = new Date(f.au.getTime() + 2 * 86_400_000);
    const dispos = await Promise.all(
      bornes.map(async (b) => {
        const borneId = n(b.id);
        const [hbs, pannes] = await Promise.all([
          prisma.heartbeat.findMany({
            where: { borneId, horodatage: { gte: debutPeriode, lt: finPeriode } },
            select: { horodatage: true },
            orderBy: { horodatage: "asc" },
          }),
          prisma.intervention.findMany({
            where: { borneId, enPanneDepuis: { not: null, lt: finPeriode }, OR: [{ resolueLe: null }, { resolueLe: { gte: debutPeriode } }] },
            select: { enPanneDepuis: true, resolueLe: true },
          }),
        ]);
        const presence = { debut: b.debut as Date, fin: b.fin as Date | null };
        return {
          ...disponibilite(ouverture, presence, f.du, f.au, hbs.map((h) => h.horodatage)),
          pannes: pannes.length,
          minutesPanne: Math.round(
            pannes.reduce((t, p) => t + ((p.resolueLe ?? new Date()).getTime() - p.enPanneDepuis!.getTime()) / 60_000, 0)
          ),
        };
      })
    );

    res.json({
      periode: periode(f),
      granularite: gran,
      kpis: kpi,
      serie: s,
      // Offertes : à 0 €, invisibles dans la série ; le graphique en fait des bandes
      privatisationsOffertes: await privatisationsOffertes(f),
      interventions: interventions.map((i) => ({
        jour: ymd(new Date(new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Paris" }).format(i.date) + "T00:00:00Z")),
        motif: i.motif,
        borne: i.identifiant,
      })),
      heatmap: heatmap.map((h) => ({ jourSemaine: n(h.dow), heure: n(h.heure), nbVentes: n(h.nb), caTtcCents: n(h.ca) })),
      joursSemaine: [1, 2, 3, 4, 5, 6, 7].map((dow) => {
        const r = joursSemaine.find((j) => n(j.dow) === dow);
        return {
          jourSemaine: dow,
          caTtcCents: n(r?.ca),
          nbVentes: n(r?.nb),
          joursAvecVente: n(r?.jours),
          // Moyenne sur les jours où la borne a vendu (retour de Sébastien) : sur tous les jours de la période,
          // un an avec 2 mois d'activité donnait 4 € le dimanche contre 84 € sur un mois
          caMoyenCents: n(r?.jours) ? Math.round(n(r?.ca) / n(r?.jours)) : 0,
          joursPeriode: occurrences[dow],
        };
      }),
      meilleuresDates: meilleuresDates.map((d) => ({ jour: ymd(d.jour as Date), caTtcCents: n(d.ca), nbVentes: n(d.nb) })),
      moyensPaiement: moyens.map((m) => ({ moyen: m.moyen as string, caTtcCents: n(m.ca), nbVentes: n(m.nb), nbRefusees: n(m.refus) })),
      modulesPaiement: modules.map((m) => ({ libelle: m.libelle as string, caTtcCents: n(m.ca), nbVentes: n(m.nb), nbRefusees: n(m.refus) })),
      formules: formules.map((p) => ({
        code: p.code as string,
        nbTirages: n(p.tirages),
        montantCents: n(p.montant),
        // Libellé d'un tirage : d'après le nombre de tirages, pas le texte de la borne (« 3 tirages » couvrait toutes les quantités)
        libelle: p.code === "TIRAGE" ? `${n(p.tirages)} tirage${n(p.tirages) > 1 ? "s" : ""}` : (p.libelle as string | null),
        nbVentes: n(p.nb),
        caTtcCents: n(p.ca),
      })),
      montants: montants.map((m) => ({ montantCents: n(m.montant), nbVentes: n(m.nb) })),
      bornes: bornes.map((b, i) => ({
        disponibilite: dispos[i],
        borneId: n(b.id),
        identifiant: b.identifiant as string,
        gamme: b.gamme as string,
        debut: b.debut as Date,
        fin: b.fin as Date | null,
        dernierHeartbeat: b.dernier_heartbeat as Date | null,
        derniereVente: b.derniere_vente as Date | null,
        heartbeatsRecus: n(b.heartbeats),
        papierRestant: b.papier === null || b.papier === undefined ? null : n(b.papier),
        papierLe: (b.papier_le as Date | null) ?? null,
      })),
      // Dernières ventes du lieu sur la période (retour de Sébastien du 16/11), comme sur le tableau de bord
      dernieresVentes: await dernieresVentes(f, await userCan(req, "medias.view")),
      recapJours: await recap,
    });
  })
);

/** soirs=5,6 : seulement les soirées de ces jours (ISO, 1 = lundi) */
const optionsParcours = (q: Record<string, unknown>) => {
  const s = typeof q.soirs === "string" && /^[1-7](,[1-7])*$/.test(q.soirs) ? q.soirs.split(",").map(Number) : undefined;
  return { soirs: s };
};

// GET /api/stats/parcours?du=&au=&soirs=&<filtres> — entonnoir du parcours invité (avenant du 26/10/2026)
statsRouter.get(
  "/parcours",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const f = filtresAutorises(req);
    res.json({ periode: periode(f), ...(await entonnoir(f, optionsParcours(req.query))) });
  })
);

// GET /api/stats/parcours/par-heure?du=&au=&soirs=&<filtres> — les mêmes indicateurs par tranche de 2 h (page « Par heure »)
statsRouter.get(
  "/parcours/par-heure",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const f = filtresAutorises(req);
    res.json({ periode: periode(f), ...(await parcoursParTranche(f, optionsParcours(req.query))) });
  })
);

// GET /api/stats/lieux/:id/parcours?du=&au= — entonnoir d'un lieu
statsRouter.get(
  "/lieux/:id/parcours",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const lieuId = Number(req.params.id);
    await verifierAccesLieu(req.utilisateur, lieuId);
    const f: Filtres = { ...lireFiltres(req.query), lieuId: [lieuId] };
    const [e, apercus] = await Promise.all([entonnoir(f, optionsParcours(req.query)), apercusCadres(lieuId, f)]);
    res.json({ periode: periode(f), ...e, apercus });
  })
);
