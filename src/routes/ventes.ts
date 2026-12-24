import { Readable } from "node:stream";
import type { ReadableStream as FluxWeb } from "node:stream/web";
import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { asynchrone, HttpError } from "../lib/http.js";
import { htDepuisTtc } from "../lib/montants.js";
import { jourEtHeureLocaux } from "../lib/temps.js";
import { perimetreLieux, type UtilisateurRequest } from "../middleware/utilisateur.js";
import { ajouterAuxAgregats } from "../ingestion/agregats.js";
import { sha256Payload } from "../ingestion/journal.js";
import { urlPhoto } from "../lib/photos.js";
import { apercusParBorneEtHeure, apercusSeances, raisonsSansPhoto } from "../lib/apercusMedias.js";
import { lienPageSouvenir } from "../config-evenement/generation.js";
import { boothLisible, fichierBoothDeVente, lienBooth, raisonBooth, seancesBooth, vignetteBooth, type SeanceBooth } from "../lib/photosBooth.js";
import { depuisBooth, nomDatePhoto, nomFichierBooth, typeFichierBooth } from "../lib/relaisBooth.js";
import { requirePerm, userCan } from "../middleware/permissions.js";
import { codesDesVentes, libelleRemise, normaliserCode, seanceDeVente, seancesPossibles } from "../codes/codes.js";
import { coteRefus, passageDeVente, passagesDuParcours, tempsPassage } from "../stats/tempsTerminal.js";

// Recherche de ventes et remboursements (admin). La borne ne rembourse jamais :
// un remboursement est saisi ici, rattaché à la vente d'origine (avenant synchro, § 3.7).
export const ventesRouter = Router();

const jourIso = z.iso.date();

// Vraie vente : acceptée et débitée (ni gratuite, ni offerte, ni expirée…)
const VENDUE: Prisma.TransactionWhereInput = { statut: "ACCEPTEE", montantTtcCents: { gt: 0 }, moyenPaiement: { not: "AUCUN" } };
// Ce que montre la liste selon « type »
// Séance sans action : photo validée sans paiement (mode gratuit, code staff, sans tirage…), pas une vente
const SANS_ACTION: Prisma.TransactionWhereInput = { statut: "ACCEPTEE", OR: [{ moyenPaiement: "AUCUN" }, { montantTtcCents: 0 }] };
const TYPES: Record<string, Prisma.TransactionWhereInput> = {
  // Tous les paiements : chaque passage par un moyen de paiement (encaissé ou non) et les remboursements
  paiements: { moyenPaiement: { not: "AUCUN" }, NOT: SANS_ACTION },
  ventes: { OR: [VENDUE, { statut: "REMBOURSEE" }] },
  non_abouties: { statut: { in: ["REFUSEE", "ANNULEE", "EXPIREE", "OFFERTE"] } },
  remboursements: { statut: "REMBOURSEE" },
  gratuites: { statut: "ACCEPTEE", OR: [{ moyenPaiement: "AUCUN" }, { montantTtcCents: 0 }] },
  tout: {},
};
const listeCodes = z
  .string()
  .regex(/^[A-Z_]+(,[A-Z_]+)*$/)
  .transform((s) => s.split(","))
  .optional();

const filtresListe = z.object({
  q: z.string().trim().optional(),
  lieuId: z.coerce.number().int().optional(),
  borneId: z.coerce.number().int().optional(),
  du: jourIso.optional(),
  au: jourIso.optional(),
  type: z.enum(Object.keys(TYPES) as [string, ...string[]]).default("paiements"),
  moyenPaiement: listeCodes,
  parc: z.enum(["SELFIZEE", "CLIENT", "TEST"]).optional(),
  cartes: z.enum(["reelles", "test", "toutes"]).default("reelles"),
  // 1 : ajoute les photos validées sans paiement (retour de Sébastien : elles n'ont rien à faire dans les ventes)
  sansAction: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  // Compatibilité : tout=1 de l'ancienne page Ventes
  tout: z.string().optional(),
});

