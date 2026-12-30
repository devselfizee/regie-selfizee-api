import { Router } from "express";
import { ContactRole, InterieurExterieur, LieuStatut, Prisma, Saisonnalite } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { departement } from "../lib/departement.js";
import { asynchrone, HttpError } from "../lib/http.js";
import { acteurDe, publier } from "../konitys/publication.js";
import { perimetreLieux, verifierAccesLieu, type UtilisateurRequest } from "../middleware/utilisateur.js";
import { jourEtHeureLocaux } from "../lib/temps.js";
import { geocoder } from "../lib/geocodage.js";
import { telephoneE164 } from "../lib/telephone.js";
import { utilisateurSuperAdmin } from "../lib/superAdmin.js";
import { zoneScolaire } from "../calendrier/calendrier.js";
import { requirePerm, userCan, estAdminPlateforme } from "../middleware/permissions.js";

export const lieuxRouter = Router();

// ─── Validation ─────────────────────────────────────────────

const id = z.number().int().positive();
const idOpt = id.nullable().optional();
const texteOpt = z.string().trim().nullable().optional().transform((v) => (v === "" ? null : v));
/** Téléphone saisi librement, enregistré en E.164 (« +33669045935 ») ; refusé s'il n'est pas un numéro possible */
const telephoneOpt = z
  .string()
  .nullable()
  .optional()
  .transform((v, ctx) => {
    const n = telephoneE164(v);
    if (n === undefined) {
      ctx.addIssue({ code: "custom", message: "Numéro invalide : 06 12 34 56 78, ou avec l'indicatif pour l'étranger (+971 50 123 4567)" });
      return z.NEVER;
    }
    return n;
  });
const dateOpt = z.iso.date().nullable().optional().transform((v) => (v ? new Date(`${v}T00:00:00Z`) : v));
const date = z.iso.date().transform((v) => new Date(`${v}T00:00:00Z`));
const heure = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Format HH:MM")
  .transform((v) => new Date(`1970-01-01T${v}:00Z`));

const lieuSchema = z.object({
  statut: z.enum(LieuStatut).optional(),
  crmClientId: z.number().int().nullable().optional(),

  // Facultative (retour de Sébastien : formulaire prospect allégé) : l'enseigne la remplace si vide
  raisonSociale: z.string().trim().optional(),
  enseigne: z.string().trim().min(1),
  siret: z.string().regex(/^\d{14}$/, "14 chiffres").nullable().optional().or(z.literal("").transform(() => null)),
  adresse: texteOpt,
  codePostal: texteOpt,
  ville: texteOpt,
  pays: z.string().length(2).optional(),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),

  typeLieuId: id,
  sousTypeId: idOpt,
  standingId: idOpt,
  antenneId: idOpt,
  parc: z.enum(["SELFIZEE", "CLIENT", "TEST"]).optional(),

  saisonnalite: z.enum(Saisonnalite).optional(),

  capaciteAccueil: z.number().int().min(0).nullable().optional(),
  frequentationJour: z.number().int().min(0).nullable().optional(),
  frequentationSemaine: z.number().int().min(0).nullable().optional(),

  zoneGeoId: idOpt,
  tailleCommuneId: idOpt,
  concurrencePhoto: z.boolean().nullable().optional(),
  concurrencePhotoNotes: texteOpt,
  // Concurrent déjà en place : un concurrent connu (concurrentId) ou un nom saisi
  concurrentEnPlace: z.boolean().nullable().optional(),
  concurrentId: idOpt,
  concurrentNom: texteOpt,

  interieurExterieur: z.enum(InterieurExterieur).nullable().optional(),
  emplacementZoneId: idOpt,
  visibilite: z.number().int().min(1).max(5).nullable().optional(),
  eclairageId: idOpt,

  dateSignature: dateOpt,
  dateInstallation: dateOpt,
  dureeContratMois: z.number().int().min(0).nullable().optional(),
  commercialId: idOpt,
  origineLeadId: idOpt,
  notes: texteOpt,
  papierSurPlace: z.boolean().optional(),

  // Sous-listes : remplacées intégralement à chaque enregistrement
  clienteleIds: z.array(id).optional(),
  contacts: z
    .array(
      z.object({
        role: z.enum(ContactRole),
        nom: z.string().trim().min(1),
        prenom: texteOpt,
        email: z.email().nullable().optional().or(z.literal("").transform(() => null)),
        telephone: telephoneOpt,
        // Précision libre : rôle exact (« community manager »), quand le joindre, s'il est loin du lieu…
        commentaire: texteOpt.pipe(z.string().max(500).nullable().optional()),
      })
    )
    .optional(),
  horaires: z
    .array(z.object({ jourSemaine: z.number().int().min(1).max(7), ouverture: heure, fermeture: heure }))
    .optional(),
  saisons: z
    .array(z.object({ libelle: texteOpt, debut: date, fin: date }).refine((s) => s.fin >= s.debut, "fin < début"))
    .optional(),
  fermetures: z
    .array(z.object({ debut: date, fin: date, motif: texteOpt }).refine((f) => f.fin >= f.debut, "fin < début"))
    .optional(),
});

