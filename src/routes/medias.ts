import { Router } from "express";
import { z } from "zod";
import { TZDate } from "@date-fns/tz";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { asynchrone, HttpError } from "../lib/http.js";
import { perimetreLieux, verifierAccesLieu, type UtilisateurRequest } from "../middleware/utilisateur.js";
import { EXTENSIONS_VIDEO, extensionDuChemin, lireBuffer, lireFlux, mimeDe } from "../lib/stockage.js";
import { FUSEAU_METIER } from "../lib/temps.js";
import { declencherTelechargement } from "../synchro-pikcloud/telechargement.js";
import { lienPageSouvenir } from "../config-evenement/generation.js";
import { photosCreneauBooth } from "../lib/photosBooth.js";
import { requirePerm, userCan } from "../middleware/permissions.js";
import {
  APRES_PAIEMENT_MS,
  AVANT_PAIEMENT_MS,
  cumulerVentes,
  photoUuidsDesVentes,
  rapprocherParHeure,
  SELECTION_VENTE_SEANCE,
  VENTE_REELLE,
  venteAffichee,
  ventesDesSeances,
  type VenteDeSeance,
  type VenteSeance,
} from "../lib/seancesVentes.js";

// Galerie des médias reçus de PikCloud (docs/synchronisation-pikcloud.md) : les photos et vidéos des séances
// d'un lieu, par événement. Ce sont des photos de personnes : admin, commercial sur ses lieux, partenaire sur
// son lieu ; jamais servies en statique, toujours derrière le jeton. Les vignettes partent en data URL dans
// la liste (une balise img n'envoie pas le jeton), le fichier en taille réelle est lu par fetch.

/** Routes sous /api/lieux/:id/medias */
export const mediasLieuRouter = Router();
/** Routes sous /api/medias/:uuid */
export const mediasRouter = Router();

const voitMedias = requirePerm("medias.view");

