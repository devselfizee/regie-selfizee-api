import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { asynchrone, HttpError } from "../lib/http.js";
import type { UtilisateurRequest } from "../middleware/utilisateur.js";
import { requireAnyPerm, requirePerm } from "../middleware/permissions.js";
import { stripeActif, stripeEnTest } from "../lib/stripe.js";
import { finValidite, finValiditeRelative, estOffert, groupeDuLieu, partOffert, formatNumero, HEURE_BASCULE_NUIT, lireCsvCartes, lireReferenceCarte, lireNumero, normaliserUid, nouveauJeton, nuitExploitation } from "../cartes/cartesLieu.js";

// Cartes sans contact du lieu (Mifare, avenant du 23/11/2026, docs/avenant-cartes-lieu.md) : enregistrement des cartes,
// solde, plafonds, désactivation, historique des utilisations et des mouvements. Monté sous /api/cartes-lieu.
export const cartesLieuRouter = Router();

/**
 * Compte client (realm « regie ») : les cartes de ses lieux seulement, en lecture, et la désactivation (carte perdue).
 * Le stock, les lots, l'entrée des cartes, les crédits et le retour au stock sont réservés à Selfizee (nous encaissons
 * tout, avenant « gestion des cartes » § 9). Les salariés voient toutes les cartes : c'est un outil d'exploitation.
 */
export const lieuxClient = (u: UtilisateurRequest["utilisateur"]) => (u?.compte === "REGIE" ? u.lieuIds : null);

export function routeClientPermise(methode: string, chemin: string) {
  if (methode === "GET") return chemin === "/" || chemin === "/inconnues" || chemin === "/stats" || chemin === "/stats/semaines" || chemin === "/trouver" || /^\/\d+$/.test(chemin);
  // Désactiver (carte perdue) et activer (mode B, droit cartes_lieu.activer) une carte de ses lieux
  return methode === "POST" && /^\/\d+\/(desactiver|activer)$/.test(chemin);
}

cartesLieuRouter.use((req, _res, next) => {
  if (lieuxClient((req as UtilisateurRequest).utilisateur) && !routeClientPermise(req.method, req.path))
    return next(new HttpError(403, "RESERVE_SELFIZEE", "Réservé à Selfizee."));
  next();
});

/** 404 si la carte n'existe pas ou n'est pas à un lieu du compte client */
async function carteVisible(req: UtilisateurRequest, id: number) {
  const lieux = lieuxClient(req.utilisateur);
  if (!lieux) return;
  const c = await prisma.carteLieu.findUnique({ where: { id }, select: { lieuId: true } });
  if (!c || c.lieuId == null || !lieux.includes(c.lieuId)) throw new HttpError(404, "INTROUVABLE");
}

// Nuit d'exploitation en cours (12 h à 12 h, heure de Paris) : plafonds et validité des cartes
const aujourdhui = () => nuitExploitation(new Date());
const ymd = (d: Date) => d.toISOString().slice(0, 10);

// stock : carte chez nous, à aucun lieu (avenant « gestion des cartes » du 07/12/2026, § 2), refusée par toutes les bornes
// a_activer : confiée au lieu, refusée aux bornes tant qu'elle n'est pas activée (mode B, § 4)
type Etat = "stock" | "a_activer" | "active" | "expiree" | "desactivee";
type CarteEtat = { lieuId: number | null; desactiveLe: Date | null; expireLe: Date | null; validiteFinLe: Date | null; activationRequise: boolean; activeeLe: Date | null };
const etat = (c: CarteEtat): Etat => {
  const fin = finValidite(c);
  if (c.desactiveLe) return "desactivee";
  if (c.lieuId == null) return "stock";
  if (c.activationRequise && !c.activeeLe) return "a_activer";
  return fin && fin < aujourdhui() ? "expiree" : "active";
};
const activeeOuSansActivation: Prisma.CarteLieuWhereInput = { OR: [{ activationRequise: false }, { activeeLe: { not: null } }] };

const filtres = z.object({
  q: z.string().trim().optional(),
  lieuId: z.coerce.number().int().optional(),
  lotId: z.coerce.number().int().optional(),
  etat: z.enum(["stock", "a_activer", "active", "expiree", "desactivee"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
});

function where(f: z.infer<typeof filtres>): Prisma.CarteLieuWhereInput {
  const q = f.q?.toUpperCase().replace(/[\s:-]/g, "");
  // Recherche par numéro imprimé : « SZ-004127 », « 4127 »
  const numero = f.q ? lireNumero(f.q) : null;
  const parEtat: Record<Etat, Prisma.CarteLieuWhereInput> = {
    stock: { desactiveLe: null, lieuId: null },
    a_activer: { desactiveLe: null, lieuId: { not: null }, activationRequise: true, activeeLe: null },
    active: {
      desactiveLe: null,
      lieuId: { not: null },
      AND: [
        activeeOuSansActivation,
        { OR: [{ expireLe: null }, { expireLe: { gte: aujourdhui() } }] },
        { OR: [{ validiteFinLe: null }, { validiteFinLe: { gte: aujourdhui() } }] },
      ],
    },
    expiree: {
      desactiveLe: null,
      lieuId: { not: null },
      AND: [activeeOuSansActivation, { OR: [{ expireLe: { lt: aujourdhui() } }, { validiteFinLe: { lt: aujourdhui() } }] }],
    },
    desactivee: { desactiveLe: { not: null } },
  };
  return {
    AND: [
      f.q ? { OR: [{ uid: { contains: q } }, { libelle: { contains: f.q, mode: "insensitive" } }, ...(numero ? [{ numero }] : [])] } : {},
      f.lieuId ? { lieuId: f.lieuId } : {},
      f.lotId ? { lotId: f.lotId } : {},
      f.etat ? parEtat[f.etat] : {},
    ],
  };
}

// GET /api/cartes-lieu?q=&lieuId=&lotId=&etat=&page= — 100 par page, les dernières créées d'abord
cartesLieuRouter.get(
  "/",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const f = filtres.parse(req.query);
    const parPage = 100;
    const lieux = lieuxClient(req.utilisateur);
    const w: Prisma.CarteLieuWhereInput = lieux ? { AND: [where(f), { lieuId: { in: lieux } }] } : where(f);
    const [total, cartes] = await Promise.all([
      prisma.carteLieu.count({ where: w }),
      prisma.carteLieu.findMany({
        where: w,
        orderBy: { id: "desc" },
        skip: (f.page - 1) * parPage,
        take: parPage,
        include: {
          lieu: { select: { id: true, enseigne: true } },
          lot: { select: { id: true, nom: true } },
          utilisations: { where: { accepte: true, annuleeLe: null }, orderBy: { horodatage: "desc" }, take: 1, select: { horodatage: true } },
          _count: { select: { utilisations: { where: { accepte: true, annuleeLe: null } } } },
        },
      }),
    ]);
    res.json({
      total,
      page: f.page,
      parPage,
      lignes: cartes.map(({ utilisations, _count, ...c }) => ({
        ...ligne(c),
        // L'UID n'est jamais montré au lieu (avenant « gestion des cartes », § 1) : il suffirait à copier la carte
        ...(lieux ? { uid: null } : {}),
        nbUtilisations: _count.utilisations,
        derniereUtilisation: utilisations[0]?.horodatage ?? null,
      })),
    });
  })
);

const ligne = (c: Prisma.CarteLieuGetPayload<{ include: { lieu: { select: { id: true; enseigne: true } }; lot: { select: { id: true; nom: true } } } }>) => ({
  id: c.id,
  uid: c.uid,
  numero: formatNumero(c.numero),
  lot: c.lot,
  libelle: c.libelle,
  effet: c.effet,
  soldeCents: c.soldeCents,
  // Part du solde venue d'un crédit offert ou de test (sans commission, § 4 bis)
  soldeOffertCents: c.soldeOffertCents,
  // Mode F : tirages restants du forfait (vide : pas de forfait)
  tiragesRestants: c.tiragesRestants,
  zone: c.zone,
  plafondJourCents: c.plafondJourCents,
  plafondJourTirages: c.plafondJourTirages,
  plafondJourUtilisations: c.plafondJourUtilisations,
  expireLe: c.expireLe ? ymd(c.expireLe) : null,
  // Validité relative : durée réglée, départ (vide tant qu'elle n'a pas commencé) et dernière nuit
  validite: c.validiteDuree && c.validiteUnite ? { duree: c.validiteDuree, unite: c.validiteUnite } : null,
  validiteDebutLe: c.validiteDebutLe,
  validiteFinLe: c.validiteFinLe ? ymd(c.validiteFinLe) : null,
  // Fin effective, la plus proche des deux
  finValidite: (() => { const f = finValidite(c); return f ? ymd(f) : null; })(),
  // Mode B : valeur créditée à l'activation, et son origine
  activationRequise: c.activationRequise,
  valeurActivationCents: c.valeurActivationCents,
  origineActivation: c.origineActivation,
  activeeLe: c.activeeLe,
  desactiveLe: c.desactiveLe,
  notes: c.notes,
  lieu: c.lieu,
  creeLe: c.createdAt,
  etat: etat(c),
});

// GET /api/cartes-lieu/inconnues?lieuId= — cartes présentées à une borne sans être enregistrées (30 derniers jours) :
// la façon simple de connaître l'UID d'une nouvelle carte, la présenter une fois à la borne du lieu.
cartesLieuRouter.get(
  "/inconnues",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const { lieuId } = z.object({ lieuId: z.coerce.number().int().optional() }).parse(req.query);
    // Liste faite pour enregistrer une carte par son UID : réservée à Selfizee, l'UID n'est pas montré au lieu (§ 1)
    if (lieuxClient(req.utilisateur)) return res.json([]);
    const depuis = new Date(Date.now() - 30 * 86_400_000);
    const lignes = await prisma.utilisationCarteLieu.findMany({
      where: { carteId: null, raison: "INCONNUE", uid: { not: null }, horodatage: { gte: depuis }, ...(lieuId ? { lieuId } : {}) },
      orderBy: { horodatage: "desc" },
      take: 500,
      select: { uid: true, typeCarte: true, horodatage: true, borne: { select: { id: true, identifiant: true } }, lieu: { select: { id: true, enseigne: true } } },
    });
    // Une carte enregistrée depuis ne figure plus dans la liste
    const enregistrees = new Set(
      (await prisma.carteLieu.findMany({ where: { uid: { in: [...new Set(lignes.map((l) => l.uid!))] } }, select: { uid: true } })).map((c) => c.uid)
    );
    const parUid = new Map<string, { uid: string; typeCarte: string | null; presentations: number; derniere: Date; borne: { id: number; identifiant: string }; lieu: { id: number; enseigne: string } | null }>();
    for (const l of lignes) {
      if (enregistrees.has(l.uid!)) continue;
      const p = parUid.get(l.uid!);
      if (p) p.presentations++;
      else parUid.set(l.uid!, { uid: l.uid!, typeCarte: l.typeCarte, presentations: 1, derniere: l.horodatage, borne: l.borne, lieu: l.lieu });
    }
    res.json([...parUid.values()]);
  })
);

