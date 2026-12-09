import { afterEach, describe, expect, it } from "vitest";
import type { Request } from "express";
import { realmDeLEmetteur } from "../src/middleware/auth.js";
import { droitsPermisAuxClients, estAdminPlateforme, fusionDroits, peutVoirTout, userCan } from "../src/middleware/permissions.js";
import { droitsDuProfil, grantsRegie, libellesDe, lireDroitsDuProfil, profilApporteur, profilsClientsAutorises, viderCacheProfils } from "../src/permissions/droitsProfils.js";
import { peutEtreApporteur } from "../src/routes/apporteurs.js";
import { compteDemande, compteRegieAdmis, DROIT_COMME, lieuxDuCompteRegie, nomDuCompte, perimetreLieux, peutSeConnecterComme } from "../src/middleware/utilisateur.js";
import { utilisateurSuperAdmin } from "../src/lib/superAdmin.js";
import { CLES, DROITS_COMPTES_REGIE } from "../src/permissions/schema.js";
import { perimetreVentes } from "../src/routes/ventes.js";

// Comptes clients de la Régie, realm « regie » (option 2 du 20/11/2026)

describe("jeton : realm d'après l'émetteur", () => {
  const acceptes = new Map([
    ["https://auth/realms/konitys", { realm: "konitys" as const }],
    ["https://auth/realms/regie", { realm: "regie" as const }],
  ]);
  it("salarié, client, ou refusé", () => {
    expect(realmDeLEmetteur("https://auth/realms/konitys", acceptes)).toBe("konitys");
    expect(realmDeLEmetteur("https://auth/realms/regie", acceptes)).toBe("regie");
    expect(realmDeLEmetteur("https://auth/realms/autre", acceptes)).toBeNull();
    expect(realmDeLEmetteur(undefined, acceptes)).toBeNull();
  });
});

const requete = (o: { regie?: boolean; droits?: string; jeton?: string; profilId?: number }) =>
  ({
    realm: o.regie ? "regie" : undefined,
    header: (n: string) => (n.toLowerCase() === "x-dev-droits" ? o.droits : undefined),
    headers: o.jeton ? { authorization: `Bearer ${o.jeton}` } : {},
    utilisateur: { profilId: o.profilId ?? null },
  }) as unknown as Request;

describe("droits d'un compte régie : refus par défaut", () => {
  it("sans Keycloak (dev) : rien sans X-Dev-Droits, jamais admin ni « tous les lieux »", async () => {
    expect(await userCan(requete({ regie: true }), "ventes.view")).toBe(false);
    expect(await userCan(requete({ regie: true, droits: "ventes.view" }), "ventes.view")).toBe(true);
    expect(await userCan(requete({ regie: true, droits: "*" }), "ventes.view")).toBe(false);
    expect(await peutVoirTout(requete({ regie: true, droits: "lieux.view_any" }), "lieux.view_any")).toBe(false);
    expect(await estAdminPlateforme(requete({ regie: true }))).toBe(false);
    // Un salarié garde le comportement actuel : tout autorisé sans en-tête
    expect(await userCan(requete({}), "ventes.view")).toBe(true);
  });

  describe("avec Keycloak, gateway non configuré", () => {
    const avant = { kc: process.env.KEYCLOAK_URL, gw: process.env.KONITYS_GATEWAY_URL };
    afterEach(() => {
      if (avant.kc === undefined) delete process.env.KEYCLOAK_URL;
      else process.env.KEYCLOAK_URL = avant.kc;
      if (avant.gw === undefined) delete process.env.KONITYS_GATEWAY_URL;
      else process.env.KONITYS_GATEWAY_URL = avant.gw;
      viderCacheProfils();
    });
    it("le salarié passe (fail-open, inchangé), le compte régie n'a aucun droit", async () => {
      process.env.KEYCLOAK_URL = "https://auth.invalid";
      delete process.env.KONITYS_GATEWAY_URL;
      expect(await userCan(requete({ jeton: "abc" }), "ventes.view")).toBe(true);
      expect(await userCan(requete({ regie: true, jeton: "abc", profilId: 12 }), "ventes.view")).toBe(false);
      expect(await userCan(requete({ regie: true, jeton: "abc" }), "app.access")).toBe(false);
    });
  });
});

