import { randomBytes } from "node:crypto";
import mqtt, { type MqttClient } from "mqtt";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { lever, resoudre } from "../alertes/evaluation.js";
import { notifierAlertes } from "../alertes/notifications.js";
import { configMqtt, mqttActif } from "./config.js";
import { analyserSujet, cleEtat, RATTACHES_A_LA_BORNE, typePrisma, type TypeSujet } from "./sujets.js";
import { boucleDepuisEtat, boucleDepuisEvenement, DELAI_HORS_LIGNE_MS, estEnLigne, lireJson, SURVEILLES_HORS_LIGNE } from "./decisions.js";

// Collecteur MQTT (document de Sébastien du 30/11/2026) : compte parc-lecture, abonné aux sujets etat, telemetrie et
// evenement de tout le parc. Enregistre le dernier état, la dernière télémétrie et les événements (90 jours), et lève
// tout de suite les alertes « hors ligne » et « plante en boucle ». Une erreur ici ne fait jamais tomber l'API.
// Une seule instance de l'API doit le faire tourner (comme les autres tâches de fond).

let client: MqttClient | null = null;
const horsLigneEnAttente = new Map<string, NodeJS.Timeout>();

export function demarrerCollecteur() {
  if (!mqttActif() || client) return;
  const c = configMqtt();
  // Identifiant stable par instance : le broker remplace une ancienne connexion du même nom
  const clientId = `regie-collecteur-${process.env.HOSTNAME ?? randomBytes(4).toString("hex")}`;
  client = mqtt.connect(c.url, {
    clientId,
    username: c.lecture.username,
    password: c.lecture.password,
    reconnectPeriod: 5_000,
    connectTimeout: 15_000,
    keepalive: 60,
    clean: true,
  });
  client.on("connect", () => {
    console.log("MQTT : collecteur connecté");
    client?.subscribe(
      { "selfizee/+/+/etat": { qos: 1 }, "selfizee/+/+/evenement": { qos: 1 }, "selfizee/+/+/telemetrie": { qos: 0 } },
      (err) => err && console.error("MQTT : abonnement refusé :", err.message)
    );
  });
  client.on("error", (err) => console.error("MQTT : collecteur :", err.message));
  client.on("message", (sujet, corps) => {
    traiterMessage(sujet, corps).catch((err) => console.error(`MQTT : message ${sujet} non traité :`, err));
  });
}

export function arreterCollecteur() {
  for (const t of horsLigneEnAttente.values()) clearTimeout(t);
  horsLigneEnAttente.clear();
  client?.end(true);
  client = null;
}

/** Borne de la Régie d'un appareil (même identifiant), et son lieu actuel */
async function borneDe(type: TypeSujet, identifiant: string) {
  if (!RATTACHES_A_LA_BORNE.includes(type)) return null;
  const maintenant = new Date();
  return prisma.borne.findFirst({
    where: { identifiant, supprimeLe: null },
    select: {
      id: true,
      identifiant: true,
      affectations: {
        where: { debut: { lte: maintenant }, OR: [{ fin: null }, { fin: { gt: maintenant } }], lieu: { supprimeLe: null, statut: "ACTIF" } },
        take: 1,
        select: { lieu: { select: { id: true, enseigne: true } } },
      },
    },
  });
}