const JOUR = /^\d{4}-\d{2}-\d{2}$/;
const filtresSchema = z.object({
  evenement: z.coerce.number().int().positive().optional(),
  type: z.string().trim().min(1).max(40).optional(),
  du: z.string().regex(JOUR).optional(),
  au: z.string().regex(JOUR).optional(),
  // Les séances de test (is_fake, testMode) sont cachées sauf demande
  tests: z.enum(["0", "1"]).optional(),
  // Comme la galerie de BoothPay : seulement les séances payées, ou seulement celles sans vente
  vente: z.enum(["payee", "sans"]).optional(),
  // Retour du 11/12 (« voir les photos achetées et imprimées ») : séances imprimées, ou payées avec des tirages pas sortis
  impression: z.enum(["imprimee", "manquants"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  parPage: z.coerce.number().int().min(1).max(96).default(48),
});

/** Minuit à Paris du jour AAAA-MM-JJ, en UTC. */
function minuitParis(ymd: string, plusJours = 0): Date {
  const [a, m, j] = ymd.split("-").map(Number);
  return new Date(new TZDate(a, m - 1, j + plusJours, 0, 0, 0, FUSEAU_METIER).getTime());
}

const lieuParam = (req: UtilisateurRequest) => {
  const lieuId = Number(req.params.id);
  if (!Number.isInteger(lieuId)) throw new HttpError(404, "INTROUVABLE");
  return lieuId;
};

const selectionEvenement = { select: { id: true, code: true, nom: true, habituel: true } } as const;

async function vignetteDataUrl(chemin: string | null): Promise<string | null> {
  if (!chemin) return null;
  try {
    return `data:image/jpeg;base64,${(await lireBuffer(chemin)).toString("base64")}`;
  } catch {
    return null; // fichier manquant sur le disque : la ligne reste visible, sans image
  }
}

type MediaListe = Prisma.MediaGetPayload<{ include: { evenement: typeof selectionEvenement } }>;
const selectionLieu = { select: { id: true, enseigne: true, ville: true } } as const;

/** Filtres de la galerie communs au lieu et à la page « Photos » (tous lieux) : événement, type, période, tests. */
function filtresCommuns(f: z.infer<typeof filtresSchema>): Prisma.MediaWhereInput {
  return {
    ...(f.evenement ? { configEvenementId: f.evenement } : {}),
    ...(f.type ? { typeMedia: f.type } : {}),
    ...(f.tests === "1" ? {} : { test: false }),
    ...(f.du || f.au ? { datePhoto: { ...(f.du ? { gte: minuitParis(f.du) } : {}), ...(f.au ? { lt: minuitParis(f.au, 1) } : {}) } } : {}),
  };
}

/**
 * Une page de médias, les plus récents d'abord, chacun avec sa vente, son impression et son lieu ; `ventes` : séances
 * payées, montant et séances aux tirages manquants sur les filtres (hors filtres vente et impression) ; `types` : les
 * types présents (choix du filtre). `portee` : les ventes à relier.
 */
async function pageMedias(base: Prisma.MediaWhereInput, f: z.infer<typeof filtresSchema>, portee: Prisma.TransactionWhereInput) {
  const uuidsBase = (await prisma.media.findMany({ where: { ...base, photoUuid: { not: null } }, select: { photoUuid: true }, distinct: ["photoUuid"] })).map((m) => m.photoUuid!);
  const payees = await seancesPayees(uuidsBase, portee);
  // Médias sans vente reliée à leur séance : vente de la même borne juste après la prise de vue (approximatif)
  const approches = new Map([...(await ventesParBorneEtHeure(base, payees, portee))].map(([id, r]) => [id, r.seance]));
  const venteDe = (m: { id: bigint; photoUuid: string | null }) => (m.photoUuid && payees.get(m.photoUuid)) || approches.get(m.id) || null;
  const manquants = await seancesAuxTiragesManquants(payees, approches, venteDe);
  // Séances payées et montant sur les filtres choisis (sans le filtre vente) : une séance compte une fois
  const ventes = {
    seancesPayees: payees.size + approches.size,
    montantTtcCents: [...payees.values(), ...approches.values()].reduce((t, v) => t + v.montantTtcCents, 0),
    tiragesManquants: manquants.seances,
  };
  const uuidsPayes = [...payees.keys()];
  const idsApproches = [...approches.keys()];
  const conditions: Prisma.MediaWhereInput[] = [base];
  if (f.vente === "payee") conditions.push({ OR: [{ photoUuid: { in: uuidsPayes } }, { id: { in: idsApproches } }] });
  if (f.vente === "sans") conditions.push({ OR: [{ photoUuid: null }, { photoUuid: { notIn: uuidsPayes } }] }, { id: { notIn: idsApproches } });
  if (f.impression === "imprimee") conditions.push({ OR: [{ nbTirages: { gt: 0 } }, { photoUuid: { in: await seancesImprimees(uuidsBase) } }] });
  if (f.impression === "manquants") conditions.push({ OR: [{ photoUuid: { in: manquants.uuids } }, { id: { in: manquants.ids } }] });
  const where: Prisma.MediaWhereInput = conditions.length > 1 ? { AND: conditions } : base;
  const { typeMedia: _type, ...sansType } = base;
  const [total, lignes, types] = await Promise.all([
    prisma.media.count({ where }),
    prisma.media.findMany({
      where,
      include: { evenement: selectionEvenement, lieu: selectionLieu },
      // Sans date de prise de vue (JSON pas encore reçu) : en tête, ce sont les plus récents
      orderBy: [{ datePhoto: { sort: "desc", nulls: "first" } }, { id: "desc" }],
      skip: (f.page - 1) * f.parPage,
      take: f.parPage,
    }),
    prisma.media.groupBy({ by: ["typeMedia"], where: sansType, _count: { _all: true }, orderBy: { _count: { typeMedia: "desc" } } }),
  ]);
  const impressions = await impressionsDesMedias(lignes, (m) => venteDe(m)?.tirages ?? 0);
  return {
    total,
    page: f.page,
    parPage: f.parPage,
    ventes,
    types: types.map((t) => t.typeMedia),
    medias: await Promise.all(
      lignes.map(async (m) => ({
        ...(await versClient(m)),
        lieu: m.lieu,
        venteSeance: venteDe(m),
        impression: impressions.get(m.id) ?? null,
      }))
    ),
  };
}

type MediaImpression = { id: bigint; photoUuid: string | null; nbTirages: number | null; numeriqueSeul: boolean };

/** Impression de la séance d'un média : tirages partis à l'imprimante (null : rien ne le dit) et tirages payés non imprimés. */
interface Impression {
  tirages: number | null;
  manquants: number;
}

/**
 * Impression des séances de ces médias (retour du 11/12 : voir les photos achetées et imprimées, et celles qui ne l'ont
 * pas été). Tirages imprimés : le plus grand du count_print des JSON de la séance (photo, vidéo… : la borne y met les
 * tirages de la séance ; BoothPay le lit de même) et des tirages partis à l'imprimante de son parcours ; null si aucun
 * ne le dit (JSON pas reçu, borne sans parcours). Tirages manquants : tirages payés (`tiragesPayes`) moins imprimés,
 * pour une séance dont l'impression est connue et qui n'est pas un achat numérique seul. Un tirage parti à l'imprimante
 * mais pas sorti (bourrage, plus de papier) compte comme imprimé : la borne ne le dit pas encore (demandé le 11/12).
 */
async function impressionsDesMedias(medias: MediaImpression[], tiragesPayes: (m: MediaImpression) => number): Promise<Map<bigint, Impression>> {
  const uuids = [...new Set(medias.flatMap((m) => (m.photoUuid ? [m.photoUuid] : [])))];
  const seances = new Map<string, { tirages: number | null; numerique: boolean }>();
  const noter = (uuid: string, tirages: number | null, numerique = false) => {
    const s = seances.get(uuid);
    seances.set(uuid, {
      tirages: tirages === null ? (s?.tirages ?? null) : Math.max(s?.tirages ?? 0, tirages),
      numerique: (s?.numerique ?? false) || numerique,
    });
  };
  if (uuids.length) {
    const [autres, parcours] = await Promise.all([
      prisma.media.findMany({ where: { photoUuid: { in: uuids } }, select: { photoUuid: true, nbTirages: true, numeriqueSeul: true } }),
      prisma.parcours.findMany({ where: { photoUuid: { in: uuids } }, select: { photoUuid: true, tirages: true } }),
    ]);
    for (const a of autres) noter(a.photoUuid!, a.nbTirages, a.numeriqueSeul);
    for (const p of parcours) noter(p.photoUuid!, p.tirages);
  }
  const resultat = new Map<bigint, Impression>();
  for (const m of medias) {
    const s = (m.photoUuid && seances.get(m.photoUuid)) || { tirages: m.nbTirages, numerique: m.numeriqueSeul };
    const manquants = s.tirages === null || s.numerique ? 0 : Math.max(0, tiragesPayes(m) - s.tirages);
    resultat.set(m.id, { tirages: s.tirages, manquants });
  }
  return resultat;
}

/**
 * Séances payées dont des tirages payés ne sont pas sortis (aucun, ou une partie) : photo_uuid des séances payées par
 * leur lien, ids des médias payés par l'heure, et nombre de séances. Cherchées parmi toutes les séances payées.
 */
async function seancesAuxTiragesManquants(
  payees: Map<string, VenteSeance>,
  approches: Map<bigint, VenteSeance>,
  venteDe: (m: { id: bigint; photoUuid: string | null }) => VenteSeance | null
): Promise<{ uuids: string[]; ids: bigint[]; seances: number }> {
  const uuidsPayes = [...payees].flatMap(([u, v]) => (v.tirages > 0 ? [u] : []));
  const idsApproches = [...approches].flatMap(([id, v]) => (v.tirages > 0 ? [id] : []));
  if (!uuidsPayes.length && !idsApproches.length) return { uuids: [], ids: [], seances: 0 };
  const medias = await prisma.media.findMany({
    where: { OR: [{ photoUuid: { in: uuidsPayes } }, { id: { in: idsApproches } }] },
    select: { id: true, photoUuid: true, nbTirages: true, numeriqueSeul: true },
  });
  const impressions = await impressionsDesMedias(medias, (m) => venteDe(m)?.tirages ?? 0);
  const enDefaut = medias.filter((m) => (impressions.get(m.id)?.manquants ?? 0) > 0);
  const uuids = [...new Set(enDefaut.flatMap((m) => (m.photoUuid && payees.has(m.photoUuid) ? [m.photoUuid] : [])))];
  const ids = enDefaut.filter((m) => approches.has(m.id)).map((m) => m.id);
  return { uuids, ids, seances: new Set(enDefaut.map((m) => m.photoUuid ?? `id:${m.id}`)).size };
}

/** photo_uuid des séances imprimées parmi celles-ci : un média de la séance avec un count_print, ou des tirages au parcours. */
async function seancesImprimees(uuids: string[]): Promise<string[]> {
  if (!uuids.length) return [];
  const [medias, parcours] = await Promise.all([
    prisma.media.findMany({ where: { photoUuid: { in: uuids }, nbTirages: { gt: 0 } }, select: { photoUuid: true }, distinct: ["photoUuid"] }),
    prisma.parcours.findMany({ where: { photoUuid: { in: uuids }, tirages: { gt: 0 } }, select: { photoUuid: true }, distinct: ["photoUuid"] }),
  ]);
  return [...new Set([...medias, ...parcours].map((m) => m.photoUuid!))];
}

/**
 * Ventes des médias sans vente reliée à leur séance (ni photo_uuid envoyé avec la vente, ni parcours) : chaque vente
 * qui ne retrouve pas sa séance va au média de la même borne dont la prise de vue est la plus proche, dans
 * [paiement − 10 min, paiement + 1 min], choisi parmi tous les médias de la borne (pas seulement ceux des filtres :
 * la galerie, la fiche d'un média et la page Paiements font le même choix). Une séance à plusieurs médias (photo,
 * vidéo) : la vente vaut pour chacun. Clé : id du média ; `ventes` : ids des ventes rapprochées.
 */
async function ventesParBorneEtHeure(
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
async function seancesPayees(uuids: string[], portee: Prisma.TransactionWhereInput): Promise<Map<string, VenteSeance>> {
  const ventes = await ventesDesSeances(uuids, { ...portee, ...VENTE_REELLE });
  return cumulerVentes(ventes.map((v) => ({ ...v, cle: v.photoUuid })));
}

async function versClient(m: MediaListe) {
  const ext = m.mediaChemin ? extensionDuChemin(m.mediaChemin) : "";
  return {
    uuid: m.uuid,
    filename: m.filename,
    nomFichier: m.nomFichier,
    codeEvent: m.codeEvent,
    type: m.typeMedia,
    video: EXTENSIONS_VIDEO.has(ext),
    extension: ext || null,
    borne: m.borneIdentifiant,
    datePhoto: m.datePhoto,
    datePrint: m.datePrint,
    nbTirages: m.nbTirages,
    test: m.test,
    statut: m.mediaStatut,
    // Fichier supprimé : à la demande de l'invité (RGPD) ou après la durée de conservation ; null : ancien, raison non notée
    purgeMotif: m.purgeMotif,
    purgeLe: m.purgeLe,
    jsonRecu: m.dataStatut === "TELECHARGE",
    taille: m.tailleOctets,
    recuLe: m.createdAt,
    evenement: m.evenement,
    vignette: m.mediaStatut === "TELECHARGE" ? await vignetteDataUrl(m.vignetteChemin) : null,
  };
}

// GET /api/lieux/:id/medias?evenement=&type=&du=&au=&tests=1&vente=payee|sans&page=&parPage= — les médias du lieu, les plus
// récents d'abord, chacun avec sa vente ; `ventes` : séances payées et montant encaissé sur les filtres (hors filtre vente)
mediasLieuRouter.get(
  "/:id/medias",
  voitMedias,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const lieuId = lieuParam(req);
    await verifierAccesLieu(req.utilisateur, lieuId);
    const f = filtresSchema.parse(req.query);
    res.json(await pageMedias({ lieuId, ...filtresCommuns(f) }, f, { lieuId }));
  })
);

mediasLieuRouter.get(
  "/:id/medias/resume",
  voitMedias,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const lieuId = lieuParam(req);
    await verifierAccesLieu(req.utilisateur, lieuId);
    const where = { lieuId, test: false };
    const [total, derniere, parEvenement, parType, evenements, enAttente, enErreur, booth] = await Promise.all([
      prisma.media.count({ where }),
      prisma.media.aggregate({ where, _max: { datePhoto: true } }),
      prisma.media.groupBy({ by: ["codeEvent", "configEvenementId"], where, _count: { _all: true } }),
      prisma.media.groupBy({ by: ["typeMedia"], where, _count: { _all: true }, orderBy: { _count: { typeMedia: "desc" } } }),
      prisma.configEvenement.findMany({ where: { lieuId }, select: { id: true, code: true, nom: true, habituel: true }, orderBy: [{ habituel: "desc" }, { id: "asc" }] }),
      // Fichiers pas encore copiés (le worker repasse chaque minute) et fichiers abandonnés (relance manuelle ou renvoi PikCloud)
      prisma.media.count({ where: { lieuId, OR: [{ mediaStatut: "A_TELECHARGER" }, { dataStatut: "A_TELECHARGER" }] } }),
      prisma.media.count({ where: { lieuId, OR: [{ mediaStatut: "ERREUR" }, { dataStatut: "ERREUR" }] } }),
      // Créneaux booth du lieu : leurs photos restent chez Booth, la galerie les lit là-bas (docs/photos-booth-dans-regie.md)
      prisma.evenementBooth.findMany({
        where: { lieuId },
        select: { id: true, code: true, nom: true, parDefaut: true, dateDebut: true, dateFin: true, heureDebut: true, heureFin: true },
        orderBy: [{ parDefaut: "desc" }, { dateDebut: "desc" }, { id: "desc" }],
      }),
    ]);
    const comptes = new Map(parEvenement.map((g) => [g.codeEvent, g._count._all]));
    res.json({
      total,
      derniere: derniere._max.datePhoto,
      enAttente,
      enErreur,
      // Tous les événements du lieu, même sans média : le sélecteur de la galerie les liste tous
      parEvenement: evenements.map((e) => ({ ...e, total: comptes.get(e.code) ?? 0 })),
      parType: parType.map((g) => ({ type: g.typeMedia, total: g._count._all })),
      booth: booth.map((b) => ({ ...b, dateDebut: b.dateDebut.toISOString().slice(0, 10), dateFin: b.dateFin.toISOString().slice(0, 10) })),
    });
  })
);

