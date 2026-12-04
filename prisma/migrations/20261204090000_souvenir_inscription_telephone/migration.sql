-- Page souvenir, version 1 : le formulaire « Recevoir ma photo » demande le portable à la place du prénom
-- (demande du 04/12/2026). Facultatif, effacé avec l'adresse e-mail.
ALTER TABLE "souvenir_inscriptions" ADD COLUMN "telephone" VARCHAR(20);
