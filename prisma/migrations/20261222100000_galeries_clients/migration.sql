-- CreateTable
CREATE TABLE "galeries_clients" (
    "id" SERIAL NOT NULL,
    "config_evenement_id" INTEGER,
    "evenement_booth_id" INTEGER,
    "cle" VARCHAR(32) NOT NULL,
    "code" CHAR(8) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "fin_le" DATE,
    "visites" INTEGER NOT NULL DEFAULT 0,
    "telechargements" INTEGER NOT NULL DEFAULT 0,
    "derniere_visite" TIMESTAMPTZ(3),
    "cree_par_id" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "galeries_clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "galeries_envois" (
    "id" SERIAL NOT NULL,
    "galerie_id" INTEGER NOT NULL,
    "destinataires" TEXT[],
    "envoye_par_id" INTEGER,
    "envoye_le" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "erreur" TEXT,

    CONSTRAINT "galeries_envois_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "galeries_clients_config_evenement_id_key" ON "galeries_clients"("config_evenement_id");

-- CreateIndex
CREATE UNIQUE INDEX "galeries_clients_evenement_booth_id_key" ON "galeries_clients"("evenement_booth_id");

-- CreateIndex
CREATE UNIQUE INDEX "galeries_clients_cle_key" ON "galeries_clients"("cle");

-- CreateIndex
CREATE UNIQUE INDEX "galeries_clients_code_key" ON "galeries_clients"("code");

-- CreateIndex
CREATE INDEX "galeries_envois_galerie_id_envoye_le_idx" ON "galeries_envois"("galerie_id", "envoye_le");

-- AddForeignKey
ALTER TABLE "galeries_clients" ADD CONSTRAINT "galeries_clients_config_evenement_id_fkey" FOREIGN KEY ("config_evenement_id") REFERENCES "config_evenements"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "galeries_clients" ADD CONSTRAINT "galeries_clients_evenement_booth_id_fkey" FOREIGN KEY ("evenement_booth_id") REFERENCES "evenements_booth"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "galeries_clients" ADD CONSTRAINT "galeries_clients_cree_par_id_fkey" FOREIGN KEY ("cree_par_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "galeries_envois" ADD CONSTRAINT "galeries_envois_galerie_id_fkey" FOREIGN KEY ("galerie_id") REFERENCES "galeries_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "galeries_envois" ADD CONSTRAINT "galeries_envois_envoye_par_id_fkey" FOREIGN KEY ("envoye_par_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Une galerie montre un événement, de la Régie ou booth : l'un ou l'autre, jamais les deux ni aucun
ALTER TABLE "galeries_clients" ADD CONSTRAINT "galeries_clients_un_evenement" CHECK (("config_evenement_id" IS NULL) <> ("evenement_booth_id" IS NULL));
