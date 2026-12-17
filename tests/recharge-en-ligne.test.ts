import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { formulaireStripe, signatureValide } from "../src/lib/stripe.js";
import { economie, partsRecharge, photosPour } from "../src/cartes/rechargeEnLigne.js";
import { corpsPack } from "../src/routes/cartesLieu.js";
import { corpsRecharge } from "../src/routes/cartesPublic.js";

// Mode C : recharge en ligne des cartes du lieu (Stripe Checkout)

const SECRET = "whsec_test";
const signer = (corps: string, t: number, secret = SECRET) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${corps}`).digest("hex")}`;

describe("signature des webhooks Stripe", () => {
  const corps = '{"type":"checkout.session.completed"}';
  const t = 1_800_000_000;
  const maintenant = t * 1000 + 10_000;
  it("accepte une signature juste et récente", () => expect(signatureValide(corps, signer(corps, t), SECRET, maintenant)).toBe(true));
  it("refuse un corps modifié, un autre secret, une vieille signature, un en-tête absent", () => {
    expect(signatureValide(corps + " ", signer(corps, t), SECRET, maintenant)).toBe(false);
    expect(signatureValide(corps, signer(corps, t, "autre"), SECRET, maintenant)).toBe(false);
    expect(signatureValide(corps, signer(corps, t), SECRET, maintenant + 10 * 60_000)).toBe(false);
    expect(signatureValide(corps, undefined, SECRET, maintenant)).toBe(false);
    expect(signatureValide(corps, signer(corps, t), "", maintenant)).toBe(false);
  });
  it("accepte une des signatures v1 quand Stripe en envoie plusieurs (secret renouvelé)", () => {
    const entete = `${signer(corps, t, "ancien")},${signer(corps, t).split(",")[1]}`;
    expect(signatureValide(corps, entete, SECRET, maintenant)).toBe(true);
  });
});

describe("corps des appels à Stripe", () => {
  it("met les objets et les listes en a[b][0][c]", () => {
    const f = formulaireStripe({ mode: "payment", line_items: [{ quantity: 1, price_data: { unit_amount: 2000 } }], metadata: { recharge_id: "4" }, vide: null });
    expect(f).toEqual(["mode=payment", "line_items%5B0%5D%5Bquantity%5D=1", "line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=2000", "metadata%5Brecharge_id%5D=4"]);
  });
});

describe("packs", () => {
  it("photos au prix d'une photo du lieu, arrondies en dessous", () => {
    expect(photosPour(2450, 350)).toBe(7);
    expect(photosPour(2000, 350)).toBe(5);
    expect(photosPour(2000, 0)).toBe(0);
  });
  it("économie : 1 − prix ÷ crédit", () => {
    expect(economie({ prixCents: 2000, creditCents: 2450 })).toBe(18);
    expect(economie({ prixCents: 700, creditCents: 700 })).toBe(0);
  });
  it("la part payée entre dans le CA, le bonus est du crédit offert", () => {
    expect(partsRecharge({ prixCents: 2000, creditCents: 2450 })).toEqual({ vendu: 2000, bonus: 450 });
    expect(partsRecharge({ prixCents: 700, creditCents: 700 })).toEqual({ vendu: 700, bonus: 0 });
  });
  it("un pack ne donne jamais moins que son prix", () => {
    expect(corpsPack.safeParse({ prixCents: 2000, creditCents: 2450 }).success).toBe(true);
    expect(corpsPack.safeParse({ prixCents: 2000, creditCents: 1900 }).success).toBe(false);
    expect(corpsPack.safeParse({ prixCents: 50, creditCents: 50 }).success).toBe(false);
  });
  it("la demande de recharge : un pack, e-mail facultatif", () => {
    expect(corpsRecharge.safeParse({ packId: 3 }).success).toBe(true);
    expect(corpsRecharge.safeParse({ packId: 3, email: "" }).success).toBe(true);
    expect(corpsRecharge.safeParse({ packId: 3, email: "pas-un-mail" }).success).toBe(false);
  });
});