/**
 * Validité relative (avenant « gestion des cartes », point 9) : « 12 mois », « 1 nuit » (la soirée)… à partir du premier
 * crédit. 120 mois ou 3 650 nuits au plus.
 */
export const validiteRelative = z
  .object({ duree: z.number().int().min(1).max(3650), unite: z.enum(["NUITS", "MOIS"]) })
  .refine((v) => v.unite === "NUITS" || v.duree <= 120, { message: "120 mois au plus", path: ["duree"] });

export const zoneCarte = z.enum(["LIEU", "GROUPE", "RESEAU"]).default("LIEU");

const corpsCarte = z.object({
  libelle: z.string().trim().max(120).nullable().optional(),
  lieuId: z.number().int().positive(),
  effet: z.enum(["DEBITE", "OFFERT"]),
  plafondJourCents: z.number().int().min(1).max(1_000_000).nullable().optional(),
  plafondJourTirages: z.number().int().min(1).max(1000).nullable().optional(),
  plafondJourUtilisations: z.number().int().min(1).max(1000).nullable().optional(),
  expireLe: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  validite: validiteRelative.nullable().optional(),
  // Zone de validité (§ 4 bis) : ce lieu, les lieux de son entreprise, ou tout le réseau
  zone: zoneCarte,
  notes: z.string().trim().max(2000).nullable().optional(),
});

/** Champs d'une carte : le plafond qui ne correspond pas à l'effet est effacé */
const donnees = (d: Omit<z.infer<typeof corpsCarte>, "lieuId"> & { lieuId: number | null }) => ({
  libelle: d.libelle || null,
  lieuId: d.lieuId,
  effet: d.effet,
  plafondJourCents: d.effet === "DEBITE" ? (d.plafondJourCents ?? null) : null,
  plafondJourTirages: d.effet === "OFFERT" ? (d.plafondJourTirages ?? null) : null,
  plafondJourUtilisations: d.plafondJourUtilisations ?? null,
  expireLe: d.expireLe ? new Date(`${d.expireLe}T00:00:00Z`) : null,
  validiteDuree: d.validite?.duree ?? null,
  validiteUnite: d.validite?.unite ?? null,
  zone: d.zone,
  notes: d.notes || null,
});

const uidValide = z.string().transform((v, ctx) => normaliserUid(v) ?? (ctx.addIssue({ code: "custom", message: "UID hexadécimal de 8, 14 ou 20 caractères" }), z.NEVER));

// Origine d'un crédit (avenant « gestion des cartes » du 07/12/2026, § 0 points 4 et 5) : sans elle, on ne sait pas si
// 20 € de crédit ont été payés, et le CA serait faux. Obligatoire pour tout crédit, absente d'un retrait.
const origine = z.enum(["VENDU", "OFFERT", "TEST"]);
const MESSAGE_ORIGINE = "Indiquez l'origine du crédit : vendu, offert ou test.";

// Mode F, forfait de tirages (carte « tirages offerts ») : nombre de tirages, et prix d'un forfait vendu (il entre dans le
// CA à la vente, § 6). Vide : pas de forfait (carte du personnel, mode E).
const tiragesForfait = z.number().int().min(1).max(10_000).nullable().optional();
const prixForfaitCents = z.number().int().min(0).max(1_000_000).nullable().optional();
const MESSAGE_PRIX = "Indiquez le prix du forfait vendu (il entre dans le CA).";
type AvecForfait = { effet: "DEBITE" | "OFFERT"; tiragesForfait?: number | null; origineSolde?: "VENDU" | "OFFERT" | "TEST" | null; prixForfaitCents?: number | null };
const forfaitSansOrigine = (d: AvecForfait) => d.effet === "OFFERT" && !!d.tiragesForfait && !d.origineSolde;
const forfaitVenduSansPrix = (d: AvecForfait) => d.effet === "OFFERT" && !!d.tiragesForfait && d.origineSolde === "VENDU" && d.prixForfaitCents == null;
/** Forfait d'une carte ou d'un lot : null pour une carte qui débite ou sans forfait ; prix seulement s'il est vendu */
const forfaitDe = (d: AvecForfait) =>
  d.effet === "OFFERT" && d.tiragesForfait ? { tirages: d.tiragesForfait, prixCents: d.origineSolde === "VENDU" ? (d.prixForfaitCents ?? 0) : 0 } : null;

export const corpsCreation = corpsCarte
  .extend({
    uid: uidValide,
    soldeInitialCents: z.number().int().min(0).max(1_000_000).optional(),
    origineSolde: origine.nullable().optional(),
    // Mode B : le solde de départ devient la valeur créditée à l'activation
    activationRequise: z.boolean().optional(),
    tiragesForfait,
    prixForfaitCents,
  })
  .refine((d) => d.effet !== "DEBITE" || !d.soldeInitialCents || d.origineSolde, { message: MESSAGE_ORIGINE, path: ["origineSolde"] })
  .refine((d) => !forfaitSansOrigine(d), { message: MESSAGE_ORIGINE, path: ["origineSolde"] })
  .refine((d) => !forfaitVenduSansPrix(d), { message: MESSAGE_PRIX, path: ["prixForfaitCents"] });

export const corpsMouvement = z
  .object({
    montantCents: z.number().int().min(-1_000_000).max(1_000_000).refine((n) => n !== 0, "Montant non nul"),
    origine: origine.nullable().optional(),
    note: z.string().trim().max(500).nullable().optional(),
  })
  .refine((d) => d.montantCents < 0 || d.origine, { message: MESSAGE_ORIGINE, path: ["origine"] });

/** Refus d'un UID déjà enregistré, quel que soit le lieu, avec le nom du lieu qui l'a (§ 0 point 1) */
export const messageUidExistant = (enseigne: string | null | undefined, enStock = false) =>
  enseigne ? `Cette carte est déjà enregistrée au lieu « ${enseigne} ».` : enStock ? "Cette carte est déjà enregistrée, en stock." : "Cette carte est déjà enregistrée.";

type Db = Prisma.TransactionClient;
type Reglages = Omit<ReturnType<typeof donnees>, "lieuId">;
const parDe = (req: UtilisateurRequest) => req.utilisateur?.id ?? null;

/** Trace d'un geste sur une carte (entrée, lieu, retour au stock…), lue dans l'historique de la carte */
const tracer = (db: Db, carteIds: number[], action: string, parId: number | null, apres?: Prisma.InputJsonValue) =>
  db.auditLog.createMany({ data: carteIds.map((id) => ({ userId: parId, entite: "carte_lieu", entiteId: String(id), action, apres })) });

/**
 * Départ de la validité relative (point 9) pour les cartes qui en remplissent maintenant les conditions : durée réglée,
 * pas encore commencée, au lieu, et un premier crédit reçu (ou carte de tirages offerts, qui n'en a pas). Une carte
 * créditée en stock commence donc à son arrivée au lieu. Appelé après un crédit, une entrée et une arrivée au lieu.
 */
export async function demarrerValidite(db: Db, ids: number[], maintenant = new Date()) {
  if (!ids.length) return;
  const cartes = await db.carteLieu.findMany({
    where: {
      id: { in: ids },
      validiteDebutLe: null,
      validiteDuree: { not: null },
      validiteUnite: { not: null },
      lieuId: { not: null },
      AND: [activeeOuSansActivation, { OR: [{ effet: "OFFERT" }, { mouvements: { some: { montantCents: { gt: 0 } } } }] }],
    },
    select: { id: true, validiteDuree: true, validiteUnite: true },
  });
  // Une mise à jour par durée (un lot entier a la même)
  const parDuree = new Map<string, number[]>();
  for (const c of cartes) {
    const cle = `${c.validiteDuree}|${c.validiteUnite}`;
    parDuree.set(cle, [...(parDuree.get(cle) ?? []), c.id]);
  }
  for (const [cle, lot] of parDuree) {
    const [duree, unite] = cle.split("|");
    await db.carteLieu.updateMany({
      where: { id: { in: lot } },
      data: { validiteDebutLe: maintenant, validiteFinLe: finValiditeRelative(maintenant, Number(duree), unite as "NUITS" | "MOIS") },
    });
  }
}

/**
 * Entrée de cartes dans la Régie (saisie, scan au lecteur, import CSV) : numéro et jeton donnés par la Régie quand ils
 * ne sont pas fournis, réglages recopiés, solde de départ tracé avec son origine. lieuId vide : cartes en stock.
 */