type LieuInput = z.infer<typeof lieuSchema>;

function donneesLieu(input: LieuInput) {
  const { clienteleIds, contacts, horaires, saisons, fermetures, ...reste } = input;
  const champs = { ...reste, raisonSociale: reste.raisonSociale || reste.enseigne };
  // Pas de concurrent en place : ni concurrent choisi ni nom ; un concurrent choisi remplace le nom saisi
  if (champs.concurrentEnPlace === false || champs.concurrentEnPlace === null) Object.assign(champs, { concurrentId: null, concurrentNom: null });
  else if (champs.concurrentId) champs.concurrentNom = null;
  return { champs, clienteleIds, contacts, horaires, saisons, fermetures };
}

// ─── Lecture ────────────────────────────────────────────────

// GET /api/lieux?q=&statut=&typeLieuId=&commercialId=&antenneId=&departement=&gammeId= — limité au périmètre de l'utilisateur
lieuxRouter.get(
  "/",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const q = String(req.query.q ?? "").trim();
    const perimetre = perimetreLieux(req.utilisateur);
    const where: Prisma.LieuWhereInput = {
      supprimeLe: null,
      ...(perimetre?.lieuIds ? { id: { in: perimetre.lieuIds } } : {}),
      ...(req.query.statut ? { statut: req.query.statut as LieuStatut } : { statut: { not: "PROSPECT" } }),
      ...(req.query.typeLieuId ? { typeLieuId: Number(req.query.typeLieuId) } : {}),
      ...(req.query.commercialId ? { commercialId: Number(req.query.commercialId) } : {}),
      ...(req.query.antenneId ? { antenneId: Number(req.query.antenneId) } : {}),
      ...(req.query.parc === "SELFIZEE" || req.query.parc === "CLIENT" || req.query.parc === "TEST" ? { parc: req.query.parc } : {}),
      // Lieux qui ont en ce moment une borne de cette gamme
      ...(req.query.gammeId ? { affectations: { some: { fin: null, borne: { gammeId: Number(req.query.gammeId) } } } } : {}),
      ...(perimetre?.commercialId !== undefined ? { commercialId: perimetre.commercialId } : {}),
      ...(q
        ? {
            OR: [
              { enseigne: { contains: q, mode: "insensitive" } },
              { raisonSociale: { contains: q, mode: "insensitive" } },
              { ville: { contains: q, mode: "insensitive" } },
            ],
          }
        : {}),
    };

    const lieux = await prisma.lieu.findMany({
      where,
      orderBy: { enseigne: "asc" },
      take: 1000,
      select: {
        id: true, enseigne: true, raisonSociale: true, ville: true, codePostal: true, statut: true, saisonnalite: true, parc: true,
        latitude: true, longitude: true,
        typeLieu: { select: { libelle: true } },
        antenne: { select: { id: true, libelle: true } },
        commercial: { select: { nom: true, prenom: true } },
        affectations: {
          where: { fin: null, borne: { supprimeLe: null } },
          select: { borne: { select: { id: true, identifiant: true, dernierHeartbeat: true, derniereVente: true, gamme: { select: { id: true, libelle: true } } } } },
        },
      },
    });

    // CA des 30 derniers jours (agrégats)
    const { jour } = jourEtHeureLocaux(new Date());
    const depuis = new Date(jour.getTime() - 29 * 86_400_000);
    const ca = await prisma.aggJour.groupBy({
      by: ["lieuId"],
      where: { jour: { gte: depuis }, lieuId: { in: lieux.map((l) => l.id) } },
      _sum: { caTtcCents: true, nbAcceptees: true },
    });
    const caParLieu = new Map(ca.map((c) => [c.lieuId, c._sum]));

    const voitCa = await userCan(req, "ventes.view");
    const dept = typeof req.query.departement === "string" ? req.query.departement.toUpperCase() : null;
    res.json(
      lieux
        .map((l) => ({ ...l, departement: departement(l.codePostal) }))
        .filter((l) => !dept || l.departement === dept)
        .map(({ affectations, ...l }) => ({
        ...l,
        // Vue carte de la liste (retour de Sébastien)
        latitude: l.latitude === null ? null : Number(l.latitude),
        longitude: l.longitude === null ? null : Number(l.longitude),
        bornes: affectations.map((a) => a.borne),
        ca30jCents: voitCa ? (caParLieu.get(l.id)?.caTtcCents ?? 0) : null,
        ventes30j: voitCa ? (caParLieu.get(l.id)?.nbAcceptees ?? 0) : null,
      }))
    );
  })
);

