import { describe, expect, it } from "vitest";
import { cadreSchema, unParDessin, verifierCadre, type CadreSaisi } from "../src/config-evenement/cadres.js";

// Cadres du studio de la fiche événement : le cadre doit correspondre au gabarit du kit
const PNG = "data:image/png;base64,iVBORw0KGgo=";
const cadre = (p: Partial<CadreSaisi>): CadreSaisi =>
  cadreSchema.parse({ nom: "La Ruche — bandelette", formatId: "marque-page", gabaritStudioId: "mp-4", nbPoses: 4, canvas: "{}", image: PNG, ...p });

describe("cadres de la fiche événement", () => {
  it("accepte une bandelette 4 poses sur le marque-page", () => {
    expect(verifierCadre("bandelette", cadre({}))).toBeNull();
  });

  it("refuse un format qui ne correspond pas au gabarit", () => {
    expect(verifierCadre("bandelette", cadre({ formatId: "polaroid", gabaritStudioId: "pol-1" }))).toMatch(/format/);
    expect(verifierCadre("planche", cadre({ formatId: "polaroid-multishoot", gabaritStudioId: "polm-2", nbPoses: 2 }))).toMatch(/gabarit/);
  });

  it("refuse un nombre de poses différent de celui du kit", () => {
    expect(verifierCadre("bandelette", cadre({ nbPoses: 3 }))).toMatch(/4 poses/);
    expect(verifierCadre("pola", cadre({ formatId: "polaroid", gabaritStudioId: "pol-1", nbPoses: 2 }))).toMatch(/1 pose,/);
  });

  it("laisse le choix entre polaroid et carte postale portrait pour le pola", () => {
    expect(verifierCadre("pola", cadre({ formatId: "polaroid", gabaritStudioId: "pol-1", nbPoses: 1 }))).toBeNull();
    expect(verifierCadre("pola", cadre({ formatId: "carte-postale-portrait", gabaritStudioId: "cpprt-2", nbPoses: 1 }))).toBeNull();
  });

  it("n'accepte que des images en data URL", () => {
    expect(() => cadre({ image: "https://exemple.fr/cadre.png" })).toThrow();
    expect(() => cadre({ vignette: "data:image/gif;base64,R0lG" })).toThrow();
  });
});

// Départ « Cadre du lieu » du studio : un cadre copié d'un événement à l'autre n'apparaît qu'une fois
describe("cadres du lieu : un seul par dessin", () => {
  it("garde le premier de chaque dessin, dans l'ordre reçu, et compte ses copies", () => {
    const liste = [
      { id: 1, dessin: "a" },
      { id: 2, dessin: "b" },
      { id: 3, dessin: "a" },
      { id: 4, dessin: "a" },
      { id: 5, dessin: "c" },
    ];
    expect(unParDessin(liste)).toEqual([
      { id: 1, dessin: "a", copies: 2 },
      { id: 2, dessin: "b", copies: 0 },
      { id: 5, dessin: "c", copies: 0 },
    ]);
  });

  it("le studio peut annoncer un dessin (md5 des cadres d'avant, ou UUID), rien d'autre", () => {
    const base = { nom: "x", formatId: "polaroid", nbPoses: 1, canvas: "{}", image: PNG };
    expect(cadreSchema.parse({ ...base, dessin: "0f3a9c1e5b7d4a6f8e2c1b0d9a8f7e6d" }).dessin).toBe("0f3a9c1e5b7d4a6f8e2c1b0d9a8f7e6d");
    expect(cadreSchema.parse({ ...base, dessin: "3b241101-e2bb-4255-8caf-4136c566a962" }).dessin).toBe("3b241101-e2bb-4255-8caf-4136c566a962");
    expect(() => cadreSchema.parse({ ...base, dessin: "n'importe quoi" })).toThrow();
  });
});