async function entrerCartes(
  db: Db,
  cartes: { uid: string; numero?: number | null; jeton?: string | null }[],
  o: { lieuId: number | null; lotId: number | null; reglages: Reglages; soldeCents: number; origineSolde: "VENDU" | "OFFERT" | "TEST" | "REPORT" | null; parId: number | null; activation?: boolean; forfait?: { tirages: number; prixCents: number } | null }
) {
  // Mode F : forfait posé à l'entrée (une carte à activer reste refusée jusqu'à l'activation), vendu au lieu à ce moment
  const forfait = o.reglages.effet === "OFFERT" ? (o.forfait ?? null) : null;
  const valeur = o.reglages.effet === "DEBITE" ? o.soldeCents : 0;
  // Carte à activer (mode B) : rien n'est crédité à l'entrée, la valeur l'est à l'activation
  const solde = o.activation ? 0 : valeur;
  await db.carteLieu.createMany({
    data: cartes.map((c) => ({
      ...o.reglages,
      uid: c.uid,
      ...(c.numero ? { numero: c.numero } : {}),
      jeton: c.jeton ?? nouveauJeton(),
      lieuId: o.lieuId,
      lotId: o.lotId,
      soldeCents: solde,
      soldeOffertCents: estOffert(o.origineSolde) ? solde : 0,
      tiragesRestants: forfait ? forfait.tirages : null,
      ...(o.activation ? { activationRequise: true, valeurActivationCents: valeur, origineActivation: valeur ? o.origineSolde : null } : {}),
      creeParId: o.parId,
    })),
  });
  // Numéros repris d'un fichier : la séquence passe au-delà, les numéros donnés ensuite ne les heurtent pas
  if (cartes.some((c) => c.numero))
    await db.$executeRaw`SELECT setval('cartes_lieu_numero_seq', m) FROM (SELECT max(numero) m FROM cartes_lieu) x
      WHERE m > (SELECT last_value FROM cartes_lieu_numero_seq)`;
  const creees = await db.carteLieu.findMany({ where: { uid: { in: cartes.map((c) => c.uid) } }, select: { id: true, uid: true, numero: true } });
  if (solde > 0)
    await db.mouvementCarteLieu.createMany({
      data: creees.map((c) => ({ carteId: c.id, montantCents: solde, soldeApresCents: solde, origine: o.origineSolde!, note: "Solde initial", parId: o.parId })),
    });
  if (forfait)
    await db.mouvementCarteLieu.createMany({
      data: creees.map((c) => ({ carteId: c.id, montantCents: forfait.prixCents, soldeApresCents: 0, tirages: forfait.tirages, tiragesApres: forfait.tirages, origine: o.origineSolde!, note: "Forfait de départ", parId: o.parId })),
    });
  await tracer(db, creees.map((c) => c.id), "ENTREE", o.parId, { lotId: o.lotId, lieuId: o.lieuId });
  if (o.lieuId) await demarrerValidite(db, creees.map((c) => c.id));
  return creees;
}

/** Refus d'une carte déjà connue : UID (avec le lieu qui l'a), numéro ou jeton déjà pris */
async function refusDoublon(e: unknown, uid: string): Promise<never> {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
    const cible = String((e.meta?.target as string[] | string | undefined) ?? "");
    if (cible.includes("numero")) throw new HttpError(409, "NUMERO_EXISTANT", "Ce numéro de carte est déjà pris.");
    if (cible.includes("jeton")) throw new HttpError(409, "JETON_EXISTANT", "Ce jeton de QR code est déjà utilisé par une autre carte.");
    const existante = await prisma.carteLieu.findUnique({ where: { uid }, select: { lieu: { select: { enseigne: true } } } });
    throw new HttpError(409, "UID_EXISTANT", messageUidExistant(existante ? (existante.lieu?.enseigne ?? null) : null, !!existante && !existante.lieu));
  }
  throw e;
}

// POST /api/cartes-lieu { uid, lieuId, effet, libelle?, soldeInitialCents?, origineSolde?, plafond…, expireLe?, notes? }
cartesLieuRouter.post(
  "/",
  requirePerm("cartes_lieu.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const d = corpsCreation.parse(req.body);
    await lieuExiste(d.lieuId);
    const { lieuId, ...reglages } = donnees(d);
    try {
      const [carte] = await prisma.$transaction((db) =>
        entrerCartes(db, [{ uid: d.uid }], { lieuId, lotId: null, reglages, soldeCents: d.soldeInitialCents ?? 0, origineSolde: d.origineSolde ?? null, parId: parDe(req), activation: d.activationRequise, forfait: forfaitDe(d) })
      );
      res.status(201).json({ id: carte.id, uid: carte.uid, numero: formatNumero(carte.numero) });
    } catch (e) {
      await refusDoublon(e, d.uid);
    }
  })
);

async function lieuExiste(lieuId: number) {
  if (!(await prisma.lieu.findFirst({ where: { id: lieuId, supprimeLe: null }, select: { id: true } }))) throw new HttpError(400, "LIEU_INCONNU", "Lieu introuvable.");
}

// ——— Lots (avenant « gestion des cartes » du 07/12/2026, § 2) ———

export const corpsLot = z
  .object({
    nom: z.string().trim().min(1).max(120),
    effet: z.enum(["DEBITE", "OFFERT"]),
    soldeInitialCents: z.number().int().min(0).max(1_000_000).default(0),
    origineSolde: origine.nullable().optional(),
    plafondJourCents: z.number().int().min(1).max(1_000_000).nullable().optional(),
    plafondJourTirages: z.number().int().min(1).max(1000).nullable().optional(),
    plafondJourUtilisations: z.number().int().min(1).max(1000).nullable().optional(),
    expireLe: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    validite: validiteRelative.nullable().optional(),
    activationRequise: z.boolean().default(false),
    zone: zoneCarte,
    notes: z.string().trim().max(2000).nullable().optional(),
    tiragesForfait,
    prixForfaitCents,
  })
  .refine((d) => d.effet !== "DEBITE" || !d.soldeInitialCents || d.origineSolde, { message: MESSAGE_ORIGINE, path: ["origineSolde"] })
  .refine((d) => !forfaitSansOrigine(d), { message: MESSAGE_ORIGINE, path: ["origineSolde"] })
  .refine((d) => !forfaitVenduSansPrix(d), { message: MESSAGE_PRIX, path: ["prixForfaitCents"] });

const donneesLot = (d: z.infer<typeof corpsLot>) => ({
  nom: d.nom,
  effet: d.effet,
  soldeInitialCents: d.effet === "DEBITE" ? d.soldeInitialCents : 0,
  origineSolde: (d.effet === "DEBITE" && d.soldeInitialCents) || (d.effet === "OFFERT" && d.tiragesForfait) ? (d.origineSolde ?? null) : null,
  tiragesForfait: forfaitDe(d)?.tirages ?? null,
  prixForfaitCents: d.effet === "OFFERT" && d.tiragesForfait && d.origineSolde === "VENDU" ? (d.prixForfaitCents ?? 0) : null,
  plafondJourCents: d.effet === "DEBITE" ? (d.plafondJourCents ?? null) : null,
  plafondJourTirages: d.effet === "OFFERT" ? (d.plafondJourTirages ?? null) : null,
  plafondJourUtilisations: d.plafondJourUtilisations ?? null,
  expireLe: d.expireLe ? new Date(`${d.expireLe}T00:00:00Z`) : null,
  validiteDuree: d.validite?.duree ?? null,
  validiteUnite: d.validite?.unite ?? null,
  activationRequise: d.activationRequise,
  zone: d.zone,
  notes: d.notes || null,
});

type Lot = NonNullable<Awaited<ReturnType<typeof prisma.lotCartesLieu.findUnique>>>;
const reglagesDuLot = (l: Lot): Reglages => ({
  libelle: null,
  effet: l.effet,
  plafondJourCents: l.plafondJourCents,
  plafondJourTirages: l.plafondJourTirages,
  plafondJourUtilisations: l.plafondJourUtilisations,
  expireLe: l.expireLe,
  validiteDuree: l.validiteDuree,
  validiteUnite: l.validiteUnite,
  zone: l.zone,
  notes: null,
});

const vueLot = (l: Lot, n?: { total: number; stock: number; auLieu: number; desactivees: number }) => ({
  id: l.id,
  nom: l.nom,
  effet: l.effet,
  soldeInitialCents: l.soldeInitialCents,
  origineSolde: l.origineSolde,
  tiragesForfait: l.tiragesForfait,
  prixForfaitCents: l.prixForfaitCents,
  plafondJourCents: l.plafondJourCents,
  plafondJourTirages: l.plafondJourTirages,
  plafondJourUtilisations: l.plafondJourUtilisations,
  expireLe: l.expireLe ? ymd(l.expireLe) : null,
  validite: l.validiteDuree && l.validiteUnite ? { duree: l.validiteDuree, unite: l.validiteUnite } : null,
  activationRequise: l.activationRequise,
  zone: l.zone,
  notes: l.notes,
  creeLe: l.createdAt,
  cartes: n ?? { total: 0, stock: 0, auLieu: 0, desactivees: 0 },
});

async function comptesLots(ids?: number[]) {
  const lignes = await prisma.$queryRaw<{ lot_id: number; total: bigint; stock: bigint; desactivees: bigint }[]>`
    SELECT lot_id, count(*) total, count(*) FILTER (WHERE lieu_id IS NULL AND desactive_le IS NULL) stock,
      count(*) FILTER (WHERE desactive_le IS NOT NULL) desactivees
    FROM cartes_lieu WHERE lot_id IS NOT NULL ${ids ? Prisma.sql`AND lot_id IN (${Prisma.join(ids)})` : Prisma.empty} GROUP BY lot_id`;
  return new Map(
    lignes.map((l) => [l.lot_id, { total: Number(l.total), stock: Number(l.stock), auLieu: Number(l.total) - Number(l.stock) - Number(l.desactivees), desactivees: Number(l.desactivees) }])
  );
}

// GET /api/cartes-lieu/lots — les lots, les derniers d'abord, avec leurs cartes en stock, au lieu, désactivées
cartesLieuRouter.get(
  "/lots",
  asynchrone(async (_req, res) => {
    const lots = await prisma.lotCartesLieu.findMany({ orderBy: { id: "desc" } });
    const n = await comptesLots();
    res.json(lots.map((l) => vueLot(l, n.get(l.id))));
  })
);

async function lotOu404(id: number) {
  const l = await prisma.lotCartesLieu.findUnique({ where: { id } });
  if (!l) throw new HttpError(404, "INTROUVABLE");
  return l;
}

// GET /api/cartes-lieu/lots/:id
cartesLieuRouter.get(
  "/lots/:id",
  asynchrone(async (req, res) => {
    const l = await lotOu404(z.coerce.number().int().parse(req.params.id));
    res.json(vueLot(l, (await comptesLots([l.id])).get(l.id)));
  })
);

// POST /api/cartes-lieu/lots — créer un lot (ses réglages sont recopiés sur chaque carte à son entrée)
cartesLieuRouter.post(
  "/lots",
  requirePerm("cartes_lieu.edit"),
  asynchrone(async (req, res) => {
    const l = await prisma.lotCartesLieu.create({ data: donneesLot(corpsLot.parse(req.body)) });
    res.status(201).json(vueLot(l));
  })
);

// PATCH /api/cartes-lieu/lots/:id — réglages du lot, pour les cartes qui entreront ensuite (pas celles déjà entrées)
cartesLieuRouter.patch(
  "/lots/:id",
  requirePerm("cartes_lieu.edit"),
  asynchrone(async (req, res) => {
    const l = await lotOu404(z.coerce.number().int().parse(req.params.id));
    res.json(vueLot(await prisma.lotCartesLieu.update({ where: { id: l.id }, data: donneesLot(corpsLot.parse(req.body)) })));
  })
);