// GET /api/lieux/:id/medias/booth/:bid?du=&au=&page= — photos d'un créneau booth du lieu, lues chez Booth (rien n'est
// copié) : bornes du lieu sur la période du créneau, vignettes et photos aux adresses publiques de Booth
mediasLieuRouter.get(
  "/:id/medias/booth/:bid",
  voitMedias,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const lieuId = lieuParam(req);
    await verifierAccesLieu(req.utilisateur, lieuId);
    const bid = Number(req.params.bid);
    const jourFacultatif = z.union([z.iso.date(), z.literal("")]).optional().transform((v) => v || undefined);
    const f = z.object({ du: jourFacultatif, au: jourFacultatif, page: z.coerce.number().int().min(1).max(10_000).default(1) }).parse(req.query);
    const creneau = Number.isInteger(bid)
      ? await prisma.evenementBooth.findFirst({
          where: { id: bid, lieuId },
          select: { code: true, nom: true, parDefaut: true, dateDebut: true, dateFin: true, heureDebut: true, heureFin: true },
        })
      : null;
    if (!creneau) throw new HttpError(404, "INTROUVABLE");
    res.json(await photosCreneauBooth(lieuId, creneau, f));
  })
);

const gerer = requirePerm("medias.manage");

/** Condition « fichier à relancer » : annoncé (URL connue) et pas encore copié, ou abandonné après les tentatives. */
const aRelancer: Prisma.MediaWhereInput = {
  OR: [
    { mediaUrl: { not: null }, mediaStatut: { in: ["A_TELECHARGER", "ERREUR"] } },
    { dataUrl: { not: null }, dataStatut: { in: ["A_TELECHARGER", "ERREUR"] } },
  ],
};

