-- Imprimante du tirage, lue dans le JSON de séance (logiciel de la borne, annoncé le 04/12/2026) : retrouver les photos
-- d'une imprimante donnée. Mêmes noms que les clés du JSON.
ALTER TABLE "medias" ADD COLUMN "printer_serial" TEXT,
ADD COLUMN "printer_model" TEXT,
ADD COLUMN "printer_queue" TEXT,
ADD COLUMN "print_jobs" JSONB;

CREATE INDEX "medias_printer_serial_idx" ON "medias"("printer_serial");
CREATE INDEX "medias_borne_id_printer_queue_idx" ON "medias"("borne_id", "printer_queue");
-- Recherche dans print_jobs : print_jobs @> '[{"printer_serial": "…"}]'
CREATE INDEX "medias_print_jobs_idx" ON "medias" USING GIN ("print_jobs" jsonb_path_ops);

-- Photos arrivées avant ce déploiement : les clés sont déjà dans le JSON gardé (brut). Mêmes règles que la lecture
-- (json-seance.ts) : texte non vide seulement, print_jobs seulement si c'est une liste.
UPDATE "medias" SET
  "printer_serial" = CASE WHEN jsonb_typeof("brut"->'printer_serial') = 'string' THEN NULLIF(btrim("brut"->>'printer_serial'), '') END,
  "printer_model"  = CASE WHEN jsonb_typeof("brut"->'printer_model')  = 'string' THEN NULLIF(btrim("brut"->>'printer_model'), '') END,
  "printer_queue"  = CASE WHEN jsonb_typeof("brut"->'printer_queue')  = 'string' THEN NULLIF(btrim("brut"->>'printer_queue'), '') END,
  "print_jobs"     = CASE WHEN jsonb_typeof("brut"->'print_jobs') = 'array' THEN CASE WHEN jsonb_array_length("brut"->'print_jobs') > 0 THEN "brut"->'print_jobs' END END
WHERE "brut" IS NOT NULL
  AND ("brut" ? 'printer_serial' OR "brut" ? 'printer_model' OR "brut" ? 'printer_queue' OR "brut" ? 'print_jobs');
