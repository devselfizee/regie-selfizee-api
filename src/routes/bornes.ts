import { Router } from "express";
import { BorneStatut, type Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { asynchrone, HttpError } from "../lib/http.js";
import { acteurDe, publier } from "../konitys/publication.js";
import type { UtilisateurRequest } from "../middleware/utilisateur.js";
import { genererCle } from "../lib/cleBorne.js";
import { reattribuerTransactions } from "../ingestion/reattribution.js";
import { requirePerm } from "../middleware/permissions.js";
import { utilisateurSuperAdmin } from "../lib/superAdmin.js";

export const bornesRouter = Router();
export const affectationsRouter = Router();

// Une borne est "en ligne" si son dernier heartbeat a moins de 15 min
const EN_LIGNE_MS = 15 * 60_000;

const sansCle = <T extends { apiKeyHash?: string | null }>({ apiKeyHash, ...b }: T) => ({
  ...b,
  cleConfiguree: Boolean(apiKeyHash),
});

// GET /api/bornes?gammeId=&statut=&q=
bornesRouter.get(
  "/",
  asynchrone(async (req, res) => {
    const q = String(req.query.q ?? "").trim();
    const bornes = await prisma.borne.findMany({
      where: {
        supprimeLe: null,
        ...(req.query.gammeId ? { gammeId: Number(req.query.gammeId) } : {}),
        ...(req.query.statut ? { statut: req.query.statut as BorneStatut } : {}),
        // Parc du lieu où la borne est installée
        ...(req.query.parc === "SELFIZEE" || req.query.parc === "CLIENT" || req.query.parc === "TEST" ? { affectations: { some: { fin: null, lieu: { parc: req.query.parc } } } } : {}),
        ...(q
          ? { identifiant: { contains: q, mode: "insensitive" } }
          : {}),
      },
      orderBy: { identifiant: "asc" },
      include: {
        gamme: true,
        modules: { where: { retireLe: null }, include: { type: true } },
        // Dans un lieu supprimé : la borne apparaît sans lieu
        affectations: { where: { fin: null, lieu: { supprimeLe: null } }, include: { lieu: { select: { id: true, enseigne: true, ville: true, parc: true } } } },
        // Dernier niveau de papier remonté par la borne
        heartbeats: { where: { papierRestant: { not: null } }, orderBy: { horodatage: "desc" }, take: 1, select: { papierRestant: true, horodatage: true } },
      },
    });
    // Ventes reçues sans lieu (borne pas encore affectée à leur date) : à rattacher en l'affectant
    const sansLieu = new Map(
      (
        await prisma.transaction.groupBy({
          by: ["borneId"],
          where: { lieuId: null, borneId: { in: bornes.map((b) => b.id) } },
          _count: true,
          _min: { horodatage: true },
          _max: { horodatage: true },
        })
      ).map((g) => [g.borneId, { nb: g._count, du: g._min.horodatage, au: g._max.horodatage }])
    );
    const maintenant = Date.now();
    res.json(
      bornes.map(({ affectations, heartbeats, ...b }) => ({
        ...sansCle(b),
        papier: heartbeats[0] ? { restant: heartbeats[0].papierRestant, le: heartbeats[0].horodatage } : null,
        ventesSansLieu: sansLieu.get(b.id) ?? null,
        lieuActuel: affectations[0]?.lieu ?? null,
        affectationActuelle: affectations[0] ? { id: affectations[0].id, debut: affectations[0].debut } : null,
        enLigne: b.dernierHeartbeat ? maintenant - b.dernierHeartbeat.getTime() < EN_LIGNE_MS : false,
      }))
    );
  })
);

// DELETE /api/bornes/:id — réservé aux super admins (ADMIN_EMAILS) : la borne est marquée supprimée, rien n'est effacé ;
// elle sort des listes et ses ventes des chiffres (demande du 13/11)
bornesRouter.delete(
  "/:id",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    if (!utilisateurSuperAdmin(req.utilisateur)) throw new HttpError(403, "SUPER_ADMIN_REQUIS", "Seul un super admin peut supprimer une borne.");
    await prisma.borne.update({ where: { id: Number(req.params.id), supprimeLe: null }, data: { supprimeLe: new Date(), supprimeParId: req.utilisateur!.id } });
    publier("bornes", "archived", Number(req.params.id), acteurDe(req));
    res.status(204).end();
  })
);