// ——— Packs de la recharge en ligne (mode C, avenant « gestion des cartes », § 5 et § 9 : montants définis par nous) ———

export const corpsPack = z
  .object({
    libelle: z.string().trim().max(60).nullable().optional(),
    prixCents: z.number().int().min(100).max(100_000),
    creditCents: z.number().int().min(100).max(200_000),
    populaire: z.boolean().default(false),
    ordre: z.number().int().min(0).max(1000).default(0),
    actif: z.boolean().default(true),
  })
  .refine((p) => p.creditCents >= p.prixCents, { message: "Le crédit donné ne peut pas être inférieur au prix payé.", path: ["creditCents"] });

// GET /api/cartes-lieu/packs — tous les packs (retirés compris) et l'état de Stripe (sans variables : recharge invisible)
cartesLieuRouter.get(
  "/packs",
  asynchrone(async (_req, res) => {
    const packs = await prisma.packRecharge.findMany({ orderBy: [{ actif: "desc" }, { ordre: "asc" }, { prixCents: "asc" }] });
    res.json({ stripeActif: stripeActif(), test: stripeEnTest(), packs });
  })
);

// POST /api/cartes-lieu/packs
cartesLieuRouter.post(
  "/packs",
  requirePerm("cartes_lieu.edit"),
  asynchrone(async (req, res) => {
    const d = corpsPack.parse(req.body);
    res.status(201).json(await prisma.packRecharge.create({ data: { ...d, libelle: d.libelle || null } }));
  })
);

// PATCH /api/cartes-lieu/packs/:id — un pack ne se supprime pas (il reste lié aux recharges passées) : il se retire (actif)
cartesLieuRouter.patch(
  "/packs/:id",
  requirePerm("cartes_lieu.edit"),
  asynchrone(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    const d = corpsPack.parse(req.body);
    const r = await prisma.packRecharge.updateMany({ where: { id }, data: { ...d, libelle: d.libelle || null } });
    if (!r.count) throw new HttpError(404, "INTROUVABLE");
    res.json({ ok: true });
  })
);

const lieuEntree = z.number().int().positive().nullable().optional();

// POST /api/cartes-lieu/lots/:id/cartes { uid, numero?, lieuId? } — une carte du lot (scan au lecteur USB, saisie)
cartesLieuRouter.post(
  "/lots/:id/cartes",
  requirePerm("cartes_lieu.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const l = await lotOu404(z.coerce.number().int().parse(req.params.id));
    const d = z
      .object({ uid: uidValide, numero: z.union([z.string(), z.number()]).nullable().optional(), lieuId: lieuEntree })
      .parse(req.body);
    const numero = d.numero == null || d.numero === "" ? null : lireNumero(String(d.numero));
    if (d.numero != null && d.numero !== "" && !numero) throw new HttpError(400, "NUMERO_INVALIDE", "Numéro de carte invalide : SZ-004127 ou 4127.");
    if (d.lieuId) await lieuExiste(d.lieuId);
    try {
      const [carte] = await prisma.$transaction((db) =>
        entrerCartes(db, [{ uid: d.uid, numero }], { lieuId: d.lieuId ?? null, lotId: l.id, reglages: reglagesDuLot(l), soldeCents: l.soldeInitialCents, origineSolde: l.origineSolde, parId: parDe(req), activation: l.activationRequise, forfait: l.effet === "OFFERT" && l.tiragesForfait ? { tirages: l.tiragesForfait, prixCents: l.prixForfaitCents ?? 0 } : null })
      );
      res.status(201).json({ id: carte.id, uid: carte.uid, numero: formatNumero(carte.numero) });
    } catch (e) {
      await refusDoublon(e, d.uid);
    }
  })
);

// POST /api/cartes-lieu/lots/:id/import { csv, lieuId? } — fichier de l'imprimeur (UID, numéro, jeton). Tout ou rien :
// au moindre refus (ligne mal formée, carte déjà connue), rien n'est enregistré et toutes les lignes refusées sont listées.
cartesLieuRouter.post(
  "/lots/:id/import",
  requirePerm("cartes_lieu.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const l = await lotOu404(z.coerce.number().int().parse(req.params.id));
    const d = z.object({ csv: z.string().max(2_000_000), lieuId: lieuEntree }).parse(req.body);
    if (d.lieuId) await lieuExiste(d.lieuId);
    const { lignes, erreurs } = lireCsvCartes(d.csv);
    if (lignes.length > 5000) throw new HttpError(400, "TROP_DE_LIGNES", "5 000 cartes au plus par import.");
    if (!lignes.length && !erreurs.length) throw new HttpError(400, "FICHIER_VIDE", "Aucune carte dans le fichier.");
    // Cartes déjà connues de la Régie, dans ce lot ou un autre
    const [parUid, parNumero, parJeton] = await Promise.all([
      prisma.carteLieu.findMany({ where: { uid: { in: lignes.map((x) => x.uid) } }, select: { uid: true, numero: true, lieu: { select: { enseigne: true } } } }),
      prisma.carteLieu.findMany({ where: { numero: { in: lignes.flatMap((x) => (x.numero ? [x.numero] : [])) } }, select: { numero: true } }),
      prisma.carteLieu.findMany({ where: { jeton: { in: lignes.flatMap((x) => (x.jeton ? [x.jeton] : [])) } }, select: { jeton: true } }),
    ]);
    const uids = new Map(parUid.map((c) => [c.uid, c]));
    const numeros = new Set(parNumero.map((c) => c.numero));
    const jetons = new Set(parJeton.map((c) => c.jeton));
    for (const x of lignes) {
      const u = uids.get(x.uid);
      if (u) erreurs.push({ ligne: x.ligne, message: `UID ${x.uid} déjà enregistré (${formatNumero(u.numero)}, ${u.lieu ? `lieu « ${u.lieu.enseigne} »` : "en stock"})` });
      else if (x.numero && numeros.has(x.numero)) erreurs.push({ ligne: x.ligne, message: `Numéro ${formatNumero(x.numero)} déjà pris` });
      else if (x.jeton && jetons.has(x.jeton)) erreurs.push({ ligne: x.ligne, message: "Jeton du QR déjà utilisé par une autre carte" });
    }
    if (erreurs.length) {
      erreurs.sort((a, b) => a.ligne - b.ligne);
      return res.status(400).json({ error: "IMPORT_REFUSE", message: `${erreurs.length} ligne${erreurs.length > 1 ? "s" : ""} refusée${erreurs.length > 1 ? "s" : ""} : rien n'a été enregistré.`, erreurs: erreurs.slice(0, 200) });
    }
    const creees = await prisma.$transaction(
      (db) => entrerCartes(db, lignes, { lieuId: d.lieuId ?? null, lotId: l.id, reglages: reglagesDuLot(l), soldeCents: l.soldeInitialCents, origineSolde: l.origineSolde, parId: parDe(req), activation: l.activationRequise, forfait: l.effet === "OFFERT" && l.tiragesForfait ? { tirages: l.tiragesForfait, prixCents: l.prixForfaitCents ?? 0 } : null }),
      { timeout: 60_000 }
    );
    res.status(201).json({ creees: creees.length });
  })
);

// GET /api/cartes-lieu/lots/:id/export — numéro, jeton du QR et UID des cartes du lot (CSV pour l'imprimeur)
cartesLieuRouter.get(
  "/lots/:id/export",
  requirePerm("cartes_lieu.edit"),
  asynchrone(async (req, res) => {
    const l = await lotOu404(z.coerce.number().int().parse(req.params.id));
    const cartes = await prisma.carteLieu.findMany({ where: { lotId: l.id }, orderBy: { numero: "asc" }, select: { numero: true, jeton: true, uid: true } });
    const csv = ["numero;jeton;uid", ...cartes.map((c) => `${formatNumero(c.numero)};${c.jeton};${c.uid}`)].join("\r\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="lot-${l.id}.csv"`);
    res.send(`﻿${csv}\r\n`);
  })
);

// POST /api/cartes-lieu/associer { lieuId, lotId? | de?, a? } — confier au lieu les cartes en stock d'un lot entier ou
// d'une plage de numéros (§ 3). Une carte déjà à un autre lieu est refusée : il faut d'abord la remettre en stock.
export const corpsAssocier = z
  .object({ lieuId: z.number().int().positive(), lotId: z.number().int().positive().optional(), de: z.string().optional(), a: z.string().optional() })
  .transform((d, ctx) => {
    if (d.lotId) return { lieuId: d.lieuId, lotId: d.lotId, plage: null };
    const de = d.de ? lireNumero(d.de) : null;
    const a = d.a ? lireNumero(d.a) : de;
    if (!de || !a || a < de || a - de >= 5000) {
      ctx.addIssue({ code: "custom", message: "Choisissez un lot, ou une plage de numéros (SZ-004100 à SZ-004199, 5 000 cartes au plus)." });
      return z.NEVER;
    }
    return { lieuId: d.lieuId, lotId: null, plage: { de, a } };
  });

cartesLieuRouter.post(
  "/associer",
  requirePerm("cartes_lieu.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const d = corpsAssocier.parse(req.body);
    await lieuExiste(d.lieuId);
    const w: Prisma.CarteLieuWhereInput = d.lotId ? { lotId: d.lotId } : { numero: { gte: d.plage!.de, lte: d.plage!.a } };
    const r = await prisma.$transaction(async (db) => {
      const cartes = await db.carteLieu.findMany({ where: w, select: { id: true, numero: true, lieuId: true, lieu: { select: { enseigne: true } } } });
      const enStock = cartes.filter((c) => c.lieuId == null).map((c) => c.id);
      if (enStock.length) {
        await db.carteLieu.updateMany({ where: { id: { in: enStock }, lieuId: null }, data: { lieuId: d.lieuId } });
        await tracer(db, enStock, "LIEU", parDe(req), { lieuId: d.lieuId });
        await demarrerValidite(db, enStock);
      }
      return {
        trouvees: cartes.length,
        associees: enStock.length,
        deja: cartes.filter((c) => c.lieuId === d.lieuId).length,
        ailleurs: cartes.filter((c) => c.lieuId != null && c.lieuId !== d.lieuId).map((c) => ({ numero: formatNumero(c.numero), lieu: c.lieu!.enseigne })),
      };
    });
    res.json(r);
  })
);

