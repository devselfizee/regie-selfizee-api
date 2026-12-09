import { describe, expect, it } from "vitest";
import { corpsMessage, etatInvite, texteValiditeInvite } from "../src/routes/cartesPublic.js";
import { routeClientPermise } from "../src/routes/cartesLieu.js";

// Page de l'invité d'une carte du lieu (/c/<jeton>, avenant « gestion des cartes », § 5)

const carte = { desactiveLe: null as Date | null, activationRequise: false, activeeLe: null as Date | null, expireLe: null as Date | null, validiteFinLe: null as Date | null };
const soir = new Date("2026-12-09T21:00:00Z");

describe("état vu par l'invité", () => {
  it("active, à activer, ou indisponible sans dire pourquoi", () => {
    expect(etatInvite(carte, soir)).toBe("active");
    expect(etatInvite({ ...carte, activationRequise: true }, soir)).toBe("a_activer");
    expect(etatInvite({ ...carte, activationRequise: true, activeeLe: soir }, soir)).toBe("active");
    expect(etatInvite({ ...carte, desactiveLe: soir }, soir)).toBe("indisponible");
    expect(etatInvite({ ...carte, expireLe: new Date("2026-12-08T00:00:00Z") }, soir)).toBe("indisponible");
    expect(etatInvite({ ...carte, validiteFinLe: new Date("2026-12-08T00:00:00Z") }, soir)).toBe("indisponible");
    // Dernière nuit : encore valable jusqu'à 12 h le lendemain
    expect(etatInvite({ ...carte, expireLe: new Date("2026-12-09T00:00:00Z") }, new Date("2026-12-10T10:00:00Z"))).toBe("active");
  });
});

describe("validité dite à l'invité", () => {
  it("d'après les réglages de la carte, rien en dur", () => {
    expect(texteValiditeInvite({ expireLe: null, validiteDuree: 12, validiteUnite: "MOIS" })).toBe("12 mois après le premier crédit");
    expect(texteValiditeInvite({ expireLe: null, validiteDuree: 1, validiteUnite: "NUITS" })).toBe("la soirée du premier crédit");
    expect(texteValiditeInvite({ expireLe: new Date("2027-12-31T00:00:00Z"), validiteDuree: null, validiteUnite: null })).toBe("jusqu'au 31/12/2027");
    expect(texteValiditeInvite({ expireLe: new Date("2027-12-31T00:00:00Z"), validiteDuree: 12, validiteUnite: "MOIS" })).toBe("12 mois après le premier crédit, et au plus tard jusqu'au 31/12/2027");
    expect(texteValiditeInvite({ expireLe: null, validiteDuree: null, validiteUnite: null })).toBeNull();
  });
});

describe("message à l'assistance", () => {
  it("e-mail et deux mots", () => {
    expect(corpsMessage.safeParse({ email: "a@b.fr", message: "Ma carte ne passe pas" }).success).toBe(true);
    expect(corpsMessage.safeParse({ email: "a@b.fr", sujet: "perdue", message: "Perdue hier" }).success).toBe(true);
    expect(corpsMessage.safeParse({ email: "pas-un-mail", message: "Bonjour" }).success).toBe(false);
    expect(corpsMessage.safeParse({ email: "a@b.fr", sujet: "inconnu", message: "Bonjour" }).success).toBe(false);
  });
  it("les messages des invités ne sont pas ouverts aux comptes clients", () => {
    expect(routeClientPermise("GET", "/messages")).toBe(false);
    expect(routeClientPermise("POST", "/messages/3/traiter")).toBe(false);
  });
});
