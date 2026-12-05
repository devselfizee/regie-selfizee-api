import { describe, expect, it } from "vitest";
import { cumulerVentes, estVenteReelle, rapprocherParHeure, venteAffichee } from "../src/lib/seancesVentes.js";

// Lien ventes ↔ séances commun à la galerie, à la fiche d'un média et aux Paiements (retour de Seb du 04/12)
const v = (statut: string, montantTtcCents: number, extra: Record<string, unknown> = {}) => ({
  statut,
  test: false,
  montantTtcCents,
  moyenPaiement: "SANS_CONTACT",
  nbTirages: 3 as number | null,
  ...extra,
});
const MIN = 60_000;

describe("ventes d'une séance", () => {
  it("vraie vente : acceptée, débitée, pas de test, pas à 0 €", () => {
    expect(estVenteReelle(v("ACCEPTEE", 900))).toBe(true);
    expect(estVenteReelle(v("EXPIREE", 1400))).toBe(false);
    expect(estVenteReelle(v("ANNULEE", 1400))).toBe(false);
    expect(estVenteReelle(v("ACCEPTEE", 0))).toBe(false);
    expect(estVenteReelle(v("ACCEPTEE", 900, { test: true }))).toBe(false);
    expect(estVenteReelle(v("ACCEPTEE", 900, { moyenPaiement: "AUCUN" }))).toBe(false);
  });

  it("séance ZURV9N : deux tentatives sans réponse puis un paiement accepté → payée 9 €", () => {
    const a = venteAffichee([v("EXPIREE", 1400), v("EXPIREE", 1400), v("ACCEPTEE", 900)]);
    expect(a).toMatchObject({ statut: "ACCEPTEE", montantTtcCents: 900, paiements: 1, tentatives: 3, nbTirages: 3 });
  });

  it("sans paiement accepté : la dernière tentative, non payée", () => {
    expect(venteAffichee([v("EXPIREE", 1400), v("ANNULEE", 1400)])).toMatchObject({ statut: "ANNULEE", paiements: 0, tentatives: 2 });
    expect(venteAffichee([])).toBeNull();
  });

  it("« +1 pour un pote » : les paiements acceptés s'additionnent", () => {
    expect(venteAffichee([v("ACCEPTEE", 900), v("REFUSEE", 500), v("ACCEPTEE", 500, { nbTirages: 1 })])).toMatchObject({ montantTtcCents: 1400, nbTirages: 4, paiements: 2 });
  });

  it("cumul par séance : les tentatives ne comptent pas", () => {
    const c = cumulerVentes([
      { cle: "a", ...v("EXPIREE", 1400) },
      { cle: "a", ...v("ACCEPTEE", 900) },
      { cle: "b", ...v("EXPIREE", 1400) },
    ]);
    expect(c.get("a")).toEqual({ montantTtcCents: 900, paiements: 1, moyenPaiement: "SANS_CONTACT" });
    expect(c.has("b")).toBe(false);
    expect(cumulerVentes([{ cle: 1, ...v("ACCEPTEE", 900) }], true).get(1)?.approximatif).toBe(true);
  });
});

describe("rapprochement par borne et heure", () => {
  const t0 = Date.UTC(2026, 11, 4, 14, 30);
  const m = (id: number, borneId: number, minutes: number) => ({ id: BigInt(id), borneId, instant: t0 + minutes * MIN });

  it("le média de la même borne le plus proche du paiement, dans [paiement − 10 min, paiement + 1 min]", () => {
    const medias = [m(1, 352, 0), m(2, 352, 4), m(3, 220, 5), m(4, 352, 20)];
    const r = rapprocherParHeure(
      [
        { cle: "a", borneId: 352, instant: t0 + 6 * MIN }, // 2 (4 min avant) plutôt que 1 (6 min avant)
        { cle: "b", borneId: 352, instant: t0 + 19.5 * MIN }, // 4 : prise de vue 30 s après le paiement
        { cle: "c", borneId: 352, instant: t0 + 15 * MIN }, // rien : 11 min après 2, 5 min avant 4
        { cle: "d", borneId: 999, instant: t0 + 4 * MIN }, // autre borne
      ],
      medias
    );
    expect(r.get("a")?.id).toBe(2n);
    expect(r.get("b")?.id).toBe(4n);
    expect(r.has("c")).toBe(false);
    expect(r.has("d")).toBe(false);
  });

  it("à écart égal, le média préféré", () => {
    const medias = [
      { ...m(1, 352, 0), video: true },
      { ...m(2, 352, 0), video: false },
    ];
    const r = rapprocherParHeure([{ cle: 1, borneId: 352, instant: t0 + MIN }], medias, (actuel, autre) => actuel.video && !autre.video);
    expect(r.get(1)?.id).toBe(2n);
  });
});
