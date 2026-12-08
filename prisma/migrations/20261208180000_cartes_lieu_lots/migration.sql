-- Cartes du lieu : numéro imprimé, jeton du QR code, lots et stock (avenant « gestion des cartes » du 07/12/2026, § 1 et 2).

CREATE TABLE "lots_cartes_lieu" (
    "id" SERIAL NOT NULL,
    "nom" VARCHAR(120) NOT NULL,
    "effet" "EffetCarteLieu" NOT NULL,
    "solde_initial_cents" INTEGER NOT NULL DEFAULT 0,
    "origine_solde" "OrigineCreditCarte",
    "plafond_jour_cents" INTEGER,
    "plafond_jour_tirages" INTEGER,
    "plafond_jour_utilisations" INTEGER,
    "expire_le" DATE,
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "lots_cartes_lieu_pkey" PRIMARY KEY ("id")
);

-- Numéro : les cartes déjà enregistrées reçoivent les premiers numéros, dans l'ordre de leur enregistrement
CREATE SEQUENCE "cartes_lieu_numero_seq";
ALTER TABLE "cartes_lieu" ADD COLUMN "numero" INTEGER;
UPDATE "cartes_lieu" c SET "numero" = x.n FROM (SELECT "id", row_number() OVER (ORDER BY "id") AS n FROM "cartes_lieu") x WHERE x."id" = c."id";
SELECT setval('cartes_lieu_numero_seq', COALESCE((SELECT max("numero") FROM "cartes_lieu"), 0) + 1, false);
ALTER TABLE "cartes_lieu" ALTER COLUMN "numero" SET DEFAULT nextval('cartes_lieu_numero_seq'), ALTER COLUMN "numero" SET NOT NULL;
ALTER SEQUENCE "cartes_lieu_numero_seq" OWNED BY "cartes_lieu"."numero";
-- Jeton : 32 caractères aléatoires pour les cartes déjà enregistrées (la Régie en génère 24 en base64url ensuite)
ALTER TABLE "cartes_lieu" ADD COLUMN "jeton" VARCHAR(64);
UPDATE "cartes_lieu" SET "jeton" = replace(gen_random_uuid()::text, '-', '');
ALTER TABLE "cartes_lieu" ALTER COLUMN "jeton" SET NOT NULL;
ALTER TABLE "cartes_lieu" ADD COLUMN "lot_id" INTEGER;
-- Lieu vide : carte en stock, refusée par toutes les bornes
ALTER TABLE "cartes_lieu" ALTER COLUMN "lieu_id" DROP NOT NULL;

CREATE UNIQUE INDEX "cartes_lieu_numero_key" ON "cartes_lieu"("numero");
CREATE UNIQUE INDEX "cartes_lieu_jeton_key" ON "cartes_lieu"("jeton");
CREATE INDEX "cartes_lieu_lot_id_idx" ON "cartes_lieu"("lot_id");

ALTER TABLE "cartes_lieu" ADD CONSTRAINT "cartes_lieu_lot_id_fkey" FOREIGN KEY ("lot_id") REFERENCES "lots_cartes_lieu"("id") ON DELETE SET NULL ON UPDATE CASCADE;
