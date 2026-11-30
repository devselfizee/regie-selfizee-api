-- Codes de remise : la borne affiche ou non le décompte restant (demande de Sébastien du 27/11/2026)
ALTER TABLE "lots_codes_remise" ADD COLUMN "afficher_restant" BOOLEAN NOT NULL DEFAULT false;
