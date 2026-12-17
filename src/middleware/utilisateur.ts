import type { NextFunction, Response } from "express";
import type { Prisma, User } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { profilApporteur } from "../permissions/droitsProfils.js";
import { HttpError } from "../lib/http.js";
import type { AuthRequest } from "./auth.js";
import { peutVoirTout, profilsDuJeton } from "./permissions.js";

export interface UtilisateurRequest extends AuthRequest {
  /**
   * L'utilisateur de la Régie. Les droits viennent du gateway Konitys (requirePerm, userCan) ;
   * `role` n'autorise plus rien (colonne gardée, plus mise à jour). `voitTousLieux` : droit lieux.view_any (mode fermé).
   * `lieuIds` : les lieux auxquels un client a accès (page Utilisateurs) ; son périmètre sans lieux.view_any.
   */
  utilisateur?: Pick<User, "id" | "email" | "nom" | "prenom" | "role"> & {
    voitTousLieux: boolean;
    lieuIds: number[];
    /** KONITYS : salarié ; REGIE : client de la Régie (realm « regie »), limité aux lieux de son entreprise */
    compte?: User["compte"];
    entrepriseId?: number | null;
    /** Compte régie : profil de l'Admin Panel qui fait ses droits */
    profilId?: number | null;
    /** Compte client : profils cochés */
    profilIds?: number[];
    /** Compte régie : profils ajoutés au sien (client qui est aussi apporteur : le profil apporteur, 03/12/2026) */
    profilsEnPlus?: number[];
  };
  /**
   * Salarié connecté à la place du compte client `utilisateur` (en-tête X-Regie-Comme, 09/12/2026) : celui qui agit
   * vraiment. Absent hors de ce cas. La requête est alors traitée comme celle du client : ses droits, ses lieux.
   */
  connectePar?: { id: number; email: string; nom: string; prenom: string };
}

export const authDesactivee = () => !process.env.KEYCLOAK_URL && process.env.NODE_ENV !== "production";

const champs = {
  id: true, email: true, nom: true, prenom: true, telephone: true, role: true, isActive: true, keycloakSub: true, photoVerifieeLe: true, plateformeUserId: true,
  profilsHub: true, adminPlateforme: true, accesLieux: { select: { lieuId: true } }, compte: true, entrepriseId: true, profilId: true, profilIds: true,
} as const;

/** L'utilisateur de la requête : ses lieux (accès client) à plat, et son périmètre */
const avecPerimetre = <U extends { accesLieux?: { lieuId: number }[] }>(u: U, voitTousLieux: boolean) => {
  const { accesLieux, ...reste } = u;
  // Tests sans base : le Prisma simulé rend l'utilisateur sans ses lieux
  return { ...reste, lieuIds: (accesLieux ?? []).map((a) => a.lieuId), voitTousLieux };
};

// Photo du compte sur la plateforme Konitys (celle de l'en-tête), relevée au plus toutes les 12 h
const GATEWAY_KONITYS = (process.env.KONITYS_GATEWAY_URL || "https://plateform-gateway.orkessi.com").replace(/\/+$/, "");
const PLATEFORME_KONITYS = (process.env.KONITYS_PLATEFORME_URL || "https://plateform.orkessi.com").replace(/\/+$/, "");
const PHOTO_VALIDE_MS = 12 * 3_600_000;