/**
 * Ventes que l'utilisateur peut voir : celles de ses lieux (client : les lieux de son compte ; commercial : ceux dont il
 * est le commercial), toutes s'il voit tous les lieux. Faille du 07/12/2026 : la route ne filtrait pas, un compte client
 * avec paiements.view voyait les ventes de tous les lieux.
 */
export function perimetreVentes(req: UtilisateurRequest): Prisma.TransactionWhereInput {
  const p = perimetreLieux(req.utilisateur);
  if (!p) return {};
  if (p.lieuIds) return { lieuId: { in: p.lieuIds } };
  return { lieu: { commercialId: p.commercialId } };
}

/** Conditions de la liste ; sansType : sans le filtre « Afficher » (synthèse par jour, qui compte chaque catégorie) */
function whereListe(req: UtilisateurRequest, f: z.infer<typeof filtresListe>, sansType = false): Prisma.TransactionWhereInput {
  const type = f.tout ? "tout" : f.type;
  return {
    AND: [
      perimetreVentes(req),
      sansType
        ? {}
        : f.q
          ? {
              OR: [
                { transactionIdModule: { contains: f.q, mode: "insensitive" } },
                { referenceMonetique: { contains: f.q, mode: "insensitive" } },
                // « j'ai été débité deux fois » : retrouver par les 4 derniers chiffres de la carte
                ...(/^\d{4}$/.test(f.q) ? [{ carteFin: f.q }] : []),
                // Code de remise utilisé (retour de Sébastien du 13/11)
                { codeRemise: normaliserCode(f.q) },
              ],
            }
          : f.sansAction === "1" && type !== "tout"
            ? { OR: [TYPES[type], SANS_ACTION] }
            : TYPES[type],
      f.moyenPaiement?.length ? { moyenPaiement: { in: f.moyenPaiement as Prisma.EnumMoyenPaiementFilter["in"] } } : {},
      // Lieux et bornes supprimés (super admin, 13/11) : leurs ventes ne s'affichent plus, recherche comprise
      { borne: { supprimeLe: null }, OR: [{ lieuId: null }, { lieu: { supprimeLe: null } }] },
      f.lieuId ? { lieuId: f.lieuId } : {},
      f.borneId ? { borneId: f.borneId } : {},
      // Une vente suit le parc du lieu (compte client) où elle a été faite
      f.parc ? { lieu: { parc: f.parc } } : {},
      // Une recherche trouve aussi les ventes de test
      (f.q && !sansType) || f.cartes === "toutes" ? {} : { test: f.cartes === "test" },
      f.du || f.au ? { jourLocal: { ...(f.du ? { gte: new Date(`${f.du}T00:00:00Z`) } : {}), ...(f.au ? { lte: new Date(`${f.au}T00:00:00Z`) } : {}) } } : {},
    ],
  };
}

// GET /api/ventes/par-jour?du=&au=&<filtres> — vue calendrier (retour de Sébastien) : la synthèse de chaque jour
// (ventes encaissées, remboursements, paiements non aboutis, séances sans action), quel que soit « Afficher »
ventesRouter.get(
  "/par-jour",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const f = filtresListe.parse(req.query);
    if (!f.du || !f.au) throw new HttpError(400, "PERIODE_REQUISE", "du et au sont requis");
    const where = whereListe(req, f, true);
    const [ventes, remboursements, nonAbouties, sansAction] = await Promise.all([
      prisma.transaction.groupBy({ by: ["jourLocal"], where: { AND: [where, VENDUE] }, _count: true, _sum: { montantTtcCents: true, montantHtCents: true } }),
      prisma.transaction.groupBy({ by: ["jourLocal"], where: { AND: [where, { statut: "REMBOURSEE" }] }, _sum: { montantTtcCents: true, montantHtCents: true } }),
      prisma.transaction.groupBy({ by: ["jourLocal"], where: { AND: [where, TYPES.non_abouties] }, _count: true }),
      prisma.transaction.groupBy({ by: ["jourLocal"], where: { AND: [where, SANS_ACTION] }, _count: true }),
    ]);
    const jours = new Map<string, { jour: string; nbVentes: number; encaisseTtcCents: number; encaisseHtCents: number; rembourseTtcCents: number; rembourseHtCents: number; nbNonAbouties: number; nbSansAction: number }>();
    const ligne = (d: Date) => {
      const jour = d.toISOString().slice(0, 10);
      const l = jours.get(jour) ?? { jour, nbVentes: 0, encaisseTtcCents: 0, encaisseHtCents: 0, rembourseTtcCents: 0, rembourseHtCents: 0, nbNonAbouties: 0, nbSansAction: 0 };
      jours.set(jour, l);
      return l;
    };
    for (const v of ventes) Object.assign(ligne(v.jourLocal), { nbVentes: v._count, encaisseTtcCents: v._sum.montantTtcCents ?? 0, encaisseHtCents: v._sum.montantHtCents ?? 0 });
    for (const r of remboursements) Object.assign(ligne(r.jourLocal), { rembourseTtcCents: r._sum.montantTtcCents ?? 0, rembourseHtCents: r._sum.montantHtCents ?? 0 });
    for (const x of nonAbouties) ligne(x.jourLocal).nbNonAbouties = x._count;
    for (const x of sansAction) ligne(x.jourLocal).nbSansAction = x._count;
    res.json([...jours.values()].sort((a, b) => a.jour.localeCompare(b.jour)));
  })
);

