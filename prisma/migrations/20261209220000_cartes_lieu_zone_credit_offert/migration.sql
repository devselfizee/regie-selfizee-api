-- Avenant « gestion des cartes », § 4 bis : zone de validité au lot et à la carte, crédit payé et crédit offert tenus à part
CREATE TYPE "ZoneCarte" AS ENUM ('LIEU', 'GROUPE', 'RESEAU');

ALTER TABLE "cartes_lieu"
  ADD COLUMN "solde_offert_cents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "zone" "ZoneCarte" NOT NULL DEFAULT 'LIEU';

ALTER TABLE "lots_cartes_lieu" ADD COLUMN "zone" "ZoneCarte" NOT NULL DEFAULT 'LIEU';

ALTER TABLE "utilisations_carte_lieu" ADD COLUMN "montant_offert_cents" INTEGER NOT NULL DEFAULT 0;

-- Cartes déjà en circulation : part offerte estimée comme si le crédit payé avait été consommé d'abord (règle retenue) :
-- le crédit offert ou de test reçu, dans la limite du solde actuel. Débits passés : part offerte inconnue (0).
UPDATE "cartes_lieu" c SET "solde_offert_cents" = LEAST(c."solde_cents", m.offert)
FROM (
  SELECT "carte_id", sum("montant_cents") offert FROM "mouvements_carte_lieu"
  WHERE "montant_cents" > 0 AND "origine" IN ('OFFERT', 'TEST') GROUP BY "carte_id"
) m
WHERE m."carte_id" = c."id" AND c."effet" = 'DEBITE' AND c."solde_cents" > 0;
