-- Événement booth « par défaut » d'un lieu (demande du 30/11/2026) : il tourne hors programmation, à la place de
-- l'événement par défaut de la Régie. Ses dates ne comptent plus tant qu'il est le par défaut.
ALTER TABLE "evenements_booth" ADD COLUMN "par_defaut" BOOLEAN NOT NULL DEFAULT false;

-- Un seul événement booth par défaut par lieu
CREATE UNIQUE INDEX "evenements_booth_un_par_defaut_par_lieu" ON "evenements_booth"("lieu_id") WHERE "par_defaut";
