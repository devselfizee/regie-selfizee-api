-- Messages des invités depuis la page de leur carte (avenant « gestion des cartes » du 07/12/2026, § 5)
CREATE TABLE "messages_carte_lieu" (
    "id" SERIAL NOT NULL,
    "carte_id" INTEGER NOT NULL,
    "email" VARCHAR(200) NOT NULL,
    "sujet" VARCHAR(40),
    "message" VARCHAR(2000) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "traite_le" TIMESTAMPTZ(3),
    "traite_par_id" INTEGER,

    CONSTRAINT "messages_carte_lieu_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "messages_carte_lieu_carte_id_idx" ON "messages_carte_lieu"("carte_id");
CREATE INDEX "messages_carte_lieu_traite_le_idx" ON "messages_carte_lieu"("traite_le");

ALTER TABLE "messages_carte_lieu" ADD CONSTRAINT "messages_carte_lieu_carte_id_fkey" FOREIGN KEY ("carte_id") REFERENCES "cartes_lieu"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "messages_carte_lieu" ADD CONSTRAINT "messages_carte_lieu_traite_par_id_fkey" FOREIGN KEY ("traite_par_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
