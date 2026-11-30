import { describe, expect, it } from "vitest";
import { genererConfig, type HoraireOuverture } from "../src/config-evenement/generation.js";
import { aRepublier, memeConfig, reglagesEffectifs, type ContexteLieu, type EvenementPublie } from "../src/config-evenement/publication.js";
import { infosLieuSchema, reglagesParDefaut } from "../src/config-evenement/reglages.js";
import { GRILLE_DEFAUT } from "../src/tarifs/grille.js";

// « À republier » (30/11/2026) : un événement publié doit le redevenir quand ce qu'il reprend de son lieu change
// (tarifs de base ou du lieu, infos et contacts, horaires), pas seulement quand sa fiche est modifiée. Sans base.

const lieu = { enseigne: "La Ruche", ville: "Trégueux", dateInstallation: new Date("2026-10-06T00:00:00Z") };
const horaires: HoraireOuverture[] = [{ jourSemaine: 5, ouverture: "22:00", fermeture: "05:00" }];
const reglages = reglagesParDefaut(lieu);
const contexte = (): ContexteLieu => ({
  tarifsLieu: { grille: structuredClone(GRILLE_DEFAUT) },
  infosLieu: infosLieuSchema.parse(reglages.lieu),
  horaires: structuredClone(horaires),
});

/** PostgreSQL (jsonb) rend les clés dans un autre ordre : on les inverse pour le vérifier. */
const commeEnBase = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(commeEnBase) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, commeEnBase(x)])) : v;

/** L'événement tel qu'il sort d'une publication faite avec ce contexte. */
function publie(c: ContexteLieu, d: { habituel?: boolean; nom?: string | null } = {}): EvenementPublie {
  const publieeLe = new Date("2026-11-20T10:00:00Z");
  const habituel = d.habituel ?? true;
  const nom = d.nom ?? null;
  const config = genererConfig({
    code: "RAAA", motDePasseTableau: "1234", reglages: reglagesEffectifs(reglages, c), horaires: c.horaires, maintenant: publieeLe,
    // Un cadre dessiné au studio : il ne doit pas fausser la comparaison
    cadres: [{ compositionId: reglages.gabarits.choisis[0]?.id ?? "x", canvas: JSON.stringify({ objects: [] }), formatId: null }],
    nomEvenement: habituel ? null : nom,
  });
  return { code: "RAAA", motDePasseTableau: "1234", habituel, nom, reglages, publieeLe, updatedAt: publieeLe, configPubliee: commeEnBase(JSON.parse(JSON.stringify(config))) };
}

describe("événement à republier", () => {
  it("tout juste publié : rien à republier, quel que soit l'ordre des clés rendu par la base", () => {
    expect(aRepublier(publie(contexte()), contexte())).toBe(false);
    expect(aRepublier(publie(contexte(), { habituel: false, nom: "Halloween" }), contexte())).toBe(false);
  });

  it("jamais publié, ou fiche modifiée depuis : à publier", () => {
    const e = publie(contexte());
    expect(aRepublier({ ...e, publieeLe: null, configPubliee: null }, contexte())).toBe(true);
    expect(aRepublier({ ...e, updatedAt: new Date("2026-11-21T08:00:00Z") }, contexte())).toBe(true);
  });

  it("tarifs de base ou du lieu corrigés : à republier pour l'événement qui en hérite", () => {
    const e = publie(contexte());
    const c = contexte();
    c.tarifsLieu.grille.paliers[0].prixCents = 400;
    expect(aRepublier(e, c)).toBe(true);
    const numerique = contexte();
    numerique.tarifsLieu.grille.numeriqueCents = 200;
    expect(aRepublier(e, numerique)).toBe(true);
  });

  it("événement aux tarifs propres : un changement des tarifs du lieu ne le concerne pas", () => {
    const propres = structuredClone(reglages);
    propres.tarifs.herite = false;
    const publieeLe = new Date("2026-11-20T10:00:00Z");
    const config = genererConfig({ code: "RBBB", motDePasseTableau: "1234", reglages: reglagesEffectifs(propres, contexte()), horaires, maintenant: publieeLe, nomEvenement: "Noël" });
    const e: EvenementPublie = { code: "RBBB", motDePasseTableau: "1234", habituel: false, nom: "Noël", reglages: propres, publieeLe, updatedAt: publieeLe, configPubliee: JSON.parse(JSON.stringify(config)) };
    const c = contexte();
    c.tarifsLieu.grille.paliers[0].prixCents = 400;
    expect(aRepublier(e, c)).toBe(false);
  });

  it("contact d'assistance, nom affiché ou horaires du lieu corrigés : à republier", () => {
    const e = publie(contexte());
    const assistance = contexte();
    assistance.infosLieu.assistance = { proprietaire: "client", telephone: "06 12 34 56 78", email: null };
    expect(aRepublier(e, assistance)).toBe(true);
    const nom = contexte();
    nom.infosLieu.nom = "La Ruche Club";
    expect(aRepublier(e, nom)).toBe(true);
    const ouverture = contexte();
    ouverture.horaires[0].fermeture = "06:00";
    expect(aRepublier(e, ouverture)).toBe(true);
  });

  it("la date de publication et les cadres du studio ne comptent pas dans la comparaison", () => {
    const a = { event: { code: "R", updateDate: "2026-11-20 10:00:00" }, compositions: [{ id: 1 }], web: { city: "X" } };
    const b = { web: { city: "X" }, compositions: [], event: { updateDate: "2026-11-30 09:00:00", code: "R" } };
    expect(memeConfig(a, b)).toBe(true);
    expect(memeConfig(a, { ...b, web: { city: "Y" } })).toBe(false);
  });
});
