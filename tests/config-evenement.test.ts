import { describe, expect, it } from "vitest";
import { controler, genererCodeEvenement, reglagesParDefaut, reglagesSchema, type Reglages } from "../src/config-evenement/reglages.js";
import { genererConfig } from "../src/config-evenement/generation.js";

// userSettings de l'export étalon FJT5 (La Ruche, 19/10/2026), sauf allowPromoCode (vrai en régie, CDC § 13.3)
// et mirrorView (faux en régie depuis le 09/12/2026)
const ETALON_FJT5 = {
  enableBlackAndWhiteFilter: false, enableColorFilter: true, enableCustomFilter: false, enableForm: false, enableGreenScreen: false,
  allowMultiPrinting: true, allowPrinting: true, enableSepiaFilter: false, firstShootCountDown: 3, multiPrintingLimit: 20, mirrorView: false,
  enableRemoveBG: false, removeBgToken: "", showRemainingSheets: true, otherShootsCountDown: 2, watchdogNotificationDelay: 10,
  watchdogTimeoutDelay: 80, printerAutoDetect: true, shutterSound: true, greenScreenAutoSet: true, enablePrintTpeCb: false, printPrice: 3.5,
  payMode: "hexapay", hexaDir: "C:/Hexapay/", allowPromoCode: true,
  uiKit: "nightlife", phrasesTone: "club", singleShootCountDown: 4, reprintEnabled: true, welcomeShowPrice: false,
  welcomeFormats: ["strip_preview", "polaroid_preview"], enablePayment: true, illustrationSet: "festif", assistanceOwner: "selfizee",
};

const laRuche = (): Reglages => {
  const r = reglagesParDefaut({ enseigne: "La Ruche", ville: "Trégueux", dateInstallation: new Date("2026-10-06T00:00:00Z") });
  r.gabarits.choisis = [{ id: "bandelette", gabarit: "bandelette" }, { id: "pola", gabarit: "pola" }, { id: "planche", gabarit: "planche" }, { id: "carte", gabarit: "carte" }];
  r.gabarits.accueil = ["bandelette", "pola"];
  r.lieu.avisGoogleUrl = "https://g.page/r/exemple/review";
  return r;
};
const horaires = [{ jourSemaine: 5, ouverture: "22:00", fermeture: "05:00" }];
const generer = (r: Reglages) => genererConfig({ code: "RA7K", motDePasseTableau: "MDP23456", reglages: r, horaires, maintenant: new Date("2026-10-23T12:00:00Z") });