/** Identifiant de l'utilisateur sur la plateforme d'après la réponse de /api/users/me, ou null */
export function idPlateforme(reponse: unknown): number | null {
  const r = reponse as { data?: { data?: { id?: unknown }; id?: unknown }; id?: unknown } | null;
  const id = Number((r?.data?.data ?? r?.data ?? r)?.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// Champs possibles du téléphone dans la fiche Hub (le nom exact n'est pas documenté) ; réglable si besoin
const CHAMPS_TELEPHONE = () =>
  (process.env.KONITYS_CHAMPS_TELEPHONE || "telephone,tel,phone,phone_number,mobile,portable,telephone_portable,telephone_mobile")
    .split(/[,;\s]+/)
    .filter(Boolean);

/**
 * Téléphone de la fiche Hub (/api/users/me), pour les alertes SMS : Keycloak et le Hub ont les mêmes utilisateurs,
 * le Hub est la source. Null s'il n'y en a pas (le numéro déjà connu est alors gardé).
 */
export function telephoneHub(reponse: unknown): string | null {
  const r = reponse as { data?: { data?: Record<string, unknown> } & Record<string, unknown> } & Record<string, unknown>;
  const d = (r?.data?.data ?? r?.data ?? r) as Record<string, unknown> | undefined;
  for (const champ of CHAMPS_TELEPHONE()) {
    const v = d?.[champ];
    if (typeof v === "string" && v.replace(/\D/g, "").length >= 6) return v.trim();
  }
  return null;
}

/** URL de la photo d'après la réponse de /api/users/me de la plateforme (photo_nom), ou null */
export function urlPhotoKonitys(reponse: unknown, base = PLATEFORME_KONITYS): string | null {
  const r = reponse as { data?: { data?: { photo_nom?: unknown }; photo_nom?: unknown }; photo_nom?: unknown } | null;
  const d = r?.data?.data ?? r?.data ?? r;
  const nom = (d as { photo_nom?: unknown } | undefined)?.photo_nom;
  return typeof nom === "string" && nom.trim() ? `${base}/uploads/contacts/${encodeURIComponent(nom.trim())}` : null;
}

/** Relève la photo du compte avec le jeton de la personne, sans retarder la requête ; une panne de la plateforme ne bloque rien */
function releverPhoto(userId: number, autorisation: string) {
  fetch(`${GATEWAY_KONITYS}/api/users/me`, { headers: { Authorization: autorisation }, signal: AbortSignal.timeout(5000) })
    .then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const moi = await r.json();
      const plateformeUserId = idPlateforme(moi);
      const telephone = telephoneHub(moi);
      await prisma.user.update({
        where: { id: userId },
        data: {
          photoUrl: urlPhotoKonitys(moi),
          photoVerifieeLe: new Date(),
          ...(plateformeUserId ? { plateformeUserId } : {}),
          ...(telephone ? { telephone } : {}),
        },
      });
    })
    .catch(async (err) => {
      console.warn("Photo du compte Konitys non relevée :", (err as Error).message);
      // On réessaiera dans 12 h, pas à chaque requête
      await prisma.user.update({ where: { id: userId }, data: { photoVerifieeLe: new Date() } }).catch(() => undefined);
    });
}

/** Identité tenue dans Keycloak (nom, prénom, téléphone) : Régie la recopie, ne la modifie jamais. Seuls les champs présents dans le jeton. */
export function identiteKeycloak(jeton: AuthRequest["user"]): { nom?: string; prenom?: string; telephone?: string } {
  const t = (v?: string) => v?.trim() || undefined;
  return Object.fromEntries(
    Object.entries({ nom: t(jeton?.family_name), prenom: t(jeton?.given_name), telephone: t(jeton?.phone_number) }).filter(([, v]) => v !== undefined)
  );
}

/**
 * Associe le compte Keycloak à un utilisateur de l'application (créé à sa première connexion).
 * Ce qu'il peut faire vient des droits Konitys (gateway, /api/permissions/me), pas d'un rôle de la Régie
 * (docs/PERMISSIONS_APP_INTEGRATION.md). Un compte désactivé dans la page Utilisateurs n'entre plus.
 */
