import { Router } from "express";
import { z } from "zod";
import { asynchrone } from "../lib/http.js";
import type { UtilisateurRequest } from "../middleware/utilisateur.js";
import { ymd } from "../stats/filtres.js";
import { analysePaiements } from "../stats/analysePaiements.js";
import { filtresAutorises } from "./stats.js";

// Analyse des paiements (page Paiements, onglet Analyse). Monté avec la permission de la page Paiements.
export const analysePaiementsRouter = Router();

const borne = z.coerce.number().int().positive().optional();
/** Code d'un type de module de paiement du référentiel (HEXAPAY, INGENICO_SELF_2000…) */
const typeModule = z.string().regex(/^[A-Z0-9_]{2,40}$/).optional();

// GET /api/stats/paiements-analyse?du=&au=&borneId=&typeModule=&<filtres>
analysePaiementsRouter.get(
  "/",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    // Filtres restreints au périmètre de l'utilisateur (ses lieux pour un commercial)
    const f = filtresAutorises(req);
    const restriction = { borneId: borne.parse(req.query.borneId), typeModule: typeModule.parse(req.query.typeModule || undefined) };
    res.json({ periode: { du: ymd(f.du), au: ymd(f.au) }, ...(await analysePaiements(f, restriction)) });
  })
);
