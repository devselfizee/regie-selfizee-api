-- Assistance aux invités (17/12/2026) : conversations de la page d'assistance, et l'alerte « un invité demande de l'aide »
ALTER TYPE "TypeAlerte" ADD VALUE 'ASSISTANCE_INVITE';

CREATE TABLE "assistance_conversations" (
    "id" UUID NOT NULL,
    "seance" VARCHAR(100) NOT NULL,
    "borne_id" INTEGER,
    "lieu_id" INTEGER,
    "langue" VARCHAR(5) NOT NULL,
    "contact" VARCHAR(200),
    "humain_prevenu_le" TIMESTAMPTZ(3),
    "humain_motif" VARCHAR(20),
    "alerte_id" INTEGER,
    "purgee_le" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "assistance_conversations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "assistance_messages" (
    "id" SERIAL NOT NULL,
    "conversation_id" UUID NOT NULL,
    "auteur" VARCHAR(10) NOT NULL,
    "code" VARCHAR(30),
    "donnees" JSONB,
    "texte" VARCHAR(2000),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assistance_messages_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "assistance_conversations_lieu_id_created_at_idx" ON "assistance_conversations"("lieu_id", "created_at");
CREATE INDEX "assistance_conversations_seance_idx" ON "assistance_conversations"("seance");
CREATE INDEX "assistance_conversations_created_at_idx" ON "assistance_conversations"("created_at");
CREATE INDEX "assistance_messages_conversation_id_id_idx" ON "assistance_messages"("conversation_id", "id");

ALTER TABLE "assistance_messages" ADD CONSTRAINT "assistance_messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "assistance_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