// GET /api/bornes/:id — avec historique d'affectations
bornesRouter.get(
  "/:id",
  asynchrone(async (req, res) => {
    const borne = await prisma.borne.findUniqueOrThrow({
      // Borne supprimée : introuvable
      where: { id: Number(req.params.id), supprimeLe: null },
      include: {
        gamme: true,
        modules: { include: { type: true }, orderBy: { id: "desc" } },
        affectations: { orderBy: { debut: "desc" }, include: { lieu: { select: { id: true, enseigne: true, ville: true, dateInstallation: true } } } },
        heartbeats: { orderBy: { horodatage: "desc" }, take: 1 },
      },
    });
    const sansLieu = await prisma.transaction.aggregate({
      where: { borneId: borne.id, lieuId: null },
      _count: true,
      _min: { horodatage: true },
      _max: { horodatage: true },
    });
    res.json({
      ...sansCle(borne),
      nonAffectees: sansLieu._count,
      // Ventes reçues sans lieu : à réintégrer en avançant la date d'arrivée dans le lieu
      ventesSansLieu: sansLieu._count ? { nb: sansLieu._count, du: sansLieu._min.horodatage, au: sansLieu._max.horodatage } : null,
    });
  })
);

const moduleSchema = z.object({
  typeId: z.number().int().positive(),
  numeroSerie: z.string().trim().min(1).optional(),
  // TID chez le prestataire monétique : sert au rapprochement des relevés
  identifiantPrestataire: z.string().trim().min(1).nullable().optional(),
});

const borneSchema = z.object({
  identifiant: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{2,63}$/, "Identifiant : majuscules, chiffres, - et _"),
  gammeId: z.number().int().positive(),
  statut: z.enum(BorneStatut).optional(),
  crmId: z.number().int().nullable().optional(),
  coutAchatCents: z.number().int().min(0).nullable().optional(),
  dureeAmortissementMois: z.number().int().min(0).nullable().optional(),
  dateMiseEnService: z.iso.date().nullable().optional().transform((v) => (v ? new Date(`${v}T00:00:00Z`) : v)),
  // Module de paiement principal (créé ou rattaché)
  module: moduleSchema.optional(),
});

/** Change le module de paiement (l'ancien est marqué retiré) ou met à jour le TID du module en place. */
async function changerModule(db: Prisma.TransactionClient, borneId: number, module: z.infer<typeof moduleSchema>) {
  const actuel = await db.modulePaiement.findFirst({ where: { borneId, retireLe: null } });
  if (actuel && actuel.typeId === module.typeId && (actuel.numeroSerie ?? undefined) === module.numeroSerie) {
    if (module.identifiantPrestataire !== undefined)
      await db.modulePaiement.update({ where: { id: actuel.id }, data: { identifiantPrestataire: module.identifiantPrestataire } });
    return;
  }
  if (actuel) await db.modulePaiement.update({ where: { id: actuel.id }, data: { retireLe: new Date() } });
  await db.modulePaiement.create({
    data: { borneId, typeId: module.typeId, numeroSerie: module.numeroSerie, identifiantPrestataire: module.identifiantPrestataire, installeLe: new Date() },
  });
}

// POST /api/bornes — crée la borne et renvoie sa clé API (affichée une seule fois)
bornesRouter.post(
  "/",
  requirePerm("bornes.edit"),
  asynchrone(async (req, res) => {
    const { module, ...data } = borneSchema.parse(req.body);
    const cle = genererCle();
    const borne = await prisma.borne.create({
      data: {
        ...data,
        apiKeyHash: cle.hash,
        apiKeyPrefix: cle.prefixe,
        apiKeyCreeLe: new Date(),
        modules: module ? { create: { typeId: module.typeId, numeroSerie: module.numeroSerie, identifiantPrestataire: module.identifiantPrestataire, installeLe: new Date() } } : undefined,
      },
    });
    publier("bornes", "inserted", borne.id, acteurDe(req));
    res.status(201).json({ ...sansCle(borne), cleApi: cle.cle });
  })
);

// PUT /api/bornes/:id
bornesRouter.put(
  "/:id",
  requirePerm("bornes.edit"),
  asynchrone(async (req, res) => {
    const { module, ...data } = borneSchema.parse(req.body);
    const borneId = Number(req.params.id);
    const borne = await prisma.$transaction(async (db) => {
      if (module) await changerModule(db, borneId, module);
      return db.borne.update({ where: { id: borneId }, data });
    });
    publier("bornes", "updated", borneId, acteurDe(req));
    res.json(sansCle(borne));
  })
);

// PUT /api/bornes/:id/module { typeId, numeroSerie?, identifiantPrestataire? } — module de paiement et TID
bornesRouter.put(
  "/:id/module",
  requirePerm("bornes.edit"),
  asynchrone(async (req, res) => {
    const module = moduleSchema.parse(req.body);
    const borneId = Number(req.params.id);
    await prisma.$transaction((db) => changerModule(db, borneId, module));
    res.json(await prisma.modulePaiement.findMany({ where: { borneId }, include: { type: true }, orderBy: { id: "desc" } }));
  })
);

