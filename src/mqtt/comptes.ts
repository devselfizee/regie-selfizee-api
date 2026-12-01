import { randomBytes, randomUUID } from "node:crypto";
import mqtt from "mqtt";
import { HttpError } from "../lib/http.js";
import { configMqtt, mqttActif } from "./config.js";
import { aclsAppareil, nomCompte, type TypeSujet } from "./sujets.js";

// Comptes des appareils sur le broker (document de Sébastien du 30/11/2026), par le compte parc-admin et l'API
// d'administration du plugin dynamic security : messages sur $CONTROL/dynamic-security/v1, réponses sur …/response.
// Le mot de passe est tiré ici, renvoyé une seule fois à l'écran ; il n'est jamais gardé en base ni écrit au journal.

const SUJET = "$CONTROL/dynamic-security/v1";
const REPONSE = `${SUJET}/response`;
const DELAI_MS = 10_000;

type Commande = Record<string, unknown> & { command: string };

/** 32 lettres et chiffres tirés au hasard (comme le script du broker) */
export function motDePasseMqtt(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const octets = randomBytes(64);
  let s = "";
  // 248 = plus grand multiple de 62 sous 256 : pas de biais
  for (const o of octets) if (o < 248 && s.length < 32) s += alphabet[o % 62];
  return s.length === 32 ? s : motDePasseMqtt();
}

/** Envoie des commandes au plugin et attend leurs réponses ; HttpError 502 si l'une échoue */
async function administrer(commandes: Commande[]): Promise<void> {
  if (!mqttActif()) throw new HttpError(503, "MQTT_INACTIF", "MQTT n'est pas encore configuré (MQTT_URL)");
  const c = configMqtt();
  const ids = commandes.map(() => randomUUID());
  const client = await mqtt.connectAsync(c.url, {
    clientId: `regie-admin-${randomBytes(4).toString("hex")}`,
    username: c.admin.username,
    password: c.admin.password,
    connectTimeout: DELAI_MS,
    reconnectPeriod: 0,
    clean: true,
  }).catch((err: Error) => {
    throw new HttpError(502, "MQTT_ADMIN", `Broker MQTT injoignable : ${err.message}`);
  });
  let minuteur: NodeJS.Timeout | undefined;
  try {
    const attendues = new Map<string, string>(ids.map((id, i) => [id, commandes[i].command]));
    const erreurs: string[] = [];
    const fini = new Promise<void>((resolve, reject) => {
      minuteur = setTimeout(() => reject(new HttpError(502, "MQTT_ADMIN", "Le broker MQTT n'a pas répondu à temps")), DELAI_MS);
      client.on("message", (_sujet, corps) => {
        let reponses: { command?: string; error?: string; correlationData?: string }[] = [];
        try {
          reponses = (JSON.parse(corps.toString()) as { responses?: typeof reponses }).responses ?? [];
        } catch {
          return;
        }
        for (const r of reponses) {
          if (!r.correlationData || !attendues.has(r.correlationData)) continue;
          if (r.error) erreurs.push(`${attendues.get(r.correlationData)} : ${r.error}`);
          attendues.delete(r.correlationData);
        }
        if (!attendues.size) clearTimeout(minuteur), resolve();
      });
    });
    // Rejet attendu plus bas : pas de « unhandled rejection » si l'abonnement ou l'envoi échoue avant
    fini.catch(() => undefined);
    await client.subscribeAsync(REPONSE, { qos: 1 });
    await client.publishAsync(SUJET, JSON.stringify({ commands: commandes.map((cmd, i) => ({ ...cmd, correlationData: ids[i] })) }), { qos: 1 });
    await fini;
    if (erreurs.length) throw new HttpError(502, "MQTT_ADMIN", `Refusé par le broker MQTT : ${erreurs.join(" ; ")}`);
  } finally {
    clearTimeout(minuteur);
    await client.endAsync().catch(() => undefined);
  }
}

/** Crée le compte d'un appareil, son rôle et ses droits ; renvoie le mot de passe (une seule fois) */
export async function creerCompteAppareil(type: TypeSujet, identifiant: string) {
  const compte = nomCompte(type, identifiant);
  const motDePasse = motDePasseMqtt();
  await administrer([
    { command: "createRole", rolename: compte, acls: aclsAppareil(type, identifiant) },
    { command: "createClient", username: compte, password: motDePasse, roles: [{ rolename: compte }] },
  ]);
  return { compte, motDePasse };
}

/** Nouveau mot de passe (l'ancien ne marche plus) ; renvoyé une seule fois */
export async function reinitialiserMotDePasse(compte: string) {
  const motDePasse = motDePasseMqtt();
  await administrer([{ command: "setClientPassword", username: compte, password: motDePasse }]);
  return motDePasse;
}

/** Désactiver (appareil perdu, volé, retiré) ou réactiver un compte ; réversible */
export async function activerCompte(compte: string, actif: boolean) {
  await administrer([{ command: actif ? "enableClient" : "disableClient", username: compte }]);
}
