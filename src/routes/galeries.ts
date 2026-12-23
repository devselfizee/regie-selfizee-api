import { Readable } from "node:stream";
import type { ReadableStream as FluxWeb } from "node:stream/web";
import { Router, type Response } from "express";
import sharp from "sharp";
import { z } from "zod";
import { Prisma, type GalerieClient } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { asynchrone, HttpError } from "../lib/http.js";
import { Limiteur } from "../lib/limiteur.js";
import { envoyerEmail } from "../lib/envoi.js";
import { cheminAbsolu, extensionDuChemin, mimeDe } from "../lib/stockage.js";
import { verifierAccesLieu, type UtilisateurRequest } from "../middleware/utilisateur.js";
import { requirePerm } from "../middleware/permissions.js";
import { COTE_WEB } from "../souvenir/seance.js";
import { adressePage, baseFichiers } from "../souvenir/base.js";
import { expediteur } from "../souvenir/envois.js";
import { mailGalerie, messageGalerie, sujetGalerie, type Pied } from "../souvenir/mails.js";
import { entetes, serveurSouvenir, verifierSignature } from "./souvenir.js";
import {
  avecCleEtCode, cibleDe, cleValide, codeAffiche, evenementDe, finAnnoncee, finSaisie, galerieOuverte, lienGalerie, lireJetonPhoto, lireSourceBooth,
  normaliserCodeGalerie, pageGalerie, photoGalerie, typeDe, verifierJetonPhoto, visiblesDe, type EvenementGalerie, type Sorte,
} from "../galeries/galerie.js";

// Galerie client d'un événement (galerie.selfizee.fr, demande du 22/12/2026 ; contrat : docs/galerie-client.md).
// - galeriesRouter (/api/galeries) : la Régie crée la galerie d'un événement, règle sa fin, la désactive, change le lien
//   et le code, la partage par e-mail. Admin et commercial pour l'instant : droit medias.galerie_partager, sur les lieux
//   de leur périmètre. Pas les comptes clients (le droit n'est pas dans DROITS_COMPTES_REGIE).
// - galeriesPubliquesRouter (/souvenir/v1) : la galerie vue par le visiteur, appelée par le serveur de la page souvenir
//   (qui sert galerie.selfizee.fr) avec le secret partagé ; fichiers lus par le navigateur sur URL signée.

export const galeriesRouter = Router();
export const galeriesPubliquesRouter = Router();

const partager = requirePerm("medias.galerie_partager");

// ─── Régie ───

const cibleSchema = z.object({ sorte: z.enum(["evenement", "booth"]), id: z.coerce.number().int().positive() });

/** L'événement de la route, dans le périmètre de l'utilisateur ; 404 sinon. */
async function evenementDeLaRoute(req: UtilisateurRequest): Promise<EvenementGalerie> {
  const c = cibleSchema.safeParse(req.params);
  const ev = c.success ? await evenementDe(cibleDe(c.data.sorte as Sorte, c.data.id)) : null;
  if (!ev) throw new HttpError(404, "INTROUVABLE");
  await verifierAccesLieu(req.utilisateur, ev.lieuId);
  return ev;
}

const galerieDe = (ev: EvenementGalerie) =>
  prisma.galerieClient.findUnique({ where: ev.sorte === "evenement" ? { configEvenementId: ev.id } : { evenementBoothId: ev.id } });

async function galerieExistante(ev: EvenementGalerie) {
  const g = await galerieDe(ev);
  if (!g) throw new HttpError(404, "GALERIE_ABSENTE", "Cet événement n'a pas encore de galerie client.");
  return g;
}

const jour = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;