/** Remet en attente les fichiers d'un média (ou d'un lot) et réveille le worker. */
async function relancer(where: Prisma.MediaWhereInput): Promise<number> {
  // Deux passes : chaque fichier ne repasse en attente que s'il a une URL et n'est pas déjà reçu
  const [m, d] = await Promise.all([
    prisma.media.updateMany({ where: { ...where, mediaUrl: { not: null }, mediaStatut: { in: ["A_TELECHARGER", "ERREUR"] } }, data: { mediaStatut: "A_TELECHARGER", tentatives: 0, derniereErreur: null } }),
    prisma.media.updateMany({ where: { ...where, dataUrl: { not: null }, dataStatut: { in: ["A_TELECHARGER", "ERREUR"] } }, data: { dataStatut: "A_TELECHARGER", tentatives: 0, derniereErreur: null } }),
  ]);
  const n = await prisma.media.count({ where: { ...where, ...aRelancer } });
  if (m.count + d.count) declencherTelechargement();
  return n;
}

// POST /api/lieux/:id/medias/relancer — relance tous les téléchargements en attente ou en erreur du lieu (admin)
mediasLieuRouter.post(
  "/:id/medias/relancer",
  gerer,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const lieuId = lieuParam(req);
    await verifierAccesLieu(req.utilisateur, lieuId);
    res.json({ relances: await relancer({ lieuId }) });
  })
);