// GET /api/cartes-lieu/stats?lieuId= — chiffres des cartes d'un lieu (avenant « gestion des cartes », § 3, onglet
// « Cartes » de la fiche du lieu). Le crédit est compté une fois, quand il est vendu ; son utilisation à la borne est
// une consommation (§ 6). Crédits et restant : cartes actuellement au lieu ; consommé et tirages : utilisations faites
// aux bornes du lieu.
cartesLieuRouter.get(
  "/stats",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const { lieuId } = z.object({ lieuId: z.coerce.number().int().positive() }).parse(req.query);
    const lieux = lieuxClient(req.utilisateur);
    if (lieux && !lieux.includes(lieuId)) throw new HttpError(404, "INTROUVABLE");
    const jourJ = ymd(aujourdhui());
    const [[cartes], credits, [conso], [croises]] = await Promise.all([
      prisma.$queryRaw<{ total: bigint; actives: bigint; desactivees: bigint; a_activer: bigint; activees: bigint; utilisees: bigint; restant: bigint | null; restant_offert: bigint | null; tirages_restants: bigint | null }[]>`
        SELECT count(*) total,
          count(*) FILTER (WHERE desactive_le IS NULL AND (NOT activation_requise OR activee_le IS NOT NULL)
            AND (expire_le IS NULL OR expire_le >= ${jourJ}::date)
            AND (validite_fin_le IS NULL OR validite_fin_le >= ${jourJ}::date)) actives,
          count(*) FILTER (WHERE desactive_le IS NOT NULL) desactivees,
          count(*) FILTER (WHERE activation_requise AND activee_le IS NULL AND desactive_le IS NULL) a_activer,
          count(*) FILTER (WHERE activation_requise AND activee_le IS NOT NULL) activees,
          count(*) FILTER (WHERE EXISTS (SELECT 1 FROM utilisations_carte_lieu u WHERE u.carte_id = c.id AND u.accepte AND u.annulee_le IS NULL)) utilisees,
          sum(solde_cents) FILTER (WHERE effet = 'DEBITE' AND desactive_le IS NULL) restant,
          sum(solde_offert_cents) FILTER (WHERE effet = 'DEBITE' AND desactive_le IS NULL) restant_offert,
          sum(tirages_restants) FILTER (WHERE effet = 'OFFERT' AND desactive_le IS NULL) tirages_restants
        FROM cartes_lieu c WHERE lieu_id = ${lieuId}`,
      prisma.$queryRaw<{ origine: "VENDU" | "OFFERT" | "TEST" | "REPORT" | null; cents: bigint }[]>`
        SELECT m.origine, sum(m.montant_cents) cents FROM mouvements_carte_lieu m JOIN cartes_lieu c ON c.id = m.carte_id
        WHERE c.lieu_id = ${lieuId} AND m.montant_cents > 0 GROUP BY m.origine`,
      prisma.$queryRaw<{ consomme: bigint | null; consomme_offert: bigint | null; tirages_payes: bigint | null; tirages_offerts: bigint | null; utilisations: bigint }[]>`
        SELECT sum(montant_debite_cents) consomme, sum(montant_offert_cents) consomme_offert, sum(nb) FILTER (WHERE effet = 'DEBITE') tirages_payes,
          sum(nb) FILTER (WHERE effet = 'OFFERT') tirages_offerts, count(*) utilisations
        FROM utilisations_carte_lieu WHERE lieu_id = ${lieuId} AND carte_id IS NOT NULL AND accepte AND annulee_le IS NULL`,
      // Zone de validité (§ 4 bis) : cartes de ce lieu utilisées ailleurs (prime d'apport) et cartes d'ailleurs utilisées ici
      prisma.$queryRaw<{ ailleurs_cents: bigint | null; ailleurs: bigint; exterieures_cents: bigint | null; exterieures: bigint }[]>`
        SELECT sum(u.montant_debite_cents) FILTER (WHERE c.lieu_id = ${lieuId} AND u.lieu_id <> ${lieuId}) ailleurs_cents,
          count(*) FILTER (WHERE c.lieu_id = ${lieuId} AND u.lieu_id <> ${lieuId}) ailleurs,
          sum(u.montant_debite_cents) FILTER (WHERE u.lieu_id = ${lieuId} AND c.lieu_id <> ${lieuId}) exterieures_cents,
          count(*) FILTER (WHERE u.lieu_id = ${lieuId} AND c.lieu_id <> ${lieuId}) exterieures
        FROM utilisations_carte_lieu u JOIN cartes_lieu c ON c.id = u.carte_id
        WHERE u.accepte AND u.annulee_le IS NULL AND (c.lieu_id = ${lieuId} OR u.lieu_id = ${lieuId})`,
    ]);
    const credit = (o: "VENDU" | "OFFERT" | "TEST" | "REPORT" | null) => Number(credits.find((c) => c.origine === o)?.cents ?? 0);
    res.json({
      cartes: {
        total: Number(cartes.total),
        actives: Number(cartes.actives),
        desactivees: Number(cartes.desactivees),
        utilisees: Number(cartes.utilisees),
        aActiver: Number(cartes.a_activer),
        activees: Number(cartes.activees),
      },
      // Crédits saisis avant le 08/12/2026 : sans origine
      credit: { vendu: credit("VENDU"), offert: credit("OFFERT"), test: credit("TEST"), report: credit("REPORT"), sansOrigine: credit(null), consomme: Number(conso.consomme ?? 0), consommeOffert: Number(conso.consomme_offert ?? 0), restant: Number(cartes.restant ?? 0), restantOffert: Number(cartes.restant_offert ?? 0) },
      // Utilisations hors du lieu d'origine (zone groupe ou réseau)
      horsLieu: { ailleursCents: Number(croises.ailleurs_cents ?? 0), ailleurs: Number(croises.ailleurs), exterieuresCents: Number(croises.exterieures_cents ?? 0), exterieures: Number(croises.exterieures) },
      // restantsForfait : tirages encore sur les forfaits (mode F) des cartes du lieu
      tirages: { payes: Number(conso.tirages_payes ?? 0), offerts: Number(conso.tirages_offerts ?? 0), utilisations: Number(conso.utilisations), restantsForfait: Number(cartes.tirages_restants ?? 0) },
    });
  })
);

/** Les n derniers lundis (semaines de nuits d'exploitation), le plus ancien d'abord, jusqu'à celui de la nuit donnée */
export function lundis(nuit: Date, n: number): string[] {
  const lundi = new Date(nuit);
  lundi.setUTCDate(lundi.getUTCDate() - ((lundi.getUTCDay() + 6) % 7));
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(lundi);
    d.setUTCDate(d.getUTCDate() - 7 * (n - 1 - i));
    return ymd(d);
  });
}

/** Semaine d'un horodatage : lundi de sa nuit d'exploitation (heure de Paris, bascule à HEURE_BASCULE_NUIT) */
const semaineDe = (col: Prisma.Sql) =>
  Prisma.sql`date_trunc('week', (${col} AT TIME ZONE 'Europe/Paris') - make_interval(hours => ${HEURE_BASCULE_NUIT}::int))::date`;

// GET /api/cartes-lieu/stats/semaines?lieuId=&semaines=12 — évolution par semaine (avenant « gestion des cartes », § 3) :
// crédit vendu (cartes du lieu), crédit consommé et tirages aux bornes du lieu, cartes utilisées et activées. Semaine du
// lundi au dimanche en nuits d'exploitation (la nuit du dimanche au lundi compte pour le dimanche).
cartesLieuRouter.get(
  "/stats/semaines",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const { lieuId, semaines } = z
      .object({ lieuId: z.coerce.number().int().positive(), semaines: z.coerce.number().int().min(4).max(52).default(12) })
      .parse(req.query);
    const lieux = lieuxClient(req.utilisateur);
    if (lieux && !lieux.includes(lieuId)) throw new HttpError(404, "INTROUVABLE");
    const liste = lundis(aujourdhui(), semaines);
    const debut = liste[0];
    const sm = semaineDe(Prisma.sql`m.created_at`);
    const su = semaineDe(Prisma.sql`horodatage`);
    const sa = semaineDe(Prisma.sql`activee_le`);
    const [vendu, conso, activees] = await Promise.all([
      prisma.$queryRaw<{ s: Date; cents: bigint }[]>`
        SELECT ${sm} s, sum(m.montant_cents) cents FROM mouvements_carte_lieu m JOIN cartes_lieu c ON c.id = m.carte_id
        WHERE c.lieu_id = ${lieuId} AND m.montant_cents > 0 AND m.origine = 'VENDU' AND ${sm} >= ${debut}::date GROUP BY 1`,
      prisma.$queryRaw<{ s: Date; cents: bigint | null; tirages: bigint | null; cartes: bigint }[]>`
        SELECT ${su} s, sum(montant_debite_cents) cents, sum(nb) FILTER (WHERE effet = 'DEBITE') tirages, count(DISTINCT carte_id) cartes
        FROM utilisations_carte_lieu WHERE lieu_id = ${lieuId} AND carte_id IS NOT NULL AND accepte AND annulee_le IS NULL AND ${su} >= ${debut}::date
        GROUP BY 1`,
      prisma.$queryRaw<{ s: Date; n: bigint }[]>`
        SELECT ${sa} s, count(*) n FROM cartes_lieu WHERE lieu_id = ${lieuId} AND activee_le IS NOT NULL AND ${sa} >= ${debut}::date GROUP BY 1`,
    ]);
    const de = <T extends { s: Date }>(l: T[], d: string) => l.find((x) => ymd(x.s) === d);
    res.json(
      liste.map((d) => {
        const c = de(conso, d);
        return {
          semaine: d,
          venduCents: Number(de(vendu, d)?.cents ?? 0),
          consommeCents: Number(c?.cents ?? 0),
          tiragesPayes: Number(c?.tirages ?? 0),
          cartesUtilisees: Number(c?.cartes ?? 0),
          cartesActivees: Number(de(activees, d)?.n ?? 0),
        };
      })
    );
  })
);

/**
 * Activation de cartes à activer (mode B, § 4) : la valeur prévue est créditée avec son origine (c'est la vente qui entre
 * dans le CA), le geste est tracé (qui, quand), la validité relative commence. Seules les cartes à un lieu, actives et
 * pas encore activées le sont ; les autres sont ignorées. Rend les cartes activées.
 */
