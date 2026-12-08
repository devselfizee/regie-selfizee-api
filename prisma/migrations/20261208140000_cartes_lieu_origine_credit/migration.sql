-- Origine de chaque crédit d'une carte du lieu (avenant « gestion des cartes » du 07/12/2026, § 0 points 4 et 5) :
-- vendu (dans le CA), offert ou test (hors CA). Vide pour les retraits et pour les crédits saisis avant cette migration.
CREATE TYPE "OrigineCreditCarte" AS ENUM ('VENDU', 'OFFERT', 'TEST');

ALTER TABLE "mouvements_carte_lieu" ADD COLUMN "origine" "OrigineCreditCarte";