// ─── Un média ───

const uuidParam = z.uuid();

/** Le média visé, si l'utilisateur voit son lieu ; sans lieu (événement inconnu), droit medias.manage seulement. */
async function mediaAccessible(req: UtilisateurRequest) {
  const uuid = uuidParam.safeParse(req.params.uuid);
  if (!uuid.success) throw new HttpError(404, "INTROUVABLE");
  const m = await prisma.media.findUnique({ where: { uuid: uuid.data }, include: { evenement: selectionEvenement, lieu: selectionLieu } });
  if (!m) throw new HttpError(404, "INTROUVABLE");
  if (m.lieuId === null) {
    if (!(await userCan(req, "medias.manage"))) throw new HttpError(404, "INTROUVABLE");
  } else {
    await verifierAccesLieu(req.utilisateur, m.lieuId);
  }
  return m;
}

// GET /api/medias?parc=&lieuId=&evenement=&type=&du=&au=&tests=1&vente=&page=&parPage= — les dernières photos de tous les
// lieux visibles par l'utilisateur (ses lieux pour un commercial, son lieu pour un partenaire), lieux supprimés exclus.
// Les ventes reliées sont cherchées autour de la période (la page affiche toujours une période).
const filtresGlobaux = filtresSchema.extend({
  parc: z.enum(["SELFIZEE", "CLIENT", "TEST"]).optional(),
  lieuId: z.coerce.number().int().positive().optional(),
});
mediasRouter.get(
  "/",
  voitMedias,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const f = filtresGlobaux.parse(req.query);
    const p = perimetreLieux(req.utilisateur);
    const lieu: Prisma.LieuWhereInput = {
      supprimeLe: null,
      ...(f.parc && !f.lieuId ? { parc: f.parc } : {}),
      ...(p?.commercialId ? { commercialId: p.commercialId } : {}),
      ...(p?.lieuIds ? { id: { in: p.lieuIds } } : {}),
    };
    const ou = f.lieuId ? { lieuId: f.lieuId } : {};
    // Une vente peut tomber un peu avant ou après la photo : un jour de marge autour de la période
    const horodatage = f.du || f.au ? { horodatage: { ...(f.du ? { gte: minuitParis(f.du, -1) } : {}), ...(f.au ? { lt: minuitParis(f.au, 2) } : {}) } } : {};
    res.json(await pageMedias({ lieu, ...ou, ...filtresCommuns(f) }, f, { lieu, ...ou, ...horodatage }));
  })
);

