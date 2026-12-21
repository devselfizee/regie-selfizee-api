import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { creerApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { genererCle } from "../src/lib/cleBorne.js";
import { initialiserReferentiel } from "../src/referentiel/initial.js";
import { MAX_ALERTES_HEURE, MAX_MESSAGES, purgerAssistance } from "../src/assistance/conversations.js";
import { ecrireJeton } from "../src/assistance/jeton.js";
import { remplacerRedacteur, type QuestionLibre, type ReponseLibre } from "../src/assistance/modele.js";
import { viderBase } from "./aide.js";

// Assistance aux invités, étape 3 : la page d'assistance cherche une séance, ouvre une conversation, l'invité touche
// des boutons ; une personne est prévenue par une alerte de la Régie.
const app = creerApp();
const api = request(app);
const SECRET = "secret-de-la-page-d-assistance";
afterAll(async () => {
  delete process.env.ASSISTANCE_API_SECRET;
  delete process.env.ASSISTANCE_MODELE_MAX_JOUR;
  remplacerRedacteur(null);
  await prisma.$disconnect();
});

// La recherche ne remonte qu'à 7 jours : les séances du test sont datées d'il y a 40 minutes
const T0 = Math.floor(Date.now() / 60_000) * 60_000 - 40 * 60_000;
const a = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const JOUR = new Intl.DateTimeFormat("fr-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(T0)).replace(/-/g, "");
const NON_DEBITEE = `S513-${JOUR}-K7PX2M`;
const PAYEE = `S513-${JOUR}-AAAAAA`;

let cle: string;
let lieuId: number;

beforeEach(async () => {
  process.env.ASSISTANCE_API_SECRET = SECRET;
  delete process.env.ASSISTANCE_MODELE_MAX_JOUR;
  remplacerRedacteur(null);
  await prisma.assistanceConversation.deleteMany();
  await prisma.evenementAppareil.deleteMany();
  await prisma.etatAppareil.deleteMany();
  await viderBase();
  await initialiserReferentiel();
  const bar = await prisma.refValeur.findFirstOrThrow({ where: { categorie: "TYPE_LIEU", code: "BAR" } });
  const gamme = await prisma.gamme.findUniqueOrThrow({ where: { code: "SPHERIK" } });
  const alice = await prisma.user.create({ data: { email: "alice@test.fr", nom: "Martin", prenom: "Alice", role: "COMMERCIAL" } });
  await prisma.user.create({ data: { email: "bob@test.fr", nom: "Durand", prenom: "Bob", role: "COMMERCIAL" } });
  const k = genererCle();
  cle = k.cle;
  const borneId = (await prisma.borne.create({ data: { identifiant: "S513", gammeId: gamme.id, statut: "INSTALLEE", apiKeyHash: k.hash, apiKeyPrefix: k.prefixe } })).id;
  lieuId = (await prisma.lieu.create({ data: { raisonSociale: "C", enseigne: "Le Club", typeLieuId: bar.id, commercialId: alice.id } })).id;
  await prisma.affectationBorne.create({ data: { borneId, lieuId, debut: new Date("2026-10-01T00:00:00Z") } });
});

const borne = (chemin: string, corps: Record<string, unknown>) =>
  api.post(`/ingest/v1/${chemin}`).set("Authorization", `Bearer ${cle}`).send({ schema_version: "1.1", borne_id: "S513", ...corps }).expect(200);
const vente = (id: string, horodatage: string, statut: string, extra: Record<string, unknown> = {}) => ({
  transaction_id: id, horodatage, montant_ttc_centimes: 800, devise: "EUR", statut,
  module: { type: "HEXAPAY" }, moyen_paiement: "sans_contact", produit: { code: "TIRAGE", nb_tirages: 1 }, ...extra,
});

/** Carte acceptée, impression lancée, enregistrement abandonné : l'invité n'a rien payé */
async function seanceNonDebitee() {
  const r = await borne("transactions", { envoye_le: a(6), logiciel_version: "2026.12.1", transactions: [vente(`${NON_DEBITEE}-1`, a(2), "offert", { carte_fin: "1234" })] });
  expect(r.body).toMatchObject({ creees: 1, rejetees: 0 });
  const p = await borne("parcours", {
    envoye_le: a(6), logiciel_version: "2026.12.1",
    parcours: [{
      parcours_id: NON_DEBITEE, evenement: "FJT5", kit: "nightlife", debut: a(0), fin: a(4), duree_s: 240, issue: "validee", photos: 1, tirages: 1,
      etapes: { photo: a(0), paiement: a(1), paiement_demande: a(1), impression: a(2) },
      paiement: { demandes: 1, statut: "offert", montant_ttc_centimes: 800, passages: [{ demande: a(1), reponse: a(1), statut: "accepte", enregistrement: { statut: "abandonne" } }] },
    }],
  });
  expect(p.body).toMatchObject({ crees: 1, rejetees: 0 });
}

/** Payé, et l'imprimante n'avait plus de papier trois minutes après */
async function seancePayeeSansTirage() {
  await borne("transactions", { envoye_le: a(16), logiciel_version: "2026.12.1", transactions: [vente(`${PAYEE}-1`, a(10), "accepte", { encaissement: "confirme", carte_fin: "5678" })] });
  await borne("heartbeats", { heartbeats: [{ horodatage: a(13), logiciel_version: "1", imprimante_ok: false, erreurs: [{ code: "PRN_PAPIER_FIN", composant: "imprimante" }] }] });
}

const page = {
  post: (url: string, corps: Record<string, unknown>) => api.post(`/assistance/v1${url}`).set("X-Assistance-Token", SECRET).send(corps),
  get: (url: string) => api.get(`/assistance/v1${url}`).set("X-Assistance-Token", SECRET),
};
const ouvrir = async (seance: string, langue = "fr") => (await page.post("/conversations", { jeton: ecrireJeton(seance), langue }).expect(201)).body;
const alertes = () => prisma.alerte.findMany({ where: { type: "ASSISTANCE_INVITE" }, orderBy: { id: "asc" } });

describe("/assistance/v1 — accès", () => {
  it("réservé au serveur de la page : 503 sans secret configuré, 401 avec un mauvais secret", async () => {
    await api.post("/assistance/v1/recherche").send({ borne: "S513" }).expect(401);
    await api.post("/assistance/v1/recherche").set("X-Assistance-Token", "faux").send({ borne: "S513" }).expect(401);
    delete process.env.ASSISTANCE_API_SECRET;
    await api.post("/assistance/v1/recherche").set("X-Assistance-Token", SECRET).send({ borne: "S513" }).expect(503);
  });
});

describe("POST /assistance/v1/recherche", () => {
  it("les séances de la borne autour de l'heure, avec un jeton chacune ; les 4 chiffres de la carte gardent la sienne", async () => {
    await seanceNonDebitee();
    await seancePayeeSansTirage();
    const r = (await page.post("/recherche", { borne: "s513", vers: a(3) }).expect(200)).body;
    expect(r.seances).toHaveLength(2);
    // L'heure donnée est celle du passage au terminal (a(2)), pas celle du début de la séance (a(0))
    expect(r.seances[0]).toMatchObject({ le: a(2), montantCents: 800 });
    expect(Object.keys(r.seances[0]).sort()).toEqual(["etat", "jeton", "le", "montantCents", "tirages"]);
    // Le jeton ouvre la conversation de cette séance
    const c = (await page.post("/conversations", { jeton: r.seances[0].jeton, langue: "es" }).expect(201)).body;
    expect(c).toMatchObject({ langue: "es", seance: { code: "K7PX2M", borne: "S513", lieu: "Le Club", le: a(2) }, statut: { verdict: "non_debite" } });

    const carte = (await page.post("/recherche", { borne: "S513", vers: a(3), carte: "5678" }).expect(200)).body;
    expect(carte.seances).toHaveLength(1);
    expect(carte.seances[0].le).toBe(a(10));
    // Rien de la carte ne ressort
    expect(JSON.stringify([r, carte])).not.toMatch(/1234|5678/);
  });

  it("les dernières séances de la borne, la plus récente d'abord, sans donner d'heure", async () => {
    await seanceNonDebitee();
    await seancePayeeSansTirage();
    // Elles datent de 30 et 40 minutes : autour de maintenant, on ne trouve rien
    expect((await page.post("/recherche", { borne: "S513" }).expect(200)).body.seances).toEqual([]);
    const r = (await page.post("/recherche", { borne: "S513", dernieres: true }).expect(200)).body;
    expect(r.seances.map((s: { le: string }) => s.le)).toEqual([a(10), a(2)]);
    // De quoi reconnaître la sienne quand l'heure et le prix se ressemblent : ce que la séance est devenue
    expect(r.seances.map((s: { etat: string }) => s.etat)).toEqual(["payee_non_sortie", "non_debite"]);
    const c = (await page.post("/conversations", { jeton: r.seances[1].jeton }).expect(201)).body;
    // Séance choisie dans la liste : la conversation le retient
    expect(c.origine).toBe("liste");
    expect(c).toMatchObject({ seance: { code: "K7PX2M" }, statut: { verdict: "non_debite" } });
    await page.post("/recherche", { borne: "S999", dernieres: true }).expect(404);
    await page.post("/recherche", { borne: "S513", dernieres: false }).expect(400);
  });

  it("borne inconnue : 404 ; heure trop ancienne ou dans le futur : aucune séance", async () => {
    await seanceNonDebitee();
    await page.post("/recherche", { borne: "S999" }).expect(404);
    const vieux = new Date(T0 - 8 * 86_400_000).toISOString();
    expect((await page.post("/recherche", { borne: "S513", vers: vieux }).expect(200)).body.seances).toEqual([]);
    expect((await page.post("/recherche", { borne: "S513", vers: new Date(Date.now() + 3 * 3600_000).toISOString() }).expect(200)).body.seances).toEqual([]);
    await page.post("/recherche", { borne: "S513", carte: "12" }).expect(400);
  });
});

describe("conversation d'un invité", () => {
  it("non débité : le statut dès l'ouverture, les boutons répondent d'après la fiche, personne n'est dérangé", async () => {
    await seanceNonDebitee();
    const c = await ouvrir(NON_DEBITEE);
    expect(c.statut).toEqual({
      verdict: "non_debite", raison: "accepte_non_enregistre", montantDebiteCents: 0, montantRembourseCents: 0, carteAccepteeSansDebit: true,
      impressionLancee: true, tirages: 1, imprimanteEnErreur: null, suite: "rien",
    });
    expect(c).toMatchObject({ humainPrevenu: false, contactLaisse: false, messages: [] });

    await page.post(`/conversations/${c.id}/messages`, { bouton: "debit" }).expect(201);
    const r = (await page.post(`/conversations/${c.id}/messages`, { bouton: "photo" }).expect(201)).body;
    expect(r.messages.map((m: { auteur: string; code: string }) => `${m.auteur}:${m.code}`)).toEqual(["invite:debit", "assistant:paiement", "invite:photo", "assistant:photo"]);
    expect(r.messages[1].donnees).toMatchObject({ verdict: "non_debite", raison: "accepte_non_enregistre" });
    expect(r.messages[3].donnees).toEqual({ cas: "non_debite", montantDebiteCents: 0 });
    expect(await alertes()).toEqual([]);
    // La page se recharge : même conversation
    expect((await page.get(`/conversations/${c.id}`).expect(200)).body).toEqual(r);
  });

  it("« Parler à quelqu'un » : le bouton seul ne prévient personne, le message de l'invité lève l'alerte, une seule par séance, sans son contact dedans", async () => {
    await seanceNonDebitee();
    const c = await ouvrir(NON_DEBITEE);
    // Il touche le bouton : on lui demande d'écrire son message, personne n'est encore prévenu
    const demande = (await page.post(`/conversations/${c.id}/messages`, { bouton: "humain" }).expect(201)).body;
    expect(demande).toMatchObject({ humainPrevenu: false, contactLaisse: false });
    expect(demande.messages.at(-2)).toMatchObject({ auteur: "invite", code: "humain", texte: null });
    expect(demande.messages.at(-1)).toMatchObject({ auteur: "assistant", code: "humain", donnees: { contact: false, transmis: false, prevenue: false } });
    expect(await alertes()).toEqual([]);

    const r = (await page.post(`/conversations/${c.id}/messages`, { bouton: "humain", contact: "06 12 34 56 78", texte: "Le videur dit que j'ai payé" }).expect(201)).body;
    expect(r).toMatchObject({ humainPrevenu: true, contactLaisse: true });
    expect(r.messages.at(-2)).toMatchObject({ auteur: "invite", code: "equipe", texte: "Le videur dit que j'ai payé" });
    expect(r.messages.at(-1)).toMatchObject({ auteur: "assistant", code: "humain", donnees: { contact: true, transmis: true, prevenue: true } });
    expect(JSON.stringify(r)).not.toContain("06 12");

    const [alerte, ...autres] = await alertes();
    expect(autres).toEqual([]);
    expect(alerte).toMatchObject({ niveau: "WARNING", statut: "NOUVELLE", lieuId });
    expect(alerte.message).toBe(`S513 (Le Club) : un invité demande à parler à quelqu'un (séance ${NON_DEBITEE}, non débité). Séance choisie par l'invité dans une liste : vérifier que c'est bien la sienne.`);
    expect(JSON.stringify(alerte)).not.toContain("06 12");

    // Il insiste, puis rouvre la page : pas d'autre alerte
    await page.post(`/conversations/${c.id}/messages`, { bouton: "humain", texte: "Toujours personne" }).expect(201);
    // Dans le chat, il écrit son numéro au fil du message : il est rangé à part, comme celui du formulaire
    const autre = await ouvrir(NON_DEBITEE);
    const chat = (await page.post(`/conversations/${autre.id}/messages`, { bouton: "humain", texte: "Rappelez-moi au 07 98 76 54 32, merci" }).expect(201)).body;
    expect(chat).toMatchObject({ humainPrevenu: true, contactLaisse: true });
    expect(await alertes()).toHaveLength(1);

    // La Régie retrouve la conversation et le contact
    const liste = (await api.get(`/api/assistance/conversations?humain=1&seance=${NON_DEBITEE}`).expect(200)).body;
    expect(liste).toHaveLength(2);
    expect(liste.find((x: { id: string }) => x.id === c.id)).toMatchObject({ contact: "06 12 34 56 78", humainMotif: "demande", alerteId: alerte.id, lieuId });
    expect(liste.find((x: { id: string }) => x.id === autre.id)).toMatchObject({ contact: "07 98 76 54 32", humainMotif: "demande" });
  });

  it("payé et tirage sans doute pas sorti : une personne est prévenue dès l'ouverture", async () => {
    await seancePayeeSansTirage();
    const c = await ouvrir(PAYEE);
    expect(c.statut).toMatchObject({ verdict: "debite", montantDebiteCents: 800, imprimanteEnErreur: true, suite: "geste_a_prevoir" });
    expect(c.humainPrevenu).toBe(true);
    const [alerte] = await alertes();
    expect(alerte.message).toBe(`S513 (Le Club) : un invité a payé 8,00 € et son tirage n'est sans doute pas sorti (séance ${PAYEE}, débité de 8,00 €). Séance choisie par l'invité dans une liste : vérifier que c'est bien la sienne.`);

    const r = (await page.post(`/conversations/${c.id}/messages`, { bouton: "photo" }).expect(201)).body;
    expect(r.messages.at(-1).donnees).toEqual({ cas: "payee_non_sortie", montantDebiteCents: 800 });
    // Un deuxième invité, ou la page rouverte : pas d'autre alerte automatique
    await ouvrir(PAYEE);
    expect(await alertes()).toHaveLength(1);
    // Sa demande explicite, avec un contact, en lève une à elle
    await page.post(`/conversations/${c.id}/messages`, { bouton: "humain", contact: "invite@exemple.fr" }).expect(201);
    expect((await alertes()).map((x) => x.cleDedup)).toEqual([`ASSISTANCE_INVITE:${PAYEE}:fiche`, `ASSISTANCE_INVITE:${PAYEE}:demande`]);
  });

  it("QR code de la borne : la conversation s'ouvre avec l'identifiant de séance ; rien reçu encore : personne n'est dérangé tout seul", async () => {
    // La vente n'est pas encore arrivée à la Régie
    const c = (await page.post("/conversations", { seance: NON_DEBITEE, langue: "en" }).expect(201)).body;
    expect(c.statut).toMatchObject({ verdict: "inconnu", raison: "rien_recu", suite: "a_verifier" });
    expect(c).toMatchObject({ langue: "en", humainPrevenu: false, seance: { code: "K7PX2M", lieu: "Le Club", le: null } });
    const r = (await page.post(`/conversations/${c.id}/messages`, { bouton: "photo" }).expect(201)).body;
    expect(r.messages.at(-1).donnees.cas).toBe("a_verifier");
    expect(await alertes()).toEqual([]);

    // Elle arrive : la même conversation répond, sans rouvrir
    await seanceNonDebitee();
    expect((await page.get(`/conversations/${c.id}`).expect(200)).body).toMatchObject({ statut: { verdict: "non_debite" }, seance: { lieu: "Le Club", le: a(2) } });

    // S'il le demande, une personne est prévenue même sans rien de reçu ; le lieu est celui où la borne est installée
    const vide = (await page.post("/conversations", { seance: `S513-${JOUR}-QQQQQQ` }).expect(201)).body;
    // QR code de la séance : elle est sûre, l'alerte ne demande pas de la vérifier
    expect(vide.origine).toBe("qr");
    await page.post(`/conversations/${vide.id}/messages`, { bouton: "humain", texte: "La borne ne répond plus" }).expect(201);
    expect((await alertes()).map((x) => x.message)).toEqual([`S513 (Le Club) : un invité demande à parler à quelqu'un (séance S513-${JOUR}-QQQQQQ, rien reçu de la borne pour cette séance)`]);

    // Refus : identifiant illisible, trop ancien, borne inconnue, jeton et séance ensemble
    await page.post("/conversations", { seance: "n-importe-quoi" }).expect(404);
    await page.post("/conversations", { seance: "S513-20260101-K7PX2M" }).expect(404);
    await page.post("/conversations", { seance: `S999-${JOUR}-K7PX2M` }).expect(404);
    await page.post("/conversations", { seance: NON_DEBITEE, jeton: ecrireJeton(NON_DEBITEE) }).expect(400);
    await page.post("/conversations", {}).expect(400);
  });

  it("identifiants de séance inventés : dix alertes par borne et par heure au plus, les conversations restent", async () => {
    for (let i = 0; i < MAX_ALERTES_HEURE + 2; i++) {
      const c = (await page.post("/conversations", { seance: `S513-${JOUR}-FAUX${String(i).padStart(2, "0")}` }).expect(201)).body;
      expect((await page.post(`/conversations/${c.id}/messages`, { bouton: "humain", texte: "Au secours" }).expect(201)).body.humainPrevenu).toBe(true);
    }
    expect(await alertes()).toHaveLength(MAX_ALERTES_HEURE);
    expect(await prisma.assistanceConversation.count({ where: { humainMotif: "demande" } })).toBe(MAX_ALERTES_HEURE + 2);
  });

  it("GET /bornes/:borne : le lieu de la borne pour l'écran de l'autocollant", async () => {
    expect((await page.get("/bornes/s513").expect(200)).body).toEqual({ borne: "S513", lieu: "Le Club" });
    await page.get("/bornes/S999").expect(404);
    await page.get("/bornes/x").expect(404);
  });

  it("refus : jeton faux, expiré ou d'une borne inconnue, conversation inconnue, bouton ou contact invalides, trop de messages", async () => {
    await seanceNonDebitee();
    await page.post("/conversations", { jeton: NON_DEBITEE }).expect(404);
    await page.post("/conversations", { jeton: ecrireJeton(NON_DEBITEE, -10) }).expect(404);
    await page.post("/conversations", { jeton: ecrireJeton(`S999-${JOUR}-K7PX2M`) }).expect(404);
    await page.post("/conversations", { jeton: ecrireJeton(NON_DEBITEE), langue: "de" }).expect(400);
    await page.get("/conversations/pas-un-uuid").expect(404);
    await page.get("/conversations/3f9a2c1e-0b7d-4e55-9a10-6c2f8d1b4e77").expect(404);
    await page.post("/conversations/3f9a2c1e-0b7d-4e55-9a10-6c2f8d1b4e77/messages", { bouton: "debit" }).expect(404);

    const c = await ouvrir(NON_DEBITEE);
    await page.post(`/conversations/${c.id}/messages`, { bouton: "rembourse-moi" }).expect(400);
    await page.post(`/conversations/${c.id}/messages`, { bouton: "humain", contact: "appelez-moi" }).expect(400);
    await page.post(`/conversations/${c.id}/messages`, { bouton: "humain", texte: "x".repeat(501) }).expect(400);
    expect(await prisma.assistanceMessage.count()).toBe(0);

    await prisma.assistanceMessage.createMany({ data: Array.from({ length: MAX_MESSAGES }, () => ({ conversationId: c.id, auteur: "invite", code: "debit" })) });
    expect((await page.post(`/conversations/${c.id}/messages`, { bouton: "debit" }).expect(429)).body.error).toBe("LIMITE");
  });

  it("purge : après 30 jours, messages et contact effacés, la conversation ne s'ouvre plus mais reste comptée", async () => {
    await seanceNonDebitee();
    const vieille = await ouvrir(NON_DEBITEE);
    await page.post(`/conversations/${vieille.id}/messages`, { bouton: "humain", contact: "invite@exemple.fr", texte: "Bonjour" }).expect(201);
    const recente = await ouvrir(NON_DEBITEE);
    await page.post(`/conversations/${recente.id}/messages`, { bouton: "debit" }).expect(201);
    await prisma.assistanceConversation.update({ where: { id: vieille.id }, data: { createdAt: new Date(Date.now() - 31 * 86_400_000) } });

    expect(await purgerAssistance()).toBe(1);
    expect(await purgerAssistance()).toBe(0);
    const c = await prisma.assistanceConversation.findUniqueOrThrow({ where: { id: vieille.id }, include: { messages: true } });
    expect(c).toMatchObject({ contact: null, messages: [], seance: NON_DEBITEE, humainMotif: "demande" });
    expect(c.purgeeLe).not.toBeNull();
    await page.get(`/conversations/${vieille.id}`).expect(404);
    await page.post(`/conversations/${vieille.id}/messages`, { bouton: "debit" }).expect(404);
    expect((await page.get(`/conversations/${recente.id}`).expect(200)).body.messages).toHaveLength(2);
  });
});

describe("GET /api/assistance/conversations", () => {
  it("droits : paiements.view exigé, et seulement les conversations de ses lieux", async () => {
    await seanceNonDebitee();
    await ouvrir(NON_DEBITEE);
    const en = (email: string, droits: string) => api.get("/api/assistance/conversations").set("X-Dev-Utilisateur", email).set("X-Dev-Droits", droits);
    expect((await en("alice@test.fr", "app.access,lieux.view_own,paiements.view").expect(200)).body).toHaveLength(1);
    expect((await en("bob@test.fr", "app.access,lieux.view_own,paiements.view").expect(200)).body).toEqual([]);
    await en("alice@test.fr", "app.access,lieux.view_own,ventes.view").expect(403);
  });
});

describe("/assistance/v1 — texte libre (modèle de langage)", () => {
  /** Un rédacteur à la place du fournisseur : il note ce qu'il reçoit et répond ce qu'on lui dit */
  function redacteur(reponses: (ReponseLibre | null | Error)[]) {
    const recues: QuestionLibre[] = [];
    remplacerRedacteur(async (q) => {
      recues.push(q);
      const r = reponses[recues.length - 1] ?? null;
      if (r instanceof Error) throw r;
      return r;
    });
    return recues;
  }
  const libres = (c: { messages: { auteur: string; code: string; texte: string | null; donnees: unknown }[] }) =>
    c.messages.filter((m) => m.code?.startsWith("libre")).map((m) => [m.auteur, m.code, m.texte, m.donnees]);

  it("éteint par défaut : la page ne le propose pas et une question écrite est refusée, les boutons marchent", async () => {
    await seanceNonDebitee();
    const c = await ouvrir(NON_DEBITEE);
    expect(c.texteLibre).toBe(false);
    expect((await page.post(`/conversations/${c.id}/messages`, { texte: "ai-je payé ?" }).expect(400)).body.error).toBe("TEXTE_LIBRE_DESACTIVE");
    await page.post(`/conversations/${c.id}/messages`, { bouton: "debit" }).expect(201);
  });

  it("allumé : le modèle reçoit le constat de la fiche, sa réponse est gardée ; la question suivante porte l'historique", async () => {
    await seanceNonDebitee();
    const recues = redacteur([
      { texte: "Tu n'as pas été débité.", prevenirEquipe: false },
      { texte: "Oui, dès que la borne est repartie.", prevenirEquipe: false },
    ]);
    const c = await ouvrir(NON_DEBITEE, "en");
    expect(c.texteLibre).toBe(true);

    let r = (await page.post(`/conversations/${c.id}/messages`, { texte: "  j'ai payé ou pas ? mon mail : jean@exemple.fr  " }).expect(201)).body;
    expect(libres(r)).toEqual([
      // La Régie garde le message tel quel ; le modèle, lui, ne voit pas les coordonnées
      ["invite", "libre", "j'ai payé ou pas ? mon mail : jean@exemple.fr", null],
      ["assistant", "libre", "Tu n'as pas été débité.", { equipePrevenue: false }],
    ]);
    expect(recues[0]).toMatchObject({
      langue: "en",
      lieu: "Le Club",
      constat: "Vous n'avez pas été débité : votre carte a été acceptée, mais le paiement n'a pas été enregistré. L'impression a été lancée.",
      photo: "non_debite",
      suite: "rien",
      equipePrevenue: false,
      contactLaisse: false,
      historique: [],
      question: "j'ai payé ou pas ? mon mail : [coordonnées masquées]",
    });
    expect(recues[0].seanceLe?.toISOString()).toBe(a(2));
    // Rien qui identifie la séance ou l'invité ne part
    expect(JSON.stringify(recues[0])).not.toMatch(/K7PX2M|S513|1234|jean@/);
    expect(r.humainPrevenu).toBe(false);
    expect(await alertes()).toEqual([]);

    r = (await page.post(`/conversations/${c.id}/messages`, { texte: "je peux en refaire une ?" }).expect(201)).body;
    expect(recues[1].historique).toEqual([
      { auteur: "invite", texte: "j'ai payé ou pas ? mon mail : [coordonnées masquées]" },
      { auteur: "assistant", texte: "Tu n'as pas été débité." },
    ]);
    expect(libres(r)).toHaveLength(4);
    // Les boutons restent sans modèle
    await page.post(`/conversations/${c.id}/messages`, { bouton: "photo" }).expect(201);
    expect(recues).toHaveLength(2);
  });

  it("le modèle demande une personne : l'alerte de la Régie part comme avec le bouton, une seule par séance", async () => {
    await seanceNonDebitee();
    redacteur([
      { texte: "Je préviens l'équipe.", prevenirEquipe: true },
      { texte: "L'équipe est déjà prévenue.", prevenirEquipe: true },
    ]);
    const c = await ouvrir(NON_DEBITEE);
    const r = (await page.post(`/conversations/${c.id}/messages`, { texte: "je veux parler à quelqu'un" }).expect(201)).body;
    expect(r.humainPrevenu).toBe(true);
    expect(r.messages.at(-1)).toMatchObject({ code: "libre", donnees: { equipePrevenue: true } });
    await page.post(`/conversations/${c.id}/messages`, { texte: "allo ??" }).expect(201);
    const liste = await alertes();
    expect(liste.map((x) => x.cleDedup)).toEqual([`ASSISTANCE_INVITE:${NON_DEBITEE}:demande`]);
    // Ni la question de l'invité ni la réponse du modèle dans l'alerte
    expect(liste[0].message).toBe(`S513 (Le Club) : un invité demande à parler à quelqu'un (séance ${NON_DEBITEE}, non débité). Séance choisie par l'invité dans une liste : vérifier que c'est bien la sienne.`);
  });

  it("pas de réponse du modèle (panne, demande déclinée) ou plafond du jour atteint : la page renvoie aux boutons", async () => {
    await seanceNonDebitee();
    const recues = redacteur([null, new Error("panne"), { texte: "Tu n'as pas été débité.", prevenirEquipe: false }]);
    const c = await ouvrir(NON_DEBITEE);
    for (const texte of ["une", "deux"]) {
      const r = (await page.post(`/conversations/${c.id}/messages`, { texte }).expect(201)).body;
      expect(r.messages.at(-1)).toMatchObject({ auteur: "assistant", code: "libre_indisponible", texte: null });
    }
    await page.post(`/conversations/${c.id}/messages`, { texte: "trois" }).expect(201);
    expect(recues).toHaveLength(3);

    // Une réponse du jour déjà donnée, plafond à 1 : le modèle n'est plus appelé
    process.env.ASSISTANCE_MODELE_MAX_JOUR = "1";
    const r = (await page.post(`/conversations/${c.id}/messages`, { texte: "quatre" }).expect(201)).body;
    expect(r.messages.at(-1).code).toBe("libre_indisponible");
    expect(recues).toHaveLength(3);
  });

  it("refus : texte vide ou trop long, contact sans bouton ; la limite de messages vaut aussi pour le texte libre", async () => {
    await seanceNonDebitee();
    redacteur([]);
    const c = await ouvrir(NON_DEBITEE);
    await page.post(`/conversations/${c.id}/messages`, { texte: "   " }).expect(400);
    await page.post(`/conversations/${c.id}/messages`, { texte: "x".repeat(501) }).expect(400);
    await page.post(`/conversations/${c.id}/messages`, { texte: "rappelez-moi", contact: "invite@exemple.fr" }).expect(400);
    await page.post(`/conversations/${c.id}/messages`, {}).expect(400);
    await prisma.assistanceMessage.createMany({ data: Array.from({ length: MAX_MESSAGES }, () => ({ conversationId: c.id, auteur: "invite", code: "debit" })) });
    expect((await page.post(`/conversations/${c.id}/messages`, { texte: "encore" }).expect(429)).body.error).toBe("LIMITE");
  });
});
