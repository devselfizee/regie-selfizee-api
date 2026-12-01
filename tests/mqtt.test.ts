import { describe, expect, it } from "vitest";
import { aclsAppareil, analyserSujet, cleEtat, nomCompte, typePrisma, typeSujet } from "../src/mqtt/sujets.js";
import { boucleDepuisEtat, boucleDepuisEvenement, estEnLigne, lireJson, TAILLE_MAX } from "../src/mqtt/decisions.js";
import { motDePasseMqtt } from "../src/mqtt/comptes.js";

// MQTT, première livraison (document de Sébastien du 30/11/2026)

describe("sujets MQTT", () => {
  it("lit selfizee/<type>/<id>/<canal>", () => {
    expect(analyserSujet("selfizee/agent/S476/etat")).toEqual({ type: "agent", identifiant: "S476", canal: "etat" });
    expect(analyserSujet("selfizee/routeur/C295/telemetrie")).toEqual({ type: "routeur", identifiant: "C295", canal: "telemetrie" });
    expect(analyserSujet("selfizee/cabine/C-012/evenement")?.identifiant).toBe("C-012");
  });

  it("refuse ce qui sort du modèle", () => {
    for (const s of [
      "selfizee/agent/S476",
      "selfizee/agent/S476/etat/extra",
      "autre/agent/S476/etat",
      "selfizee/imprimante/S476/etat",
      "selfizee/agent/S476/inconnu",
      "selfizee/agent/S 476/etat",
      "selfizee/agent/+/etat",
      `selfizee/agent/${"A".repeat(33)}/etat`,
      "$CONTROL/dynamic-security/v1/response",
    ])
      expect(analyserSujet(s), s).toBeNull();
  });

  it("noms de compte, clés et types", () => {
    expect(nomCompte("agent", "S476")).toBe("agent-S476");
    expect(cleEtat("borne", "S476")).toBe("borne/S476");
    expect(typePrisma("routeur")).toBe("ROUTEUR");
    expect(typeSujet("AGENT")).toBe("agent");
  });

  it("droits d'un appareil : copie du script ajouter-appareil.sh, rien hors de son préfixe", () => {
    expect(aclsAppareil("routeur", "S476")).toEqual([
      { acltype: "publishClientSend", topic: "selfizee/routeur/S476/etat", allow: true },
      { acltype: "publishClientSend", topic: "selfizee/routeur/S476/telemetrie", allow: true },
      { acltype: "publishClientSend", topic: "selfizee/routeur/S476/evenement", allow: true },
      { acltype: "publishClientSend", topic: "selfizee/routeur/S476/reponse", allow: true },
      { acltype: "subscribeLiteral", topic: "selfizee/routeur/S476/commande", allow: true },
      { acltype: "publishClientReceive", topic: "selfizee/routeur/S476/commande", allow: true },
    ]);
    // Jamais le droit de publier une commande, ni de jokers
    for (const a of aclsAppareil("agent", "S1")) {
      expect(a.topic.startsWith("selfizee/agent/S1/")).toBe(true);
      expect(a.topic).not.toMatch(/[#+]/);
      if (a.acltype === "publishClientSend") expect(a.topic.endsWith("/commande")).toBe(false);
    }
  });
});

describe("messages MQTT", () => {
  it("JSON : objet seulement, ni vide ni trop gros", () => {
    expect(lireJson(Buffer.from('{"en_ligne":false}'))).toEqual({ en_ligne: false });
    expect(lireJson(Buffer.from(""))).toBeNull();
    expect(lireJson(Buffer.from("pas du json"))).toBeNull();
    expect(lireJson(Buffer.from("[1,2]"))).toBeNull();
    expect(lireJson(Buffer.from("42"))).toBeNull();
    expect(lireJson(Buffer.from(`{"x":"${"a".repeat(TAILLE_MAX)}"}`))).toBeNull();
  });

  it("en ligne sauf testament", () => {
    expect(estEnLigne({ en_ligne: false })).toBe(false);
    expect(estEnLigne({ en_ligne: true })).toBe(true);
    expect(estEnLigne({ mode: "animation" })).toBe(true);
  });

  it("alerte « plante en boucle » : levée et résolue par l'agent seulement", () => {
    expect(boucleDepuisEvenement("agent", { type: "appli_plante_en_boucle" })).toBe("lever");
    expect(boucleDepuisEvenement("agent", { type: "appli_stable" })).toBe("resoudre");
    expect(boucleDepuisEvenement("agent", { type: "appli_relancee" })).toBeNull();
    expect(boucleDepuisEvenement("borne", { type: "appli_plante_en_boucle" })).toBeNull();
    expect(boucleDepuisEtat("agent", { appli: "lancee", redemarrages_derniere_heure: 0 })).toBe("resoudre");
    expect(boucleDepuisEtat("agent", { appli: "lancee", redemarrages_derniere_heure: 2 })).toBeNull();
    expect(boucleDepuisEtat("agent", { appli: "arretee", redemarrages_derniere_heure: 0 })).toBeNull();
    expect(boucleDepuisEtat("routeur", { appli: "lancee", redemarrages_derniere_heure: 0 })).toBeNull();
  });

  it("mot de passe : 32 lettres et chiffres, différent à chaque fois", () => {
    const a = motDePasseMqtt();
    expect(a).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(motDePasseMqtt()).not.toBe(a);
  });
});
