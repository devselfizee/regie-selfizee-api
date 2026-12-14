import { readFileSync } from "node:fs";
import JSZip from "jszip";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { calerSurLeRendu, compositionAvecCadre, zoneDessinee, zonesDuCadre } from "../src/config-evenement/composition.js";
import { verifierCadre } from "../src/config-evenement/cadres.js";
import { genererConfig, lireModele } from "../src/config-evenement/generation.js";
import { controler, reglagesParDefaut } from "../src/config-evenement/reglages.js";
import { genererZip } from "../src/config-evenement/zip.js";

// Cadre réel enregistré par le studio de la Régie : bandelette (marque-page 620×1844), 4 zones photo,
// canvas de l'éditeur en 269×800, rendu PNG en 620×1844.
const canvas = readFileSync(new URL("./fixtures/cadre-bandelette.json", import.meta.url), "utf8");
const rendu = `data:image/png;base64,${readFileSync(new URL("./fixtures/cadre-bandelette.png", import.meta.url)).toString("base64")}`;
const kit = lireModele().gabarits;

describe("composition d'un gabarit habillé au studio", () => {
  it("projette les zones du cadre dans la zone dessinée du kit", () => {
    const { holes, shoots } = zonesDuCadre(canvas, { x: 0, y: 0, width: 620, height: 1844 });
    expect(holes).toHaveLength(4);
    expect(holes.map((h) => h.shootId)).toEqual([0, 1, 2, 3]);
    // 225,96 × 176 px dans l'éditeur (269 × 800) → ×2,305 dans le cadre réel
    expect(holes[0]).toMatchObject({ x: 50, y: 37, width: 521, height: 406 });
    expect(shoots[0]).toEqual({ id: 0, width: 521, height: 406 });
    for (const h of holes) expect(h.x + h.width).toBeLessThanOrEqual(620);
  });

  it("bandelette : zones du cadre à gauche, carte souvenir du kit gardée (mini-photos, QR, code)", () => {
    const c = compositionAvecCadre(kit.bandelette, canvas);
    expect(c.holes).toHaveLength(8);
    expect(c.holes.slice(0, 4).every((h) => h.x + h.width <= 620)).toBe(true);
    expect(c.holes.slice(4)).toEqual(kit.bandelette.holes.filter((h) => h.x >= 620));
    expect(c.shoots).toHaveLength(8);
    expect(c.qrHoles).toEqual(kit.bandelette.qrHoles);
    expect(c.sessionCode).toEqual(kit.bandelette.sessionCode);
    expect(c["2inchCut"]).toBe(true);
    expect(c.overlay).toBe("Frames/strip_frame.png");
    expect(c.previewROI).toEqual(kit.bandelette.previewROI);
  });

  it("photo + deux cartes : le cadre est placé dans la zone de la photo, les cartes à QR restent", () => {
    // Même canvas, lu comme une photo pleine zone : seule la position compte ici
    const c = compositionAvecCadre(kit.carte, canvas);
    const roi = kit.carte.previewROI;
    const dessinees = c.holes.filter((h) => h.x >= roi.x && h.x + h.width <= roi.x + roi.width);
    expect(dessinees).toHaveLength(4);
    expect(c.holes.filter((h) => h.x < roi.x || h.x >= roi.x + roi.width)).toHaveLength(2);
    expect(c.qrHoles).toEqual(kit.carte.qrHoles);
  });

  it("le config.json ne change que les gabarits qui ont un cadre", () => {
    const r = reglagesParDefaut({ enseigne: "La Ruche", ville: "Trégueux", dateInstallation: new Date("2026-10-06T00:00:00Z") });
    r.gabarits.choisis = [{ id: "bandelette", gabarit: "bandelette" }, { id: "pola", gabarit: "pola" }];
    const config = genererConfig({ code: "RA7K", motDePasseTableau: "MDP23456", reglages: r, horaires: [], maintenant: new Date(), cadres: [{ compositionId: "bandelette", canvas }] });
    expect(config.compositions[0].holes).not.toEqual(kit.bandelette.holes);
    expect(config.compositions[1]).toEqual(kit.pola);
  });

  it("zip : config.json, cadre assemblé, aperçu refait, éléments du kit", async () => {
    const r = reglagesParDefaut({ enseigne: "La Ruche", ville: "Trégueux", dateInstallation: new Date("2026-10-06T00:00:00Z") });
    r.gabarits.choisis = [{ id: "bandelette", gabarit: "bandelette" }, { id: "pola", gabarit: "pola" }];
    const maintenant = new Date("2026-10-27T10:00:00Z");
    const cadres = [{ compositionId: "bandelette", canvas, image: rendu }];
    const config = genererConfig({ code: "RA7K", motDePasseTableau: "MDP23456", reglages: r, horaires: [], maintenant, cadres });
    const zip = await JSZip.loadAsync(await genererZip({ config, modele: lireModele(), reglages: r, cadres, maintenant }));
    const noms = Object.keys(zip.files);
    for (const n of ["config.json", "Update/update.json", "Frames/strip_frame.png", "Frames/strip_preview.jpg", "Frames/polaroid_frame.png", "Frames/polaroid_preview.jpg", "Tr/fr_FR.png", "Backgrounds/welcom.jpg", "Button/rebound.png", "Form/", "GreenScreen/"])
      expect(noms).toContain(n);
    expect(noms).not.toContain("Frames/multiShoot_frame.png");
    expect(await zip.file("Update/update.json")!.async("string")).toBe("27/10/2026 11:00:00");
    expect(JSON.parse(await zip.file("config.json")!.async("string")).compositions[0].holes).toEqual(config.compositions[0].holes);

    // Cadre assemblé : taille du kit, zone dessinée = rendu du studio, carte souvenir du kit intacte
    const cadre = await zip.file("Frames/strip_frame.png")!.async("nodebuffer");
    expect(await sharp(cadre).metadata()).toMatchObject({ width: 1240, height: 1844 });
    const pixel = async (img: Buffer, x: number, y: number) =>
      [...(await sharp(img).ensureAlpha().extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer())];
    const kitStrip = readFileSync(new URL("../modeles/evenement-nightlife/Frames/strip_frame.png", import.meta.url));
    expect(await pixel(cadre, 900, 1700)).toEqual(await pixel(kitStrip, 900, 1700));
    const studio = Buffer.from(rendu.split(",")[1], "base64");
    expect(await pixel(cadre, 10, 10)).toEqual(await pixel(studio, 10, 10));
    expect(await sharp(await zip.file("Frames/strip_preview.jpg")!.async("nodebuffer")).metadata()).toMatchObject({ width: 1240, height: 1844, format: "jpeg" });
  }, 60_000);

  it("zip : un même gabarit plusieurs fois, fichiers numérotés, chacun son cadre", async () => {
    const r = reglagesParDefaut({ enseigne: "La Ruche", ville: "Trégueux", dateInstallation: new Date("2026-10-06T00:00:00Z") });
    r.gabarits = { choisis: [{ id: "bandelette", gabarit: "bandelette" }, { id: "bandelette-k2", gabarit: "bandelette" }], accueil: ["bandelette-k2"] };
    const maintenant = new Date("2026-10-28T10:00:00Z");
    const cadres = [{ compositionId: "bandelette-k2", canvas, image: rendu }];
    const config = genererConfig({ code: "RA7K", motDePasseTableau: "MDP23456", reglages: r, horaires: [], maintenant, cadres });
    expect(config.compositions.map((c) => c.overlay)).toEqual(["Frames/strip_frame.png", "Frames/strip_frame_1.png"]);
    expect(config.compositions[0].holes).toEqual(kit.bandelette.holes);
    expect(config.compositions[1].holes).not.toEqual(kit.bandelette.holes);
    expect(config.userSettings.welcomeFormats).toEqual(["strip_preview_1"]);
    const zip = await JSZip.loadAsync(await genererZip({ config, modele: lireModele(), reglages: r, cadres, maintenant }));
    for (const n of ["Frames/strip_frame.png", "Frames/strip_preview.jpg", "Frames/strip_frame_1.png", "Frames/strip_preview_1.jpg"]) expect(Object.keys(zip.files)).toContain(n);
    const kitStrip = readFileSync(new URL("../modeles/evenement-nightlife/Frames/strip_frame.png", import.meta.url));
    expect(Buffer.compare(await zip.file("Frames/strip_frame.png")!.async("nodebuffer"), kitStrip)).toBe(0);
    expect(Buffer.compare(await zip.file("Frames/strip_frame_1.png")!.async("nodebuffer"), kitStrip)).not.toBe(0);
  }, 60_000);
});