describe("droits d'un profil de l'Admin Panel", () => {
  afterEach(() => viderCacheProfils());

  // Forme confirmée par la plateforme le 23/11/2026 : data.direct (true | false) et data.inherited (listes de profils source)
  const reponse = {
    data: {
      direct: { regie: { "app.access": true, "paiements.view": false }, bornes: { x: true } },
      inherited: { regie: { "ventes.view": [{ id: 12, name: "Client – chiffres" }], "exports.view": [] }, bornes: { y: [{ id: 1, name: "?" }] } },
    },
  };

  it("droits effectifs : vrais en direct ou présents en hérité, seulement l'app regie", () => {
    expect(grantsRegie(reponse)).toEqual({ "app.access": true, "ventes.view": true });
    // Profil inexistant : direct {} sans 404 → aucun droit ; réponses inattendues : aucun droit
    expect(grantsRegie({ data: { direct: {}, inherited: {} } })).toEqual({});
    expect(grantsRegie({ data: [] })).toEqual({});
    expect(grantsRegie(null)).toEqual({});
  });

  it("lit le profil une fois (les hérités sont déjà calculés par le gateway) et garde en cache", async () => {
    const appels: string[] = [];
    const lire = async (c: string) => {
      appels.push(c);
      return reponse;
    };
    expect(await droitsDuProfil(1, lire)).toEqual({ "app.access": true, "ventes.view": true });
    expect(await droitsDuProfil(1, lire)).toEqual({ "app.access": true, "ventes.view": true });
    expect(appels).toEqual(["/api/permissions/profiles/1/permissions"]);
  });

  it("droits illisibles : null (le compte n'a alors aucun droit), avec la raison pour l'écran de refus", async () => {
    expect(await droitsDuProfil(9, async () => Promise.reject(new Error("HTTP 401")))).toBeNull();
    expect(await lireDroitsDuProfil(9, async () => Promise.reject(new Error("HTTP 401")))).toEqual({ droits: null, raison: "LECTURE_ECHOUEE", detail: "HTTP 401" });
  });

  it("noms des profils et profils autorisés pour les clients", () => {
    expect(libellesDe({ data: [{ id: 3, name: "Client – chiffres" }, { id: "x", name: "?" }] })).toEqual({ 3: "Client – chiffres" });
    expect(profilsClientsAutorises("12, 14;12 abc")).toEqual([12, 14]);
    expect(profilsClientsAutorises(undefined)).toEqual([]);
  });
});

describe("périmètre d'un compte régie", () => {
  it("lieux cochés parmi ceux de l'entreprise ; aucun coché = tous ceux de l'entreprise", () => {
    expect(lieuxDuCompteRegie([1, 2, 9], [1, 2, 3])).toEqual([1, 2]);
    expect(lieuxDuCompteRegie([], [1, 2, 3])).toEqual([1, 2, 3]);
    expect(lieuxDuCompteRegie([9], [])).toEqual([]);
  });

  it("jamais « ceux dont il est le commercial », même sans lieu", () => {
    const u = { id: 5, email: "a@b.fr", nom: "", prenom: "", role: "PARTENAIRE" as const, voitTousLieux: false, lieuIds: [], compte: "REGIE" as const };
    expect(perimetreLieux(u)).toEqual({ lieuIds: [] });
    expect(perimetreLieux({ ...u, compte: "KONITYS" })).toEqual({ commercialId: 5 });
  });

  it("un compte client n'est jamais super admin, même avec un e-mail de ADMIN_EMAILS", () => {
    const u = { id: 1, email: "chef@selfizee.fr", nom: "", prenom: "", role: "ADMIN" as const, voitTousLieux: false, lieuIds: [] };
    expect(utilisateurSuperAdmin({ ...u, compte: "KONITYS" }, "chef@selfizee.fr")).toBe(true);
    expect(utilisateurSuperAdmin({ ...u, compte: "REGIE" }, "chef@selfizee.fr")).toBe(false);
  });
});

