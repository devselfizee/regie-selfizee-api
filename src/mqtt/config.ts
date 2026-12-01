// Connexion de la Régie au broker MQTT (document de Sébastien du 30/11/2026). Tout reste éteint sans MQTT_URL.
// Les mots de passe des comptes de service sont dans les variables d'environnement Coolify, jamais dans le code.

export const mqttActif = () => !!process.env.MQTT_URL?.trim();

export function configMqtt() {
  return {
    // Adresse vue par l'API (ex. mqtts://mqtt.selfizee.fr:8883)
    url: process.env.MQTT_URL?.trim() ?? "",
    // Adresse donnée aux appareils avec leur compte (par défaut la même)
    urlAppareils: (process.env.MQTT_URL_APPAREILS || process.env.MQTT_URL || "").trim(),
    lecture: { username: process.env.MQTT_LECTURE_USER || "parc-lecture", password: process.env.MQTT_LECTURE_PASSWORD ?? "" },
    admin: { username: process.env.MQTT_ADMIN_USER || "parc-admin", password: process.env.MQTT_ADMIN_PASSWORD ?? "" },
  };
}
