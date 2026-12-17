-- parcours.photo_uuid à la forme de la Régie, comme medias.photo_uuid et transactions.pikcloud_uuid : un UUID (avec ou
-- sans tirets) ramené à sa forme canonique, une empreinte de 64 hexadécimaux en minuscules. Depuis le 07/12, la
-- réception le fait (identifiantSeance) ; les parcours reçus avant gardaient la valeur telle que la borne l'envoyait.
-- La valeur d'origine reste dans parcours.brut. Les adresses de Booth reprennent la forme sans tirets (lib/photosBooth.ts).

UPDATE "parcours"
SET "photo_uuid" = lower(regexp_replace("photo_uuid",
  '^([0-9a-fA-F]{8})-?([0-9a-fA-F]{4})-?([0-9a-fA-F]{4})-?([0-9a-fA-F]{4})-?([0-9a-fA-F]{12})$', '\1-\2-\3-\4-\5'))
WHERE "photo_uuid" ~ '^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$';

UPDATE "parcours"
SET "photo_uuid" = lower("photo_uuid")
WHERE "photo_uuid" ~ '^[0-9a-fA-F]{64}$' AND "photo_uuid" <> lower("photo_uuid");