// Bandelette dessinée sur la page entière (format « bandelette-carte ») : éditeur en 620×922, soit ×2
// vers la page du kit (1240×1844). 4 zones sur la bande, leurs 4 copies (miniatures de la carte), le QR
// (groupe d'origine centrale), le code de séance et deux textes dynamiques, dont un tourné de 90°.
const zone = (i: number, copie = false) =>
  copie
    ? { type: "Rect", originX: "left", originY: "top", left: 395, top: 225 + i * 107, width: 141, height: 100, _isShootZone: true, _shootIndex: i + 1, _shootCopie: true }
    : { type: "Rect", originX: "left", originY: "top", left: 20, top: 40 + i * 200, width: 270, height: 190, _isShootZone: true, _shootIndex: i + 1 };
const qr = { type: "Group", originX: "center", originY: "center", left: 516, top: 810, width: 100, height: 100, _zoneBorne: "qr" };
const code = { type: "Textbox", originX: "left", originY: "top", left: 328, top: 885, width: 77, height: 14, fill: "#f0c400", textAlign: "left", _zoneBorne: "code-seance" };
const dateHeure = { type: "Textbox", originX: "left", originY: "top", left: 328, top: 860, width: 200, height: 20, fontSize: 16, fill: "#ffffff", textAlign: "center", fontFamily: "Figtree", fontWeight: "bold", _zoneBorne: "date-heure" };
const heure = { type: "Textbox", originX: "left", originY: "top", left: 600, top: 100, width: 100, height: 20, fontSize: 12, angle: 90, fill: "#ffffff", textAlign: "left", fontFamily: "Inter", fontStyle: "italic", _zoneBorne: "heure" };
const pageEntiere = (objets: object[]) => JSON.stringify({ width: 620, height: 922, objects: objets });
const toutes = [0, 1, 2, 3].flatMap((i) => [zone(i), zone(i, true)]);

