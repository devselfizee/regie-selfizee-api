import { prisma } from "../lib/prisma.js";
import { grilleEffective } from "../tarifs/grille.js";
import { formatNumero, montantMaxCommande } from "./cartesLieu.js";
import { demarrerValidite } from "../routes/cartesLieu.js";

// Mode C, recharge en ligne par l'invité (avenant « gestion des cartes », § 5) : packs, prix d'une photo, et crédit de la
// carte à la confirmation du paiement par Stripe.

export interface PackVu {
  id: number;
  libelle: string | null;
  prixCents: number;
  creditCents: number;
  populaire: boolean;
}

/**
 * Prix d'une photo affiché à l'invité (§ 5 « nombre de photos affiché partout ») : le plus élevé des tarifs du lieu de la
 * carte, pour une photo. Le nombre de photos d'un crédit est un minimum honnête (la grille dégressive en donne plus).
 */
export async function prixPhotoDuLieu(lieuId: number) {
  return montantMaxCommande([(await grilleEffective(lieuId)).grille], 1);
}

/** Photos qu'un crédit permet au moins, au prix d'une photo (arrondi en dessous) */
export const photosPour = (creditCents: number, prixPhotoCents: number) => (prixPhotoCents > 0 ? Math.floor(creditCents / prixPhotoCents) : 0);

/** Économie d'un pack, en pourcentage entier : 1 − prix ÷ crédit (0 sans bonus) */
export const economie = (p: Pick<PackVu, "prixCents" | "creditCents">) => (p.creditCents > p.prixCents ? Math.round((1 - p.prixCents / p.creditCents) * 100) : 0);

export const packsActifs = (): Promise<PackVu[]> =>
  prisma.packRecharge.findMany({
    where: { actif: true },
    orderBy: [{ ordre: "asc" }, { prixCents: "asc" }],
    select: { id: true, libelle: true, prixCents: true, creditCents: true, populaire: true },
  });

/** Part payée et bonus d'une recharge : la part payée entre dans le CA (VENDU), le bonus est un crédit offert */
export const partsRecharge = (r: { prixCents: number; creditCents: number }) => ({ vendu: r.prixCents, bonus: Math.max(0, r.creditCents - r.prixCents) });

/**
 * Paiement confirmé par Stripe (webhook checkout.session.completed, payé) : la carte est créditée une seule fois, même
 * si Stripe renvoie l'événement. Le montant payé doit être celui de la recharge. Une carte remplacée depuis (perdue)
 * passe le crédit à la carte qui la remplace : l'argent est encaissé, il ne doit pas se perdre.
 */
export async function crediterRecharge(sessionId: string, o: { paiement: string | null; montantCents: number | null; devise: string | null; maintenant?: Date }) {
  const maintenant = o.maintenant ?? new Date();
  return prisma.$transaction(async (db) => {
    const [ligne] = await db.$queryRaw<{ id: number }[]>`SELECT id FROM recharges_carte_lieu WHERE stripe_session_id = ${sessionId} FOR UPDATE`;
    if (!ligne) return { credite: false as const, raison: "INCONNUE" };
    const r = await db.rechargeCarteLieu.findUniqueOrThrow({ where: { id: ligne.id } });
    if (r.statut === "PAYEE") return { credite: false as const, raison: "DEJA_CREDITEE" };
    if (o.montantCents !== r.prixCents || (o.devise ?? "").toLowerCase() !== "eur") {
      console.error(`[recharge] montant Stripe inattendu pour la recharge ${r.id} : ${o.montantCents} ${o.devise}, attendu ${r.prixCents} eur`);
      return { credite: false as const, raison: "MONTANT" };
    }
    let cible = r.carteId;
    for (let i = 0; i < 20; i++) {
      const [c] = await db.$queryRaw<{ remplacee_par_id: number | null }[]>`SELECT remplacee_par_id FROM cartes_lieu WHERE id = ${cible} FOR UPDATE`;
      if (!c?.remplacee_par_id) break;
      cible = c.remplacee_par_id;
    }
    const { vendu, bonus } = partsRecharge(r);
    const avant = await db.carteLieu.findUniqueOrThrow({ where: { id: cible }, select: { soldeCents: true, numero: true } });
    await db.carteLieu.update({ where: { id: cible }, data: { soldeCents: { increment: vendu + bonus }, soldeOffertCents: { increment: bonus } } });
    const note = `Recharge en ligne n° ${r.id}${cible !== r.carteId ? ` (payée pour une carte remplacée depuis)` : ""}`;
    await db.mouvementCarteLieu.create({ data: { carteId: cible, montantCents: vendu, soldeApresCents: avant.soldeCents + vendu, origine: "VENDU", note, createdAt: maintenant } });
    if (bonus)
      await db.mouvementCarteLieu.create({ data: { carteId: cible, montantCents: bonus, soldeApresCents: avant.soldeCents + vendu + bonus, origine: "OFFERT", note: `${note} : bonus du pack`, createdAt: maintenant } });
    await db.rechargeCarteLieu.update({ where: { id: r.id }, data: { statut: "PAYEE", payeeLe: maintenant, stripePaiement: o.paiement } });
    await demarrerValidite(db, [cible], maintenant);
    return { credite: true as const, carte: formatNumero(avant.numero), creditCents: vendu + bonus };
  });
}

/** Session abandonnée (webhook checkout.session.expired) : la recharge n'aboutira pas */
export async function expirerRecharge(sessionId: string) {
  await prisma.rechargeCarteLieu.updateMany({ where: { stripeSessionId: sessionId, statut: "EN_ATTENTE" }, data: { statut: "EXPIREE" } });
}