/** La galerie telle que la Régie l'affiche : lien, code, réglages, fréquentation, derniers envois. */
async function vue(g: GalerieClient, ev: EvenementGalerie) {
  const envois = await prisma.galerieEnvoi.findMany({
    where: { galerieId: g.id },
    orderBy: { envoyeLe: "desc" },
    take: 20,
    select: { id: true, destinataires: true, envoyeLe: true, erreur: true, envoyePar: { select: { prenom: true, nom: true } } },
  });
  return {
    lien: lienGalerie(g.cle),
    code: codeAffiche(g.code),
    active: g.active,
    /** Ouverte aux visiteurs : active et date de fin pas passée */
    ouverte: galerieOuverte(g),
    finLe: jour(g.finLe),
    visites: g.visites,
    telechargements: g.telechargements,
    derniereVisite: g.derniereVisite,
    creeLe: g.createdAt,
    sujet: sujetGalerie(ev.titre),
    messageParDefaut: messageGalerie(ev.titre),
    envois: envois.map((e) => ({
      id: e.id,
      destinataires: e.destinataires,
      envoyeLe: e.envoyeLe,
      erreur: e.erreur,
      par: e.envoyePar ? [e.envoyePar.prenom, e.envoyePar.nom].filter(Boolean).join(" ") || null : null,
    })),
  };
}

const auditer = (req: UtilisateurRequest, g: GalerieClient, action: string, apres?: Prisma.InputJsonValue) =>
  prisma.auditLog.create({ data: { userId: req.utilisateur?.id ?? null, entite: "galerie_client", entiteId: String(g.id), action, ...(apres ? { apres } : {}) } });

// GET /api/galeries/:sorte/:id — { galerie } (null tant qu'elle n'est pas créée)
galeriesRouter.get(
  "/:sorte/:id",
  partager,
  asynchrone(async (req: UtilisateurRequest, res) => {
    const ev = await evenementDeLaRoute(req);
    const g = await galerieDe(ev);
    res.json({ galerie: g ? await vue(g, ev) : null });
  })
);

// POST /api/galeries/:sorte/:id — crée la galerie (201) ; déjà créée : la rend telle quelle (200)
galeriesRouter.post(
  "/:sorte/:id",
  partager,
  asynchrone(async (req: UtilisateurRequest, res) => {
    const ev = await evenementDeLaRoute(req);
    const existante = await galerieDe(ev);
    if (existante) return res.json({ galerie: await vue(existante, ev) });
    let g: GalerieClient;
    try {
      g = await avecCleEtCode((cle, code) => prisma.galerieClient.create({ data: { ...cibleDe(ev.sorte, ev.id), cle, code, creeParId: req.utilisateur?.id ?? null } }));
    } catch (e) {
      // Deux clics en même temps : l'autre requête l'a créée
      const deja = e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002" ? await galerieDe(ev) : null;
      if (!deja) throw e;
      return res.json({ galerie: await vue(deja, ev) });
    }
    await auditer(req, g, "CREATION", { sorte: ev.sorte, evenementId: ev.id });
    res.status(201).json({ galerie: await vue(g, ev) });
  })
);

const reglagesSchema = z.object({ finLe: z.iso.date().nullable().optional(), active: z.boolean().optional() });

// PATCH /api/galeries/:sorte/:id { finLe?, active? } — date de fin (null : sans fin), activer ou désactiver le lien
galeriesRouter.patch(
  "/:sorte/:id",
  partager,
  asynchrone(async (req: UtilisateurRequest, res) => {
    const ev = await evenementDeLaRoute(req);
    const g = await galerieExistante(ev);
    const r = reglagesSchema.parse(req.body);
    const data = { ...(r.finLe !== undefined ? { finLe: finSaisie(r.finLe) } : {}), ...(r.active !== undefined ? { active: r.active } : {}) };
    const maj = await prisma.galerieClient.update({ where: { id: g.id }, data });
    await auditer(req, maj, "MODIFICATION", { finLe: jour(maj.finLe), active: maj.active });
    res.json({ galerie: await vue(maj, ev) });
  })
);

// POST /api/galeries/:sorte/:id/renouveler — nouveau lien et nouveau code ; les anciens ne marchent plus
galeriesRouter.post(
  "/:sorte/:id/renouveler",
  partager,
  asynchrone(async (req: UtilisateurRequest, res) => {
    const ev = await evenementDeLaRoute(req);
    const g = await galerieExistante(ev);
    const maj = await avecCleEtCode((cle, code) => prisma.galerieClient.update({ where: { id: g.id }, data: { cle, code } }));
    await auditer(req, maj, "RENOUVELLEMENT");
    res.json({ galerie: await vue(maj, ev) });
  })
);

