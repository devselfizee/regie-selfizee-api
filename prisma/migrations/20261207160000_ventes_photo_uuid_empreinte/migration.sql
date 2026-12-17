-- pikcloud_uuid des ventes passe en texte, comme medias.photo_uuid le 16/11 : le logiciel 2.0 de la borne envoie une
-- empreinte de 64 hexadécimaux au lieu d'un UUID (événements booth, docs/photos-booth-dans-regie.md). Les valeurs
-- existantes gardent leur forme canonique (UUID en minuscules avec tirets) ; l'index est reconstruit avec la colonne.

-- AlterTable
ALTER TABLE "transactions" ALTER COLUMN "pikcloud_uuid" SET DATA TYPE VARCHAR(64) USING "pikcloud_uuid"::text;
