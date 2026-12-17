-- Mode C : recharge en ligne des cartes du lieu (packs, paiement Stripe Checkout)
CREATE TYPE "StatutRecharge" AS ENUM ('EN_ATTENTE', 'PAYEE', 'EXPIREE');

CREATE TABLE "packs_recharge" (
    "id" SERIAL NOT NULL,
    "libelle" VARCHAR(60),
    "prix_cents" INTEGER NOT NULL,
    "credit_cents" INTEGER NOT NULL,
    "populaire" BOOLEAN NOT NULL DEFAULT false,
    "ordre" INTEGER NOT NULL DEFAULT 0,
    "actif" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "packs_recharge_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "recharges_carte_lieu" (
    "id" SERIAL NOT NULL,
    "carte_id" INTEGER NOT NULL,
    "pack_id" INTEGER,
    "prix_cents" INTEGER NOT NULL,
    "credit_cents" INTEGER NOT NULL,
    "statut" "StatutRecharge" NOT NULL DEFAULT 'EN_ATTENTE',
    "stripe_session_id" VARCHAR(255),
    "stripe_paiement" VARCHAR(255),
    "email" VARCHAR(200),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "payee_le" TIMESTAMPTZ(3),
    CONSTRAINT "recharges_carte_lieu_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "recharges_carte_lieu_stripe_session_id_key" ON "recharges_carte_lieu"("stripe_session_id");
CREATE INDEX "recharges_carte_lieu_carte_id_created_at_idx" ON "recharges_carte_lieu"("carte_id", "created_at");

ALTER TABLE "recharges_carte_lieu" ADD CONSTRAINT "recharges_carte_lieu_carte_id_fkey" FOREIGN KEY ("carte_id") REFERENCES "cartes_lieu"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "recharges_carte_lieu" ADD CONSTRAINT "recharges_carte_lieu_pack_id_fkey" FOREIGN KEY ("pack_id") REFERENCES "packs_recharge"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Packs de départ (exemples de l'avenant, pour 3,50 € la photo) : à ajuster dans la Régie
INSERT INTO "packs_recharge" ("prix_cents", "credit_cents", "populaire", "ordre", "updated_at") VALUES
  (700, 700, false, 1, CURRENT_TIMESTAMP),
  (1000, 1050, false, 2, CURRENT_TIMESTAMP),
  (2000, 2450, true, 3, CURRENT_TIMESTAMP),
  (3000, 3850, false, 4, CURRENT_TIMESTAMP),
  (3900, 5250, false, 5, CURRENT_TIMESTAMP),
  (5000, 7000, false, 6, CURRENT_TIMESTAMP);
