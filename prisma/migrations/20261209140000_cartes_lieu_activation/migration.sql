-- Cartes à activer par le lieu (mode B, avenant « gestion des cartes » du 07/12/2026, § 4)
ALTER TABLE "lots_cartes_lieu" ADD COLUMN "activation_requise" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "cartes_lieu"
    ADD COLUMN "activation_requise" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "valeur_activation_cents" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "origine_activation" "OrigineCreditCarte",
    ADD COLUMN "activee_le" TIMESTAMPTZ(3),
    ADD COLUMN "activee_par_id" INTEGER;

ALTER TABLE "cartes_lieu" ADD CONSTRAINT "cartes_lieu_activee_par_id_fkey" FOREIGN KEY ("activee_par_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
