-- Dessin d'un cadre (21/12/2026) : deux cadres au même « dessin » sont le même cadre, copié d'un événement à
-- l'autre. Le départ « Cadre du lieu » du studio n'en montre qu'un (avant : chaque copie s'ajoutait à la liste).
-- Cadres déjà enregistrés : même rendu, même dessin (une copie enregistrée sans retouche a le même PNG).
ALTER TABLE "cadres_evenement" ADD COLUMN "dessin" VARCHAR(36);
UPDATE "cadres_evenement" SET "dessin" = md5("image");
ALTER TABLE "cadres_evenement" ALTER COLUMN "dessin" SET NOT NULL;