export async function utilisateurCourant(req: UtilisateurRequest, res: Response, next: NextFunction) {
  try {
    if (authDesactivee()) {
      // Dev / tests sans Keycloak : admin par défaut, ou un utilisateur précis via X-Dev-Utilisateur
      const email = req.header("X-Dev-Utilisateur")?.toLowerCase();
      if (!email) {
        // Utilisateur réel en base : les actions tracées (corrections, contrats) y font référence
        const dev = await prisma.user.upsert({
          where: { compte_email: { compte: "KONITYS", email: "dev@local" } },
          update: {},
          create: { email: "dev@local", nom: "Développeur", prenom: "", role: "ADMIN" },
          select: champs,
        });
        req.utilisateur = avecPerimetre(dev, true);
        return await suiteSalarie(req, res, next);
      }
      if (req.realm === "regie") return await compteRegie(req, res, next, email);
      const u = await prisma.user.findUnique({ where: { compte_email: { compte: "KONITYS", email } }, select: champs });
      if (!u?.isActive) return res.status(403).json({ error: "ACCES_NON_ACCORDE" });
      // Périmètre comme avec Keycloak : « tous » sans X-Dev-Droits, sinon selon lieux.view_any (droits simulés)
      req.utilisateur = avecPerimetre(u, await peutVoirTout(req, "lieux.view_any"));
      return await suiteSalarie(req, res, next);
    }

    if (req.realm === "regie") return await compteRegie(req, res, next);

    const sub = req.user?.sub;
    // Sans le scope "email" sur le client Keycloak, le jeton n'a pas de champ email :
    // on se rabat sur l'identifiant de connexion s'il s'agit d'une adresse e-mail.
    const identifiant = req.user?.preferred_username;
    const email = (req.user?.email ?? (identifiant?.includes("@") ? identifiant : undefined))?.toLowerCase();
    if (!sub) return res.status(401).json({ error: "Token invalide" });

    let u = await prisma.user.findUnique({ where: { compte_keycloakSub: { compte: "KONITYS", keycloakSub: sub } }, select: champs });

    // Première connexion : rattachement par e-mail à un utilisateur ajouté par un admin, sinon création
    if (!u && email) {
      const parEmail = await prisma.user.findUnique({ where: { compte_email: { compte: "KONITYS", email } }, select: champs });
      if (parEmail && !parEmail.keycloakSub) {
        u = await prisma.user.update({ where: { id: parEmail.id }, data: { keycloakSub: sub }, select: champs });
      } else if (!parEmail) {
        u = await prisma.user.create({
          data: {
            email,
            keycloakSub: sub,
            nom: req.user?.family_name ?? email,
            prenom: req.user?.given_name ?? "",
          },
          select: champs,
        });
      }
    }

    // Nom, prénom et téléphone suivent Keycloak à chaque connexion
    const identite = identiteKeycloak(req.user);
    if (u && (Object.keys(identite) as (keyof typeof identite)[]).some((k) => u![k] !== identite[k])) {
      u = await prisma.user.update({ where: { id: u.id }, data: identite, select: champs });
    }

    if (!u || !u.isActive) {
      console.warn(
        `Accès refusé à ${email ?? "(pas d'e-mail dans le jeton)"} : ${u ? "compte désactivé" : "compte sans e-mail, ou e-mail déjà rattaché à un autre compte Keycloak"}`
      );
      return res.status(403).json({
        error: "ACCES_NON_ACCORDE",
        message: "Votre compte n'a pas accès à cette application. Demandez à un administrateur de vous ajouter.",
        email,
      });
    }
    // Photo et identifiant plateforme : toutes les 12 h, ou 10 min tant que l'identifiant manque
    const autorisation = req.header("authorization");
    if (autorisation?.startsWith("Bearer ") && (!u.photoVerifieeLe || Date.now() - u.photoVerifieeLe.getTime() > (u.plateformeUserId ? PHOTO_VALIDE_MS : 10 * 60_000))) {
      u = { ...u, photoVerifieeLe: new Date() };
      releverPhoto(u.id, autorisation);
    }
    // Profils Konitys et statut admin, pour la page Utilisateurs (affichage seulement), écrits s'ils ont changé
    const p = await profilsDuJeton(req);
    if (p && (p.admin !== u.adminPlateforme || p.profils.join(",") !== u.profilsHub.join(","))) {
      await prisma.user.update({ where: { id: u.id }, data: { profilsHub: p.profils, adminPlateforme: p.admin, profilsRelevesLe: new Date() } });
    }
    // Périmètre des données : décidé une fois par requête, en mode fermé (gateway muet → ses lieux seulement)
    req.utilisateur = avecPerimetre(u, await peutVoirTout(req, "lieux.view_any"));
    await suiteSalarie(req, res, next);
  } catch (err) {
    next(err);
  }
}

/**
 * Lieux ouverts à un compte régie : ceux cochés pour lui parmi les lieux de son entreprise ; aucun coché = tous les
 * lieux de l'entreprise. Un lieu retiré de l'entreprise n'est plus visible, même s'il reste coché.
 */
export function lieuxDuCompteRegie(cochés: number[], lieuxEntreprise: number[]): number[] {
  const entreprise = new Set(lieuxEntreprise);
  return cochés.length ? cochés.filter((id) => entreprise.has(id)) : [...entreprise];
}

/**
 * Compte régie admis : actif, et dans une entreprise active ; ou apporteur d'affaires (03/12/2026) : sans entreprise,
 * avec le profil REGIE_PROFIL_APPORTEUR. Tout le reste est refusé.
 */
export function compteRegieAdmis(
  u: { isActive: boolean; entrepriseId: number | null; profilId: number | null; entreprise: { actif: boolean } | null },
  apporteur = profilApporteur()
): boolean {
  if (!u.isActive) return false;
  if (u.entrepriseId !== null) return Boolean(u.entreprise?.actif);
  return apporteur !== null && u.profilId === apporteur;
}

