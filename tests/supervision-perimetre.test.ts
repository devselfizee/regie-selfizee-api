import { describe, expect, it } from "vitest";
import { bornesDuPerimetre } from "../src/routes/supervision.js";

// Live monitoring : un client ne voit que les bornes installées en ce moment dans ses lieux, tous ses lieux
describe("bornesDuPerimetre", () => {
  const maintenant = new Date("2026-12-18T20:00:00Z");

  it("salarié qui voit tout : aucune condition", () => {
    expect(bornesDuPerimetre(null, maintenant)).toEqual({});
  });

  it("client à deux lieux : les bornes des deux lieux, affectées à cet instant", () => {
    expect(bornesDuPerimetre({ lieuIds: [12, 34] }, maintenant)).toEqual({
      affectations: {
        some: {
          debut: { lte: maintenant },
          OR: [{ fin: null }, { fin: { gt: maintenant } }],
          lieu: { supprimeLe: null, id: { in: [12, 34] } },
        },
      },
    });
  });

  it("client sans lieu : aucune borne (liste vide, jamais tout le parc)", () => {
    expect(bornesDuPerimetre({ lieuIds: [] }, maintenant)).toMatchObject({ affectations: { some: { lieu: { id: { in: [] } } } } });
  });

  it("commercial : les lieux dont il est le commercial", () => {
    expect(bornesDuPerimetre({ commercialId: 7 }, maintenant)).toMatchObject({ affectations: { some: { lieu: { commercialId: 7 } } } });
  });
});
