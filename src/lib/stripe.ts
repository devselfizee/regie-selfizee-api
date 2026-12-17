import { createHmac, timingSafeEqual } from "node:crypto";

// Stripe pour la recharge en ligne des cartes du lieu (mode C, avenant « gestion des cartes », § 5). Pas de SDK : deux
// appels seulement (créer une session Checkout, vérifier la signature des webhooks). Sans STRIPE_SECRET_KEY et
// STRIPE_WEBHOOK_SECRET, la recharge en ligne est désactivée et n'apparaît nulle part.

const cle = () => (process.env.STRIPE_SECRET_KEY ?? "").trim();
const secretWebhook = () => (process.env.STRIPE_WEBHOOK_SECRET ?? "").trim();

/** Recharge en ligne possible : les deux variables sont renseignées */
export const stripeActif = () => !!cle() && !!secretWebhook();

/** Mode test (clé sk_test_…) : la page le dit, pour qu'on ne croie pas avoir payé */
export const stripeEnTest = () => cle().startsWith("sk_test_");

/** Corps application/x-www-form-urlencoded de l'API Stripe, objets imbriqués en a[b][c] */
export function formulaireStripe(o: Record<string, unknown>, prefixe = ""): string[] {
  const lignes: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null) continue;
    const nom = prefixe ? `${prefixe}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => lignes.push(...(typeof x === "object" ? formulaireStripe(x as Record<string, unknown>, `${nom}[${i}]`) : [`${encodeURIComponent(`${nom}[${i}]`)}=${encodeURIComponent(String(x))}`])));
    else if (typeof v === "object") lignes.push(...formulaireStripe(v as Record<string, unknown>, nom));
    else lignes.push(`${encodeURIComponent(nom)}=${encodeURIComponent(String(v))}`);
  }
  return lignes;
}

export interface SessionCheckout {
  id: string;
  url: string;
}

/** Session Stripe Checkout pour un montant en euros ; metadata recopiées sur la session et le paiement */
export async function creerSessionCheckout(o: {
  montantCents: number;
  libelle: string;
  urlSucces: string;
  urlAnnulation: string;
  email?: string | null;
  metadata: Record<string, string>;
  cleIdempotence: string;
}): Promise<SessionCheckout> {
  const corps = formulaireStripe({
    mode: "payment",
    locale: "fr",
    success_url: o.urlSucces,
    cancel_url: o.urlAnnulation,
    customer_email: o.email || undefined,
    // Session courte : une recharge abandonnée expire vite (30 min, le minimum de Stripe)
    expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
    line_items: [{ quantity: 1, price_data: { currency: "eur", unit_amount: o.montantCents, product_data: { name: o.libelle } } }],
    metadata: o.metadata,
    payment_intent_data: { metadata: o.metadata, description: o.libelle },
  }).join("&");
  const r = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { Authorization: `Bearer ${cle()}`, "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": o.cleIdempotence },
    body: corps,
    signal: AbortSignal.timeout(15_000),
  });
  const j = (await r.json().catch(() => ({}))) as { id?: string; url?: string; error?: { message?: string } };
  if (!r.ok || !j.id || !j.url) throw new Error(`Stripe : ${j.error?.message ?? `HTTP ${r.status}`}`);
  return { id: j.id, url: j.url };
}

/**
 * Signature d'un webhook Stripe (en-tête Stripe-Signature « t=…,v1=… ») : HMAC-SHA256 de « t.corps brut » avec le secret
 * du webhook, et horodatage de moins de 5 minutes (rejeu). Rend false au moindre doute.
 */
export function signatureValide(corpsBrut: Buffer | string, entete: string | undefined, secret = secretWebhook(), maintenant = Date.now()): boolean {
  if (!entete || !secret) return false;
  const parts = entete.split(",").map((p) => p.trim().split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!Number.isFinite(t) || !signatures.length || Math.abs(maintenant / 1000 - t) > 300) return false;
  const attendu = createHmac("sha256", secret).update(`${t}.`).update(corpsBrut).digest();
  return signatures.some((s) => {
    const b = Buffer.from(s, "hex");
    return b.length === attendu.length && timingSafeEqual(b, attendu);
  });
}
