import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reglagesParDefaut } from "../src/config-evenement/reglages.js";

// « Dupliquer » un cadre de la fiche événement : copie vers une autre composition du même gabarit, avec une
// base simulée (pas de base de données).

const reglages = reglagesParDefaut({ enseigne: "La Ruche", ville: "Trégueux", dateInstallation: new Date("2026-10-06T00:00:00Z") });
reglages.gabarits.choisis = [
  { id: "pola", gabarit: "pola" },
  { id: "pola-ab12", gabarit: "pola" },
  { id: "planche", gabarit: "planche" },
];

const base = vi.hoisted(() => {
  // Sans Keycloak : l'application prend l'utilisateur de développement (admin)
  delete process.env.KEYCLOAK_URL;
  return { cadres: new Map<string, Record<string, unknown>>(), audits: [] as unknown[] };
});
vi.mock("../src/lib/prisma.js", () => ({
  prisma: {
    user: { upsert: async () => ({ id: 1, email: "dev@local", nom: "Dev", prenom: "", role: "ADMIN", lieuId: null, isActive: true, keycloakSub: null }) },
    auditLog: { create: async ({ data }: { data: unknown }) => base.audits.push(data) },
    configEvenement: {
      findFirst: async ({ where }: { where: { habituel: boolean } }) => (where.habituel ? { id: 70, lieuId: 7, habituel: true, reglages } : null),
      update: async () => ({}),
    },
    cadreEvenement: {
      findFirst: async ({ where }: { where: { gabarit: string; dessin: string; image?: string } }) =>
        [...base.cadres.values()].find((c) => c.dessin === where.dessin && c.gabarit === where.gabarit && (where.image === undefined || c.image === where.image)) ?? null,
      findUnique: async ({ where }: { where: { configEvenementId_compositionId: { compositionId: string } } }) =>
        base.cadres.get(where.configEvenementId_compositionId.compositionId) ?? null,
      upsert: async ({ where, create, update }: { where: { configEvenementId_compositionId: { compositionId: string } }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const id = where.configEvenementId_compositionId.compositionId;
        const avant = base.cadres.get(id);
        const apres = avant ? { ...avant, ...update } : { ...create };
        base.cadres.set(id, apres);
        return apres;
      },
    },
  },
}));
const { creerApp } = await import("../src/app.js");
const api = request(creerApp());

const original = {
  id: 1, configEvenementId: 70, lieuId: 7, compositionId: "pola", gabarit: "pola", nom: "La Ruche — pola", formatId: "polaroid", gabaritStudioId: "pol-1",
  nbPoses: 1, canvas: '{"objects":[]}', image: "data:image/png;base64,iVBORw0KGgo=", vignette: "data:image/jpeg;base64,/9j/", dessin: "0f3a9c1e5b7d4a6f8e2c1b0d9a8f7e6d", createdAt: new Date(), updatedAt: new Date(),
};

beforeEach(() => {
  base.cadres = new Map([["pola", original]]);
  base.audits = [];
});

describe("dupliquer un cadre", () => {
  it("copie canvas, rendu et vignette vers la nouvelle composition, et le journalise", async () => {
    await api.post("/api/lieux/7/evenement/cadres/pola/dupliquer").send({ vers: "pola-ab12" }).expect(201);
    const copie = base.cadres.get("pola-ab12")!;
    expect(copie).toMatchObject({ compositionId: "pola-ab12", configEvenementId: 70, lieuId: 7, canvas: original.canvas, image: original.image, vignette: original.vignette, formatId: "polaroid", nbPoses: 1 });
    expect(base.cadres.get("pola")).toBe(original);
    expect(base.audits).toEqual([expect.objectContaining({ entiteId: "70:pola-ab12", action: "CREATION", apres: expect.objectContaining({ copieDe: "pola" }) })]);
  });

  it("refuse une autre composition du kit, une composition absente ou sans cadre à copier", async () => {
    expect((await api.post("/api/lieux/7/evenement/cadres/pola/dupliquer").send({ vers: "planche" }).expect(400)).body.message).toMatch(/même gabarit/);
    await api.post("/api/lieux/7/evenement/cadres/pola/dupliquer").send({ vers: "pola-zz99" }).expect(404);
    await api.post("/api/lieux/7/evenement/cadres/pola-ab12/dupliquer").send({ vers: "pola" }).expect(404);
    await api.post("/api/lieux/7/evenement/cadres/pola/dupliquer").send({ vers: "pola" }).expect(400);
  });
});

// Le dessin d'un cadre : ce qui permet à la liste « Cadres du lieu » de n'en montrer qu'un quand il a été copié
describe("dessin d'un cadre", () => {
  const saisie = { nom: "La Ruche — pola", formatId: "polaroid", gabaritStudioId: "pol-1", nbPoses: 1, canvas: '{"objects":[]}', image: original.image };
  const AUTRE_RENDU = "data:image/png;base64,iVBORw0KGgoAAAAN";
  const enregistrer = async (composition: string, annonce: { dessin?: string; inchange?: boolean; image?: string } = {}) => {
    await api.put(`/api/lieux/7/evenement/cadres/${composition}`).send({ ...saisie, ...annonce }).expect(200);
    const cadre = base.cadres.get(composition)!;
    // Ce que le studio annonce ne s'écrit pas tel quel en base
    expect(cadre).not.toHaveProperty("inchange");
    return cadre.dessin as string;
  };

  it("« Dupliquer » de la fiche : la copie garde le dessin de l'original", async () => {
    await api.post("/api/lieux/7/evenement/cadres/pola/dupliquer").send({ vers: "pola-ab12" }).expect(201);
    expect(base.cadres.get("pola-ab12")!.dessin).toBe(original.dessin);
  });

  it("cadre du lieu repris sans retouche : garde le dessin, que le studio le dise ou que le rendu soit identique", async () => {
    expect(await enregistrer("pola-ab12", { dessin: original.dessin, inchange: true, image: AUTRE_RENDU })).toBe(original.dessin);
    base.cadres.delete("pola-ab12");
    expect(await enregistrer("pola-ab12", { dessin: original.dessin, inchange: false })).toBe(original.dessin);
  });

  it("cadre retouché : dessin nouveau, y compris sur le cadre d'origine", async () => {
    const copie = await enregistrer("pola-ab12", { dessin: original.dessin, inchange: false, image: AUTRE_RENDU });
    expect(copie).toMatch(/^[a-f0-9-]{36}$/);
    expect(copie).not.toBe(original.dessin);
    expect(await enregistrer("pola", { dessin: original.dessin, image: AUTRE_RENDU })).not.toBe(original.dessin);
    // Rien d'annoncé (modèle vierge, catalogue) : dessin nouveau aussi
    expect(await enregistrer("pola-ab12")).not.toBe(original.dessin);
  });

  it("dessin annoncé mais inconnu pour ce lieu et ce gabarit : dessin nouveau", async () => {
    const inconnu = "ffffffffffffffffffffffffffffffff";
    expect(await enregistrer("pola-ab12", { dessin: inconnu, inchange: true })).not.toBe(inconnu);
    // Le dessin d'un pola ne vaut pas pour une planche
    const planche = { ...saisie, formatId: "polaroid-multishoot", gabaritStudioId: "polm-4", nbPoses: 4, dessin: original.dessin, inchange: true };
    await api.put("/api/lieux/7/evenement/cadres/planche").send(planche).expect(200);
    expect(base.cadres.get("planche")!.dessin).not.toBe(original.dessin);
  });
});