// GET /api/ventes?q=&du=&au=&lieuId=&borneId=&type=&moyenPaiement=&parc=&cartes=&page= — liste paginée des paiements
// (50 par page, les plus récents d'abord), avec le nombre total et l'encaissé de la sélection.
// Une recherche (q : identifiant de transaction, n° d'autorisation, identifiant Stripe) porte sur tout.
// cartes : reelles (par défaut, sans les cartes de test), test (seulement elles) ou toutes.
ventesRouter.get(
  "/",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const f = filtresListe.parse(req.query);
    const where = whereListe(req, f);
    const parPage = 50;
    const [total, ventes, encaisse, rembourse, cartesTest] = await Promise.all([
      prisma.transaction.count({ where }),
      prisma.transaction.findMany({
        where,
        orderBy: { horodatage: "desc" },
        skip: (f.page - 1) * parPage,
        take: parPage,
        include: {
          borne: { select: { id: true, identifiant: true } },
          lieu: { select: { id: true, enseigne: true } },
          typeModule: { select: { libelle: true } },
          derivees: { where: { statut: "REMBOURSEE" }, select: { montantTtcCents: true, montantHtCents: true } },
        },
      }),
      prisma.transaction.aggregate({ where: { AND: [where, VENDUE] }, _sum: { montantTtcCents: true, montantHtCents: true }, _count: true }),
      prisma.transaction.aggregate({ where: { AND: [where, { statut: "REMBOURSEE" }] }, _sum: { montantTtcCents: true, montantHtCents: true } }),
      prisma.carteTest.findMany({ select: { derniersChiffres: true, nom: true } }),
    ]);
    const nomCarte = new Map(cartesTest.map((c) => [c.derniersChiffres, c.nom]));
    const codes = await codesDesVentes(ventes);
    // Aperçu de la photo d'après la table medias (photo_uuid), pour qui voit les médias : ce sont des photos de personnes
    const peutVoirMedias = await userCan(req, "medias.view");
    const apercus = peutVoirMedias ? await apercusSeances(ventes.map((v) => v.pikcloudUuid)) : new Map<string, never>();
    // Sans photo_uuid (borne qui ne l'envoie pas, JSON pas encore reçu) : séance retrouvée par le parcours, sinon par borne et heure
    const sansPhoto = ventes.filter((v) => v.statut !== "REMBOURSEE" && !(v.pikcloudUuid && apercus.get(v.pikcloudUuid)));
    // Séance d'un événement booth : sa photo est chez Booth, vignette chargée par le navigateur (docs/photos-booth-dans-regie.md)
    const booth = peutVoirMedias ? await seancesBooth(sansPhoto) : new Map<bigint, SeanceBooth>();
    const sansPhotoRegie = sansPhoto.filter((v) => !booth.has(v.id));
    const approches = peutVoirMedias ? await apercusParBorneEtHeure(sansPhotoRegie) : new Map<bigint, never>();
    // Toujours sans photo : pourquoi (affiché au survol de la case vide)
    const raisons = peutVoirMedias
      ? await raisonsSansPhoto(sansPhotoRegie.filter((v) => !approches.get(v.id)?.vignette).map((v) => ({ ...v, borneIdentifiant: v.borne.identifiant })))
      : new Map<bigint, string>();
    res.json({
      total,
      page: f.page,
      parPage,
      // Encaissé de la sélection : vraies ventes moins remboursements
      totaux: {
        nbVentes: encaisse._count,
        encaisseTtcCents: (encaisse._sum.montantTtcCents ?? 0) - (rembourse._sum.montantTtcCents ?? 0),
        rembourseTtcCents: rembourse._sum.montantTtcCents ?? 0,
        encaisseHtCents: (encaisse._sum.montantHtCents ?? 0) - (rembourse._sum.montantHtCents ?? 0),
        rembourseHtCents: rembourse._sum.montantHtCents ?? 0,
      },
      lignes: ventes.map(({ derivees, ...v }) => {
        const b = booth.get(v.id);
        return {
          ...v,
          id: v.id.toString(),
          importId: v.importId.toString(),
          transactionOrigineId: v.transactionOrigineId?.toString() ?? null,
          rembourseCents: derivees.reduce((s, r) => s + r.montantTtcCents, 0),
          rembourseHtCents: derivees.reduce((s, r) => s + r.montantHtCents, 0),
          photoUrl:
            (v.pikcloudUuid && apercus.get(v.pikcloudUuid)?.vignette) || (b && vignetteBooth(b)) || approches.get(v.id)?.vignette || urlPhoto(v.pikcloudUuid),
          // Photo chez Booth : la raison ne s'affiche que si sa vignette ne se charge pas (404 chez Booth)
          raisonSansPhoto: b ? raisonBooth(b) : (raisons.get(v.id) ?? null),
          photoBooth: !!b,
          carteTest: v.test && v.carteFin ? (nomCarte.get(v.carteFin) ?? "Carte de test") : null,
          codesRemise: codes.get(v.id) ?? [],
        };
      }),
    });
  })
);