describe("bandelette dessinée sur la page entière (bande + carte souvenir)", () => {
  const zoneBc = zoneDessinee(kit.bandelette, "bandelette-carte");

  it("la zone dessinée est la page entière ; « marque-page » garde la zone visible", () => {
    expect(zoneBc).toEqual({ x: 0, y: 0, width: 1240, height: 1844 });
    expect(zoneDessinee(kit.bandelette, "marque-page")).toEqual(kit.bandelette.previewROI);
    expect(zoneDessinee(kit.bandelette, null)).toEqual(kit.bandelette.previewROI);
  });

  it("zones de la bande puis miniatures, chacune avec la photo de son numéro", () => {
    const c = compositionAvecCadre(kit.bandelette, pageEntiere([...toutes, qr, code]), zoneBc);
    expect(c.holes.map((h) => h.shootId)).toEqual([0, 1, 2, 3, 0, 1, 2, 3]);
    expect(c.holes[0]).toEqual({ shootId: 0, x: 40, y: 80, width: 540, height: 380 });
    expect(c.holes[4]).toEqual({ shootId: 0, x: 790, y: 450, width: 282, height: 200 });
    expect(c.shoots).toHaveLength(8);
    expect(c.previewROI).toEqual(kit.bandelette.previewROI);
    expect(c["2inchCut"]).toBe(true);
  });

  it("QR, code de séance et textes dynamiques du studio, à la place de ceux du kit", () => {
    const c = compositionAvecCadre(kit.bandelette, pageEntiere([...toutes, qr, code, dateHeure, heure]), zoneBc);
    expect(c.qrHoles).toEqual([{ x: 932, y: 1520, width: 200, height: 200 }]);
    expect(c.sessionCode).toEqual({ x: 656, y: 1770, width: 154, height: 28, rotation: 0, color: "#f0c400", align: "AlignLeft", prefix: true });
    // Mémo de la borne du 03/11 : police Qt, position, alignement, dateFormat DD/MM/YYYY ; pas de textKey ;
    // pas de `rotation` pour un texte droit
    expect(c.dynamicTexts).toEqual([
      {
        font: "Figtree,-1,32,5,700,0,0,0,0,0,0,0,0,0,0,1",
        position: { x: 656, y: 1720, width: 400, height: 40 },
        color: "#ffffff", alignment: ["AlignVCenter", "AlignHCenter"], dateFormat: "DD/MM/YYYY HH:mm",
      },
      {
        font: "Inter,-1,24,5,400,1,0,0,0,0,0,0,0,0,0,1",
        // Tournée de 90° (rotation des dynamicTexts, borne du 05/11) : rectangle visible, haut et étroit,
        // centré au même endroit (1180, 300) ; se lit de haut en bas
        position: { x: 1160, y: 200, width: 40, height: 200 },
        color: "#ffffff", alignment: ["AlignVCenter", "AlignLeft"], rotation: 90, dateFormat: "HH:mm",
      },
    ]);
  });

  it("QR toujours carré et dans la planche (mémo de la borne)", () => {
    // Étiré en largeur : carré du plus petit côté, centré
    const etire = { ...qr, width: 150, scaleX: 1 };
    const c = compositionAvecCadre(kit.bandelette, pageEntiere([...toutes, etire]), zoneBc);
    expect(c.qrHoles).toEqual([{ x: 932, y: 1520, width: 200, height: 200 }]);
    // Qui dépasse de la page : pas posé (sinon x négatif → événement refusé par la borne)
    const dehors = { ...qr, left: 10 };
    expect(compositionAvecCadre(kit.bandelette, pageEntiere([...toutes, dehors]), zoneBc).qrHoles).toEqual([]);
  });

  it("sans QR ni code posés au studio : ceux du kit, recouverts par le dessin, disparaissent", () => {
    const c = compositionAvecCadre(kit.bandelette, pageEntiere(toutes), zoneBc);
    expect(c.qrHoles).toEqual([]);
    expect(c.sessionCode).toBe(false);
    expect(c.dynamicTexts).toBeUndefined();
  });

  it("modèle du catalogue posé sur la bande : son fond (moitié de page) ne sert pas de repère", () => {
    const fondDuModele = { type: "Rect", originX: "left", originY: "top", left: 0, top: 0, width: 310, height: 922, _isSolidBg: true, _fromCatalogue: true };
    const c = compositionAvecCadre(kit.bandelette, pageEntiere([fondDuModele, ...toutes, qr]), zoneBc);
    expect(c.holes[0]).toEqual({ shootId: 0, x: 40, y: 80, width: 540, height: 380 });
    expect(c.holes[4]).toEqual({ shootId: 0, x: 790, y: 450, width: 282, height: 200 });
    expect(c.qrHoles).toEqual([{ x: 932, y: 1520, width: 200, height: 200 }]);
  });

  it("une miniature dont la zone a été supprimée (numéro 0) est ignorée", () => {
    const orpheline = { ...zone(3, true), _shootIndex: 0 };
    const c = compositionAvecCadre(kit.bandelette, pageEntiere([zone(0), zone(1), zone(2), zone(0, true), orpheline, qr]), zoneBc);
    expect(c.holes.map((h) => h.shootId)).toEqual([0, 1, 2, 0]);
  });

  it("bande seule (marque-page) : QR et code de la carte du kit gardés, même avec un QR posé sur la bande", () => {
    const c = compositionAvecCadre(kit.bandelette, canvas);
    expect(c.qrHoles).toEqual(kit.bandelette.qrHoles);
    expect(c.sessionCode).toEqual(kit.bandelette.sessionCode);
  });

  it("zip : le rendu couvre tout le cadre du kit", async () => {
    const r = reglagesParDefaut({ enseigne: "La Ruche", ville: "Trégueux", dateInstallation: new Date("2026-10-06T00:00:00Z") });
    r.gabarits.choisis = [{ id: "bandelette", gabarit: "bandelette" }];
    const maintenant = new Date("2026-11-03T10:00:00Z");
    const rouge = await sharp({ create: { width: 1240, height: 1844, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
    const cadres = [{ compositionId: "bandelette", canvas: pageEntiere([...toutes, qr, code]), formatId: "bandelette-carte", image: `data:image/png;base64,${rouge.toString("base64")}` }];
    const config = genererConfig({ code: "RA7K", motDePasseTableau: "MDP23456", reglages: r, horaires: [], maintenant, cadres });
    expect(config.compositions[0].qrHoles).toEqual([{ x: 932, y: 1520, width: 200, height: 200 }]);
    const zip = await JSZip.loadAsync(await genererZip({ config, modele: lireModele(), reglages: r, cadres, maintenant }));
    const cadre = await zip.file("Frames/strip_frame.png")!.async("nodebuffer");
    const pixel = async (x: number, y: number) => [...(await sharp(cadre).ensureAlpha().extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer())];
    // La carte souvenir aussi vient du studio
    expect(await pixel(900, 1700)).toEqual([255, 0, 0, 255]);
    expect(await pixel(10, 10)).toEqual([255, 0, 0, 255]);
  }, 60_000);
});

// Photo 10x15 paysage (demande du boss, 04/11/2026) : page 1844×1240, photo pleine page, cadre du kit
// transparent. Éditeur en 922×620, soit ×2 vers la page.
describe("photo 10x15 paysage", () => {
  const paysage = JSON.stringify({
    width: 922,
    height: 620,
    objects: [
      { type: "Rect", originX: "left", originY: "top", left: 40, top: 30, width: 600, height: 560, _isShootZone: true, _shootIndex: 1 },
      { type: "Textbox", originX: "left", originY: "top", left: 680, top: 560, width: 200, height: 20, fontSize: 16, fill: "#ffffff", textAlign: "center", fontFamily: "Inter", _zoneBorne: "date" },
    ],
  });

  it("gabarit du kit : page paysage, une photo pleine page, cadre et aperçu dans le zip du kit", () => {
    expect(kit.paysage.previewROI).toEqual({ x: 0, y: 0, width: 1844, height: 1240 });
    expect(kit.paysage.holes).toEqual([{ shootId: 0, x: 0, y: 0, width: 1844, height: 1240 }]);
    expect(kit.paysage).toMatchObject({ overlay: "Frames/paysage_frame.png", preview: "Frames/paysage_preview.jpg", sessionCode: false });
  });

  it("le studio n'y dessine qu'en carte postale paysage, une pose", () => {
    const cadre = { nom: "x", formatId: "carte-postale-paysage", nbPoses: 1, canvas: "{}", image: "data:image/png;base64,AA" };
    expect(verifierCadre("paysage", cadre)).toBeNull();
    expect(verifierCadre("paysage", { ...cadre, formatId: "carte-postale-portrait" })).toMatch(/ne convient pas/);
    expect(verifierCadre("paysage", { ...cadre, nbPoses: 2 })).toMatch(/1 pose/);
  });

  it("zones du cadre projetées sur la page paysage (×2), date dynamique comprise", () => {
    const c = compositionAvecCadre(kit.paysage, paysage);
    expect(c.holes).toEqual([{ shootId: 0, x: 80, y: 60, width: 1200, height: 1120 }]);
    expect(c.dynamicTexts).toEqual([expect.objectContaining({ position: { x: 1360, y: 1120, width: 400, height: 40 }, dateFormat: "DD/MM/YYYY" })]);
  });

  it("date tournée (exemple de la borne) : le long du bord droit, se lit de bas en haut", () => {
    const date = (angle: number) =>
      JSON.stringify({
        width: 922,
        height: 620,
        objects: [
          { type: "Rect", originX: "left", originY: "top", left: 0, top: 0, width: 922, height: 620, _isShootZone: true, _shootIndex: 1 },
          { type: "Textbox", originX: "center", originY: "center", left: 885, top: 310, width: 320, height: 30, angle, fontSize: 22, fill: "white", textAlign: "center", fontFamily: "Segoe UI", fontWeight: "bold", _zoneBorne: "date-heure" },
        ],
      });
    // -90 (= 270) : rectangle visible haut et étroit, centré sur (1770, 620)
    expect(compositionAvecCadre(kit.paysage, date(-90)).dynamicTexts).toEqual([
      { font: "Segoe UI,-1,44,5,700,0,0,0,0,0,0,0,0,0,0,1", position: { x: 1740, y: 300, width: 60, height: 640 }, color: "white", alignment: ["AlignVCenter", "AlignHCenter"], rotation: 270, dateFormat: "DD/MM/YYYY HH:mm" },
    ]);
    // Angle libre : transmis tel quel, la boîte de la ligne n'est pas échangée (puis ramenée dans la planche)
    expect(compositionAvecCadre(kit.paysage, date(45)).dynamicTexts).toEqual([expect.objectContaining({ position: { x: 1450, y: 590, width: 394, height: 60 }, rotation: 45 })]);
  });

  it("zip : cadre du studio en 1844×1240, aperçu refait", async () => {
    const r = reglagesParDefaut({ enseigne: "La Ruche", ville: "Trégueux", dateInstallation: new Date("2026-10-06T00:00:00Z") });
    r.gabarits = { choisis: [{ id: "paysage", gabarit: "paysage" }], accueil: ["paysage"] };
    const maintenant = new Date("2026-11-04T10:00:00Z");
    const png = await sharp({ create: { width: 1844, height: 1240, channels: 4, background: { r: 200, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
    const cadres = [{ compositionId: "paysage", canvas: paysage, image: `data:image/png;base64,${png.toString("base64")}` }];
    const config = genererConfig({ code: "RA7K", motDePasseTableau: "MDP23456", reglages: r, horaires: [], maintenant, cadres });
    expect(config.userSettings.welcomeFormats).toEqual(["paysage_preview"]);
    const zip = await JSZip.loadAsync(await genererZip({ config, modele: lireModele(), reglages: r, cadres, maintenant }));
    const cadre = await zip.file("Frames/paysage_frame.png")!.async("nodebuffer");
    expect(await sharp(cadre).metadata()).toMatchObject({ width: 1844, height: 1240 });
    expect([...(await sharp(cadre).extract({ left: 900, top: 600, width: 1, height: 1 }).raw().toBuffer())]).toEqual([200, 0, 0, 255]);
    expect(await sharp(await zip.file("Frames/paysage_preview.jpg")!.async("nodebuffer")).metadata()).toMatchObject({ width: 1844, height: 1240, format: "jpeg" });
  }, 60_000);
});

// Bandelette couchée (façon Tabobine, demande du boss du 04/11/2026) : même page que la bandelette, la
// bande se lit couchée ; ses 4 photos sont tournées d'un quart de tour par la borne (`rotation`).
describe("bandelette couchée", () => {
  const k = kit["bandelette-couchee"];

  it("kit : 4 zones tournées sur la bande, carte souvenir de la bandelette", () => {
    const bande = k.holes.slice(0, 4);
    expect(bande.every((h) => h.rotation === 270 && h.x + h.width <= 620 && h.y >= 0)).toBe(true);
    // Lue de gauche à droite après un quart de tour horaire : la 1re photo est en bas de la page
    expect(bande.map((h) => h.shootId)).toEqual([0, 1, 2, 3]);
    expect(bande[0].y).toBeGreaterThan(bande[3].y);
    expect(k.shoots.slice(0, 4).every((s) => s.width === 436 && s.height === 460)).toBe(true);
    expect(k.holes.slice(4)).toEqual(kit.bandelette.holes.filter((h) => h.x >= 620));
    expect(k).toMatchObject({ qrHoles: kit.bandelette.qrHoles, sessionCode: kit.bandelette.sessionCode, "2inchCut": true, overlay: "Frames/stripCouchee_frame.png" });
  });

  it("studio : gabarit bcc-4 de la page bandelette + carte, 4 poses", () => {
    const cadre = { nom: "x", formatId: "bandelette-carte", gabaritStudioId: "bcc-4", nbPoses: 4, canvas: "{}", image: "data:image/png;base64,AA" };
    expect(verifierCadre("bandelette-couchee", cadre)).toBeNull();
    expect(verifierCadre("bandelette-couchee", { ...cadre, gabaritStudioId: "bc-4" })).toMatch(/ne convient pas/);
  });

  it("une zone photo tournée au studio garde sa rotation ; sa prise de vue a les côtés inversés", () => {
    const canvasCouche = JSON.stringify({
      width: 620,
      height: 922,
      objects: [
        { type: "Rect", originX: "left", originY: "top", left: 15, top: 689, width: 230, height: 218, _isShootZone: true, _shootIndex: 1, _rotationPhoto: 270 },
        { type: "Rect", originX: "left", originY: "top", left: 395, top: 225, width: 141, height: 100, _isShootZone: true, _shootIndex: 1, _shootCopie: true },
      ],
    });
    const { holes, shoots } = zonesDuCadre(canvasCouche, { x: 0, y: 0, width: 1240, height: 1844 });
    expect(holes[0]).toEqual({ shootId: 0, x: 30, y: 1378, width: 460, height: 436, rotation: 270 });
    expect(shoots[0]).toEqual({ id: 0, width: 436, height: 460 });
    expect(holes[1].rotation).toBeUndefined();
    expect(shoots[1]).toEqual({ id: 0, width: 282, height: 200 });
  });

  it("publiable comme les autres gabarits, et compte comme un gabarit à carte et QR", () => {
    const r = reglagesParDefaut({ enseigne: "La Ruche", ville: "Trégueux", dateInstallation: new Date("2026-10-06T00:00:00Z") });
    r.gabarits = { choisis: [{ id: "bandelette-couchee", gabarit: "bandelette-couchee" }], accueil: [] };
    const controles = controler(r, true);
    expect(controles.filter((c) => c.niveau === "erreur")).toEqual([]);
    expect(controles.some((c) => /Aucun gabarit avec carte et QR/.test(c.message))).toBe(false);
  });
});

// Traits blancs au bord des photos (tirages du 08/12/2026) : la photo doit couvrir tout le trou du cadre
describe("zones photo et trous du cadre", () => {
  const page = { x: 0, y: 0, width: 1240, height: 1844 };
  const shoot = (o: object) => ({ type: "Rect", scaleX: 1, scaleY: 1, originX: "left", originY: "top", _isShootZone: true, _shootIndex: 1, ...o });
  const trous = (o: object) => zonesDuCadre(JSON.stringify({ width: 1240, height: 1844, objects: [shoot(o)] }), page).holes.map((t) => [t.x, t.y, t.width, t.height]);
  /** Canal alpha d'un cadre opaque percé de ces rectangles. */
  const alpha = (perces: number[][]) => {
    const a = new Uint8Array(1240 * 1844).fill(255);
    for (const [x, y, w, h] of perces) for (let j = y; j < y + h; j++) a.fill(0, j * 1240 + x, j * 1240 + x + w);
    return a;
  };
  const zones = (liste: number[][], rotation?: number) => ({
    holes: liste.map(([x, y, width, height], i) => ({ shootId: i, x, y, width, height, ...(rotation ? { rotation } : {}) })),
    shoots: [],
  });
  const cales = (liste: number[][], a: Uint8Array) => calerSurLeRendu(zones(liste), a, 1240, 1844, page).holes.map((t) => [t.x, t.y, t.width, t.height]);

  it("compte le contour du shoot comme fabric : le trou est le remplissage, centré dans la boîte", () => {
    expect(trous({ left: 40, top: 60, width: 538, height: 383, strokeWidth: 0 })).toEqual([[40, 60, 538, 383]]);
    expect(trous({ left: 40, top: 60, width: 538, height: 383, strokeWidth: 8, strokeUniform: true })).toEqual([[44, 64, 538, 383]]);
    expect(trous({ left: 309, top: 251.5, width: 538, height: 383, strokeWidth: 8, originX: "center", originY: "center" })).toEqual([[40, 60, 538, 383]]);
    expect(trous({ left: 40, top: 451, width: 538, height: 383, strokeWidth: 8, strokeUniform: true, originY: "bottom" })).toEqual([[44, 64, 538, 383]]);
    expect(trous({ left: 40, top: 60, width: 269, height: 191.5, scaleX: 2, scaleY: 2, strokeWidth: 4 })).toEqual([[44, 64, 538, 383]]);
  });

  it("cale chaque zone sur le trou percé dans l'image du cadre", () => {
    expect(cales([[40, 60, 538, 383]], alpha([[40, 60, 538, 383]]))).toEqual([[40, 60, 538, 383]]);
    expect(cales([[40, 60, 538, 383]], alpha([[44, 64, 538, 383]]))).toEqual([[44, 64, 538, 383]]);
    expect(cales([[40, 60, 538, 383]], alpha([[37, 57, 544, 389]]))).toEqual([[37, 57, 544, 389]]);
    // Deux shoots à 6 px l'un de l'autre : chacun son trou
    expect(cales([[40, 60, 538, 383], [40, 457, 538, 383]], alpha([[44, 64, 538, 383], [44, 453, 538, 383]]))).toEqual([[44, 64, 538, 383], [44, 453, 538, 383]]);
  });

  it("garde la zone calculée quand l'image ne dit rien de sûr", () => {
    // Cadre transparent partout, cadre sans trou, bandeau de 60 px posé sur le bas du shoot (les autres bords suivent)
    expect(cales([[40, 60, 538, 383]], new Uint8Array(1240 * 1844))).toEqual([[40, 60, 538, 383]]);
    expect(cales([[40, 60, 538, 383]], alpha([]))).toEqual([[40, 60, 538, 383]]);
    expect(cales([[40, 60, 538, 383]], alpha([[44, 64, 538, 319]]))).toEqual([[44, 64, 538, 379]]);
  });

  it("donne à la prise de vue les dimensions du trou calé, côtés inversés si la photo est couchée", () => {
    const r = calerSurLeRendu(zones([[30, 28, 460, 436]], 270), alpha([[33, 30, 460, 438]]), 1240, 1844, page);
    expect(r.holes.map((t) => [t.x, t.y, t.width, t.height])).toEqual([[33, 30, 460, 438]]);
    expect(r.shoots).toEqual([{ id: 0, width: 438, height: 460 }]);
  });
});

// Dimensions du kit (retour du boss, 14/12/2026 : des gabarits d'événements en 1240×1843 au lieu de 1240×1844).
// Le cadre et l'aperçu de la planche du kit faisaient 1843 px de haut pour une page annoncée en 1844 : un cadre
// dessiné au studio y était écrasé d'une ligne, et la borne recevait un cadre plus court que sa page. Chaque
// image du kit doit avoir les dimensions de la page de son gabarit (10x15 : 1240×1844 ; 15x20 de la « photo +
// deux cartes » : 2436×1844).
describe("kit : chaque cadre a les dimensions de sa page", () => {
  const PAGES: Record<keyof typeof kit, [number, number]> = {
    bandelette: [1240, 1844],
    "bandelette-couchee": [1240, 1844],
    pola: [1240, 1844],
    planche: [1240, 1844],
    carte: [2436, 1844],
    paysage: [1844, 1240],
  };
  const dimensions = async (chemin: string) => {
    const { width, height } = await sharp(readFileSync(new URL(`../modeles/evenement-nightlife/${chemin}`, import.meta.url))).metadata();
    return [width, height];
  };

  it("aucun gabarit du kit n'est oublié", () => {
    expect(Object.keys(PAGES).sort()).toEqual(Object.keys(kit).sort());
  });

  it.each(Object.entries(PAGES))("%s : cadre aux dimensions de la page, zones dedans, aperçu de la zone visible", async (nom, [largeur, hauteur]) => {
    const g = kit[nom as keyof typeof kit];
    expect(await dimensions(g.overlay)).toEqual([largeur, hauteur]);
    // L'aperçu couvre la page, ou seulement la zone visible (photo + deux cartes)
    const roi = g.previewROI;
    expect([[largeur, hauteur], [roi.width, roi.height]]).toContainEqual(await dimensions(g.preview));
    for (const z of [roi, ...g.holes, ...(g.qrHoles ?? [])]) {
      expect(z.x).toBeGreaterThanOrEqual(0);
      expect(z.y).toBeGreaterThanOrEqual(0);
      expect(z.x + z.width).toBeLessThanOrEqual(largeur);
      expect(z.y + z.height).toBeLessThanOrEqual(hauteur);
    }
  });

  it("zip : une planche dessinée au studio sort en 1240×1844, sans être écrasée d'une ligne", async () => {
    const r = reglagesParDefaut({ enseigne: "La Ruche", ville: "Trégueux", dateInstallation: new Date("2026-10-06T00:00:00Z") });
    r.gabarits = { choisis: [{ id: "planche", gabarit: "planche" }], accueil: ["planche"] };
    const maintenant = new Date("2026-12-14T10:00:00Z");
    const canvas = JSON.stringify({
      width: 1240,
      height: 1844,
      objects: [0, 1, 2, 3].map((i) => ({ type: "Rect", originX: "left", originY: "top", left: 40 + (i % 2) * 600, top: 100 + (i >> 1) * 600, width: 560, height: 560, _isShootZone: true, _shootIndex: i + 1 })),
    });
    // Rendu du studio : rouge, sa dernière ligne en bleu (elle doit rester la dernière ligne du cadre)
    const bleu = await sharp({ create: { width: 1240, height: 1, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } } }).png().toBuffer();
    const png = await sharp({ create: { width: 1240, height: 1844, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).composite([{ input: bleu, left: 0, top: 1843 }]).png().toBuffer();
    const cadres = [{ compositionId: "planche", canvas, image: `data:image/png;base64,${png.toString("base64")}`, formatId: "polaroid-multishoot" }];
    const config = genererConfig({ code: "RA7K", motDePasseTableau: "MDP23456", reglages: r, horaires: [], maintenant, cadres });
    expect(config.compositions[0].previewROI).toEqual({ x: 0, y: 0, width: 1240, height: 1844 });
    const zip = await JSZip.loadAsync(await genererZip({ config, modele: lireModele(), reglages: r, cadres, maintenant }));
    const cadre = await zip.file("Frames/multiShoot_frame.png")!.async("nodebuffer");
    expect(await sharp(cadre).metadata()).toMatchObject({ width: 1240, height: 1844 });
    const pixel = async (x: number, y: number) => [...(await sharp(cadre).ensureAlpha().extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer())];
    expect(await pixel(620, 1842)).toEqual([255, 0, 0, 255]);
    expect(await pixel(620, 1843)).toEqual([0, 0, 255, 255]);
    expect(await sharp(await zip.file("Frames/multiShoot_preview.jpg")!.async("nodebuffer")).metadata()).toMatchObject({ width: 1240, height: 1844, format: "jpeg" });
  }, 60_000);
});