// POST /api/bornes/:id/cle — régénère la clé (l'ancienne cesse de fonctionner)
bornesRouter.post(
  "/:id/cle",
  requirePerm("bornes.edit"),
  asynchrone(async (req, res) => {
    const cle = genererCle();
    const borne = await prisma.borne.update({
      where: { id: Number(req.params.id) },
      data: { apiKeyHash: cle.hash, apiKeyPrefix: cle.prefixe, apiKeyCreeLe: new Date() },
    });
    res.json({ identifiant: borne.identifiant, cleApi: cle.cle });
  })
);

// ─── Affectations ───────────────────────────────────────────

const instant = z.iso.datetime({ offset: true }).transform((v) => new Date(v));

// POST /api/affectations — affecte une borne à un lieu à partir de `debut`.
// Si la borne a une affectation ouverte commencée avant, elle est clôturée à `debut`.
affectationsRouter.post(
  "/",
  requirePerm("bornes.edit"),
  asynchrone(async (req, res) => {
    const { borneId, lieuId, debut, fin, emplacementNotes } = z
      .object({
        borneId: z.number().int().positive(),
        lieuId: z.number().int().positive(),
        debut: instant,
        fin: instant.nullable().optional(),
        emplacementNotes: z.string().trim().nullable().optional(),
      })
      .refine((a) => !a.fin || a.fin > a.debut, "fin doit être après début")
      .parse(req.body);

    let clotureeId: number | null = null;
    const affectation = await prisma.$transaction(async (db) => {
      const ouverte = await db.affectationBorne.findFirst({ where: { borneId, fin: null } });
      if (ouverte && ouverte.debut < debut) {
        await db.affectationBorne.update({ where: { id: ouverte.id }, data: { fin: debut } });
        clotureeId = ouverte.id;
      }
      return db.affectationBorne.create({ data: { borneId, lieuId, debut, fin, emplacementNotes } });
    });

    const installee = await prisma.borne.updateMany({ where: { id: borneId, statut: "EN_STOCK" }, data: { statut: "INSTALLEE" } });
    // Bus Konitys : l'affectation clôturée, la nouvelle, et la borne si son statut vient de changer
    if (clotureeId !== null) publier("affectations_borne", "updated", clotureeId, acteurDe(req));
    publier("affectations_borne", "inserted", affectation.id, acteurDe(req));
    if (installee.count) publier("bornes", "updated", borneId, acteurDe(req));
    await reattribuerTransactions(borneId, debut, fin ?? null);
    res.status(201).json(affectation);
  })
);

// PATCH /api/affectations/:id — corriger les dates (ex. retrait de la borne : fin = maintenant)
affectationsRouter.patch(
  "/:id",
  requirePerm("bornes.edit"),
  asynchrone(async (req, res) => {
    const patch = z
      .object({ debut: instant.optional(), fin: instant.nullable().optional(), emplacementNotes: z.string().nullable().optional() })
      .parse(req.body);
    const avant = await prisma.affectationBorne.findUniqueOrThrow({ where: { id: Number(req.params.id) } });
    const debut = patch.debut ?? avant.debut;
    const fin = patch.fin === undefined ? avant.fin : patch.fin;
    if (fin && fin <= debut) throw new HttpError(400, "DATES_INVALIDES", "fin doit être après début");

    const apres = await prisma.affectationBorne.update({ where: { id: avant.id }, data: { ...patch } });
    publier("affectations_borne", "updated", apres.id, acteurDe(req));

    // Plage couvrant l'ancienne et la nouvelle période
    const plageDebut = debut < avant.debut ? debut : avant.debut;
    const plageFin = !fin || !avant.fin ? null : fin > avant.fin ? fin : avant.fin;
    await reattribuerTransactions(avant.borneId, plageDebut, plageFin);
    res.json(apres);
  })
);

// DELETE /api/affectations/:id — affectation saisie par erreur
affectationsRouter.delete(
  "/:id",
  requirePerm("bornes.edit"),
  asynchrone(async (req, res) => {
    const id = Number(req.params.id);
    const [, a] = await prisma.$transaction([
      prisma.transaction.updateMany({ where: { affectationId: id }, data: { affectationId: null, lieuId: null } }),
      prisma.affectationBorne.delete({ where: { id } }),
    ]);
    publier("affectations_borne", "deleted", id, acteurDe(req));
    await reattribuerTransactions(a.borneId, a.debut, a.fin);
    res.status(204).end();
  })
);