// GET /api/ventes/:id/photo-booth — la photo d'une vente d'événement booth, en pièce jointe (bouton « Télécharger » du
// récap, retour du 24/12/2026). Le fichier d'origine est relayé depuis Booth, où la photo reste : rien n'est copié.
// Comme le téléchargement d'un média de la Régie : droit de voir les photos, vente dans le périmètre.
ventesRouter.get(
  "/:id/photo-booth",
  requirePerm("medias.view"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const v = /^\d+$/.test(String(req.params.id))
      ? await prisma.transaction.findFirst({
          where: { AND: [{ id: BigInt(String(req.params.id)) }, perimetreVentes(req)] },
          select: { id: true, borneId: true, transactionIdModule: true, pikcloudUuid: true, statut: true },
        })
      : null;
    const fichier = v && v.statut !== "REMBOURSEE" ? await fichierBoothDeVente(v) : null;
    if (!fichier) throw new HttpError(404, "PHOTO_INTROUVABLE", "Cette photo n'a pas été retrouvée chez Booth.");
    const r = await depuisBooth(fichier.url, res, {});
    const { type, ext } = typeFichierBooth(r, fichier.url, fichier.video);
    res.setHeader("Content-Type", type);
    res.setHeader("Cache-Control", "private, no-store");
    const taille = r.headers.get("content-length");
    if (taille) res.setHeader("Content-Length", taille);
    res.setHeader("Content-Disposition", `attachment; filename="${nomFichierBooth(fichier.code, nomDatePhoto(fichier.datePhoto), ext)}"`);
    if (!r.body) return res.end();
    Readable.fromWeb(r.body as FluxWeb<Uint8Array>)
      .on("error", () => res.destroy())
      .pipe(res);
  })
);