async function activerCartes(db: Db, ids: number[], parId: number | null, maintenant = new Date()) {
  if (!ids.length) return [];
  await db.$queryRaw`SELECT id FROM cartes_lieu WHERE id IN (${Prisma.join(ids)}) FOR UPDATE`;
  const cartes = await db.carteLieu.findMany({
    where: { id: { in: ids }, activationRequise: true, activeeLe: null, lieuId: { not: null }, desactiveLe: null },
    select: { id: true, numero: true, effet: true, soldeCents: true, valeurActivationCents: true, origineActivation: true, lieuId: true },
  });
  if (!cartes.length) return [];
  await db.carteLieu.updateMany({ where: { id: { in: cartes.map((c) => c.id) } }, data: { activeeLe: maintenant, activeeParId: parId } });
  const creditees = cartes.filter((c) => c.effet === "DEBITE" && c.valeurActivationCents > 0);
  for (const valeur of new Set(creditees.map((c) => c.valeurActivationCents)))
    await db.carteLieu.updateMany({ where: { id: { in: creditees.filter((c) => c.valeurActivationCents === valeur).map((c) => c.id) } }, data: { soldeCents: { increment: valeur } } });
  for (const valeur of new Set(creditees.filter((c) => estOffert(c.origineActivation)).map((c) => c.valeurActivationCents)))
    await db.carteLieu.updateMany({ where: { id: { in: creditees.filter((c) => estOffert(c.origineActivation) && c.valeurActivationCents === valeur).map((c) => c.id) } }, data: { soldeOffertCents: { increment: valeur } } });
  if (creditees.length)
    await db.mouvementCarteLieu.createMany({
      data: creditees.map((c) => ({
        carteId: c.id,
        montantCents: c.valeurActivationCents,
        soldeApresCents: c.soldeCents + c.valeurActivationCents,
        origine: c.origineActivation,
        note: "Activation",
        parId,
        createdAt: maintenant,
      })),
    });
  for (const c of cartes) await tracer(db, [c.id], "ACTIVATION", parId, { lieuId: c.lieuId, valeurCents: c.effet === "DEBITE" ? c.valeurActivationCents : 0 });
  await demarrerValidite(db, cartes.map((c) => c.id), maintenant);
  return cartes;
}

const dateParis = (d: Date) => d.toLocaleDateString("fr-FR", { timeZone: "Europe/Paris" });

// GET /api/cartes-lieu/messages?traites= — messages des invités (page Assistance de la carte), réservés à Selfizee :
// les non traités d'abord, puis les 200 derniers traités si traites=1
cartesLieuRouter.get(
  "/messages",
  asynchrone(async (req, res) => {
    const { traites } = z.object({ traites: z.enum(["0", "1"]).default("0") }).parse(req.query);
    const messages = await prisma.messageCarteLieu.findMany({
      where: { traiteLe: traites === "1" ? { not: null } : null },
      orderBy: { createdAt: traites === "1" ? "desc" : "asc" },
      take: 200,
      include: { carte: { select: { id: true, numero: true, lieu: { select: { id: true, enseigne: true } } } }, traitePar: { select: { prenom: true, nom: true } } },
    });
    res.json(messages.map(({ carte, ...m }) => ({ ...m, carte: { id: carte.id, numero: formatNumero(carte.numero), lieu: carte.lieu } })));
  })
);

// POST /api/cartes-lieu/messages/:id/traiter { traite } — message réglé (ou rouvert)
cartesLieuRouter.post(
  "/messages/:id/traiter",
  requirePerm("cartes_lieu.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    const { traite } = z.object({ traite: z.boolean().default(true) }).parse(req.body ?? {});
    const r = await prisma.messageCarteLieu.updateMany({ where: { id }, data: traite ? { traiteLe: new Date(), traiteParId: parDe(req) } : { traiteLe: null, traiteParId: null } });
    if (!r.count) throw new HttpError(404, "INTROUVABLE");
    res.json({ ok: true });
  })
);

// GET /api/cartes-lieu/trouver?q= — retrouver une carte par le lien de son QR code, son jeton ou son numéro (page
// « Activer une carte » du personnel du lieu). Un compte client ne trouve que les cartes de ses lieux.
cartesLieuRouter.get(
  "/trouver",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const { q } = z.object({ q: z.string().trim().min(1).max(300) }).parse(req.query);
    const ref = lireReferenceCarte(q);
    if (!ref) throw new HttpError(400, "REFERENCE_INVALIDE", "Saisissez le numéro de la carte (SZ-004127) ou scannez son QR code.");
    const c = await prisma.carteLieu.findUnique({ where: "jeton" in ref ? { jeton: ref.jeton } : { numero: ref.numero }, select: { id: true, lieuId: true } });
    const lieux = lieuxClient(req.utilisateur);
    if (!c || (lieux && (c.lieuId == null || !lieux.includes(c.lieuId)))) throw new HttpError(404, "INTROUVABLE", lieux ? "Aucune carte de vos lieux ne porte ce numéro ou ce QR code." : "Aucune carte ne porte ce numéro ou ce QR code.");
    res.json({ id: c.id });
  })
);

// POST /api/cartes-lieu/:id/activer — activer une carte à activer (mode B) : personnel du lieu (droit
// cartes_lieu.activer, ses lieux seulement) ou Selfizee. Le refus dit pourquoi : le personnel est devant le client.
cartesLieuRouter.post(
  "/:id/activer",
  requireAnyPerm("cartes_lieu.edit", "cartes_lieu.activer"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    await carteVisible(req, id);
    const c = await prisma.carteLieu.findUnique({ where: { id }, select: { lieuId: true, desactiveLe: true, activationRequise: true, activeeLe: true } });
    if (!c) throw new HttpError(404, "INTROUVABLE");
    if (c.desactiveLe) throw new HttpError(409, "DESACTIVEE", "Cette carte est désactivée : elle ne peut pas être activée.");
    if (c.lieuId == null) throw new HttpError(409, "EN_STOCK", "Cette carte n'est confiée à aucun lieu : elle ne peut pas être activée.");
    if (!c.activationRequise) throw new HttpError(409, "SANS_ACTIVATION", "Cette carte n'a pas besoin d'être activée : elle marche déjà aux bornes du lieu.");
    if (c.activeeLe) throw new HttpError(409, "DEJA_ACTIVEE", `Cette carte a déjà été activée le ${dateParis(c.activeeLe)}.`);
    const [activee] = await prisma.$transaction((db) => activerCartes(db, [id], parDe(req)));
    if (!activee) throw new HttpError(409, "DEJA_ACTIVEE", "Cette carte vient d'être activée.");
    const apres = await prisma.carteLieu.findUniqueOrThrow({ where: { id }, select: { soldeCents: true } });
    res.json({ ok: true, numero: formatNumero(activee.numero), effet: activee.effet, creditCents: activee.effet === "DEBITE" ? activee.valeurActivationCents : 0, soldeCents: apres.soldeCents });
  })
);

// POST /api/cartes-lieu/activer { lieuId, lotId? | de?, a? } — activer d'un coup les cartes à activer d'un lot ou d'une
// plage de numéros, déjà confiées à ce lieu (le commercial active 50 cartes pour une soirée, § 4)
cartesLieuRouter.post(
  "/activer",
  requirePerm("cartes_lieu.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const d = corpsAssocier.parse(req.body);
    await lieuExiste(d.lieuId);
    const w: Prisma.CarteLieuWhereInput = d.lotId ? { lotId: d.lotId } : { numero: { gte: d.plage!.de, lte: d.plage!.a } };
    const r = await prisma.$transaction(
      async (db) => {
        const cartes = await db.carteLieu.findMany({ where: w, select: { id: true, lieuId: true, activationRequise: true, activeeLe: true, desactiveLe: true } });
        const auLieu = cartes.filter((c) => c.lieuId === d.lieuId);
        const activees = await activerCartes(db, auLieu.map((c) => c.id), parDe(req));
        return {
          trouvees: cartes.length,
          activees: activees.length,
          deja: auLieu.filter((c) => c.activationRequise && c.activeeLe).length,
          sansActivation: auLieu.filter((c) => !c.activationRequise).length,
          desactivees: auLieu.filter((c) => c.activationRequise && !c.activeeLe && c.desactiveLe).length,
          horsLieu: cartes.length - auLieu.length,
        };
      },
      { timeout: 60_000 }
    );
    res.json(r);
  })
);