// GET /api/medias/:uuid — détail : la séance, sa vente et son parcours s'ils portent le même photo_uuid
mediasRouter.get(
  "/:uuid",
  voitMedias,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const m = await mediaAccessible(req);
    // Ventes de la séance (photo_uuid envoyé avec la vente, ou parcours de la séance), tentatives comprises
    const [ventesSeance, parcours] = m.photoUuid
      ? await Promise.all([
          ventesDesSeances([m.photoUuid], { statut: { not: "REMBOURSEE" } }),
          prisma.parcours.findFirst({ where: { photoUuid: m.photoUuid }, select: { id: true, issue: true, dureeS: true, tirages: true } }),
        ])
      : [[], null];
    // Payée si un paiement a été accepté, même après une tentative sans réponse du terminal (retour de Seb du 04/12)
    let trouvee = venteAffichee<VenteDeSeance>(ventesSeance);
    let approximatif = false;
    // Rien de payé par ce lien : la vente de la même borne juste après la prise de vue, choisie comme dans la galerie
    if (!trouvee?.paiements && m.borneId && m.datePhoto) {
      const r = (await ventesParBorneEtHeure({ id: m.id }, new Map(), {})).get(m.id);
      if (r) {
        trouvee = venteAffichee(await prisma.transaction.findMany({ where: { id: { in: r.ventes } }, select: SELECTION_VENTE_SEANCE, orderBy: { horodatage: "asc" } }));
        approximatif = true;
      }
    }
    const vente = trouvee
      ? {
          id: trouvee.id.toString(),
          horodatage: trouvee.horodatage,
          statut: trouvee.statut,
          montantTtcCents: trouvee.montantTtcCents,
          moyenPaiement: trouvee.moyenPaiement,
          nbTirages: trouvee.nbTirages,
          produitLibelle: trouvee.produitLibelle,
          // pourquoi une séance à 0 € (mode gratuit, code staff…), affichée « Sans achat » sur la fiche
          gratuite: trouvee.gratuite,
          paiements: trouvee.paiements,
          tentatives: trouvee.tentatives,
          ...(approximatif ? { approximatif: true } : {}),
        }
      : null;
    // E-mails de la séance : inscriptions de la page souvenir et adresses tapées sur la borne, et leurs envois
    const inscriptions = m.photoUuid
      ? await prisma.souvenirInscription.findMany({ where: { codeEvent: m.codeEvent, photoUuid: m.photoUuid }, select: { origine: true, livraisons: { select: { etat: true } } } })
      : [];
    const envois = {
      adresses: inscriptions.length,
      borne: inscriptions.filter((i) => i.origine === "BORNE").length,
      envoyes: inscriptions.filter((i) => i.livraisons.some((l) => l.etat === "ENVOYE")).length,
      enAttente: inscriptions.filter((i) => !i.livraisons.some((l) => l.etat === "ENVOYE") && i.livraisons.some((l) => l.etat === "A_ENVOYER" || l.etat === "EN_ATTENTE_MEDIA")).length,
    };
    // Tirages de la séance partis à l'imprimante, et tirages payés qui n'en sont pas sortis (comme dans la liste)
    const impression = (await impressionsDesMedias([m], () => (trouvee?.paiements ? (trouvee.nbTirages ?? 0) : 0))).get(m.id) ?? null;
    // Page souvenir de la séance : la base du QR imprimé, avec le jeton code d'événement + « - » + photo_uuid
    res.json({
      ...(await versClient(m)),
      photoUuid: m.photoUuid,
      pageSouvenir: m.photoUuid ? lienPageSouvenir(m.codeEvent, m.photoUuid) : null,
      dateSave: m.dateSave,
      lieuId: m.lieuId,
      lieu: m.lieu,
      sha256: m.sha256,
      telechargeLe: m.telechargeLe,
      derniereErreur: m.derniereErreur,
      // JSON de la séance : ABSENT (PikCloud n'a envoyé que la photo), A_TELECHARGER, TELECHARGE ou ERREUR
      dataStatut: m.dataStatut,
      numeriqueSeul: m.numeriqueSeul,
      impression,
      // Imprimante du premier tirage (bornes récentes) : modèle, sinon file d'impression
      imprimante: m.printerModel ?? m.printerQueue ?? null,
      envois,
      vente,
      parcours,
    });
  })
);