// GET /api/ventes/:id — récapitulatif d'une commande : le paiement, les autres paiements de la séance
// (« +1 pour un pote »), les remboursements, la photo et le parcours de l'invité
ventesRouter.get(
  "/:id",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const v = await prisma.transaction.findFirst({
      where: { AND: [{ id: BigInt(req.params.id) }, perimetreVentes(req)] },
      include: {
        borne: { select: { id: true, identifiant: true, gamme: { select: { libelle: true } } } },
        lieu: { select: { id: true, enseigne: true, ville: true, parc: true } },
        typeModule: { select: { libelle: true } },
        module: { select: { numeroSerie: true, identifiantPrestataire: true } },
        origine: { select: { id: true, transactionIdModule: true } },
        derivees: { where: { statut: "REMBOURSEE" }, orderBy: { horodatage: "asc" }, select: { id: true, horodatage: true, montantTtcCents: true } },
      },
    });
    if (!v) throw new HttpError(404, "INTROUVABLE");
    const carteTest = v.test && v.carteFin ? await prisma.carteTest.findUnique({ where: { derniersChiffres: v.carteFin }, select: { nom: true } }) : null;
    // Séance : l'identifiant sans son n° de paiement (S180-20261016-Z95FN7-1 → S180-20261016-Z95FN7). La borne date
    // chaque vente au paiement et le parcours au début de la séance : une séance à cheval sur minuit a des identifiants
    // de deux jours (voir seancesPossibles).
    const seance = seanceDeVente(v.transactionIdModule);
    const seances = seancesPossibles(v.transactionIdModule);
    const [paiementsSeance, parcoursPossibles, motifs] = await Promise.all([
      prisma.transaction.findMany({
        where: {
          borneId: v.borneId,
          OR: seancesPossibles(v.transactionIdModule, [1, 0, -1]).map((s) => ({ transactionIdModule: { startsWith: `${s}-` } })),
          statut: { not: "REMBOURSEE" },
        },
        orderBy: { horodatage: "asc" },
        select: { id: true, transactionIdModule: true, horodatage: true, statut: true, montantTtcCents: true, produitCode: true, produitLibelle: true, nbTirages: true, moyenPaiement: true },
      }),
      prisma.parcours.findMany({
        where: { borneId: v.borneId, parcoursId: { in: seances } },
        select: {
          parcoursId: true, debut: true, fin: true, dureeS: true, issue: true, etapes: true, cadre: true, photos: true, tirages: true, photoUuid: true, evenement: true,
          paiementPassages: true, upsellPassages: true,
        },
      }),
      // Motifs des remboursements (journal d'audit)
      v.derivees.length
        ? prisma.auditLog.findMany({ where: { entite: "transaction", entiteId: v.id.toString(), action: "REMBOURSEMENT" }, orderBy: { createdAt: "asc" }, select: { apres: true } })
        : Promise.resolve([]),
    ]);
    // Parcours de la séance : celui du même jour d'abord (son identifiant est renvoyé avec lui)
    const parcoursComplet = seances.map((id) => parcoursPossibles.find((p) => p.parcoursId === id)).find((p) => !!p) ?? null;
    // Sans les passages bruts : seul le temps de ce paiement sort (terminal)
    const parcours = parcoursComplet ? (({ paiementPassages: _p, upsellPassages: _u, ...r }) => r)(parcoursComplet) : null;
    // Temps au terminal de ce paiement (demande des bornes du 23/12) : son passage dans le parcours, par l'heure du verdict
    const passage = parcoursComplet ? passageDeVente(passagesDuParcours(parcoursComplet.paiementPassages, parcoursComplet.upsellPassages), v.horodatage) : null;
    const temps = passage ? tempsPassage(passage) : null;
    const cause = v.causeRefus ?? temps?.cause ?? null;
    const terminal = temps || cause ? { ...(temps ?? {}), cause, cote: coteRefus(cause) } : null;
    // Codes de remise de la vente (envoyé avec elle, ou utilisé pendant sa séance) et leur remise
    const nomsCodes = (await codesDesVentes([v])).get(v.id) ?? [];
    const codesRemise = nomsCodes.length
      ? (await prisma.codeRemise.findMany({ where: { code: { in: nomsCodes } }, select: { id: true, code: true, lot: { select: { type: true, quantite: true, pourcentage: true } } } })).map(
          (c) => ({ id: c.id, code: c.code, remise: libelleRemise(c.lot) })
        )
      : [];
    // Code envoyé par la borne mais inconnu de la Régie (supprimé) : affiché quand même
    for (const n of nomsCodes) if (!codesRemise.some((c) => c.code === n)) codesRemise.push({ id: 0, code: n, remise: "code inconnu de la Régie" });
    const photoUuid = v.pikcloudUuid ?? parcours?.photoUuid ?? null;
    // Média de la séance (table medias) : vignette tout de suite, fichier en grand lu par l'écran avec le jeton
    const peutVoirMedias = await userCan(req, "medias.view");
    const parUuid = photoUuid && peutVoirMedias ? ((await apercusSeances([photoUuid])).get(photoUuid) ?? null) : null;
    // Séance d'un événement booth (code du parcours inconnu de la Régie) : photo chez Booth, photo_uuid retrouvé chez Booth
    // par l'heure si la borne ne l'a pas envoyé (docs/photos-booth-dans-regie.md)
    const booth: SeanceBooth | null = !parUuid && peutVoirMedias && v.statut !== "REMBOURSEE" ? ((await seancesBooth([v])).get(v.id) ?? null) : null;
    // Sans photo_uuid : le média de la même borne pris juste avant le paiement (jamais pour une séance booth : ce serait une autre)
    const media =
      parUuid ?? (peutVoirMedias && !booth && v.statut !== "REMBOURSEE" ? ((await apercusParBorneEtHeure([v])).get(v.id) ?? null) : null);
    // Page souvenir de la séance (QR imprimé), comme sur la fiche d'un média (retour de Seb du 07/12)
    const fiche = media ? await prisma.media.findUnique({ where: { uuid: media.uuid }, select: { codeEvent: true, photoUuid: true } }) : null;
    const pageSouvenir = fiche?.photoUuid ? lienPageSouvenir(fiche.codeEvent, fiche.photoUuid) : null;
    const raisonSansPhoto = booth
      ? raisonBooth(booth)
      : peutVoirMedias && !media?.vignette
        ? ((await raisonsSansPhoto([{ ...v, borneIdentifiant: v.borne.identifiant }])).get(v.id) ?? null)
        : null;
    res.json({
      ...v,
      id: v.id.toString(),
      importId: v.importId.toString(),
      transactionOrigineId: v.transactionOrigineId?.toString() ?? null,
      origine: v.origine ? { id: v.origine.id.toString(), transactionIdModule: v.origine.transactionIdModule } : null,
      remboursements: v.derivees.map((r, i) => ({
        id: r.id.toString(),
        horodatage: r.horodatage,
        montantTtcCents: r.montantTtcCents,
        motif: (motifs[i]?.apres as { motif?: string } | null)?.motif ?? null,
      })),
      derivees: undefined,
      rembourseCents: v.derivees.reduce((s, r) => s + r.montantTtcCents, 0),
      seance: { code: seance, paiements: paiementsSeance.map((p) => ({ ...p, id: p.id.toString() })) },
      parcours,
      terminal,
      photoUuid: photoUuid ?? booth?.photoUuid ?? null,
      photoUrl: media?.vignette ?? (booth ? vignetteBooth(booth) : null) ?? urlPhoto(photoUuid),
      media,
      pageSouvenir,
      // Événement booth : la photo est chez Booth, sa page s'ouvre par « Voir chez Booth »
      photoBooth: !!booth,
      lienBooth: booth ? lienBooth(booth) : null,
      // Le fichier peut être demandé à Booth (GET /:id/photo-booth) : photo retrouvée, lecture de Booth configurée
      photoBoothTelechargeable: !!booth?.photoUuid && boothLisible(),
      raisonSansPhoto,
      carteTest: v.test ? (carteTest?.nom ?? "Carte de test") : null,
      codesUtilises: codesRemise,
    });
  })
);

