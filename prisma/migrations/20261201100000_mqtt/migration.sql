-- MQTT, première livraison (document de Sébastien du 30/11/2026) : comptes, état en direct, événements, alertes

-- AlterEnum
ALTER TYPE "TypeAlerte" ADD VALUE 'APPAREIL_HORS_LIGNE';
ALTER TYPE "TypeAlerte" ADD VALUE 'APPLI_PLANTE_EN_BOUCLE';

-- CreateEnum
CREATE TYPE "TypeAppareilMqtt" AS ENUM ('BORNE', 'AGENT', 'ROUTEUR', 'CABINE');

-- CreateTable
CREATE TABLE "comptes_mqtt" (
    "id" SERIAL NOT NULL,
    "compte" TEXT NOT NULL,
    "type" "TypeAppareilMqtt" NOT NULL,
    "identifiant" TEXT NOT NULL,
    "borne_id" INTEGER,
    "actif" BOOLEAN NOT NULL DEFAULT true,
    "cree_le" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cree_par_id" INTEGER,
    "mot_de_passe_le" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "desactive_le" TIMESTAMPTZ(3),

    CONSTRAINT "comptes_mqtt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "etats_appareils" (
    "id" SERIAL NOT NULL,
    "cle" TEXT NOT NULL,
    "type" "TypeAppareilMqtt" NOT NULL,
    "identifiant" TEXT NOT NULL,
    "borne_id" INTEGER,
    "en_ligne" BOOLEAN NOT NULL,
    "etat" JSONB,
    "telemetrie" JSONB,
    "etat_recu_le" TIMESTAMPTZ(3),
    "telemetrie_recue_le" TIMESTAMPTZ(3),
    "mis_a_jour_le" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "etats_appareils_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "evenements_appareils" (
    "id" BIGSERIAL NOT NULL,
    "type" "TypeAppareilMqtt" NOT NULL,
    "identifiant" TEXT NOT NULL,
    "borne_id" INTEGER,
    "contenu" JSONB NOT NULL,
    "recu_le" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "evenements_appareils_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "comptes_mqtt_compte_key" ON "comptes_mqtt"("compte");
CREATE INDEX "comptes_mqtt_borne_id_idx" ON "comptes_mqtt"("borne_id");
CREATE UNIQUE INDEX "etats_appareils_cle_key" ON "etats_appareils"("cle");
CREATE INDEX "etats_appareils_borne_id_idx" ON "etats_appareils"("borne_id");
CREATE INDEX "evenements_appareils_borne_id_recu_le_idx" ON "evenements_appareils"("borne_id", "recu_le");
CREATE INDEX "evenements_appareils_recu_le_idx" ON "evenements_appareils"("recu_le");

-- AddForeignKey
ALTER TABLE "comptes_mqtt" ADD CONSTRAINT "comptes_mqtt_borne_id_fkey" FOREIGN KEY ("borne_id") REFERENCES "bornes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "etats_appareils" ADD CONSTRAINT "etats_appareils_borne_id_fkey" FOREIGN KEY ("borne_id") REFERENCES "bornes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "evenements_appareils" ADD CONSTRAINT "evenements_appareils_borne_id_fkey" FOREIGN KEY ("borne_id") REFERENCES "bornes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