// GET /api/cartes-lieu/:id — la carte (avec le jeton de son QR code), ses 200 dernières utilisations (avec leur vente),
// ses mouvements et l'historique de ses gestes (entrée, lieu, retour au stock, désactivation)
cartesLieuRouter.get(
  "/:id",
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    await carteVisible(req, id);
    const c = await prisma.carteLieu.findUnique({
      where: { id },
      include: {
        lieu: { select: { id: true, enseigne: true } },
        lot: { select: { id: true, nom: true } },
        creePar: { select: { prenom: true, nom: true } },
        activeePar: { select: { prenom: true, nom: true } },
        remplaceePar: { select: { id: true, numero: true } },
        remplace: { select: { id: true, numero: true, motifRemplacement: true } },
      },
    });
    if (!c) throw new HttpError(404, "INTROUVABLE");
    const [utilisations, mouvements, jour, gestes, messages, recharges] = await Promise.all([
      prisma.utilisationCarteLieu.findMany({
        where: { carteId: id },
        orderBy: { horodatage: "desc" },
        take: 200,
        include: { borne: { select: { id: true, identifiant: true } }, lieu: { select: { id: true, enseigne: true } } },
      }),
      prisma.mouvementCarteLieu.findMany({ where: { carteId: id }, orderBy: { createdAt: "desc" }, take: 200, include: { par: { select: { prenom: true, nom: true } } } }),
      prisma.$queryRaw<{ cents: bigint | null; tirages: bigint | null; utilisations: bigint }[]>`
        SELECT sum(montant_debite_cents) cents, sum(nb) tirages, count(*) utilisations FROM utilisations_carte_lieu
        WHERE carte_id = ${id} AND accepte AND annulee_le IS NULL
          AND ((horodatage AT TIME ZONE 'Europe/Paris') - make_interval(hours => ${HEURE_BASCULE_NUIT}::int))::date = ${ymd(aujourdhui())}::date`,
      prisma.auditLog.findMany({
        where: { entite: "carte_lieu", entiteId: String(id) },
        orderBy: { createdAt: "desc" },
        take: 100,
        select: { id: true, action: true, apres: true, createdAt: true, user: { select: { prenom: true, nom: true } } },
      }),
      // Messages des invités : assistance Selfizee, pas montrés aux comptes clients
      lieuxClient(req.utilisateur)
        ? Promise.resolve([])
        : prisma.messageCarteLieu.findMany({ where: { carteId: id }, orderBy: { createdAt: "desc" }, take: 50, include: { traitePar: { select: { prenom: true, nom: true } } } }),
      // Recharges en ligne (mode C), réservées à Selfizee : paiement Stripe, statut
      lieuxClient(req.utilisateur)
        ? Promise.resolve([])
        : prisma.rechargeCarteLieu.findMany({ where: { carteId: id }, orderBy: { createdAt: "desc" }, take: 50 }),
    ]);
    // Lieux cités par l'historique
    const lieuxCites = [...new Set(gestes.flatMap((g) => { const l = (g.apres as { lieuId?: number } | null)?.lieuId; return l ? [l] : []; }))];
    const nomsLieux = new Map((await prisma.lieu.findMany({ where: { id: { in: lieuxCites } }, select: { id: true, enseigne: true } })).map((l) => [l.id, l.enseigne]));
    // Ventes envoyées par la borne avec carte_utilisation_id
    const ventes = utilisations.length
      ? await prisma.transaction.findMany({
          where: { OR: utilisations.map((u) => ({ borneId: u.borneId, carteUtilisationId: u.utilisationId })) },
          select: { id: true, borneId: true, carteUtilisationId: true, transactionIdModule: true, statut: true, montantTtcCents: true },
        })
      : [];
    res.json({
      ...ligne(c),
      ...(lieuxClient(req.utilisateur) ? { uid: null } : {}),
      jeton: c.jeton,
      creePar: c.creePar,
      activeePar: c.activeePar,
      // Zone GROUPE : l'entreprise du lieu d'origine et ses lieux (vide : la carte ne marche que dans son lieu)
      groupe: c.zone === "GROUPE" && c.lieuId ? await groupeDuLieu(c.lieuId) : null,
      // Remplacement : la carte qui remplace celle-ci, ou celle qu'elle remplace (avec le motif)
      remplaceePar: c.remplaceePar ? { id: c.remplaceePar.id, numero: formatNumero(c.remplaceePar.numero) } : null,
      motifRemplacement: c.motifRemplacement,
      remplace: c.remplace ? { id: c.remplace.id, numero: formatNumero(c.remplace.numero), motif: c.remplace.motifRemplacement } : null,
      messages,
      recharges: recharges.map((r) => ({ id: r.id, le: r.createdAt, prixCents: r.prixCents, creditCents: r.creditCents, statut: r.statut, payeeLe: r.payeeLe, paiement: r.stripePaiement, email: r.email })),
      historique: gestes.map((g) => {
        const a = (g.apres ?? {}) as { lieuId?: number | null; soldeRetireCents?: number; valeurCents?: number; numero?: string; motif?: string };
        return {
          id: String(g.id),
          le: g.createdAt,
          action: g.action,
          par: g.user,
          lieu: a.lieuId ? (nomsLieux.get(a.lieuId) ?? null) : null,
          soldeRetireCents: a.soldeRetireCents ?? null,
          valeurCents: a.valeurCents ?? null,
          // Remplacement : numéro de l'autre carte et motif
          numero: a.numero ?? null,
          motif: a.motif ?? null,
        };
      }),
      aujourdhui: { cents: Number(jour[0]?.cents ?? 0), tirages: Number(jour[0]?.tirages ?? 0), utilisations: Number(jour[0]?.utilisations ?? 0) },
      utilisations: utilisations.map((u) => ({
        id: String(u.id),
        horodatage: u.horodatage,
        borne: u.borne,
        lieu: u.lieu,
        utilisationId: u.utilisationId,
        sessionCode: u.sessionCode,
        evenementCode: u.evenementCode,
        montantCents: u.montantCents,
        nb: u.nb,
        accepte: u.accepte,
        effet: u.effet,
        montantDebiteCents: u.montantDebiteCents,
        montantOffertCents: u.montantOffertCents,
        tiragesForfait: u.tiragesForfait,
        soldeApresCents: u.soldeApresCents,
        raison: u.raison,
        annuleeLe: u.annuleeLe,
        annulationRaison: u.annulationRaison,
        ventes: ventes
          .filter((v) => v.borneId === u.borneId && v.carteUtilisationId === u.utilisationId)
          .map((v) => ({ id: String(v.id), transactionIdModule: v.transactionIdModule, statut: v.statut, montantTtcCents: v.montantTtcCents })),
      })),
      mouvements: mouvements.map((m) => ({ id: m.id, le: m.createdAt, montantCents: m.montantCents, soldeApresCents: m.soldeApresCents, tirages: m.tirages, tiragesApres: m.tiragesApres, origine: m.origine, note: m.note, par: m.par })),
    });
  })
);

// PATCH /api/cartes-lieu/:id — libellé, lieu, effet, plafonds, expiration, notes (le solde passe par /mouvement). Le
// lieu ne change que pour une carte en stock (§ 3) : une carte déjà à un lieu est d'abord remise en stock, geste tracé.
cartesLieuRouter.patch(
  "/:id",
  requirePerm("cartes_lieu.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    // Lieu vide : la carte reste en stock
    const d = corpsCarte.extend({ lieuId: z.number().int().positive().nullable() }).parse(req.body);
    if (d.lieuId) await lieuExiste(d.lieuId);
    const c = await prisma.carteLieu.findUnique({ where: { id }, select: { soldeCents: true, tiragesRestants: true, lieuId: true, lieu: { select: { enseigne: true } } } });
    if (!c) throw new HttpError(404, "INTROUVABLE");
    if (c.lieuId != null && c.lieuId !== d.lieuId)
      throw new HttpError(409, "AUTRE_LIEU", `Cette carte est au lieu « ${c.lieu!.enseigne} » : remettez-la d'abord en stock.`);
    // Une carte qui garde du crédit ne devient pas « offert » : le solde serait perdu sans trace
    if (d.effet === "OFFERT" && c.soldeCents > 0) throw new HttpError(400, "SOLDE_RESTANT", "Retirez d'abord le solde restant de la carte avant de la passer en tirages offerts.");
    if (d.effet === "DEBITE" && c.tiragesRestants) throw new HttpError(400, "TIRAGES_RESTANTS", "Retirez d'abord les tirages restants du forfait avant de faire débiter la carte.");
    await prisma.$transaction(async (db) => {
      const maj = await db.carteLieu.update({ where: { id }, data: donnees(d), select: { validiteDebutLe: true, validiteDuree: true, validiteUnite: true } });
      if (c.lieuId == null && d.lieuId) await tracer(db, [id], "LIEU", parDe(req), { lieuId: d.lieuId });
      // Durée modifiée sur une validité déjà commencée : la fin est recalculée depuis le même départ ; durée retirée :
      // plus de validité relative (une nouvelle durée repartirait de zéro)
      if (maj.validiteDebutLe)
        await db.carteLieu.update({
          where: { id },
          data: maj.validiteDuree && maj.validiteUnite
            ? { validiteFinLe: finValiditeRelative(maj.validiteDebutLe, maj.validiteDuree, maj.validiteUnite) }
            : { validiteDebutLe: null, validiteFinLe: null },
        });
      else await demarrerValidite(db, [id]);
    });
    res.json({ ok: true });
  })
);

// POST /api/cartes-lieu/:id/mouvement { montantCents (signé), origine (crédit), note } — crédit (rechargement) ou retrait
cartesLieuRouter.post(
  "/:id/mouvement",
  requirePerm("cartes_lieu.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    const d = corpsMouvement.parse(req.body);
    const solde = await prisma.$transaction(async (db) => {
      const [verrou] = await db.$queryRaw<{ id: number }[]>`SELECT id FROM cartes_lieu WHERE id = ${id} FOR UPDATE`;
      if (!verrou) throw new HttpError(404, "INTROUVABLE");
      const c = await db.carteLieu.findUniqueOrThrow({ where: { id }, select: { effet: true, soldeCents: true, soldeOffertCents: true } });
      if (c.effet !== "DEBITE") throw new HttpError(400, "CARTE_OFFERT", "Une carte de tirages offerts n'a pas de solde.");
      const apres = c.soldeCents + d.montantCents;
      if (apres < 0) throw new HttpError(400, "SOLDE_NEGATIF", "Le retrait dépasse le solde de la carte.");
      // Part offerte : un crédit offert ou de test l'augmente ; un retrait la réduit dans le même ordre qu'un débit
      const offert = d.montantCents > 0
        ? c.soldeOffertCents + (estOffert(d.origine) ? d.montantCents : 0)
        : c.soldeOffertCents - partOffert(c.soldeCents, c.soldeOffertCents, -d.montantCents);
      await db.carteLieu.update({ where: { id }, data: { soldeCents: apres, soldeOffertCents: Math.max(0, Math.min(offert, apres)) } });
      await db.mouvementCarteLieu.create({ data: { carteId: id, montantCents: d.montantCents, soldeApresCents: apres, origine: d.montantCents > 0 ? d.origine! : null, note: d.note || null, parId: req.utilisateur?.id ?? null } });
      if (d.montantCents > 0) await demarrerValidite(db, [id]);
      return apres;
    });
    res.json({ soldeCents: solde });
  })
);

// Ajouter des tirages au forfait (vente d'un forfait, geste) ou en retirer (mode F). Un ajout sur une carte de tirages
// offerts sans forfait lui en crée un. Un forfait vendu entre dans le CA par son prix (§ 6).
export const corpsTirages = z
  .object({
    tirages: z.number().int().min(-10_000).max(10_000).refine((n) => n !== 0, "Nombre non nul"),
    origine: origine.nullable().optional(),
    prixCents: z.number().int().min(0).max(1_000_000).nullable().optional(),
    note: z.string().trim().max(500).nullable().optional(),
  })
  .refine((d) => d.tirages < 0 || d.origine, { message: MESSAGE_ORIGINE, path: ["origine"] })
  .refine((d) => d.tirages < 0 || d.origine !== "VENDU" || d.prixCents != null, { message: MESSAGE_PRIX, path: ["prixCents"] });