const envoiSchema = z.object({
  destinataires: z
    .array(z.email().max(200).transform((v) => v.trim().toLowerCase()))
    .min(1)
    .max(20)
    .transform((l) => [...new Set(l)]),
  message: z
    .string()
    .max(2000)
    .transform((v) => v.replace(/\r\n?/g, "\n").trim())
    .refine((v) => v.length > 0, "Le message est vide."),
  copie: z.boolean().default(false),
});

// POST /api/galeries/:sorte/:id/envois { destinataires, message, copie } — un mail par adresse (aucune ne voit les
// autres), envoyé par Selfizee comme les mails souvenir ; copie à l'utilisateur s'il la demande. 201, ou 502 si rien
// n'est parti.
galeriesRouter.post(
  "/:sorte/:id/envois",
  partager,
  asynchrone(async (req: UtilisateurRequest, res) => {
    const ev = await evenementDeLaRoute(req);
    const g = await galerieExistante(ev);
    const d = envoiSchema.parse(req.body);
    if (!galerieOuverte(g)) throw new HttpError(409, "GALERIE_FERMEE", "La galerie est désactivée ou sa date de fin est passée : rouvrez-la avant de la partager.");
    const page = adressePage();
    const pied: Pied = {
      logo: `${page}/selfizee.png`,
      viePrivee: `${page}/vie-privee`,
      raison: `Vous recevez ce mail parce que Selfizee a partagé avec vous la galerie de « ${ev.titre} ».`,
      conservation: "",
    };
    const mail = mailGalerie({ titre: ev.titre, message: d.message, lien: lienGalerie(g.cle), code: codeAffiche(g.code), finLe: jour(g.finLe) ?? undefined, pied });
    const moi = req.utilisateur?.email?.trim().toLowerCase();
    const adresses = [...d.destinataires, ...(d.copie && moi && !d.destinataires.includes(moi) ? [moi] : [])];
    const echecs: string[] = [];
    for (const a of adresses) {
      const raison = await envoyerEmail(a, mail.sujet, mail.html, [], { expediteur: expediteur(), texte: mail.texte }).catch((e: unknown) => (e instanceof Error ? e.message : "échec"));
      if (raison) echecs.push(`${a} : ${raison}`);
    }
    const erreur = echecs.length ? echecs.join(" ; ").slice(0, 1000) : null;
    const envoi = await prisma.galerieEnvoi.create({ data: { galerieId: g.id, destinataires: d.destinataires, envoyeParId: req.utilisateur?.id ?? null, erreur } });
    await auditer(req, g, "PARTAGE", { envoiId: envoi.id, destinataires: d.destinataires.length, echecs: echecs.length });
    if (echecs.length === adresses.length) throw new HttpError(502, "ENVOI_IMPOSSIBLE", "Le mail n'est pas parti. Réessayez dans quelques minutes.");
    res.status(201).json({ galerie: await vue(g, ev), echecs: echecs.length });
  })
);

// ─── Galerie publique (serveur de la page souvenir, secret partagé) ───

// Garde-fou global contre l'essai de codes au hasard, en plus de la limite par IP tenue par la page souvenir :
// 31⁸ codes possibles, 2 000 essais toutes les 10 minutes au plus.
const essaisCodes = new Limiteur(2000, 10 * 60_000);

/** La galerie de la clé : 404 si elle n'existe pas, 410 si elle est fermée (désactivée ou date passée). */
async function galerieOuverteDe(cle: string) {
  const g = cleValide(cle) ? await prisma.galerieClient.findUnique({ where: { cle } }) : null;
  if (!g) throw new HttpError(404, "INTROUVABLE");
  if (!galerieOuverte(g)) throw new HttpError(410, "GALERIE_INDISPONIBLE");
  const ev = await evenementDe(g);
  if (!ev) throw new HttpError(404, "INTROUVABLE");
  return { g, ev };
}