// POST /api/medias/:uuid/relancer — remet les fichiers du média en attente et réveille le worker (admin)
mediasRouter.post(
  "/:uuid/relancer",
  gerer,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const m = await mediaAccessible(req);
    const relances = await relancer({ id: m.id });
    const apres = await prisma.media.findUniqueOrThrow({ where: { id: m.id }, include: { evenement: selectionEvenement } });
    res.json({ relances, media: await versClient(apres) });
  })
);

function envoyerFichier(res: import("express").Response, chemin: string, nom: string, taille: number | null, telecharger: boolean) {
  res.setHeader("Content-Type", mimeDe(chemin));
  if (taille) res.setHeader("Content-Length", String(taille));
  res.setHeader("Content-Disposition", `${telecharger ? "attachment" : "inline"}; filename="${nom}"`);
  res.setHeader("Cache-Control", "private, max-age=3600");
  const flux = lireFlux(chemin);
  flux.on("error", () => {
    if (!res.headersSent) res.status(404).json({ error: "FICHIER_ABSENT" });
    else res.destroy();
  });
  flux.pipe(res);
}

// GET /api/medias/:uuid/fichier?telecharger=1 — le média en taille réelle (image ou vidéo)
mediasRouter.get(
  "/:uuid/fichier",
  voitMedias,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const m = await mediaAccessible(req);
    if (m.mediaStatut !== "TELECHARGE" || !m.mediaChemin) throw new HttpError(404, "FICHIER_ABSENT", "Média pas encore téléchargé, ou purgé");
    // Nom de téléchargement : celui de PikCloud, préfixé du code d'événement
    envoyerFichier(res, m.mediaChemin, `${m.codeEvent}-${m.nomFichier ?? `${m.filename}.${extensionDuChemin(m.mediaChemin)}`}`, m.tailleOctets, req.query.telecharger === "1");
  })
);

// GET /api/medias/:uuid/vignette — la vignette JPEG (images seulement)
mediasRouter.get(
  "/:uuid/vignette",
  voitMedias,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const m = await mediaAccessible(req);
    if (m.mediaStatut !== "TELECHARGE" || !m.vignetteChemin) throw new HttpError(404, "FICHIER_ABSENT");
    envoyerFichier(res, m.vignetteChemin, `${m.codeEvent}-${m.filename}-vignette.jpg`, null, false);
  })
);
