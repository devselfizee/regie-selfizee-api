import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { asynchrone, HttpError } from "../lib/http.js";
import { acteurDe, publier } from "../konitys/publication.js";
import { compteRegieAdmis, DROIT_COMME, nomDuCompte, peutSeConnecterComme, type UtilisateurRequest } from "../middleware/utilisateur.js";
import { libellesProfils, requirePerm } from "../middleware/permissions.js";
import { comptesRegieConfigures } from "../lib/keycloakRegie.js";
import { creerCompteClient, lieuxEntreprise, listerComptes, modifierCompteClient, profilsProposes, renvoyerInvitation } from "../comptes/comptesRegie.js";

// Entreprises clientes et leurs comptes (option 2 du 20/11/2026) : monté sous /api/entreprises, droit entreprises.manage.
// Une entreprise possède des lieux ; ses comptes se connectent par le realm « regie » et voient tout ou partie de ces lieux.
export const entreprisesRouter = Router();
entreprisesRouter.use(requirePerm("entreprises.manage"));

const id = (v: unknown) => z.coerce.number().int().positive().max(2_147_483_647).parse(v);

// GET /api/entreprises
entreprisesRouter.get(
  "/",
  asynchrone(async (_req, res) => {
    const liste = await prisma.entreprise.findMany({
      orderBy: [{ actif: "desc" }, { nom: "asc" }],
      select: {
        id: true, nom: true, actif: true, createdAt: true,
        _count: { select: { lieux: { where: { supprimeLe: null } }, comptes: { where: { compte: "REGIE", isActive: true } } } },
      },
    });
    res.json({
      configure: comptesRegieConfigures(),
      entreprises: liste.map(({ _count, ...e }) => ({ ...e, nbLieux: _count.lieux, nbComptes: _count.comptes })),
    });
  })
);

const corpsEntreprise = z.object({ nom: z.string().trim().min(1).max(200), notes: z.string().max(2000).nullable().optional() });

// POST /api/entreprises
entreprisesRouter.post(
  "/",
  asynchrone(async (req, res) => {
    const d = corpsEntreprise.parse(req.body);
    const e = await prisma.entreprise.create({ data: d, select: { id: true } });
    publier("entreprises", "inserted", e.id, acteurDe(req));
    res.status(201).json(e);
  })
);

// GET /api/entreprises/:id — l'entreprise, ses lieux, ses comptes et les profils qu'on peut leur attribuer
entreprisesRouter.get(
  "/:id",
  asynchrone(async (req, res) => {
    const entrepriseId = id(req.params.id);
    const e = await prisma.entreprise.findUnique({ where: { id: entrepriseId }, select: { id: true, nom: true, actif: true, notes: true, createdAt: true } });
    if (!e) throw new HttpError(404, "INTROUVABLE");
    const [lieux, comptes, profils] = await Promise.all([lieuxEntreprise(entrepriseId), listerComptes(entrepriseId), profilsProposes(await libellesProfils(req))]);
    res.json({ ...e, lieux, comptes, profils, configure: comptesRegieConfigures() });
  })
);

// PATCH /api/entreprises/:id — nom, notes, activation (désactivée : plus aucun de ses comptes n'entre)
entreprisesRouter.patch(
  "/:id",
  asynchrone(async (req, res) => {
    const d = corpsEntreprise.partial().extend({ actif: z.boolean().optional() }).parse(req.body);
    const e = await prisma.entreprise.update({ where: { id: id(req.params.id) }, data: d, select: { id: true } });
    publier("entreprises", "updated", e.id, acteurDe(req));
    res.json({ ok: true });
  })
);

// PUT /api/entreprises/:id/lieux — les lieux de l'entreprise (la liste envoyée remplace l'ancienne)
entreprisesRouter.put(
  "/:id/lieux",
  asynchrone(async (req, res) => {
    const entrepriseId = id(req.params.id);
    const { lieuIds } = z.object({ lieuIds: z.array(z.number().int().positive()).max(1000) }).parse(req.body);
    const ids = [...new Set(lieuIds)];
    await prisma.entreprise.findUniqueOrThrow({ where: { id: entrepriseId }, select: { id: true } });
    const lieux = await prisma.lieu.findMany({ where: { id: { in: ids }, supprimeLe: null }, select: { id: true, enseigne: true, entrepriseId: true } });
    if (lieux.length !== ids.length) throw new HttpError(400, "LIEU_INCONNU", "Un des lieux n'existe pas.");
    // Un lieu n'appartient qu'à une entreprise : le retirer d'abord de l'autre, en connaissance de cause
    const ailleurs = lieux.find((l) => l.entrepriseId && l.entrepriseId !== entrepriseId);
    if (ailleurs) throw new HttpError(409, "LIEU_AUTRE_ENTREPRISE", `${ailleurs.enseigne} appartient déjà à une autre entreprise.`);
    const retires = await prisma.lieu.findMany({ where: { entrepriseId, id: { notIn: ids } }, select: { id: true } });
    await prisma.$transaction([
      prisma.lieu.updateMany({ where: { entrepriseId, id: { notIn: ids } }, data: { entrepriseId: null } }),
      prisma.lieu.updateMany({ where: { id: { in: ids } }, data: { entrepriseId } }),
    ]);
    // Bus Konitys : les lieux dont l'entreprise a changé (retirés, ou rattachés à l'instant)
    publier("lieux", "updated", [...retires.map((l) => l.id), ...lieux.filter((l) => l.entrepriseId !== entrepriseId).map((l) => l.id)], acteurDe(req));
    res.json({ ok: true });
  })
);