/**
 * Client d'une entreprise qui est aussi apporteur d'affaires (03/12/2026) : tant qu'il a au moins un lieu d'apport, les
 * droits du profil apporteur s'ajoutent à ceux de son profil client (« Mes apports » en plus de ses lieux).
 */
async function profilsEnPlusRegie(u: { id: number; entrepriseId: number | null; profilId: number | null }): Promise<number[]> {
  const p = profilApporteur();
  if (!p || u.entrepriseId === null || u.profilId === p) return [];
  const apports = await prisma.apporteurLieu.count({ where: { userId: u.id, lieu: { supprimeLe: null } } });
  return apports ? [p] : [];
}

const REFUS_REGIE = {
  error: "ACCES_NON_ACCORDE",
  message: "Votre compte client n'a pas (ou plus) accès à la Régie. Contactez l'administrateur de votre entreprise ou Selfizee.",
};

/**
 * Compte client de la Régie (realm « regie », option 2 du 20/11/2026). Jamais créé à la connexion : seulement les
 * comptes invités depuis la Régie (entreprise ou client admin). Rattaché par e-mail à sa première connexion. Pas de
 * photo, de profils ni de notifications de la plateforme : le gateway ne connaît pas ces comptes.
 */
async function compteRegie(req: UtilisateurRequest, res: Response, next: NextFunction, emailDev?: string) {
  const sub = req.user?.sub;
  const identifiant = req.user?.preferred_username;
  const email = (emailDev ?? req.user?.email ?? (identifiant?.includes("@") ? identifiant : undefined))?.toLowerCase();
  const select = SELECT_REGIE;
  let u = sub ? await prisma.user.findUnique({ where: { compte_keycloakSub: { compte: "REGIE", keycloakSub: sub } }, select }) : null;
  if (!u && email) {
    u = await prisma.user.findUnique({ where: { compte_email: { compte: "REGIE", email } }, select });
    if (u && sub && !u.keycloakSub) u = await prisma.user.update({ where: { id: u.id }, data: { keycloakSub: sub }, select });
    else if (u && sub && u.keycloakSub !== sub) u = null; // e-mail déjà rattaché à un autre compte Keycloak
  }
  if (!u || !compteRegieAdmis(u)) {
    console.warn(`Accès client refusé à ${email ?? "(pas d'e-mail)"} : ${!u ? "compte inconnu" : !u.isActive ? "compte désactivé" : "entreprise inactive ou absente"}`);
    return res.status(403).json({ ...REFUS_REGIE, email });
  }
  if (!emailDev) {
    const identite = identiteKeycloak(req.user);
    if ((Object.keys(identite) as (keyof typeof identite)[]).some((k) => u![k] !== identite[k])) {
      await prisma.user.update({ where: { id: u.id }, data: identite });
      Object.assign(u, identite);
    }
  }
  await poserCompteRegie(req, u);
  next();
}

const SELECT_REGIE = { ...champs, entreprise: { select: { actif: true, lieux: { where: { supprimeLe: null }, select: { id: true } } } } } as const;

/** Le compte régie devient l'utilisateur de la requête : ses lieux (ceux de son entreprise qui lui sont ouverts), jamais « tous » */
async function poserCompteRegie(req: UtilisateurRequest, u: Prisma.UserGetPayload<{ select: typeof SELECT_REGIE }>) {
  const { entreprise, accesLieux, ...reste } = u;
  const profilsEnPlus = await profilsEnPlusRegie(u);
  req.utilisateur = { ...reste, profilsEnPlus, voitTousLieux: false, lieuIds: entreprise ? lieuxDuCompteRegie(accesLieux.map((a) => a.lieuId), entreprise.lieux.map((l) => l.id)) : [] };
}

// ─── Connexion à la place d'un compte client (09/12/2026) ───────────────────────────────────────────────────────────
// Un salarié garde sa propre connexion (jeton du realm konitys) et demande, par l'en-tête X-Regie-Comme: <id du compte>,
// à être traité comme ce compte client : mêmes droits (ses profils), mêmes lieux, mêmes écrans. Rien ne passe par
// Keycloak : pas de mot de passe du client, pas de session à son nom. Trois garde-fous :
//  - le droit entreprises.se_connecter_comme, en mode fermé (gateway muet : refus), vérifié à chaque requête ;
//  - le compte visé doit pouvoir entrer lui-même (actif, entreprise active) ;
//  - chaque modification réussie est notée dans le journal d'audit au nom du salarié.

