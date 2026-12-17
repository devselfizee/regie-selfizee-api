-- Validité relative des cartes du lieu (avenant « gestion des cartes » du 07/12/2026, point 9)
CREATE TYPE "UniteValiditeCarte" AS ENUM ('NUITS', 'MOIS');

ALTER TABLE "lots_cartes_lieu"
    ADD COLUMN "validite_duree" INTEGER,
    ADD COLUMN "validite_unite" "UniteValiditeCarte";

ALTER TABLE "cartes_lieu"
    ADD COLUMN "validite_duree" INTEGER,
    ADD COLUMN "validite_unite" "UniteValiditeCarte",
    ADD COLUMN "validite_debut_le" TIMESTAMPTZ(3),
    ADD COLUMN "validite_fin_le" DATE;