describe("apporteurs d'affaires dans le realm « regie » (03/12/2026)", () => {
  const base = { isActive: true, entrepriseId: null, profilId: 40, entreprise: null };
  it("un compte régie sans entreprise n'entre qu'avec le profil apporteur", () => {
    expect(compteRegieAdmis(base, 40)).toBe(true);
    expect(compteRegieAdmis({ ...base, profilId: 12 }, 40)).toBe(false);
    expect(compteRegieAdmis({ ...base, profilId: null }, 40)).toBe(false);
    expect(compteRegieAdmis(base, null)).toBe(false); // profil apporteur non configuré
    expect(compteRegieAdmis({ ...base, isActive: false }, 40)).toBe(false);
  });
  it("un compte d'entreprise suit son entreprise, même avec le profil apporteur", () => {
    expect(compteRegieAdmis({ ...base, entrepriseId: 3, entreprise: { actif: true } }, 40)).toBe(true);
    expect(compteRegieAdmis({ ...base, entrepriseId: 3, entreprise: { actif: false } }, 40)).toBe(false);
  });
  describe("qui peut être apporteur", () => {
    const avant = process.env.REGIE_PROFIL_APPORTEUR;
    afterEach(() => {
      if (avant === undefined) delete process.env.REGIE_PROFIL_APPORTEUR;
      else process.env.REGIE_PROFIL_APPORTEUR = avant;
    });
    it("apporteur invité ou compte Konitys ; pas un compte régie sans entreprise d'un autre profil", () => {
      process.env.REGIE_PROFIL_APPORTEUR = "40";
      expect(peutEtreApporteur({ compte: "REGIE", entrepriseId: null, profilId: 40 })).toBe(true);
      expect(peutEtreApporteur({ compte: "REGIE", entrepriseId: null, profilId: 12 })).toBe(false);
      expect(peutEtreApporteur({ compte: "KONITYS", entrepriseId: null, profilId: null })).toBe(true); // anciens apporteurs
    });
    it("sans profil apporteur configuré : les comptes Konitys seulement, comme avant", () => {
      delete process.env.REGIE_PROFIL_APPORTEUR;
      expect(peutEtreApporteur({ compte: "KONITYS", entrepriseId: null, profilId: null })).toBe(true);
      expect(peutEtreApporteur({ compte: "REGIE", entrepriseId: null, profilId: 40 })).toBe(false);
    });
    it("REGIE_PROFIL_APPORTEUR : un id, sinon rien", () => {
      expect(profilApporteur("40")).toBe(40);
      expect(profilApporteur(" 7 ")).toBe(7);
      expect(profilApporteur("")).toBeNull();
      expect(profilApporteur("abc")).toBeNull();
      expect(profilApporteur(undefined)).toBeNull();
    });
  });
});

describe("droits permis aux comptes clients (retour de Seb du 05/12/2026)", () => {
  it("la fiche du lieu, sa modification et le suivi restent aux salariés, même cochés dans un profil client", () => {
    const d = droitsPermisAuxClients({ "app.access": true, "ventes.view": true, "lieux.edit": true, "suivi.view": true, "evenements.view": true, "medias.view": true, "commissions.view": true, "lieux.view_any": true });
    expect(d).toEqual({ "app.access": true, "ventes.view": true, "evenements.view": true, "medias.view": true, "commissions.view": true });
  });
  it("chaque droit permis existe dans le schéma", () => {
    for (const k of DROITS_COMPTES_REGIE) expect(CLES.has(k), k).toBe(true);
  });
});

