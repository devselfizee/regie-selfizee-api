-- Remplacement d'une carte du lieu (perdue, volée, abîmée) : solde reporté vers la nouvelle carte
ALTER TYPE "OrigineCreditCarte" ADD VALUE 'REPORT';

CREATE TYPE "MotifRemplacementCarte" AS ENUM ('PERDUE', 'VOLEE', 'ABIMEE');

ALTER TABLE "cartes_lieu"
  ADD COLUMN "remplacee_par_id" INTEGER,
  ADD COLUMN "motif_remplacement" "MotifRemplacementCarte";

CREATE UNIQUE INDEX "cartes_lieu_remplacee_par_id_key" ON "cartes_lieu"("remplacee_par_id");

ALTER TABLE "cartes_lieu" ADD CONSTRAINT "cartes_lieu_remplacee_par_id_fkey"
  FOREIGN KEY ("remplacee_par_id") REFERENCES "cartes_lieu"("id") ON DELETE SET NULL ON UPDATE CASCADE;