// POST /api/cartes-lieu/:id/tirages { tirages (signé), origine (ajout), prixCents (vendu), note }
cartesLieuRouter.post(
  "/:id/tirages",
  requirePerm("cartes_lieu.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    const d = corpsTirages.parse(req.body);
    const restants = await prisma.$transaction(async (db) => {
      const [verrou] = await db.$queryRaw<{ id: number }[]>`SELECT id FROM cartes_lieu WHERE id = ${id} FOR UPDATE`;
      if (!verrou) throw new HttpError(404, "INTROUVABLE");
      const c = await db.carteLieu.findUniqueOrThrow({ where: { id }, select: { effet: true, soldeCents: true, tiragesRestants: true } });
      if (c.effet !== "OFFERT") throw new HttpError(400, "CARTE_DEBITE", "Une carte qui débite un solde se crédite en euros.");
      const apres = (c.tiragesRestants ?? 0) + d.tirages;
      if (apres < 0) throw new HttpError(400, "TIRAGES_NEGATIFS", "Le retrait dépasse les tirages restants du forfait.");
      await db.carteLieu.update({ where: { id }, data: { tiragesRestants: apres } });
      const ajout = d.tirages > 0;
      await db.mouvementCarteLieu.create({
        data: {
          carteId: id,
          montantCents: ajout && d.origine === "VENDU" ? (d.prixCents ?? 0) : 0,
          soldeApresCents: c.soldeCents,
          tirages: d.tirages,
          tiragesApres: apres,
          origine: ajout ? d.origine! : null,
          note: d.note || null,
          parId: parDe(req),
        },
      });
      if (ajout) await demarrerValidite(db, [id]);
      return apres;
    });
    res.json({ tiragesRestants: restants });
  })
);

// POST /api/cartes-lieu/:id/desactiver { actif } — désactiver (carte perdue, copiée) ou réactiver
cartesLieuRouter.post(
  "/:id/desactiver",
  requirePerm("cartes_lieu.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    const { actif } = z.object({ actif: z.boolean() }).parse(req.body);
    await carteVisible(req, id);
    await prisma.$transaction(async (db) => {
      const r = await db.carteLieu.updateMany({ where: { id }, data: { desactiveLe: actif ? null : new Date() } });
      if (!r.count) throw new HttpError(404, "INTROUVABLE");
      await tracer(db, [id], actif ? "REACTIVATION" : "DESACTIVATION", parDe(req));
    });
    res.json({ ok: true });
  })
);

export const MOTIFS_REMPLACEMENT = { PERDUE: "perdue", VOLEE: "volée", ABIMEE: "abîmée" } as const;

// Nouvelle carte : une carte en stock (numéro imprimé) ou une carte pas encore enregistrée (UID lu par une borne)
export const corpsRemplacement = z
  .object({
    motif: z.enum(["PERDUE", "VOLEE", "ABIMEE"]),
    numero: z.string().trim().min(1).max(40).optional(),
    uid: uidValide.optional(),
  })
  .refine((d) => !!d.numero !== !!d.uid, { message: "Choisissez la nouvelle carte : son numéro (carte en stock) ou une carte passée à une borne.", path: ["numero"] });

/**
 * Remplacement d'une carte perdue, volée ou abîmée : l'ancienne est désactivée d'abord (verrouillée, elle ne débite plus
 * rien), son solde (part payée et part offerte) et ses réglages passent à la nouvelle, avec la même fin de validité. Le
 * crédit reporté a l'origine REPORT : déjà compté à la vente, il n'entre pas dans le CA.
 */
cartesLieuRouter.post(
  "/:id/remplacer",
  requirePerm("cartes_lieu.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    const d = corpsRemplacement.parse(req.body);
    const numero = d.numero ? lireNumero(d.numero) : null;
    if (d.numero && !numero) throw new HttpError(400, "NUMERO_INVALIDE", "Numéro de carte non reconnu (ex. SZ-004127).");
    const motif = MOTIFS_REMPLACEMENT[d.motif];
    try {
      const r = await prisma.$transaction(async (db) => {
        const [verrou] = await db.$queryRaw<{ id: number }[]>`SELECT id FROM cartes_lieu WHERE id = ${id} FOR UPDATE`;
        if (!verrou) throw new HttpError(404, "INTROUVABLE");
        const a = await db.carteLieu.findUniqueOrThrow({ where: { id } });
        if (a.remplaceeParId) throw new HttpError(409, "DEJA_REMPLACEE", "Cette carte a déjà été remplacée.");
        if (a.lieuId == null) throw new HttpError(409, "EN_STOCK", "Une carte en stock n'a pas de client : pas besoin de la remplacer.");

        const reglages = {
          libelle: a.libelle,
          lieuId: a.lieuId,
          effet: a.effet,
          zone: a.zone,
          plafondJourCents: a.plafondJourCents,
          plafondJourTirages: a.plafondJourTirages,
          plafondJourUtilisations: a.plafondJourUtilisations,
          // Même fin de validité : une carte déclarée perdue ne gagne pas de temps
          expireLe: a.expireLe,
          validiteDuree: a.validiteDuree,
          validiteUnite: a.validiteUnite,
          validiteDebutLe: a.validiteDebutLe,
          validiteFinLe: a.validiteFinLe,
          // Déjà payée (ou activée) : la nouvelle carte marche tout de suite
          activationRequise: false,
          valeurActivationCents: 0,
          origineActivation: null,
          activeeLe: null,
          activeeParId: null,
          soldeCents: a.soldeCents,
          soldeOffertCents: a.soldeOffertCents,
          tiragesRestants: a.tiragesRestants,
          notes: a.notes,
        };

        const existante = await db.carteLieu.findUnique({ where: numero ? { numero } : { uid: d.uid! }, include: { remplace: { select: { id: true } } } });
        let nouvelle: { id: number; numero: number };
        if (existante) {
          if (existante.id === id) throw new HttpError(400, "MEME_CARTE", "Choisissez une autre carte que celle à remplacer.");
          if (existante.lieuId != null || existante.desactiveLe || existante.soldeCents > 0 || (existante.tiragesRestants ?? 0) > 0 || existante.remplaceeParId || existante.remplace)
            throw new HttpError(409, "NOUVELLE_INDISPONIBLE", `La carte ${formatNumero(existante.numero)} doit être en stock, active, sans solde et jamais utilisée pour un remplacement.`);
          await db.$queryRaw`SELECT id FROM cartes_lieu WHERE id = ${existante.id} FOR UPDATE`;
          nouvelle = await db.carteLieu.update({ where: { id: existante.id }, data: reglages, select: { id: true, numero: true } });
        } else {
          if (numero) throw new HttpError(404, "INTROUVABLE", `Aucune carte ne porte le numéro ${formatNumero(numero)}.`);
          nouvelle = await db.carteLieu.create({ data: { ...reglages, uid: d.uid!, jeton: nouveauJeton(), creeParId: parDe(req) }, select: { id: true, numero: true } });
        }

        await db.carteLieu.update({
          where: { id },
          data: { soldeCents: 0, soldeOffertCents: 0, tiragesRestants: a.tiragesRestants == null ? null : 0, desactiveLe: a.desactiveLe ?? new Date(), remplaceeParId: nouvelle.id, motifRemplacement: d.motif },
        });
        if (a.tiragesRestants) {
          await db.mouvementCarteLieu.create({
            data: { carteId: id, montantCents: 0, soldeApresCents: 0, tirages: -a.tiragesRestants, tiragesApres: 0, note: `Carte ${motif}, forfait reporté sur ${formatNumero(nouvelle.numero)}`, parId: parDe(req) },
          });
          await db.mouvementCarteLieu.create({
            data: { carteId: nouvelle.id, montantCents: 0, soldeApresCents: 0, tirages: a.tiragesRestants, tiragesApres: a.tiragesRestants, origine: "REPORT", note: `Forfait reporté de ${formatNumero(a.numero)} (carte ${motif})`, parId: parDe(req) },
          });
        }
        if (a.effet === "DEBITE" && a.soldeCents > 0) {
          await db.mouvementCarteLieu.create({
            data: { carteId: id, montantCents: -a.soldeCents, soldeApresCents: 0, note: `Carte ${motif}, solde reporté sur ${formatNumero(nouvelle.numero)}`, parId: parDe(req) },
          });
          await db.mouvementCarteLieu.create({
            data: { carteId: nouvelle.id, montantCents: a.soldeCents, soldeApresCents: a.soldeCents, origine: "REPORT", note: `Solde reporté de ${formatNumero(a.numero)} (carte ${motif})`, parId: parDe(req) },
          });
        }
        await tracer(db, [id], "REMPLACEE", parDe(req), { numero: formatNumero(nouvelle.numero), motif: d.motif });
        await tracer(db, [nouvelle.id], "REMPLACE", parDe(req), { numero: formatNumero(a.numero), motif: d.motif, lieuId: a.lieuId });
        return { id: nouvelle.id, numero: formatNumero(nouvelle.numero), soldeCents: a.effet === "DEBITE" ? a.soldeCents : 0, tiragesRestants: a.tiragesRestants };
      });
      res.json(r);
    } catch (e) {
      if (d.uid) await refusDoublon(e, d.uid);
      throw e;
    }
  })
);

// POST /api/cartes-lieu/:id/stock { remettreAZero } — retirer la carte de son lieu (§ 3) : retour au stock, refusée par
// toutes les bornes. Le solde est gardé, ou remis à zéro par un retrait tracé.
cartesLieuRouter.post(
  "/:id/stock",
  requirePerm("cartes_lieu.edit"),
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    const { remettreAZero } = z.object({ remettreAZero: z.boolean().default(false) }).parse(req.body);
    await prisma.$transaction(async (db) => {
      const [verrou] = await db.$queryRaw<{ id: number }[]>`SELECT id FROM cartes_lieu WHERE id = ${id} FOR UPDATE`;
      if (!verrou) throw new HttpError(404, "INTROUVABLE");
      const c = await db.carteLieu.findUniqueOrThrow({ where: { id }, select: { lieuId: true, soldeCents: true } });
      if (c.lieuId == null) throw new HttpError(409, "DEJA_EN_STOCK", "Cette carte est déjà en stock.");
      const retire = remettreAZero ? c.soldeCents : 0;
      await db.carteLieu.update({ where: { id }, data: { lieuId: null, ...(retire ? { soldeCents: 0, soldeOffertCents: 0 } : {}) } });
      if (retire > 0)
        await db.mouvementCarteLieu.create({ data: { carteId: id, montantCents: -retire, soldeApresCents: 0, note: "Retour au stock", parId: parDe(req) } });
      await tracer(db, [id], "STOCK", parDe(req), { lieuId: c.lieuId, soldeRetireCents: retire });
    });
    res.json({ ok: true });
  })
);
