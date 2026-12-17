-- photo_uuid sans tirets partout dans la Régie (décision du 08/12/2026) : la forme de la borne, du QR imprimé, de
-- PikCloud et de Booth. La valeur en base est celle qu'on lit dans le journal de la borne ou chez Booth. Un UUID gardé
-- avec tirets (forme canonique de l'ancienne colonne uuid, puis d'identifiantSeance jusqu'au 08/12) donne ses 32
-- hexadécimaux en minuscules ; une empreinte de 64 hexadécimaux passe en minuscules. Toute autre valeur est laissée.
-- Les liens déjà envoyés (mails, QR) restent valables : la page souvenir lit le jeton avec ou sans tirets.

-- Ventes : photo_uuid envoyé avec la vente
UPDATE "transactions" SET "pikcloud_uuid" = lower(replace("pikcloud_uuid", '-', ''))
WHERE lower(replace("pikcloud_uuid", '-', '')) ~ '^([0-9a-f]{32}|[0-9a-f]{64})$' AND "pikcloud_uuid" <> lower(replace("pikcloud_uuid", '-', ''));

-- Parcours des séances (photo_uuid envoyé par la borne, ou retrouvé chez Booth)
UPDATE "parcours" SET "photo_uuid" = lower(replace("photo_uuid", '-', ''))
WHERE lower(replace("photo_uuid", '-', '')) ~ '^([0-9a-f]{32}|[0-9a-f]{64})$' AND "photo_uuid" <> lower(replace("photo_uuid", '-', ''));

-- Médias reçus de PikCloud
UPDATE "medias" SET "photo_uuid" = lower(replace("photo_uuid", '-', ''))
WHERE lower(replace("photo_uuid", '-', '')) ~ '^([0-9a-f]{32}|[0-9a-f]{64})$' AND "photo_uuid" <> lower(replace("photo_uuid", '-', ''));

-- Inscriptions de la page souvenir : unique par (code_event, photo_uuid, email). Une ligne est laissée telle quelle
-- (doublon d'une inscription déjà présente) si la même adresse a déjà la forme sans tirets, ou une autre variante du
-- même uuid qui, elle, est convertie (la première par id) : la migration ne peut pas échouer sur la contrainte.
UPDATE "souvenir_inscriptions" s SET "photo_uuid" = lower(replace(s."photo_uuid", '-', ''))
WHERE lower(replace(s."photo_uuid", '-', '')) ~ '^([0-9a-f]{32}|[0-9a-f]{64})$' AND s."photo_uuid" <> lower(replace(s."photo_uuid", '-', ''))
  AND NOT EXISTS (
    SELECT 1 FROM "souvenir_inscriptions" d
    WHERE d."id" <> s."id" AND d."code_event" = s."code_event" AND d."email" = s."email"
      AND lower(replace(d."photo_uuid", '-', '')) = lower(replace(s."photo_uuid", '-', ''))
      AND (d."photo_uuid" = lower(replace(d."photo_uuid", '-', '')) OR d."id"::text < s."id"::text)
  );

-- Journal de la page souvenir
UPDATE "souvenir_journal" SET "photo_uuid" = lower(replace("photo_uuid", '-', ''))
WHERE lower(replace("photo_uuid", '-', '')) ~ '^([0-9a-f]{32}|[0-9a-f]{64})$' AND "photo_uuid" <> lower(replace("photo_uuid", '-', ''));