describe("config.json d'un événement régie", () => {
  it("reproduit les réglages de l'export étalon FJT5", () => {
    const c = generer(laRuche());
    expect(c.userSettings).toMatchObject(ETALON_FJT5);
    expect(c.userSettings.pricing).toMatchObject({
      enabled: true, method: "progressive", highlight: 2, hightlightlabel: "Le plus populaire",
      tiers: [{ from: 1, unitPrice: 3.5 }, { from: 2, unitPrice: 3 }, { from: 3, unitPrice: 2.5 }],
    });
    expect(c.event).toMatchObject({ code: "RA7K", name: "LA RUCHE", startDate: "2026-10-06", endDate: "2028-10-06", allowRetry: true, updateDate: "2026-10-23 14:00:00" });
    expect(c.compositions.map((x) => x.preview)).toEqual(["Frames/strip_preview.jpg", "Frames/polaroid_preview.jpg", "Frames/multiShoot_preview.jpg", "Frames/carte_preview.jpg"]);
    expect(c.pages.length).toBe(6);
    expect(c.languages.length).toBe(2);
  });

  it("ajoute les réglages régie, web et jeu", () => {
    const c = generer(laRuche());
    expect(c.userSettings).toMatchObject({ sendOriginals: false, countdownSound: false, upsellExtraPrintPrice: 2, webReprint: false, postalDelivery: false });
    expect(c.userSettings.openingHours).toEqual([{ day: 5, open: "22:00", close: "05:00" }]);
    expect(c.web).toEqual({ venueName: "La Ruche", city: "Trégueux", googleReviewUrl: "https://g.page/r/exemple/review", instagram: null, tiktok: null, hashtag: "@selfizee" });
    expect(c.game.prizes).toEqual([{ kind: "free", weight: 5 }, { kind: "pct50", weight: 10 }, { kind: "pct30", weight: 35 }, { kind: "none", weight: 50 }]);
  });

  it("envoi par e-mail à la borne : coupé par défaut, puis activé avant ou après le paiement", () => {
    expect(generer(laRuche()).userSettings).toMatchObject({ emailDelivery: false, emailDeliveryStep: "afterPayment" });
    const r = laRuche();
    r.tarifs.envoiMail = { actif: true, moment: "avant", sujet: null, message: null };
    expect(generer(r).userSettings).toMatchObject({ emailDelivery: true, emailDeliveryStep: "beforePayment" });
  });

  it("une fiche enregistrée avant le réglage d'envoi par e-mail se relit, envoi coupé", () => {
    const { envoiMail: _retire, ...tarifs } = laRuche().tarifs;
    const relue = reglagesSchema.parse({ ...laRuche(), tarifs });
    expect(relue.tarifs.envoiMail).toEqual({ actif: false, moment: "apres", sujet: null, message: null });
    // Sujet vide : le sujet habituel. Message en texte riche : seules les balises de mise en forme sont gardées
    const saisie = reglagesSchema.parse({ ...laRuche(), tarifs: { ...tarifs, envoiMail: { actif: true, moment: "avant", sujet: "  ", message: "<p onclick=\"x()\">Merci <b>d'être venus</b> !</p><script>alert(1)</script>" } } });
    expect(saisie.tarifs.envoiMail).toEqual({ actif: true, moment: "avant", sujet: null, message: "<p>Merci <b>d'être venus</b> !</p>" });
    // Éditeur vidé : il reste un retour à la ligne, donc pas de message
    const vide = reglagesSchema.parse({ ...laRuche(), tarifs: { ...tarifs, envoiMail: { actif: true, moment: "apres", sujet: null, message: "<div><br></div>" } } });
    expect(vide.tarifs.envoiMail.message).toBeNull();
  });

  it("suit l'ordre des gabarits choisis et les formats mis en avant", () => {
    const r = laRuche();
    r.gabarits = { choisis: [{ id: "carte", gabarit: "carte" }, { id: "pola", gabarit: "pola" }], accueil: ["carte"] };
    const c = generer(r);
    expect(c.compositions.map((x) => x.preview)).toEqual(["Frames/carte_preview.jpg", "Frames/polaroid_preview.jpg"]);
    expect(c.userSettings.welcomeFormats).toEqual(["carte_preview"]);
  });

  it("mode cabine : ses réglages en dur, la série chic quel que soit le choix des photos", () => {
    const r = laRuche();
    r.theme = "cabine";
    r.lieu.illustrations = "photos";
    r.lieu.illustrationsAccueil = "festif";
    const u = generer(r).userSettings;
    expect(u).toMatchObject({
      uiKit: "cabine", cabineTitle: "CABINE PHOTO", cabineKeys: ["1", "2", "3", "4"], cabineShowKeys: false,
      mirrorScreen: true, mirrorView: false, illustrationSet: "chic",
    });
    expect(u).not.toHaveProperty("welcomeIllustrationSet");
    expect(u).not.toHaveProperty("previewFillHoles");
    // Nightlife : rien de la cabine
    expect(generer(laRuche()).userSettings).not.toHaveProperty("cabineTitle");
    expect(reglagesSchema.parse(r).theme).toBe("cabine");
  });

  it("événement gratuit : le paiement est coupé à la borne, la grille reste dans le fichier", () => {
    const r = laRuche();
    expect(generer(r).userSettings.enablePayment).toBe(true);
    r.tarifs.gratuit = true;
    const u = generer(r).userSettings;
    expect(u.enablePayment).toBe(false);
    expect(u.printPrice).toBe(3.5);
    expect(controler(r, true)).toContainEqual({ niveau: "avertissement", message: "Événement gratuit : la borne ne fera rien payer, les tirages sont offerts." });
    // Fiches enregistrées avant : payantes
    const { gratuit: _, ...tarifs } = laRuche().tarifs;
    expect(reglagesSchema.parse({ ...laRuche(), tarifs }).tarifs.gratuit).toBe(false);
  });

  it("un prix unique désactive la grille dégressive", () => {
    const r = laRuche();
    r.tarifs.paliers = [{ de: 1, prixCents: 400 }];
    r.tarifs.palierMisEnAvant = null;
    const c = generer(r);
    expect(c.userSettings.printPrice).toBe(4);
    expect(c.userSettings.pricing).toEqual({ enabled: false, method: "progressive", tiers: [{ from: 1, unitPrice: 4 }] });
  });
});