export const corpsNouveauCompte = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  prenom: z.string().trim().min(1).max(100),
  nom: z.string().trim().min(1).max(100),
  // Accès cochés : un profil de l'Admin Panel par case (stats, configuration, commissions, photos, admin…)
  profilIds: z.array(z.number().int().positive()).min(1, "Cochez au moins un accès.").max(20).transform((l) => [...new Set(l)]),
  lieuIds: z.array(z.number().int().positive()).max(1000).default([]),
});
export const corpsModifCompte = z.object({
  profilIds: z.array(z.number().int().positive()).min(1, "Cochez au moins un accès.").max(20).transform((l) => [...new Set(l)]).optional(),
  lieuIds: z.array(z.number().int().positive()).max(1000).optional(),
  isActive: z.boolean().optional(),
});

// POST /api/entreprises/:id/comptes — crée le compte (Régie + Keycloak) et envoie l'invitation
entreprisesRouter.post(
  "/:id/comptes",
  asynchrone(async (req, res) => {
    const compteId = await creerCompteClient(id(req.params.id), corpsNouveauCompte.parse(req.body));
    res.status(201).json({ id: compteId });
  })
);

// PATCH /api/entreprises/:id/comptes/:compteId — accès (profils), lieux, activation
entreprisesRouter.patch(
  "/:id/comptes/:compteId",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    await modifierCompteClient(id(req.params.id), id(req.params.compteId), corpsModifCompte.parse(req.body));
    res.json({ ok: true });
  })
);

// POST /api/entreprises/:id/comptes/:compteId/invitation — renvoyer l'e-mail d'invitation
entreprisesRouter.post(
  "/:id/comptes/:compteId/invitation",
  asynchrone(async (req, res) => {
    await renvoyerInvitation(id(req.params.id), id(req.params.compteId));
    res.json({ ok: true });
  })
);

// POST /api/entreprises/:id/comptes/:compteId/connexion — ouvre une connexion à la place de ce compte (09/12/2026).
// Vérifie le droit et le compte, note l'ouverture au journal ; le front envoie ensuite X-Regie-Comme à chaque requête
// (middleware/utilisateur.ts), où tout est revérifié.
entreprisesRouter.post(
  "/:id/comptes/:compteId/connexion",
  requirePerm(DROIT_COMME),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const entrepriseId = id(req.params.id);
    // Mode fermé, comme à chaque requête faite ensuite : sans réponse du service des droits, on n'ouvre rien
    if (!(await peutSeConnecterComme(req))) throw new HttpError(403, "CONNEXION_COMME_REFUSEE", "Vous n'avez pas le droit de vous connecter à la place d'un compte client.");
    const c = await prisma.user.findFirst({
      where: { id: id(req.params.compteId), compte: "REGIE", entrepriseId },
      select: { id: true, email: true, nom: true, prenom: true, isActive: true, entrepriseId: true, profilId: true, entreprise: { select: { actif: true, nom: true } } },
    });
    if (!c) throw new HttpError(404, "INTROUVABLE");
    if (!compteRegieAdmis(c)) throw new HttpError(409, "COMPTE_FERME", "Ce compte ou son entreprise est désactivé : il n'entre pas dans la Régie.");
    await prisma.auditLog.create({
      data: { userId: req.utilisateur?.id ?? null, entite: "compte_client", entiteId: String(c.id), action: "CONNEXION_A_LA_PLACE", apres: { compte: nomDuCompte(c), entrepriseId } },
    });
    res.json({ id: c.id, email: c.email, nom: c.nom, prenom: c.prenom, entreprise: c.entreprise?.nom ?? null });
  })
);
