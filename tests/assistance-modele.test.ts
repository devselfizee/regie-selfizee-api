import { afterEach, describe, expect, it } from "vitest";
import { masquerCoordonnees, rediger, remplacerRedacteur, requete, type QuestionLibre } from "../src/assistance/modele.js";

// Texte libre de la page d'assistance : ce qui part chez le fournisseur du modèle. Sans réseau.

const question = (extra: Partial<QuestionLibre> = {}): QuestionLibre => ({
  langue: "fr",
  lieu: "Le Club",
  seanceLe: new Date("2026-12-13T02:55:00Z"),
  maintenant: new Date("2026-12-13T03:10:00Z"),
  constat: "Vous n'avez pas été débité : votre carte a été acceptée, mais le paiement n'a pas été enregistré. L'imprimante était en erreur à ce moment-là.",
  photo: "non_debite",
  suite: "rien",
  equipePrevenue: false,
  contactLaisse: false,
  borneMaintenant: { enLigne: true, imprimanteOk: false },
  historique: [],
  question: "j'ai payé ou pas ??",
  ...extra,
});

describe("masquerCoordonnees", () => {
  it("e-mail, téléphone et longue suite de chiffres remplacés ; heures, dates et montants gardés", () => {
    expect(masquerCoordonnees("écris-moi à jean.dupont@exemple.fr stp")).toBe("écris-moi à [coordonnées masquées] stp");
    expect(masquerCoordonnees("appelez le 06 12 34 56 78 ou +33 6.12.34.56.78")).toBe("appelez le [coordonnées masquées] ou [coordonnées masquées]");
    expect(masquerCoordonnees("ma carte 4970 1234 5678 9012")).toBe("ma carte [coordonnées masquées]");
    expect(masquerCoordonnees("vers 23:40 le 13/12/2026, 8,00 € et 2 photos")).toBe("vers 23:40 le 13/12/2026, 8,00 € et 2 photos");
  });
});

describe("requete", () => {
  it("consignes fixes en cache, puis la séance : constat de la fiche, photo, borne, langue ; aucun identifiant", () => {
    const r = requete(question(), "claude-opus-5-5");
    expect(r.model).toBe("claude-opus-5-5");
    expect(r.system).toHaveLength(2);
    expect(r.system[0].cache_control).toEqual({ type: "ephemeral" });
    // Rien de variable dans le bloc mis en cache
    expect(r.system[0].text).toBe(requete(question({ lieu: "Autre", question: "?" }), "claude-opus-5-5").system[0].text);
    const seance = r.system[1].text;
    expect(seance).toContain("lieu : Le Club");
    expect(seance).toContain("dimanche 13 décembre à 03:55");
    expect(seance).toContain("constat : Vous n'avez pas été débité");
    expect(seance).toContain("photo : il n'a rien payé pour cette séance");
    expect(seance).toContain("borne en ce moment : en ligne, imprimante en erreur");
    expect(seance).toContain("langue de la page : français");
    expect(JSON.stringify(r)).not.toMatch(/S513|K7PX2M/);
    expect(r.messages).toEqual([{ role: "user", content: "j'ai payé ou pas ??" }]);
    expect(r.output_config.effort).toBe("low");
  });

  it("l'historique devient des tours de conversation, en commençant par l'invité", () => {
    const r = requete(
      question({
        historique: [
          { auteur: "assistant", texte: "(réponse orpheline)" },
          { auteur: "invite", texte: "ma photo est pas sortie" },
          { auteur: "assistant", texte: "Tu n'as rien payé pour cette séance." },
        ],
        question: "ok et je peux en refaire une ?",
      })
    );
    expect(r.messages).toEqual([
      { role: "user", content: "ma photo est pas sortie" },
      { role: "assistant", content: "Tu n'as rien payé pour cette séance." },
      { role: "user", content: "ok et je peux en refaire une ?" },
    ]);
  });

  it("repli côté serveur demandé, sauf pour Claude Haiku qui n'en a pas", () => {
    expect(requete(question(), "claude-opus-5-5")).toMatchObject({ betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" });
    const haiku = requete(question(), "claude-haiku-5-5");
    expect(haiku).not.toHaveProperty("fallbacks");
    expect(haiku).not.toHaveProperty("betas");
  });
});

describe("rediger", () => {
  afterEach(() => remplacerRedacteur(null));

  it("quel que soit le fournisseur, les coordonnées écrites par l'invité sont masquées avant de partir", async () => {
    let recu: QuestionLibre | undefined;
    remplacerRedacteur(async (q) => {
      recu = q;
      return { texte: "ok", prevenirEquipe: false };
    });
    await rediger(question({ historique: [{ auteur: "invite", texte: "mon mail : a@b.fr" }, { auteur: "assistant", texte: "Bien noté." }], question: "rappelez-moi au 06 12 34 56 78" }));
    expect(recu?.question).toBe("rappelez-moi au [coordonnées masquées]");
    expect(recu?.historique).toEqual([{ auteur: "invite", texte: "mon mail : [coordonnées masquées]" }, { auteur: "assistant", texte: "Bien noté." }]);
  });

  it("le fournisseur échoue : pas de réponse, sans erreur pour l'invité", async () => {
    remplacerRedacteur(async () => {
      throw new Error("panne");
    });
    expect(await rediger(question())).toBeNull();
  });
});
