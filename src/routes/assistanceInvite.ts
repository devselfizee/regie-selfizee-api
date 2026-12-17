import { createHash, timingSafeEqual } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { asynchrone, HttpError } from "../lib/http.js";
import { lire, ouvrir, rechercher, repondre, RefusAssistance } from "../assistance/conversations.js";
import { lireJeton } from "../assistance/jeton.js";
import { BOUTONS } from "../assistance/reponses.js";

// API de la page d'assistance (projet page-assistance), montée sous /assistance/v1. Appelée par le serveur de la page,
// jamais par le navigateur de l'invité, avec le secret partagé (en-tête X-Assistance-Token = ASSISTANCE_API_SECRET).
// La limite d'essais par adresse IP est tenue par la page, qui connaît l'IP de l'invité.

export const assistanceInviteRouter = Router();

function memeSecret(recu: string, attendu: string): boolean {
  const a = createHash("sha256").update(recu).digest();
  const b = createHash("sha256").update(attendu).digest();
  return timingSafeEqual(a, b);
}

/** 503 tant que le secret n'est pas configuré, 401 s'il est faux. */
function serveurAssistance(req: Request, res: Response, next: NextFunction) {
  const attendu = process.env.ASSISTANCE_API_SECRET;
  if (!attendu) return res.status(503).json({ error: "ASSISTANCE_DESACTIVEE" });
  const recu = req.headers["x-assistance-token"];
  if (typeof recu !== "string" || !recu || !memeSecret(recu, attendu)) return res.status(401).json({ error: "TOKEN_INVALIDE" });
  res.setHeader("Cache-Control", "no-store");
  next();
}
assistanceInviteRouter.use(serveurAssistance);

const rechercheSchema = z.object({
  borne: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{2,63}$/),
  // Instant avec fuseau (c'est le serveur de la page qui l'écrit) ; absent : maintenant
  vers: z.iso.datetime({ offset: true }).transform((s) => new Date(s)).optional(),
  carte: z.string().regex(/^\d{4}$/).optional(),
});

// POST /assistance/v1/recherche { borne, vers?, carte? } — séances de la borne autour de cette heure, avec leur jeton
assistanceInviteRouter.post(
  "/recherche",
  asynchrone(async (req, res) => {
    const d = rechercheSchema.parse(req.body);
    const r = await rechercher(d.borne, d.vers ?? new Date(), d.carte);
    if (!r) throw new HttpError(404, "BORNE_INCONNUE");
    res.json(r);
  })
);

// POST /assistance/v1/conversations { jeton, langue } — ouvre la conversation de l'invité sur sa séance
assistanceInviteRouter.post(
  "/conversations",
  asynchrone(async (req, res) => {
    const d = z.object({ jeton: z.string().max(200), langue: z.enum(["fr", "en", "es"]).default("fr") }).parse(req.body);
    const seance = lireJeton(d.jeton);
    const v = seance ? await ouvrir(seance, d.langue) : null;
    if (!v) throw new HttpError(404, "INTROUVABLE");
    res.status(201).json(v);
  })
);

const idConversation = (req: Request) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) throw new HttpError(404, "INTROUVABLE");
  return id.data;
};

// GET /assistance/v1/conversations/:id — la conversation, avec le statut de la séance relu à l'instant
assistanceInviteRouter.get(
  "/conversations/:id",
  asynchrone(async (req, res) => {
    const v = await lire(idConversation(req));
    if (!v) throw new HttpError(404, "INTROUVABLE");
    res.json(v);
  })
);

const messageSchema = z.object({
  bouton: z.enum(BOUTONS),
  // « Parler à quelqu'un » : de quoi être recontacté (e-mail ou téléphone) et un mot, tous deux facultatifs
  contact: z
    .string()
    .trim()
    .max(200)
    .refine((v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) || /^(\+|00)?\d[\d\s.\-()]{6,22}$/.test(v), "E-mail ou numéro de téléphone attendu")
    .optional(),
  texte: z.string().trim().min(1).max(500).optional(),
});

// POST /assistance/v1/conversations/:id/messages { bouton, contact?, texte? } — un bouton de l'invité et sa réponse
assistanceInviteRouter.post(
  "/conversations/:id/messages",
  asynchrone(async (req, res) => {
    const id = idConversation(req);
    const v = await repondre(id, messageSchema.parse(req.body)).catch((e) => {
      if (e instanceof RefusAssistance) throw new HttpError(429, e.code);
      throw e;
    });
    if (!v) throw new HttpError(404, "INTROUVABLE");
    res.status(201).json(v);
  })
);