describe("client qui est aussi apporteur (03/12/2026)", () => {
  it("les droits de ses profils s'additionnent ; un profil illisible n'ajoute rien", () => {
    expect(fusionDroits([{ "app.access": true, "ventes.view": true, "pages.mes_apports.view": false }, { "pages.mes_apports.view": true, "apporteurs.view_own": true }])).toEqual({
      "app.access": true, "ventes.view": true, "pages.mes_apports.view": true, "apporteurs.view_own": true,
    });
    expect(fusionDroits([{ "app.access": true }, null])).toEqual({ "app.access": true });
    expect(fusionDroits([])).toEqual({});
  });
  it("un client d'entreprise peut être apporteur une fois le profil apporteur configuré", () => {
    const avant = process.env.REGIE_PROFIL_APPORTEUR;
    process.env.REGIE_PROFIL_APPORTEUR = "40";
    try {
      expect(peutEtreApporteur({ compte: "REGIE", entrepriseId: 3, profilId: 12 })).toBe(true);
    } finally {
      if (avant === undefined) delete process.env.REGIE_PROFIL_APPORTEUR;
      else process.env.REGIE_PROFIL_APPORTEUR = avant;
    }
  });
});

describe("paiements : un client ne voit que les ventes de ses lieux (07/12/2026)", () => {
  const req = (u: Record<string, unknown>) => ({ utilisateur: { id: 1, email: "", nom: "", prenom: "", role: "ADMIN", ...u } }) as never;
  it("compte client : ses lieux, même aucun", () => {
    expect(perimetreVentes(req({ compte: "REGIE", voitTousLieux: false, lieuIds: [3, 7] }))).toEqual({ lieuId: { in: [3, 7] } });
    expect(perimetreVentes(req({ compte: "REGIE", voitTousLieux: false, lieuIds: [] }))).toEqual({ lieuId: { in: [] } });
  });
  it("commercial : ses lieux ; tous les lieux : pas de filtre", () => {
    expect(perimetreVentes(req({ compte: "KONITYS", voitTousLieux: false, lieuIds: [] }))).toEqual({ lieu: { commercialId: 1 } });
    expect(perimetreVentes(req({ compte: "KONITYS", voitTousLieux: true, lieuIds: [] }))).toEqual({});
  });
});

describe("connexion d'un salarié à la place d'un compte client", () => {
  it("l'en-tête ne désigne qu'un id de compte", () => {
    expect(compteDemande("42")).toBe(42);
    expect(compteDemande(" 7 ")).toBe(7);
    for (const v of [undefined, "", "0", "-3", "4.5", "12abc", "1 OR 1=1", "99999999999"]) expect(compteDemande(v), String(v)).toBeNull();
  });

  it("le droit existe, et aucun compte client ne peut le recevoir", () => {
    expect(CLES.has(DROIT_COMME)).toBe(true);
    expect(DROITS_COMPTES_REGIE.has(DROIT_COMME)).toBe(false);
  });

  it("mode fermé : accordé au salarié qui a le droit, jamais à un compte client", async () => {
    expect(await peutSeConnecterComme(requete({ droits: DROIT_COMME }))).toBe(true);
    expect(await peutSeConnecterComme(requete({ droits: "entreprises.manage" }))).toBe(false);
    expect(await peutSeConnecterComme(requete({ droits: "*" }))).toBe(true);
    expect(await peutSeConnecterComme(requete({ regie: true, droits: DROIT_COMME }))).toBe(false);
  });

  it("nom du compte au journal", () => {
    expect(nomDuCompte({ prenom: "Seb", nom: "Test", email: "seb@exemple.fr" })).toBe("Seb Test (seb@exemple.fr)");
    expect(nomDuCompte({ prenom: "", nom: "", email: "seb@exemple.fr" })).toBe("seb@exemple.fr");
  });
});
