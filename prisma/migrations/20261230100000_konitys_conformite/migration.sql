-- Conformité à la plateforme Konitys (30/12/2026) : tables lues par l'Admin Panel (/adminpanel/*).
-- event_logs : journal des events RabbitMQ publiés et reçus ; ws_config : jeton de l'API WS.
-- Mêmes noms de colonnes que dans les autres apps de la plateforme.
CREATE TABLE "event_logs" (
    "id" SERIAL NOT NULL,
    "routing_key" VARCHAR(255) NOT NULL,
    "event_table" VARCHAR(100),
    "action" VARCHAR(50),
    "ref_table" VARCHAR(100),
    "source_app" VARCHAR(100),
    "entity_id" INTEGER,
    "processed" BOOLEAN DEFAULT false,
    "error" TEXT,
    "event_data" JSONB,
    "direction" VARCHAR(20) DEFAULT 'received',
    "created_at" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "event_logs_created_at_idx" ON "event_logs"("created_at");

CREATE TABLE "ws_config" (
    "key" VARCHAR(255) NOT NULL,
    "value" TEXT,
    "updated_at" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ws_config_pkey" PRIMARY KEY ("key")
);