const hhmm = (d: Date) => d.toISOString().slice(11, 16);

// DELETE /api/lieux/:id — réservé aux super admins (ADMIN_EMAILS) : le lieu est marqué supprimé, rien n'est effacé ;
// il sort des listes et des chiffres (demande du 13/11)
lieuxRouter.delete(
  "/:id",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    if (!utilisateurSuperAdmin(req.utilisateur)) throw new HttpError(403, "SUPER_ADMIN_REQUIS", "Seul un super admin peut supprimer un lieu.");
    await prisma.lieu.update({ where: { id: Number(req.params.id), supprimeLe: null }, data: { supprimeLe: new Date(), supprimeParId: req.utilisateur!.id } });
    publier("lieux", "archived", Number(req.params.id), acteurDe(req));
    res.status(204).end();
  })
);

// GET /api/lieux/:id — fiche complète
lieuxRouter.get(
  "/:id",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    await verifierAccesLieu(req.utilisateur, Number(req.params.id));
    const lieu = await prisma.lieu.findUniqueOrThrow({
      // Lieu supprimé : introuvable
      where: { id: Number(req.params.id), supprimeLe: null },
      include: {
        typeLieu: true, sousType: true, standing: true, zoneGeo: true, tailleCommune: true, antenne: true,
        emplacementZone: true, eclairage: true, origineLead: true,
        concurrent: { select: { id: true, nom: true, typeMateriel: true } },
        commercial: { select: { id: true, nom: true, prenom: true } },
        // Entreprise cliente propriétaire (comptes clients de la Régie)
        entreprise: { select: { id: true, nom: true } },
        contacts: { orderBy: { id: "asc" } },
        clienteles: { include: { refValeur: true } },
        horaires: { orderBy: [{ jourSemaine: "asc" }, { ouverture: "asc" }] },
        saisons: { orderBy: { debut: "desc" } },
        fermetures: { orderBy: { debut: "desc" } },
        affectations: {
          orderBy: { debut: "desc" },
          include: { borne: { include: { gamme: true } } },
        },
      },
    });

    res.json({
      ...lieu,
      horaires: lieu.horaires.map((h) => ({ ...h, ouverture: hhmm(h.ouverture), fermeture: hhmm(h.fermeture) })),
      clienteles: lieu.clienteles.map((c) => c.refValeur),
      // Zone de vacances scolaires (A, B, C, Corse) d'après le code postal : celle des vacances sur les courbes
      zoneScolaire: zoneScolaire(lieu.codePostal),
      affectations: lieu.affectations.map(({ borne, ...a }) => ({
        ...a,
        borne: { ...borne, apiKeyHash: undefined },
      })),
    });
  })
);

