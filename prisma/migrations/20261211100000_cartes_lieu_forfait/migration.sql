-- Mode F : forfait de tirages (avenant « gestion des cartes », § 4)
ALTER TABLE "cartes_lieu" ADD COLUMN "tirages_restants" INTEGER;
ALTER TABLE "lots_cartes_lieu" ADD COLUMN "tirages_forfait" INTEGER, ADD COLUMN "prix_forfait_cents" INTEGER;
ALTER TABLE "utilisations_carte_lieu" ADD COLUMN "tirages_forfait" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "mouvements_carte_lieu" ADD COLUMN "tirages" INTEGER, ADD COLUMN "tirages_apres" INTEGER;