export async function traiterMessage(sujet: string, corps: Buffer) {
  const s = analyserSujet(sujet);
  if (!s || (s.canal !== "etat" && s.canal !== "evenement" && s.canal !== "telemetrie")) return;
  const json = lireJson(corps);
  if (!json) return console.warn(`MQTT : ${sujet} ignoré (vide, trop gros ou JSON illisible)`);
  const borne = await borneDe(s.type, s.identifiant);
  const cle = cleEtat(s.type, s.identifiant);
  const commun = { type: typePrisma(s.type), identifiant: s.identifiant, borneId: borne?.id ?? null };
  const maintenant = new Date();

  if (s.canal === "telemetrie") {
    await prisma.etatAppareil.upsert({
      where: { cle },
      create: { cle, ...commun, enLigne: true, telemetrie: json as Prisma.InputJsonValue, telemetrieRecueLe: maintenant },
      update: { borneId: commun.borneId, telemetrie: json as Prisma.InputJsonValue, telemetrieRecueLe: maintenant },
    });
    return;
  }

  if (s.canal === "evenement") {
    await prisma.evenementAppareil.create({ data: { ...commun, contenu: json as Prisma.InputJsonValue, recuLe: maintenant } });
    const d = boucleDepuisEvenement(s.type, json);
    if (borne && d === "lever") {
      const lieu = borne.affectations[0]?.lieu;
      const a = await lever(
        {
          type: "APPLI_PLANTE_EN_BOUCLE",
          niveau: "CRITIQUE",
          borneId: borne.id,
          lieuId: lieu?.id,
          message: `${borne.identifiant}${lieu ? ` (${lieu.enseigne})` : ""} : l'appli de la borne plante en boucle${typeof json.message === "string" ? ` (${json.message.slice(0, 200)})` : ""}`,
          valeurs: { evenement: json },
        },
        maintenant
      );
      if (a) await notifierAlertes([a]);
    } else if (borne && d === "resoudre") {
      await resoudre("APPLI_PLANTE_EN_BOUCLE", { borneId: borne.id }, "L'appli tourne de nouveau normalement (agent de la borne)", maintenant);
    }
    return;
  }

  // etat (retenu) : en ligne, ou testament publié par le broker à la coupure
  const enLigne = estEnLigne(json);
  await prisma.etatAppareil.upsert({
    where: { cle },
    create: { cle, ...commun, enLigne, etat: json as Prisma.InputJsonValue, etatRecuLe: maintenant },
    update: { borneId: commun.borneId, enLigne, etat: json as Prisma.InputJsonValue, etatRecuLe: maintenant },
  });
  if (!borne) return;
  if (boucleDepuisEtat(s.type, json) === "resoudre")
    await resoudre("APPLI_PLANTE_EN_BOUCLE", { borneId: borne.id }, "L'appli tourne sans redémarrage depuis une heure (agent de la borne)", maintenant);
  if (!SURVEILLES_HORS_LIGNE.includes(s.type)) return;

  const attente = horsLigneEnAttente.get(cle);
  if (enLigne) {
    if (attente) clearTimeout(attente), horsLigneEnAttente.delete(cle);
    await resoudre("APPAREIL_HORS_LIGNE", { borneId: borne.id }, `De nouveau en ligne (${s.type})`, maintenant);
    return;
  }
  // Coupure : on attend quelques minutes (un redémarrage ou un réseau qui saute ne dit rien), puis on relit l'état
  if (attente) return;
  horsLigneEnAttente.set(
    cle,
    setTimeout(() => {
      horsLigneEnAttente.delete(cle);
      leverHorsLigne(cle, s.type, borne.id).catch((err) => console.error(`MQTT : alerte hors ligne ${cle} :`, err));
    }, DELAI_HORS_LIGNE_MS)
  );
}

async function leverHorsLigne(cle: string, type: TypeSujet, borneId: number) {
  const etat = await prisma.etatAppareil.findUnique({ where: { cle }, select: { enLigne: true, etatRecuLe: true } });
  if (!etat || etat.enLigne) return;
  // Seulement une borne installée dans un lieu actif
  const borne = await borneDe(type, cle.split("/")[1]);
  const lieu = borne?.affectations[0]?.lieu;
  if (!borne || !lieu) return;
  const maintenant = new Date();
  const a = await lever(
    {
      type: "APPAREIL_HORS_LIGNE",
      niveau: "WARNING",
      borneId,
      lieuId: lieu.id,
      message: `${borne.identifiant} (${lieu.enseigne}) : ${type === "agent" ? "le PC de la borne" : "l'appli de la borne"} ne répond plus (connexion MQTT coupée)`,
      valeurs: { appareil: cle, coupeeDepuis: etat.etatRecuLe },
    },
    maintenant
  );
  if (a) await notifierAlertes([a]);
}

/** Événements de plus de 90 jours supprimés (document : télémétrie et événements gardés 90 jours) */
export async function purgerEvenementsAppareils(maintenant = new Date()) {
  const { count } = await prisma.evenementAppareil.deleteMany({ where: { recuLe: { lt: new Date(maintenant.getTime() - 90 * 86_400_000) } } });
  return count;
}
