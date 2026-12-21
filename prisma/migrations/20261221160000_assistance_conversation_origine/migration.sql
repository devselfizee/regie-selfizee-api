-- Assistance aux invités (21/12/2026) : d'où vient la conversation. « qr » : QR code de la séance, la séance est sûre ;
-- « liste » : l'invité l'a choisie dans la liste des séances de la borne, il a pu se tromper. NULL : avant cette date.
ALTER TABLE "assistance_conversations" ADD COLUMN "origine" VARCHAR(10);