// POST /souvenir/v1/galeries/acces { code } — code d'accès tapé sur l'accueil → { cle } ; 404 inconnu, 410 fermée
galeriesPubliquesRouter.post(
  "/galeries/acces",
  serveurSouvenir,
  asynchrone(async (req, res) => {
    const { code } = z.object({ code: z.string().max(20) }).parse(req.body);
    if (!essaisCodes.essayer("tous")) throw new HttpError(429, "TROP_D_ESSAIS");
    const c = normaliserCodeGalerie(code);
    const g = c ? await prisma.galerieClient.findUnique({ where: { code: c }, select: { cle: true, active: true, finLe: true } }) : null;
    if (!g) throw new HttpError(404, "CODE_INCONNU");
    if (!galerieOuverte(g)) throw new HttpError(410, "GALERIE_INDISPONIBLE");
    res.setHeader("Cache-Control", "no-store");
    res.json({ cle: g.cle });
  })
);

// GET /souvenir/v1/galeries/photo/:jeton — une photo partagée seule (page /photo/<jeton>) : l'événement et cette photo,
// en URLs signées ; rien d'autre de la galerie, ni sa clé. 404 jeton faux ou photo plus là, 410 galerie fermée.
galeriesPubliquesRouter.get(
  "/galeries/photo/:jeton",
  serveurSouvenir,
  asynchrone(async (req, res) => {
    const j = lireJetonPhoto(String(req.params.jeton));
    const g = j ? await prisma.galerieClient.findUnique({ where: { id: j.galerieId } }) : null;
    if (!j || !g || !verifierJetonPhoto(g, j)) throw new HttpError(404, "INTROUVABLE");
    if (!galerieOuverte(g)) throw new HttpError(410, "GALERIE_INDISPONIBLE");
    const ev = await evenementDe(g);
    const media = ev && (await photoGalerie(g, ev, j.id, baseFichiers(req)));
    if (!ev || !media) throw new HttpError(404, "INTROUVABLE");
    res.setHeader("Cache-Control", "no-store");
    res.json({ galerie: { titre: ev.titre, lieu: ev.lieu, ville: ev.ville }, media });
  })
);

const pageSchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  type: z.enum(["photo", "video", "gif"]).optional(),
  ordre: z.enum(["recent", "ancien"]).default("recent"),
  // Seulement les médias achetés (demande du 23/12)
  achetees: z
    .enum(["1", "0"])
    .optional()
    .transform((v) => v === "1"),
});

// GET /souvenir/v1/galeries/:cle?page=&type=&ordre=&achetees=1 — l'événement et une page de médias, en URLs signées (6 h)
galeriesPubliquesRouter.get(
  "/galeries/:cle",
  serveurSouvenir,
  asynchrone(async (req, res) => {
    const { g, ev } = await galerieOuverteDe(String(req.params.cle));
    const f = pageSchema.parse(req.query);
    const page = await pageGalerie(g, ev, f, baseFichiers(req));
    res.setHeader("Cache-Control", "no-store");
    res.json({
      // code : celui de l'événement (Régie R + 3 caractères, ou booth), montré dans la galerie seulement ; jamais avec
      // une photo partagée seule (le code booth ouvre la galerie Booth)
      galerie: { titre: ev.titre, lieu: ev.lieu, ville: ev.ville, code: ev.code, booth: ev.sorte === "booth", finLe: finAnnoncee(g) },
      ...page,
    });
  })
);

// POST /souvenir/v1/galeries/:cle/visite — une visite (la page l'envoie une fois par visiteur et par jour)
galeriesPubliquesRouter.post(
  "/galeries/:cle/visite",
  serveurSouvenir,
  asynchrone(async (req, res) => {
    const { g } = await galerieOuverteDe(String(req.params.cle));
    await prisma.galerieClient.update({ where: { id: g.id }, data: { visites: { increment: 1 }, derniereVisite: new Date() } });
    res.status(204).end();
  })
);

const uuidSchema = z.uuid();
const idGalerieSchema = z.coerce.number().int().positive().max(2_147_483_647);

/** Envoie un fichier du stockage (requêtes Range comprises : lecture des vidéos sur iPhone). */
function envoyerFichier(res: Response, chemin: string) {
  res.sendFile(cheminAbsolu(chemin), { cacheControl: false, etag: false, lastModified: false }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: "INTROUVABLE" });
  });
}