// ─── Écriture ───────────────────────────────────────────────

// POST /api/lieux
// Qui crée un lieu sans choisir de commercial responsable en devient le responsable, sauf un admin de la plateforme.
// (À la modification, le commercial responsable choisi est gardé.)
const commercialImpose = async (req: UtilisateurRequest, champs: { commercialId?: number | null }) => {
  // Sans le droit de choisir le commercial responsable, le champ envoyé est ignoré
  if (champs.commercialId !== undefined && !(await userCan(req, "lieux.commercial_edit"))) delete champs.commercialId;
  if (!champs.commercialId && req.utilisateur && !(await estAdminPlateforme(req))) champs.commercialId = req.utilisateur.id;
};

type Champs = ReturnType<typeof donneesLieu>["champs"];
type Avant = { adresse: string | null; codePostal: string | null; ville: string | null; latitude: Prisma.Decimal | null; longitude: Prisma.Decimal | null };

/**
 * Coordonnées pour la carte : celles saisies à la main sont gardées ; sinon (ou si
 * l'adresse a changé sans que la position soit retouchée) on géocode l'adresse.
 */
async function positionner(champs: Champs, avant?: Avant) {
  const fournies = champs.latitude != null && champs.longitude != null;
  const adresseChangee = !avant || (["adresse", "codePostal", "ville"] as const).some((k) => (champs[k] ?? null) !== (avant[k] ?? null));
  const retouchees =
    fournies && (!avant || Number(avant.latitude) !== champs.latitude || Number(avant.longitude) !== champs.longitude);
  if (fournies && (retouchees || !adresseChangee)) return;

  const p = await geocoder(champs);
  if (p) {
    champs.latitude = Math.round(p.latitude * 1e6) / 1e6;
    champs.longitude = Math.round(p.longitude * 1e6) / 1e6;
    // Code postal déduit de la commune s'il manque (zone de vacances scolaires)
    if (!champs.codePostal && p.codePostal) champs.codePostal = p.codePostal;
  } else if (fournies && adresseChangee) {
    // Ancienne position devenue fausse et nouvelle adresse introuvable : on retire le point
    champs.latitude = null;
    champs.longitude = null;
  }
}

lieuxRouter.post(
  "/",
  requirePerm("lieux.create"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const { champs, clienteleIds, contacts, horaires, saisons, fermetures } = donneesLieu(lieuSchema.parse(req.body));
    await commercialImpose(req, champs);
    await positionner(champs);
    const lieu = await prisma.lieu.create({
      data: {
        ...champs,
        clienteles: clienteleIds ? { create: clienteleIds.map((refValeurId) => ({ refValeurId })) } : undefined,
        contacts: contacts ? { create: contacts } : undefined,
        horaires: horaires ? { create: horaires } : undefined,
        saisons: saisons ? { create: saisons } : undefined,
        fermetures: fermetures ? { create: fermetures } : undefined,
      },
    });
    await prisma.auditLog.create({ data: { userId: req.utilisateur?.id ?? null, entite: "lieu", entiteId: String(lieu.id), action: "CREATION" } });
    publier("lieux", "inserted", lieu.id, acteurDe(req));
    res.status(201).json(lieu);
  })
);

