import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { asynchrone, HttpError } from "../lib/http.js";
import { Limiteur } from "../lib/limiteur.js";
import { creerSessionCheckout, stripeActif, stripeEnTest } from "../lib/stripe.js";
import { economie, packsActifs, photosPour, prixPhotoDuLieu } from "../cartes/rechargeEnLigne.js";
import { finValidite, formatNumero, groupeDuLieu, HEURE_BASCULE_NUIT, jetonValide, nuitExploitation, type UniteValidite } from "../cartes/cartesLieu.js";

// Page de l'invité (avenant « gestion des cartes » du 07/12/2026, § 5) : ouverte en scannant le QR code imprimé au dos
// de la carte, sans compte. Montée sous /public/v1/cartes. Ne montre jamais l'UID ; une carte en stock est inconnue ;
// une carte désactivée ou expirée a un message, sans dire pourquoi. Recharge en ligne (mode C) par Stripe Checkout, pour
// une carte active qui débite un solde, seulement si Stripe est configuré (sinon elle n'apparaît pas).
export const cartesPublicRouter = Router();

const MINUTE = 60_000;
// Jetons de 144 bits : impossibles à deviner. La limite freine surtout les essais au hasard ; les consultations
// réussies sont larges, un bar entier peut partager la même adresse IP (wifi du lieu).
const echecs = new Limiteur(10, 10 * MINUTE);
const consultations = new Limiteur(120, 10 * MINUTE);
const messagesParIp = new Limiteur(5, 60 * MINUTE);
const messagesParCarte = new Limiteur(3, 60 * MINUTE);
const rechargesParIp = new Limiteur(10, 10 * MINUTE);
const TROP = "Trop d'essais. Réessaie dans quelques minutes.";
const INTROUVABLE = "On ne trouve pas cette carte. Scanne à nouveau le QR code au dos.";

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const jourFr = (d: Date) => ymd(d).split("-").reverse().join("/");

/** Validité telle qu'on la dit à l'invité (questions courantes) : « 12 mois après le premier crédit », « jusqu'au 31/12/2027 » */
export function texteValiditeInvite(c: { expireLe: Date | null; validiteDuree: number | null; validiteUnite: UniteValidite | null }): string | null {
  const relative = c.validiteDuree && c.validiteUnite
    ? c.validiteUnite === "MOIS" ? `${c.validiteDuree} mois après le premier crédit` : c.validiteDuree === 1 ? "la soirée du premier crédit" : `${c.validiteDuree} nuits après le premier crédit`
    : null;
  const fixe = c.expireLe ? `jusqu'au ${jourFr(c.expireLe)}` : null;
  return relative && fixe ? `${relative}, et au plus tard ${fixe}` : (relative ?? fixe);
}

/** État vu par l'invité : à activer, active, ou indisponible (désactivée ou expirée, sans dire laquelle) */
export function etatInvite(
  c: { desactiveLe: Date | null; activationRequise: boolean; activeeLe: Date | null; expireLe: Date | null; validiteFinLe: Date | null },
  maintenant = new Date()
): "a_activer" | "active" | "indisponible" {
  if (c.desactiveLe) return "indisponible";
  const fin = finValidite(c);
  if (fin && nuitExploitation(maintenant).getTime() > fin.getTime()) return "indisponible";
  return c.activationRequise && !c.activeeLe ? "a_activer" : "active";
}

async function carteDuJeton(jeton: string, ip: string) {
  if (!consultations.essayer(ip)) throw new HttpError(429, "TROP_D_ESSAIS", TROP);
  const c = jetonValide(jeton) ? await prisma.carteLieu.findUnique({ where: { jeton }, include: { lieu: { select: { enseigne: true } } } }) : null;
  // Carte en stock (à aucun lieu) : inconnue pour l'invité
  if (!c || !c.lieu) {
    if (!echecs.essayer(ip)) throw new HttpError(429, "TROP_D_ESSAIS", TROP);
    throw new HttpError(404, "CARTE_INCONNUE", INTROUVABLE);
  }
  return c;
}