// GET /souvenir/v1/galeries/f/:id/:uuid/:format?exp=&sig= — un fichier d'un événement de la Régie, lu par le navigateur :
// v = vignette, e = grand format (photo à 1600 px, GIF et vidéo tels quels), t = fichier d'origine en pièce jointe.
// Refusé (404) si l'URL est mal signée ou expirée, la galerie fermée, ou le média d'un autre événement.
// Lisible par le script de la page (CORS ; Partager n'envoie plus que le lien depuis le 22/12). Sans risque de plus :
// l'URL signée suffit déjà à lire le fichier. Galerie désignée par son numéro, jamais sa clé (galeries/galerie.ts).
galeriesPubliquesRouter.get(
  "/galeries/f/:id/:uuid/:format",
  asynchrone(async (req, res) => {
    verifierSignature(req);
    res.setHeader("Access-Control-Allow-Origin", "*");
    const format = String(req.params.format);
    const uuid = uuidSchema.safeParse(req.params.uuid);
    const id = idGalerieSchema.safeParse(req.params.id);
    const g = uuid.success && id.success && ["v", "e", "t"].includes(format) ? await prisma.galerieClient.findUnique({ where: { id: id.data } }) : null;
    if (!g || !galerieOuverte(g) || g.configEvenementId === null) throw new HttpError(404, "INTROUVABLE");
    const m = await prisma.media.findFirst({
      where: { uuid: uuid.data, ...visiblesDe(g.configEvenementId) },
      select: { filename: true, codeEvent: true, typeMedia: true, mediaChemin: true, vignetteChemin: true },
    });
    if (!m?.mediaChemin) throw new HttpError(404, "INTROUVABLE");

    if (format === "v") {
      if (!m.vignetteChemin) throw new HttpError(404, "INTROUVABLE");
      entetes(res, "image/jpeg", req.query.exp);
      return envoyerFichier(res, m.vignetteChemin);
    }
    if (format === "t") {
      // Le début du fichier compte un téléchargement ; les morceaux suivants (Range) non
      const range = req.headers.range;
      if (!range || /^bytes=0-/.test(range)) await prisma.galerieClient.update({ where: { id: g.id }, data: { telechargements: { increment: 1 } } });
      entetes(res, mimeDe(m.mediaChemin), req.query.exp);
      res.setHeader("Content-Disposition", `attachment; filename="selfizee-${m.codeEvent}-${m.filename}.${extensionDuChemin(m.mediaChemin)}"`);
      return envoyerFichier(res, m.mediaChemin);
    }
    if (typeDe(m) !== "photo") {
      entetes(res, mimeDe(m.mediaChemin), req.query.exp);
      return envoyerFichier(res, m.mediaChemin);
    }
    let image: Buffer;
    try {
      image = await sharp(cheminAbsolu(m.mediaChemin)).rotate().resize(COTE_WEB, COTE_WEB, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85, mozjpeg: true }).toBuffer();
    } catch {
      throw new HttpError(404, "INTROUVABLE");
    }
    entetes(res, "image/jpeg", req.query.exp);
    res.end(image);
  })
);

// ─── Fichiers d'un événement booth, relayés depuis Booth ───

/** En-têtes du fichier reçus de Booth en 15 s au plus */
const DELAI_ENTETES_BOOTH_MS = 15_000;
/** Photo lue en entier (pour la réduire) en 30 s au plus */
const DELAI_PHOTO_BOOTH_MS = 30_000;
const TAILLE_MAX_PHOTO_BOOTH = 50 * 1024 * 1024;
const EXTENSIONS_CONNUES = new Set(["jpg", "jpeg", "png", "webp", "gif", "mp4", "mov"]);
const EXTENSION_DU_TYPE: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "video/mp4": "mp4", "video/quicktime": "mov" };
const BOOTH_INDISPONIBLE = () => new HttpError(502, "BOOTH_INDISPONIBLE", "Booth ne répond pas : ce fichier ne peut pas être lu pour l'instant.");

/**
 * Le fichier chez Booth : adresse publique, sans aucun secret. Abandonné si le visiteur s'en va ; 404 si Booth ne l'a
 * plus, 502 s'il ne répond pas. `range` : transmis tel quel (reprise d'un téléchargement, lecture d'une vidéo).
 */
