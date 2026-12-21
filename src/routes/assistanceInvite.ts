import { createHash, timingSafeEqual } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { asynchrone, HttpError } from "../lib/http.js";
import { borneInvite, demander, dernieres, lire, ouvrir, rechercher, repondre, RefusAssistance } from "../assistance/conversations.js";
import { lireJeton } from "../assistance/jeton.js";
import { texteLibreActif } from "../assistance/modele.js";
import { BOUTONS } from "../assistance/reponses.js";
import { analyserIdentifiantSeance } from "../assistance/verdict.js";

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
  // Sans heure : les dernières séances de la borne, la plus récente d'abord
  dernieres: z.literal(true).optional(),
});

// POST /assistance/v1/recherche { borne, vers?, carte? } — séances de la borne autour de cette heure, avec leur jeton ;
// { borne, dernieres: true } — ses dernières séances
assistanceInviteRouter.post(
  "/recherche",
  asynchrone(async (req, res) => {
    const d = rechercheSchema.parse(req.body);
    const r = d.dernieres ? await dernieres(d.borne) : await rechercher(d.borne, d.vers ?? new Date(), d.carte);
    if (!r) throw new HttpError(404, "BORNE_INCONNUE");
    res.json(r);
  })
);

const borneSchema = z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{2,63}$/);

// GET /assistance/v1/bornes/:borne — le lieu de la borne, pour l'écran de l'autocollant
assistanceInviteRouter.get(
  "/bornes/:borne",
  asynchrone(async (req, res) => {
    const id = borneSchema.safeParse(req.params.borne);
    const b = id.success ? await borneInvite(id.data) : null;
    if (!b) throw new HttpError(404, "BORNE_INCONNUE");
    res.json(b);
  })
);

/** Le QR code de la borne ne date pas de plus d'une semaine */
const SEANCE_JOURS = 8;

/**
 * Identifiant de séance du QR code affiché par la borne (<borne>-<AAAAMMJJ>-<code>) : c'est son code aléatoire qui le
 * protège, la borne ne pouvant pas signer à la place de la Régie. Refusé s'il est illisible ou trop ancien.
 */
function seanceDuQr(brut: string, maintenant = Date.now()): string | null {
  const s = analyserIdentifiantSeance(brut);
  if (!s) return null;
  const jour = Date.UTC(Number(s.jour.slice(0, 4)), Number(s.jour.slice(4, 6)) - 1, Number(s.jour.slice(6, 8)));
  const ecart = (maintenant - jour) / 86_400_000;
  return ecart > SEANCE_JOURS || ecart < -1 ? null : `${s.borne}-${s.jour}-${s.code}`;
}

// POST /assistance/v1/conversations { jeton | seance, langue } — ouvre la conversation de l'invité sur sa séance :
// avec le jeton de la recherche (autocollant), ou l'identifiant de séance du QR code affiché par la borne
assistanceInviteRouter.post(
  "/conversations",
  asynchrone(async (req, res) => {
    const d = z
      .object({ jeton: z.string().max(200).optional(), seance: z.string().trim().max(120).optional(), langue: z.enum(["fr", "en", "es"]).default("fr") })
      .refine((v) => !!v.jeton !== !!v.seance, "jeton ou seance attendu")
      .parse(req.body);
    const seance = d.jeton ? lireJeton(d.jeton) : seanceDuQr(d.seance!);
    const v = seance ? await ouvrir(seance, d.langue, d.jeton ? "liste" : "qr") : null;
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

// Un bouton, ou une question écrite par l'invité (texte seul) quand le texte libre est allumé
const messageSchema = z
  .object({
    bouton: z.enum(BOUTONS).optional(),
    // « Parler à quelqu'un » : le bouton seul d'abord, puis de quoi être recontacté (e-mail ou téléphone) et un mot.
    // C'est ce second envoi qui prévient l'équipe (conversations.ts).
    contact: z
      .string()
      .trim()
      .max(200)
      .refine((v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) || /^(\+|00)?\d[\d\s.\-()]{6,22}$/.test(v), "E-mail ou numéro de téléphone attendu")
      .optional(),
    texte: z.string().trim().min(1).max(500).optional(),
  })
  .refine((v) => !!v.bouton || (!!v.texte && !v.contact), "bouton ou texte attendu");

// POST /assistance/v1/conversations/:id/messages — un bouton de l'invité { bouton, contact?, texte? } ou sa question
// en texte libre { texte }, et la réponse
assistanceInviteRouter.post(
  "/conversations/:id/messages",
  asynchrone(async (req, res) => {
    const id = idConversation(req);
    const { bouton, ...reste } = messageSchema.parse(req.body);
    if (!bouton && !texteLibreActif()) throw new HttpError(400, "TEXTE_LIBRE_DESACTIVE");
    const v = await (bouton ? repondre(id, { bouton, ...reste }) : demander(id, reste.texte!)).catch((e) => {
      if (e instanceof RefusAssistance) throw new HttpError(429, e.code);
      throw e;
    });
    if (!v) throw new HttpError(404, "INTROUVABLE");
    res.status(201).json(v);
  })
);
