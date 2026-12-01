import type { TypeAppareilMqtt } from "@prisma/client";

// Sujets MQTT du parc (document de Sébastien « Broker MQTT Selfizee » du 30/11/2026) :
// selfizee/<type>/<identifiant>/<canal>, en minuscules pour le type et le canal.

export const TYPES = ["borne", "agent", "routeur", "cabine"] as const;
export type TypeSujet = (typeof TYPES)[number];
export const CANAUX = ["etat", "telemetrie", "evenement", "commande", "reponse"] as const;
export type Canal = (typeof CANAUX)[number];

/** Identifiant d'un appareil : celui de la borne (S476) ou de la cabine (C012), 1 à 32 lettres, chiffres ou tirets */
export const IDENTIFIANT = /^[A-Za-z0-9-]{1,32}$/;

export interface Sujet {
  type: TypeSujet;
  identifiant: string;
  canal: Canal;
}

/** Analyse un sujet reçu ; null s'il ne suit pas le modèle (rien n'est alors enregistré). */
export function analyserSujet(sujet: string): Sujet | null {
  const parties = sujet.split("/");
  if (parties.length !== 4 || parties[0] !== "selfizee") return null;
  const [, type, identifiant, canal] = parties;
  if (!(TYPES as readonly string[]).includes(type)) return null;
  if (!IDENTIFIANT.test(identifiant)) return null;
  if (!(CANAUX as readonly string[]).includes(canal)) return null;
  return { type: type as TypeSujet, identifiant, canal: canal as Canal };
}

export const sujetDe = (type: TypeSujet, identifiant: string, canal: Canal) => `selfizee/${type}/${identifiant}/${canal}`;

export const typePrisma = (t: TypeSujet): TypeAppareilMqtt => t.toUpperCase() as TypeAppareilMqtt;
export const typeSujet = (t: TypeAppareilMqtt): TypeSujet => t.toLowerCase() as TypeSujet;

/** Nom du compte d'un appareil sur le broker : agent-S476 */
export const nomCompte = (type: TypeSujet, identifiant: string) => `${type}-${identifiant}`;

/** Clé de l'état d'un appareil en base : agent/S476 */
export const cleEtat = (type: TypeSujet, identifiant: string) => `${type}/${identifiant}`;

/** Types rattachés à une borne de la Régie par son identifiant (une cabine a son propre numéro) */
export const RATTACHES_A_LA_BORNE: readonly TypeSujet[] = ["borne", "agent", "routeur"];

/**
 * Droits d'un appareil, copie exacte du script ajouter-appareil.sh du broker : il publie son état, sa télémétrie,
 * ses événements et ses réponses sous son préfixe, et ne reçoit que ses commandes. Il ne voit jamais les autres.
 */
export function aclsAppareil(type: TypeSujet, identifiant: string) {
  const p = `selfizee/${type}/${identifiant}`;
  return [
    ...(["etat", "telemetrie", "evenement", "reponse"] as const).map((canal) => ({ acltype: "publishClientSend", topic: `${p}/${canal}`, allow: true })),
    { acltype: "subscribeLiteral", topic: `${p}/commande`, allow: true },
    { acltype: "publishClientReceive", topic: `${p}/commande`, allow: true },
  ];
}