// GET /public/v1/cartes/:jeton — crédit, validité et passages de la carte
cartesPublicRouter.get(
  "/:jeton",
  asynchrone(async (req, res) => {
    const c = await carteDuJeton(String(req.params.jeton), req.ip ?? "?");
    const maintenant = new Date();
    const etat = etatInvite(c, maintenant);
    const base = { numero: formatNumero(c.numero), etat, lieu: c.lieu!.enseigne };
    if (etat !== "active") return res.json(base);

    const [utilisations, mouvements, nuit] = await Promise.all([
      prisma.utilisationCarteLieu.findMany({
        where: { carteId: c.id, accepte: true, annuleeLe: null },
        orderBy: { horodatage: "desc" },
        take: 50,
        select: { horodatage: true, nb: true, effet: true, montantDebiteCents: true },
      }),
      prisma.mouvementCarteLieu.findMany({ where: { carteId: c.id }, orderBy: { createdAt: "desc" }, take: 50, select: { createdAt: true, montantCents: true } }),
      c.effet === "OFFERT" && c.plafondJourTirages != null
        ? prisma.$queryRaw<{ tirages: bigint | null }[]>`
            SELECT sum(nb) tirages FROM utilisations_carte_lieu WHERE carte_id = ${c.id} AND accepte AND annulee_le IS NULL
              AND ((horodatage AT TIME ZONE 'Europe/Paris') - make_interval(hours => ${HEURE_BASCULE_NUIT}::int))::date = ${ymd(nuitExploitation(maintenant))}::date`
        : Promise.resolve(null),
    ]);
    const passages = [
      ...utilisations.map((u) => ({ type: "photos" as const, le: u.horodatage, nb: u.nb, montantCents: u.effet === "DEBITE" ? u.montantDebiteCents : null })),
      ...mouvements.map((m) => ({ type: m.montantCents > 0 ? ("credit" as const) : ("retrait" as const), le: m.createdAt, nb: null, montantCents: Math.abs(m.montantCents) })),
    ]
      .sort((a, b) => b.le.getTime() - a.le.getTime())
      .slice(0, 50);
    const fin = finValidite(c);
    const groupe = c.zone === "GROUPE" ? await groupeDuLieu(c.lieuId!) : null;
    const recharge = c.effet === "DEBITE" && stripeActif() ? await offreRecharge(c.lieuId!) : null;
    res.json({
      ...base,
      effet: c.effet,
      soldeCents: c.effet === "DEBITE" ? c.soldeCents : null,
      valableJusquau: fin ? ymd(fin) : null,
      validite: texteValiditeInvite(c),
      // Où la carte marche (§ 4 bis) : son lieu, les lieux de son groupe (enseignes, sans le nom de l'entreprise), ou partout
      // Lieu d'origine sans entreprise : GROUPE revient à LIEU
      zone: c.zone === "GROUPE" && !groupe ? "LIEU" : c.zone,
      lieuxGroupe: groupe ? groupe.lieux.slice(0, 20) : null,
      // Carte de tirages offerts : ce qu'il reste ce soir quand la carte a un plafond par nuit
      // Mode F : photos restantes du forfait
      offert: c.effet === "OFFERT" ? { plafondNuit: c.plafondJourTirages, resteCeSoir: nuit ? Math.max(0, c.plafondJourTirages! - Number(nuit[0]?.tirages ?? 0)) : null, forfaitRestant: c.tiragesRestants } : null,
      passages,
      // Mode C : packs proposés et prix d'une photo dans le lieu de la carte ; absent sans Stripe ou pour une carte de
      // tirages offerts. test : clé Stripe de test, la page le dit.
      recharge,
    });
  })
);

async function offreRecharge(lieuId: number) {
  const [packs, prixPhotoCents] = await Promise.all([packsActifs(), prixPhotoDuLieu(lieuId)]);
  if (!packs.length) return null;
  return {
    prixPhotoCents,
    test: stripeEnTest(),
    packs: packs.map((p) => ({ ...p, photos: photosPour(p.creditCents, prixPhotoCents), economie: economie(p) })),
  };
}

export const corpsRecharge = z.object({ packId: z.number().int().positive(), email: z.email().max(200).optional().or(z.literal("")) });