// PUT /api/lieux/:id — les sous-listes fournies remplacent les existantes
lieuxRouter.put(
  "/:id",
  requirePerm("lieux.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const lieuId = Number(req.params.id);
    await verifierAccesLieu(req.utilisateur, lieuId);
    // Un ancien numéro resté illisible (saisi avant la normalisation) est renvoyé tel quel par la fiche : il ne doit pas
    // bloquer une modification sans rapport. Il est gardé inchangé ; seul un numéro nouveau ou modifié est contrôlé.
    const corps = req.body && typeof req.body === "object" ? { ...(req.body as Record<string, unknown>) } : req.body;
    const aGarder = new Map<number, string>();
    if (corps && Array.isArray(corps.contacts)) {
      const anciens = new Set((await prisma.lieuContact.findMany({ where: { lieuId }, select: { telephone: true } })).map((c) => c.telephone));
      corps.contacts = (corps.contacts as unknown[]).map((c, i) => {
        const tel = c && typeof c === "object" ? (c as { telephone?: unknown }).telephone : null;
        if (typeof tel !== "string" || !anciens.has(tel) || telephoneE164(tel) !== undefined) return c;
        aGarder.set(i, tel);
        return { ...(c as object), telephone: null };
      });
    }
    const { champs, clienteleIds, contacts, horaires, saisons, fermetures } = donneesLieu(lieuSchema.parse(corps));
    for (const [i, tel] of aGarder) if (contacts?.[i]) contacts[i].telephone = tel;
    // Le commercial responsable ne change qu'avec le droit de le choisir
    if (champs.commercialId !== undefined && !(await userCan(req, "lieux.commercial_edit"))) delete champs.commercialId;
    await positionner(
      champs,
      await prisma.lieu.findUniqueOrThrow({
        where: { id: lieuId },
        select: { adresse: true, codePostal: true, ville: true, latitude: true, longitude: true },
      })
    );

    const lieu = await prisma.$transaction(async (db) => {
      if (clienteleIds) await db.lieuClientele.deleteMany({ where: { lieuId } });
      if (contacts) await db.lieuContact.deleteMany({ where: { lieuId } });
      if (horaires) await db.lieuHoraire.deleteMany({ where: { lieuId } });
      if (saisons) await db.lieuSaison.deleteMany({ where: { lieuId } });
      if (fermetures) await db.lieuFermeture.deleteMany({ where: { lieuId } });

      return db.lieu.update({
        where: { id: lieuId },
        data: {
          ...champs,
          clienteles: clienteleIds ? { create: clienteleIds.map((refValeurId) => ({ refValeurId })) } : undefined,
          contacts: contacts ? { create: contacts } : undefined,
          horaires: horaires ? { create: horaires } : undefined,
          saisons: saisons ? { create: saisons } : undefined,
          fermetures: fermetures ? { create: fermetures } : undefined,
        },
      });
    });
    await prisma.auditLog.create({ data: { userId: req.utilisateur?.id ?? null, entite: "lieu", entiteId: String(lieuId), action: "MODIFICATION" } });
    publier("lieux", "updated", lieuId, acteurDe(req));
    res.json(lieu);
  })
);

// POST /api/lieux/geocoder — place sur la carte les lieux qui n'ont pas encore de coordonnées
lieuxRouter.post(
  "/geocoder",
  requirePerm("referentiel.edit"),
  asynchrone(async (_req, res) => {
    const lieux = await prisma.lieu.findMany({
      where: { OR: [{ latitude: null }, { longitude: null }] },
      select: { id: true, enseigne: true, adresse: true, codePostal: true, ville: true },
    });
    const introuvables: string[] = [];
    let places = 0;
    for (const l of lieux) {
      const p = await geocoder(l);
      if (!p) {
        introuvables.push(l.enseigne);
        continue;
      }
      await prisma.lieu.update({
        where: { id: l.id },
        data: { latitude: Math.round(p.latitude * 1e6) / 1e6, longitude: Math.round(p.longitude * 1e6) / 1e6 },
      });
      publier("lieux", "updated", l.id, acteurDe(_req));
      places++;
    }
    res.json({ places, introuvables });
  })
);