export const EN_TETE_COMME = "x-regie-comme";
export const DROIT_COMME = "entreprises.se_connecter_comme";

/** Id du compte demandé par l'en-tête, ou null s'il n'est pas un entier positif */
export function compteDemande(valeur: string | undefined): number | null {
  const v = valeur?.trim() ?? "";
  if (!/^[1-9]\d{0,8}$/.test(v)) return null;
  return Number(v);
}

/** Le droit de se connecter à la place d'un compte client : jamais accordé par défaut (gateway muet, compte client) */
export const peutSeConnecterComme = (req: UtilisateurRequest) => peutVoirTout(req, DROIT_COMME);

const refusComme = (message: string) => ({ error: "CONNEXION_COMME_REFUSEE", message });

/** Suite de l'authentification d'un salarié : s'il le demande et qu'il en a le droit, la requête devient celle du client */
async function suiteSalarie(req: UtilisateurRequest, res: Response, next: NextFunction) {
  const demande = req.header(EN_TETE_COMME);
  // Un compte client ne se connecte jamais à la place d'un autre
  if (!demande || req.realm === "regie") return next();
  const salarie = req.utilisateur!;
  const compteId = compteDemande(demande);
  if (!compteId || !(await peutSeConnecterComme(req))) {
    console.warn(`Connexion à la place du compte ${compteId ?? "(en-tête invalide)"} refusée à ${salarie.email}`);
    return res.status(403).json(refusComme("Vous n'avez pas le droit de vous connecter à la place d'un compte client."));
  }
  const u = await prisma.user.findUnique({ where: { id: compteId }, select: SELECT_REGIE });
  if (!u || u.compte !== "REGIE" || !compteRegieAdmis(u)) {
    return res.status(403).json(refusComme("Ce compte client n'existe plus, ou n'a plus accès à la Régie (compte ou entreprise désactivé)."));
  }
  req.connectePar = { id: salarie.id, email: salarie.email, nom: salarie.nom, prenom: salarie.prenom };
  req.realm = "regie";
  await poserCompteRegie(req, u);
  // Trace : ce qui a été modifié à la place du client, au nom du salarié (les routes, elles, notent le client)
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    const chemin = req.originalUrl.split("?")[0];
    res.on("finish", () => {
      if (res.statusCode >= 400) return;
      prisma.auditLog
        .create({ data: { userId: salarie.id, entite: "compte_client", entiteId: String(u.id), action: "ACTION_A_LA_PLACE", apres: { compte: nomDuCompte(u), methode: req.method, chemin } } })
        .catch((err) => console.error("Trace d'une action à la place d'un client non écrite :", err));
    });
  }
  next();
}

/** « Prénom Nom (e-mail) », pour le journal d'audit */
export function nomDuCompte(c: { prenom: string; nom: string; email: string }): string {
  const nom = [c.prenom, c.nom].filter(Boolean).join(" ");
  return nom ? `${nom} (${c.email})` : c.email;
}

/**
 * Périmètre des lieux visibles par l'utilisateur (droits lieux.view_any / lieux.view_own, 3.8) :
 * null = tous ; sinon « les siens » : les lieux auxquels il a accès (client, un ou plusieurs lieux rattachés
 * dans la page Utilisateurs) s'il en a, sinon ceux dont il est le commercial.
 */
export function perimetreLieux(u: UtilisateurRequest["utilisateur"]): { commercialId?: number; lieuIds?: number[] } | null {
  if (!u) throw new HttpError(401, "NON_AUTHENTIFIE");
  if (u.voitTousLieux) return null;
  // Compte régie : ses lieux seulement, même s'il n'en a aucun (jamais « ceux dont il est le commercial »)
  if (u.compte === "REGIE") return { lieuIds: u.lieuIds };
  return u.lieuIds.length ? { lieuIds: u.lieuIds } : { commercialId: u.id };
}

/** Vérifie que l'utilisateur peut voir ce lieu (404 sinon, pour ne pas révéler son existence). */
export async function verifierAccesLieu(u: UtilisateurRequest["utilisateur"], lieuId: number) {
  const p = perimetreLieux(u);
  if (!p) return;
  if (p.lieuIds) {
    if (!p.lieuIds.includes(lieuId)) throw new HttpError(404, "INTROUVABLE");
    return;
  }
  const lieu = await prisma.lieu.findUnique({ where: { id: lieuId }, select: { commercialId: true } });
  if (!lieu || lieu.commercialId !== p.commercialId) throw new HttpError(404, "INTROUVABLE");
}