/** Adresse de la page de la carte pour le retour de Stripe : CARTES_PAGE_URL, sinon APP_URL */
const urlPage = (jeton: string) => `${(process.env.CARTES_PAGE_URL ?? process.env.APP_URL ?? "").replace(/\/+$/, "")}/c/${jeton}`;

// POST /public/v1/cartes/:jeton/recharge { packId, email? } — ouvre le paiement Stripe Checkout d'un pack ; la carte est
// créditée à la confirmation de Stripe (webhook), jamais au retour du navigateur. Rend l'adresse de la page de paiement.
cartesPublicRouter.post(
  "/:jeton/recharge",
  asynchrone(async (req, res) => {
    if (!stripeActif()) throw new HttpError(404, "RECHARGE_INDISPONIBLE", "La recharge en ligne n'est pas disponible.");
    const ip = req.ip ?? "?";
    if (!rechargesParIp.essayer(ip)) throw new HttpError(429, "TROP_D_ESSAIS", TROP);
    const jeton = String(req.params.jeton);
    const c = await carteDuJeton(jeton, ip);
    const d = corpsRecharge.parse(req.body);
    if (c.effet !== "DEBITE" || etatInvite(c) !== "active") throw new HttpError(409, "RECHARGE_IMPOSSIBLE", "Cette carte ne peut pas être rechargée.");
    const pack = await prisma.packRecharge.findFirst({ where: { id: d.packId, actif: true } });
    if (!pack) throw new HttpError(404, "PACK_INCONNU", "Ce pack n'est plus proposé : recharge la page.");
    const r = await prisma.rechargeCarteLieu.create({
      data: { carteId: c.id, packId: pack.id, prixCents: pack.prixCents, creditCents: pack.creditCents, email: d.email ? d.email.trim().toLowerCase() : null },
    });
    try {
      const session = await creerSessionCheckout({
        montantCents: pack.prixCents,
        libelle: `Crédit photo Selfizee — carte ${formatNumero(c.numero)}`,
        urlSucces: `${urlPage(jeton)}?paiement=ok`,
        urlAnnulation: `${urlPage(jeton)}?paiement=annule`,
        email: r.email,
        metadata: { recharge_id: String(r.id), carte: formatNumero(c.numero) },
        cleIdempotence: `recharge-${r.id}`,
      });
      await prisma.rechargeCarteLieu.update({ where: { id: r.id }, data: { stripeSessionId: session.id } });
      res.status(201).json({ url: session.url });
    } catch (e) {
      await prisma.rechargeCarteLieu.update({ where: { id: r.id }, data: { statut: "EXPIREE" } });
      console.error(`[recharge] session Stripe impossible pour la recharge ${r.id} :`, (e as Error).message);
      throw new HttpError(502, "PAIEMENT_INDISPONIBLE", "Le paiement en ligne ne répond pas. Réessaie dans un instant.");
    }
  })
);

export const SUJETS_MESSAGE = ["ne_passe_pas", "pas_chargee", "photo", "perdue", "facture", "autre"] as const;
export const corpsMessage = z.object({
  email: z.email().max(200),
  sujet: z.enum(SUJETS_MESSAGE).optional(),
  message: z.string().trim().min(2).max(2000),
});

// POST /public/v1/cartes/:jeton/message { email, sujet?, message } — « Nous écrire » (page Assistance) : le message
// arrive rattaché à la carte dans la Régie. Même une carte désactivée ou à activer : c'est souvent là qu'on a besoin d'aide.
cartesPublicRouter.post(
  "/:jeton/message",
  asynchrone(async (req, res) => {
    const ip = req.ip ?? "?";
    if (!messagesParIp.essayer(ip)) throw new HttpError(429, "TROP_D_ESSAIS", TROP);
    const c = await carteDuJeton(String(req.params.jeton), ip);
    const d = corpsMessage.parse(req.body);
    if (!messagesParCarte.essayer(String(c.id))) throw new HttpError(429, "TROP_D_ESSAIS", "Ton message est déjà arrivé : on te répond par e-mail.");
    await prisma.messageCarteLieu.create({ data: { carteId: c.id, email: d.email.trim().toLowerCase(), sujet: d.sujet ?? null, message: d.message } });
    res.status(201).json({ ok: true });
  })
);
