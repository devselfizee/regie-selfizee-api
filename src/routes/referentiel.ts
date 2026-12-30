import { Router } from "express";
import { RefCategorie } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { asynchrone, HttpError } from "../lib/http.js";
import { acteurDe, publier } from "../konitys/publication.js";
import { antennesConfigure, synchroniserVillesPrincipales } from "../antennes/villes.js";
import { requirePerm } from "../middleware/permissions.js";

export const referentielRouter = Router();

// GET /api/referentiel — toutes les listes nécessaires aux formulaires et filtres
referentielRouter.get(
  "/",
  asynchrone(async (_req, res) => {
    const [valeurs, gammes, typesModule, commerciaux] = await Promise.all([
      prisma.refValeur.findMany({ orderBy: [{ categorie: "asc" }, { ordre: "asc" }, { libelle: "asc" }] }),
      prisma.gamme.findMany({ orderBy: { libelle: "asc" } }),
      prisma.typeModulePaiement.findMany({ orderBy: { libelle: "asc" } }),
      prisma.user.findMany({
        where: { isActive: true, role: { in: ["COMMERCIAL", "ADMIN"] } },
        select: { id: true, nom: true, prenom: true },
        orderBy: { nom: "asc" },
      }),
    ]);

    const listes = Object.fromEntries(Object.values(RefCategorie).map((c) => [c, [] as typeof valeurs]));
    for (const v of valeurs) listes[v.categorie].push(v);

    res.json({ listes, gammes, typesModule, commerciaux });
  })
);

// Villes principales : une seule source, l'application Antennes (synchronisation) ; jamais saisies ici
const sourceExterne = () => new HttpError(409, "SOURCE_EXTERNE", "Les villes principales viennent de l'application Antennes : elles se modifient là-bas");
async function refuserSourceExterne(ids: number[]) {
  if (await prisma.refValeur.count({ where: { id: { in: ids }, categorie: "ANTENNE" } })) throw sourceExterne();
}

const codeSchema = z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{2,64}$/, "Code : lettres, chiffres, _");

// POST /api/referentiel/valeurs — ajouter une valeur à une liste administrable
referentielRouter.post(
  "/valeurs",
  requirePerm("referentiel.edit"),
  asynchrone(async (req, res) => {
    const data = z
      .object({
        categorie: z.enum(RefCategorie),
        code: codeSchema,
        libelle: z.string().trim().min(1),
        parentId: z.number().int().optional(),
        ordre: z.number().int().optional(),
      })
      .parse(req.body);
    if (data.categorie === "ANTENNE") throw sourceExterne();
    const valeur = await prisma.refValeur.create({ data });
    publier("ref_valeurs", "inserted", valeur.id, acteurDe(req));
    res.status(201).json(valeur);
  })
);

// POST /api/referentiel/valeurs/ordre { ids } — nouvel ordre d'affichage d'une liste (ou des sous-types d'un type)
referentielRouter.post(
  "/valeurs/ordre",
  requirePerm("referentiel.edit"),
  asynchrone(async (req, res) => {
    const { ids } = z.object({ ids: z.array(z.number().int()).min(1).max(500) }).parse(req.body);
    await refuserSourceExterne(ids);
    await prisma.$transaction(ids.map((id, ordre) => prisma.refValeur.update({ where: { id }, data: { ordre } })));
    publier("ref_valeurs", "updated", ids, acteurDe(req));
    res.status(204).end();
  })
);

// PATCH /api/referentiel/valeurs/:id — renommer, réordonner, désactiver (jamais supprimer : historique)
referentielRouter.patch(
  "/valeurs/:id",
  requirePerm("referentiel.edit"),
  asynchrone(async (req, res) => {
    const data = z
      .object({
        libelle: z.string().trim().min(1).optional(),
        ordre: z.number().int().optional(),
        actif: z.boolean().optional(),
        parentId: z.number().int().nullable().optional(),
      })
      .parse(req.body);
    await refuserSourceExterne([Number(req.params.id)]);
    const valeur = await prisma.refValeur.update({ where: { id: Number(req.params.id) }, data });
    publier("ref_valeurs", "updated", valeur.id, acteurDe(req));
    res.json(valeur);
  })
);

// POST /api/referentiel/gammes et /types-module — nouvelles gammes / modules sans développement
referentielRouter.post(
  "/gammes",
  requirePerm("referentiel.edit"),
  asynchrone(async (req, res) => {
    const data = z.object({ code: codeSchema, libelle: z.string().trim().min(1) }).parse(req.body);
    const gamme = await prisma.gamme.create({ data });
    publier("gammes", "inserted", gamme.id, acteurDe(req));
    res.status(201).json(gamme);
  })
);

referentielRouter.post(
  "/types-module",
  requirePerm("referentiel.edit"),
  asynchrone(async (req, res) => {
    const data = z
      .object({
        code: codeSchema,
        libelle: z.string().trim().min(1),
        fournisseur: z.string().trim().optional(),
        rapprochable: z.boolean().optional(),
      })
      .parse(req.body);
    res.status(201).json(await prisma.typeModulePaiement.create({ data }));
  })
);

const patchSimple = z.object({ libelle: z.string().trim().min(1).optional(), actif: z.boolean().optional() });

// PATCH /api/referentiel/gammes/:id et /types-module/:id — renommer, désactiver
referentielRouter.patch(
  "/gammes/:id",
  requirePerm("referentiel.edit"),
  asynchrone(async (req, res) => {
    const gamme = await prisma.gamme.update({ where: { id: Number(req.params.id) }, data: patchSimple.parse(req.body) });
    publier("gammes", "updated", gamme.id, acteurDe(req));
    res.json(gamme);
  })
);

referentielRouter.patch(
  "/types-module/:id",
  requirePerm("referentiel.edit"),
  asynchrone(async (req, res) => {
    res.json(await prisma.typeModulePaiement.update({ where: { id: Number(req.params.id) }, data: patchSimple.parse(req.body) }));
  })
);

// GET /api/referentiel/antennes — la synchronisation avec l'application Antennes est-elle configurée ?
referentielRouter.get(
  "/antennes",
  requirePerm("referentiel.edit"),
  asynchrone(async (_req, res) => {
    res.json({ configure: antennesConfigure() });
  })
);

// POST /api/referentiel/antennes/synchroniser — aligne les villes principales sur l'application Antennes
referentielRouter.post(
  "/antennes/synchroniser",
  requirePerm("referentiel.edit"),
  asynchrone(async (_req, res) => {
    if (!antennesConfigure()) throw new HttpError(400, "NON_CONFIGURE", "ANTENNES_API_URL et ANTENNES_API_TOKEN ne sont pas configurés sur l'API");
    res.json(await synchroniserVillesPrincipales());
  })
);
