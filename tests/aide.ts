import { readFileSync } from "node:fs";
import { prisma } from "../src/lib/prisma.js";

export const exemple = (nom: string) =>
  JSON.parse(readFileSync(new URL(`../schemas/examples/${nom}`, import.meta.url), "utf8"));

// DELETE plutôt que TRUNCATE : TRUNCATE prend ~12 s sur Postgres sous Docker Desktop (Windows)
export async function viderBase() {
  await prisma.$transaction([
    prisma.auditLog.deleteMany(),
    prisma.galerieEnvoi.deleteMany(),
    prisma.galerieClient.deleteMany(),
    prisma.souvenirJournal.deleteMany(),
    prisma.souvenirLien.deleteMany(),
    prisma.souvenirInscription.deleteMany(),
    prisma.media.deleteMany(),
    prisma.reversementAjustement.deleteMany(),
    prisma.reversement.deleteMany(),
    prisma.contratPalier.deleteMany(),
    prisma.contratCommission.deleteMany(),
    prisma.aggJour.deleteMany(),
    prisma.aggHeure.deleteMany(),
    prisma.notificationAlerte.deleteMany(),
    prisma.alerte.deleteMany(),
    prisma.releveLigne.deleteMany(),
    prisma.releveMonetique.deleteMany(),
    prisma.meteoJour.deleteMany(),
    prisma.evenementLieu.deleteMany(),
    prisma.configEvenement.deleteMany(),
    prisma.evenementBooth.deleteMany(),
    prisma.zipBooth.deleteMany(),
    prisma.parcours.deleteMany(),
    prisma.transaction.deleteMany(),
    prisma.importErreur.deleteMany(),
    prisma.importLot.deleteMany(),
    prisma.heartbeat.deleteMany(),
    prisma.coutBorne.deleteMany(),
    prisma.intervention.deleteMany(),
    prisma.affectationBorne.deleteMany(),
    prisma.modulePaiement.deleteMany(),
    prisma.borne.deleteMany(),
    prisma.accesLieu.deleteMany(),
    prisma.apporteurLieu.deleteMany(),
    prisma.lieu.deleteMany(),
    prisma.user.deleteMany(),
    prisma.refValeur.deleteMany({ where: { parentId: { not: null } } }),
    prisma.refValeur.deleteMany(),
    prisma.gamme.deleteMany(),
    prisma.typeModulePaiement.deleteMany(),
  ]);
}
