-- Avenant ventes n° 5 (23/12/2026) : cause d'un refus de paiement
ALTER TABLE "transactions" ADD COLUMN "cause_refus" VARCHAR(40);
