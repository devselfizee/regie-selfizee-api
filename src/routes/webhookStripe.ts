import { Router, raw } from "express";
import { signatureValide } from "../lib/stripe.js";
import { crediterRecharge, expirerRecharge } from "../cartes/rechargeEnLigne.js";

// Webhook Stripe (recharge en ligne des cartes du lieu, mode C), monté sous /webhooks/v1/stripe. Le corps brut est
// gardé pour vérifier la signature (STRIPE_WEBHOOK_SECRET) : sans signature valide, rien n'est lu. Événements à cocher
// dans Stripe : checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.expired.
export const webhookStripeRouter = Router();

interface EvenementStripe {
  type?: string;
  data?: { object?: { id?: string; payment_status?: string; payment_intent?: string | null; amount_total?: number | null; currency?: string | null } };
}

webhookStripeRouter.post("/", raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  const corps = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!signatureValide(corps, req.get("stripe-signature"))) return res.status(400).json({ error: "SIGNATURE_INVALIDE" });
  let e: EvenementStripe;
  try {
    e = JSON.parse(corps.toString("utf8")) as EvenementStripe;
  } catch {
    return res.status(400).json({ error: "CORPS_INVALIDE" });
  }
  const s = e.data?.object;
  try {
    if (s?.id && (e.type === "checkout.session.completed" || e.type === "checkout.session.async_payment_succeeded") && s.payment_status === "paid") {
      const r = await crediterRecharge(s.id, { paiement: s.payment_intent ?? null, montantCents: s.amount_total ?? null, devise: s.currency ?? null });
      return res.json({ recu: true, ...r });
    }
    if (s?.id && e.type === "checkout.session.expired") await expirerRecharge(s.id);
    res.json({ recu: true });
  } catch (err) {
    // 500 : Stripe renverra l'événement plus tard
    console.error("[webhook stripe]", (err as Error).message);
    res.status(500).json({ error: "ERREUR" });
  }
});