async function depuisBooth(url: string, res: Response, o: { range?: string; delaiTotalMs?: number }) {
  const visiteur = new AbortController();
  res.on("close", () => visiteur.abort());
  const entetesRecues = new AbortController();
  const minuteur = setTimeout(() => entetesRecues.abort(), DELAI_ENTETES_BOOTH_MS);
  const signaux = [visiteur.signal, entetesRecues.signal, ...(o.delaiTotalMs ? [AbortSignal.timeout(o.delaiTotalMs)] : [])];
  let r: Awaited<ReturnType<typeof fetch>>;
  try {
    r = await fetch(url, { headers: o.range ? { Range: o.range } : {}, signal: AbortSignal.any(signaux) });
  } catch {
    throw BOOTH_INDISPONIBLE();
  } finally {
    clearTimeout(minuteur);
  }
  if (r.status === 404 || r.status === 410) throw new HttpError(404, "INTROUVABLE");
  if (r.status !== 200 && r.status !== 206) throw BOOTH_INDISPONIBLE();
  return r;
}

// GET /souvenir/v1/galeries/b/:id/:source/:format?exp=&sig= — un fichier d'un événement booth, relayé depuis Booth.
// Son adresse chez Booth est dans le chemin signé (galeries/galerie.ts, cheminBooth) : la route ne relaie que ce que la
// galerie a listé, jamais une adresse choisie par le visiteur. e = photo réduite à 1600 px ; t = fichier d'origine en
// pièce jointe, compté comme téléchargement. Lisible par le script de la page (CORS), comme les fichiers de la Régie.
// Les vignettes et la lecture des vidéos restent chez Booth.
galeriesPubliquesRouter.get(
  "/galeries/b/:id/:source/:format",
  asynchrone(async (req, res) => {
    verifierSignature(req);
    res.setHeader("Access-Control-Allow-Origin", "*");
    const format = String(req.params.format);
    const source = lireSourceBooth(String(req.params.source));
    const id = idGalerieSchema.safeParse(req.params.id);
    const permis = source && id.success && (format === "t" || (format === "e" && !source.v));
    const g = permis ? await prisma.galerieClient.findUnique({ where: { id: id.data } }) : null;
    if (!source || !g || !galerieOuverte(g) || g.evenementBoothId === null) throw new HttpError(404, "INTROUVABLE");

    if (format === "e") {
      const r = await depuisBooth(source.u, res, { delaiTotalMs: DELAI_PHOTO_BOOTH_MS });
      if (Number(r.headers.get("content-length") ?? 0) > TAILLE_MAX_PHOTO_BOOTH) throw BOOTH_INDISPONIBLE();
      let image: Buffer;
      try {
        const brut = Buffer.from(await r.arrayBuffer());
        image = await sharp(brut).rotate().resize(COTE_WEB, COTE_WEB, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85, mozjpeg: true }).toBuffer();
      } catch {
        throw BOOTH_INDISPONIBLE();
      }
      entetes(res, "image/jpeg", req.query.exp);
      return res.end(image);
    }

    const ev = await evenementDe(g);
    const range = typeof req.headers.range === "string" ? req.headers.range : undefined;
    const r = await depuisBooth(source.u, res, { range });
    // Le début du fichier compte un téléchargement ; les morceaux suivants (Range) non
    if (!range || /^bytes=0-/.test(range)) await prisma.galerieClient.update({ where: { id: g.id }, data: { telechargements: { increment: 1 } } });
    const type = r.headers.get("content-type")?.split(";")[0].trim().toLowerCase() || (source.v ? "video/mp4" : "image/jpeg");
    const extUrl = extensionDuChemin(new URL(source.u).pathname);
    const ext = EXTENSIONS_CONNUES.has(extUrl) ? extUrl : (EXTENSION_DU_TYPE[type] ?? (source.v ? "mp4" : "jpg"));
    const code = (ev?.code ?? "booth").replace(/[^A-Za-z0-9-]/g, "");
    entetes(res, type, req.query.exp);
    res.status(r.status);
    for (const h of ["content-length", "content-range", "accept-ranges"]) {
      const v = r.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    res.setHeader("Content-Disposition", `attachment; filename="selfizee-${code}-${source.d ?? "photo"}.${ext}"`);
    if (!r.body) return res.end();
    Readable.fromWeb(r.body as FluxWeb<Uint8Array>)
      .on("error", () => res.destroy())
      .pipe(res);
  })
);
