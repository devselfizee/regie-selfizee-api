import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { asynchrone, HttpError } from "../lib/http.js";
import { perimetreLieux, type UtilisateurRequest } from "../middleware/utilisateur.js";
import { requirePerm } from "../middleware/permissions.js";
import { configMqtt, mqttActif } from "../mqtt/config.js";
import { activerCompte, creerCompteAppareil, reinitialiserMotDePasse } from "../mqtt/comptes.js";
import { IDENTIFIANT, nomCompte, typePrisma } from "../mqtt/sujets.js";

// MQTT dans la Régie (document de Sébastien du 30/11/2026), première livraison : état en direct, événements et
// comptes des appareils d'une borne. Le mot de passe d'un compte n'est affiché qu'une fois, jamais gardé.
export const mqttBornesRouter = Router();
export const mqttRouter = Router();

const voir = requirePerm("supervision.view");
const gerer = requirePerm("mqtt.manage");

const ligneCompte = (c: Prisma.CompteMqttGetPayload<object>) => ({
  id: c.id,
  compte: c.compte,
  type: c.type,
  actif: c.actif,
  creeLe: c.creeLe,
  motDePasseLe: c.motDePasseLe,
  desactiveLe: c.desactiveLe,
});

const ligneEtat = (e: Prisma.EtatAppareilGetPayload<object>) => ({
  cle: e.cle,
  type: e.type,
  identifiant: e.identifiant,
  borneId: e.borneId,
  enLigne: e.enLigne,
  etat: e.etat,
  telemetrie: e.telemetrie,
  etatRecuLe: e.etatRecuLe,
  telemetrieRecueLe: e.telemetrieRecueLe,
});

async function borneOu404(id: number) {
  const b = await prisma.borne.findFirst({ where: { id, supprimeLe: null }, select: { id: true, identifiant: true } });
  if (!b) throw new HttpError(404, "INTROUVABLE");
  return b;
}

async function audit(req: UtilisateurRequest, compteId: number, action: string, apres: Record<string, unknown>) {
  // Jamais le mot de passe ici
  await prisma.auditLog.create({
    data: { userId: req.utilisateur?.id ?? null, entite: "compte_mqtt", entiteId: String(compteId), action, apres: apres as Prisma.InputJsonValue },
  });
}

// GET /api/bornes/:id/mqtt — comptes de la borne (borne, agent, routeur), leurs états, 50 derniers événements
mqttBornesRouter.get(
  "/:id/mqtt",
  voir,
  asynchrone(async (req, res) => {
    const b = await borneOu404(Number(req.params.id));
    const [comptes, etats, evenements] = await Promise.all([
      prisma.compteMqtt.findMany({ where: { borneId: b.id }, orderBy: { type: "asc" } }),
      prisma.etatAppareil.findMany({ where: { borneId: b.id }, orderBy: { type: "asc" } }),
      prisma.evenementAppareil.findMany({ where: { borneId: b.id }, orderBy: { recuLe: "desc" }, take: 50 }),
    ]);
    res.json({
      actif: mqttActif(),
      broker: configMqtt().urlAppareils || null,
      comptes: comptes.map(ligneCompte),
      etats: etats.map(ligneEtat),
      evenements: evenements.map((e) => ({ id: String(e.id), type: e.type, contenu: e.contenu, recuLe: e.recuLe })),
    });
  })
);

// POST /api/bornes/:id/mqtt/comptes { type } — crée le compte <type>-<identifiant> ; mot de passe renvoyé une fois
mqttBornesRouter.post(
  "/:id/mqtt/comptes",
  gerer,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const { type } = z.object({ type: z.enum(["borne", "agent", "routeur"]) }).parse(req.body);
    const b = await borneOu404(Number(req.params.id));
    if (!IDENTIFIANT.test(b.identifiant))
      throw new HttpError(400, "IDENTIFIANT_MQTT", `L'identifiant ${b.identifiant} ne convient pas à MQTT (lettres, chiffres, tirets, 32 au plus)`);
    const compte = nomCompte(type, b.identifiant);
    if (await prisma.compteMqtt.findUnique({ where: { compte }, select: { id: true } }))
      throw new HttpError(409, "COMPTE_EXISTE", `Le compte ${compte} existe déjà : réinitialisez son mot de passe`);
    const cree = await creerCompteAppareil(type, b.identifiant);
    const c = await prisma.compteMqtt.create({
      data: { compte, type: typePrisma(type), identifiant: b.identifiant, borneId: b.id, creeParId: req.utilisateur?.id ?? null },
    });
    await audit(req, c.id, "CREATION", { compte, borneId: b.id });
    res.status(201).json({ ...ligneCompte(c), motDePasse: cree.motDePasse, broker: configMqtt().urlAppareils || null });
  })
);

async function compteOu404(id: number) {
  const c = await prisma.compteMqtt.findUnique({ where: { id } });
  if (!c) throw new HttpError(404, "INTROUVABLE");
  return c;
}

// POST /api/mqtt/comptes/:id/reinitialiser — nouveau mot de passe, renvoyé une fois ; l'ancien ne marche plus
mqttRouter.post(
  "/comptes/:id/reinitialiser",
  gerer,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const c = await compteOu404(Number(req.params.id));
    const motDePasse = await reinitialiserMotDePasse(c.compte);
    const maj = await prisma.compteMqtt.update({ where: { id: c.id }, data: { motDePasseLe: new Date() } });
    await audit(req, c.id, "REINITIALISATION", { compte: c.compte });
    res.json({ ...ligneCompte(maj), motDePasse, broker: configMqtt().urlAppareils || null });
  })
);

// POST /api/mqtt/comptes/:id/desactiver | /reactiver — appareil perdu, volé ou retiré ; réversible
for (const [chemin, actif] of [["desactiver", false], ["reactiver", true]] as const) {
  mqttRouter.post(
    `/comptes/:id/${chemin}`,
    gerer,
    asynchrone<UtilisateurRequest>(async (req, res) => {
      const c = await compteOu404(Number(req.params.id));
      await activerCompte(c.compte, actif);
      const maj = await prisma.compteMqtt.update({ where: { id: c.id }, data: { actif, desactiveLe: actif ? null : new Date() } });
      await audit(req, c.id, actif ? "REACTIVATION" : "DESACTIVATION", { compte: c.compte });
      res.json(ligneCompte(maj));
    })
  );
}

// GET /api/mqtt/etats — état en direct de tous les appareils (Live monitoring)
mqttRouter.get(
  "/etats",
  voir,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    // Client ou commercial (Live monitoring) : seulement les appareils des bornes installées en ce moment dans ses lieux
    const p = perimetreLieux(req.utilisateur);
    const maintenant = new Date();
    const etats = await prisma.etatAppareil.findMany({
      where: p
        ? {
            borne: {
              affectations: {
                some: {
                  debut: { lte: maintenant },
                  OR: [{ fin: null }, { fin: { gt: maintenant } }],
                  lieu: { supprimeLe: null, ...(p.lieuIds ? { id: { in: p.lieuIds } } : { commercialId: p.commercialId }) },
                },
              },
            },
          }
        : {},
      orderBy: { cle: "asc" },
    });
    res.json({ actif: mqttActif(), etats: etats.map(ligneEtat) });
  })
);