// POST /api/ventes/:id/remboursement { montantCents?, motif } — total par défaut, partiel possible
ventesRouter.post(
  "/:id/remboursement",
  requirePerm("paiements.rembourser"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const corps = z.object({ montantCents: z.number().int().positive().optional(), motif: z.string().trim().min(1).max(200) }).parse(req.body);
    const origine = await prisma.transaction.findFirst({
      where: { AND: [{ id: BigInt(req.params.id) }, perimetreVentes(req)] },
      include: { borne: true, derivees: { where: { statut: "REMBOURSEE" }, select: { montantTtcCents: true } } },
    });
    if (!origine) throw new HttpError(404, "INTROUVABLE");
    if (origine.statut !== "ACCEPTEE" || origine.montantTtcCents === 0)
      throw new HttpError(400, "NON_REMBOURSABLE", "Seule une vente acceptée et payée peut être remboursée");
    const deja = origine.derivees.reduce((s, r) => s + r.montantTtcCents, 0);
    const reste = origine.montantTtcCents - deja;
    if (reste <= 0) throw new HttpError(400, "DEJA_REMBOURSE", "Cette vente est déjà entièrement remboursée");
    const montant = corps.montantCents ?? reste;
    if (montant > reste) throw new HttpError(400, "MONTANT_TROP_ELEVE", `Il reste ${(reste / 100).toFixed(2).replace(".", ",")} € remboursables sur cette vente`);

    const maintenant = new Date();
    const { jour, heure } = jourEtHeureLocaux(maintenant);
    const rang = origine.derivees.length + 1;
    const transactionIdModule = `${origine.transactionIdModule}-RMB${rang}`;
    const payload = { origine: origine.transactionIdModule, montantCents: montant, motif: corps.motif, par: req.utilisateur?.email };

    const cree = await prisma.$transaction(async (db) => {
      const lot = await db.importLot.create({
        data: {
          source: "BACKOFFICE",
          type: "TRANSACTIONS",
          borneId: origine.borneId,
          borneIdentifiant: origine.borne.identifiant,
          payloadSha256: sha256Payload(payload),
          payload,
          statut: "OK",
          nbRecues: 1,
          nbCreees: 1,
        },
      });
      const r = await db.transaction.create({
        data: {
          borneId: origine.borneId,
          transactionIdModule,
          // Même lieu que la vente : le remboursement se déduit de sa base de commission
          lieuId: origine.lieuId,
          affectationId: origine.affectationId,
          horodatage: maintenant,
          offsetMinutes: 0,
          jourLocal: jour,
          montantTtcCents: montant,
          tauxTvaBp: origine.tauxTvaBp,
          montantHtCents: htDepuisTtc(montant, origine.tauxTvaBp),
          devise: origine.devise,
          statut: "REMBOURSEE",
          typeModuleId: origine.typeModuleId,
          moduleId: origine.moduleId,
          moyenPaiement: origine.moyenPaiement,
          produitCode: origine.produitCode,
          produitLibelle: origine.produitLibelle,
          nbTirages: 0,
          transactionOrigineId: origine.id,
          // Remboursement d'une vente de test : de test aussi
          test: origine.test,
          logicielVersion: "back-office",
          importId: lot.id,
          // Un remboursement par carte apparaît sur le relevé (débit) : à rapprocher comme la vente
          rapprochement: origine.rapprochement === "NON_APPLICABLE" ? "NON_APPLICABLE" : "NON_RAPPROCHE",
        },
      });
      if (r.lieuId !== null) {
        await ajouterAuxAgregats(db, [
          {
            jour, heure, lieuId: r.lieuId, borneId: r.borneId, typeModuleId: r.typeModuleId, moyenPaiement: r.moyenPaiement,
            statut: r.statut, montantTtcCents: r.montantTtcCents, montantHtCents: r.montantHtCents, nbTirages: 0, test: r.test,
          },
        ]);
      }
      await db.auditLog.create({
        data: { userId: req.utilisateur?.id ?? null, entite: "transaction", entiteId: origine.id.toString(), action: "REMBOURSEMENT", apres: payload },
      });
      return r;
    });
    res.status(201).json({ id: cree.id.toString(), transactionId: cree.transactionIdModule, montantCents: montant });
  })
);
