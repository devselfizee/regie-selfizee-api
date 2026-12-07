-- Comptes clients (realm regie) : plusieurs profils de l'Admin Panel par compte, cochés à l'invitation
-- (retour de Seb du 05/12/2026 : stats CA, configuration, commissions, photos en oui / non).
ALTER TABLE "users" ADD COLUMN "profil_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];

-- Le profil unique des comptes clients existants devient leur premier profil coché ; profil_id reste aux apporteurs
UPDATE "users" SET "profil_ids" = ARRAY["profil_id"], "profil_id" = NULL
WHERE "compte" = 'REGIE' AND "entreprise_id" IS NOT NULL AND "profil_id" IS NOT NULL;