describe("contrôles avant publication", () => {
  const erreurs = (r: Reglages) => controler(r, true).filter((c) => c.niveau === "erreur").map((c) => c.message);

  it("un nouvel événement n'a aucun format ; un format ajouté, les réglages par défaut passent", () => {
    const r = reglagesParDefaut({ enseigne: "Le Bar", ville: null, dateInstallation: null });
    expect(r.gabarits).toEqual({ choisis: [], accueil: [] });
    expect(erreurs(r)).toEqual(["Choisissez au moins un gabarit."]);
    r.gabarits.choisis = [{ id: "bandelette", gabarit: "bandelette" }];
    expect(erreurs(r)).toEqual([]);
    expect(controler(r, false).map((c) => c.message).join(" ")).toMatch(/avis Google.*horaires/);
  });

  it("bloque une grille qui n'est pas dégressive, un jeu sans codes promo, aucun gabarit", () => {
    const r = laRuche();
    r.tarifs.paliers = [{ de: 1, prixCents: 300 }, { de: 2, prixCents: 350 }];
    r.tarifs.codesPromo = false;
    r.gabarits = { choisis: [], accueil: [] };
    const e = erreurs(r).join(" ");
    expect(e).toMatch(/dégressive/);
    expect(e).toMatch(/codes promo/);
    expect(e).toMatch(/au moins un gabarit/);
  });

  it("une série de la bibliothèque à choisir ne bloque pas en mode cabine (série chic en dur)", () => {
    const r = laRuche();
    r.lieu.illustrations = "serie";
    expect(erreurs(r)).toEqual(["Photos d'exemple des cadres : choisissez une série de la bibliothèque."]);
    r.theme = "cabine";
    expect(erreurs(r)).toEqual([]);
  });

  it("avertit sans carte à QR et pour le ruban 15x20", () => {
    const sansQr = laRuche();
    sansQr.gabarits = { choisis: [{ id: "pola", gabarit: "pola" }], accueil: [] };
    expect(controler(sansQr, true).some((c) => c.message.includes("pas de collecte"))).toBe(true);
    expect(controler(laRuche(), true).some((c) => c.message.includes("15x20"))).toBe(true);
  });

  it("compare début et fin avec leurs heures ; sans heure, une journée entière", () => {
    const r = laRuche();
    r.gabarits = { choisis: [{ id: "bandelette", gabarit: "bandelette" }], accueil: [] };
    r.lieu = { ...r.lieu, dateDebut: "2026-11-12", dateFin: "2026-11-12", heureDebut: null, heureFin: null };
    expect(erreurs(r)).not.toContain("La fin est avant le début.");
    r.lieu = { ...r.lieu, heureDebut: "20:00", heureFin: "06:00" };
    expect(erreurs(r)).toContain("La fin est avant le début.");
    r.lieu = { ...r.lieu, dateFin: "2026-11-13" };
    expect(erreurs(r)).not.toContain("La fin est avant le début.");
    expect(() => reglagesSchema.parse({ ...r, lieu: { ...r.lieu, heureDebut: "25:00" } })).toThrow();
  });
});

describe("réglages", () => {
  it("le schéma accepte les défauts et vide les champs facultatifs vides", () => {
    const r = reglagesParDefaut({ enseigne: "X", ville: "Y", dateInstallation: null });
    r.lieu.instagram = "";
    expect(reglagesSchema.parse(r).lieu.instagram).toBeNull();
  });

  it("code d'événement : R + 3 caractères sans I, L, O, 0, 1", () => {
    for (let i = 0; i < 200; i++) expect(genererCodeEvenement()).toMatch(/^R[A-HJKMNP-Z2-9]{3}$/);
  });
});
