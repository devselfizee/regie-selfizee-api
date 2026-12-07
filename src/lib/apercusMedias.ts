import { prisma } from "./prisma.js";
import { APRES_PAIEMENT_MS, AVANT_PAIEMENT_MS, photoUuidsDesVentes, rapprocherParHeure, VENTE_REELLE } from "./seancesVentes.js";
import { EXTENSIONS_VIDEO, extensionDuChemin, lireBuffer } from "./stockage.js";

// Aperçus des ventes d'après la table medias (synchro PikCloud). Le lien se fait par photo_uuid
// (transactions.pikcloud_uuid = medias.photo_uuid) ; quand il manque (borne qui ne l'envoie pas, JSON de séance
// pas encore reçu), par la borne et l'heure de prise de vue, connue dès l'annonce du média grâce au nom du fichier.
// Vignette JPEG en data URL (une balise img n'envoie pas le jeton) ; le fichier en taille réelle se lit par
// /api/medias/:uuid/fichier.

export interface ApercuMedia {
  /** uuid du média (routes /api/medias/:uuid) */
  uuid: string;
  vignette: string | null;
  video: boolean;
  /** Rapproché par borne et heure, faute de photo_uuid : peut se tromper si deux séances se suivent de près */
  approximatif?: boolean;
}

const selection = { uuid: true, photoUuid: true, borneId: true, mediaChemin: true, vignetteChemin: true, datePhoto: true } as const;
type MediaCandidat = { uuid: string; photoUuid: string | null; borneId: number | null; mediaChemin: string | null; vignetteChemin: string | null; datePhoto: Date | null };

const estVideo = (m: MediaCandidat) => EXTENSIONS_VIDEO.has(extensionDuChemin(m.mediaChemin ?? ""));
/** Une image plutôt qu'une vidéo, et une qui a sa vignette */
const meilleur = (actuel: MediaCandidat | undefined, m: MediaCandidat) => !actuel || (estVideo(actuel) && !estVideo(m)) || (!actuel.vignetteChemin && !!m.vignetteChemin);

async function versApercu(m: MediaCandidat, approximatif = false): Promise<ApercuMedia> {
  let vignette: string | null = null;
  if (m.vignetteChemin) {
    try {
      vignette = `data:image/jpeg;base64,${(await lireBuffer(m.vignetteChemin)).toString("base64")}`;
    } catch {
      vignette = null; // fichier manquant sur le disque (purgé)
    }
  }
  return { uuid: m.uuid, vignette, video: estVideo(m), ...(approximatif ? { approximatif: true } : {}) };
}

/** Média de chaque séance (photo_uuid → aperçu) : une image téléchargée de préférence, la plus ancienne prise de vue d'abord */
export async function apercusSeances(photoUuids: (string | null | undefined)[]): Promise<Map<string, ApercuMedia>> {
  const uuids = [...new Set(photoUuids.filter((u): u is string => !!u))];
  const resultat = new Map<string, ApercuMedia>();
  if (!uuids.length) return resultat;
  const medias = await prisma.media.findMany({
    where: { photoUuid: { in: uuids }, mediaStatut: "TELECHARGE" },
    select: selection,
    orderBy: [{ datePhoto: "asc" }, { id: "asc" }],
  });
  const choisis = new Map<string, MediaCandidat>();
  for (const m of medias) if (meilleur(choisis.get(m.photoUuid!), m)) choisis.set(m.photoUuid!, m);
  await Promise.all([...choisis].map(async ([photoUuid, m]) => resultat.set(photoUuid, await versApercu(m))));
  return resultat;
}

/**
 * Média de chaque vente sans aperçu par son photo_uuid : d'abord celui de sa séance retrouvée par le parcours (même borne,
 * code de séance), sinon par la borne et l'heure (approximatif) : le média de la même borne dont la prise de vue est la
 * plus proche du paiement, dans [paiement − 10 min, paiement + 1 min], hors séances déjà payées (même choix que la galerie
 * et la fiche d'un média, lib/seancesVentes.ts). Clé : id de la vente.
 */
export async function apercusParBorneEtHeure(
  ventes: { id: bigint; borneId: number; horodatage: Date; transactionIdModule?: string; pikcloudUuid?: string | null }[]
): Promise<Map<bigint, ApercuMedia>> {
  const resultat = new Map<bigint, ApercuMedia>();
  if (!ventes.length) return resultat;
  // Séance retrouvée par le parcours : lien exact
  const seanceDe = await photoUuidsDesVentes(
    ventes.filter((v) => v.transactionIdModule).map((v) => ({ id: v.id, borneId: v.borneId, transactionIdModule: v.transactionIdModule!, pikcloudUuid: null }))
  );
  const parSeance = await apercusSeances([...seanceDe.values()]);
  const restantes = ventes.filter((v) => {
    const a = parSeance.get(seanceDe.get(v.id) ?? "");
    if (a) resultat.set(v.id, a);
    return !a;
  });
  if (!restantes.length) return resultat;
  const instants = restantes.map((v) => v.horodatage.getTime());
  const bornes = [...new Set(restantes.map((v) => v.borneId))];
  const debut = new Date(Math.min(...instants) - AVANT_PAIEMENT_MS);
  const fin = new Date(Math.max(...instants) + APRES_PAIEMENT_MS);
  // Séances déjà payées par une vente reliée (photo_uuid ou parcours) : leurs médias ne sont pas à prendre
  const reelles = await prisma.transaction.findMany({
    where: { ...VENTE_REELLE, borneId: { in: bornes }, horodatage: { gte: new Date(debut.getTime() - APRES_PAIEMENT_MS), lte: new Date(fin.getTime() + AVANT_PAIEMENT_MS) } },
    select: { id: true, borneId: true, transactionIdModule: true, pikcloudUuid: true },
  });
  const payees = [...new Set((await photoUuidsDesVentes(reelles)).values())];
  const medias = await prisma.media.findMany({
    where: { borneId: { in: bornes }, datePhoto: { gte: debut, lte: fin }, OR: [{ photoUuid: null }, { photoUuid: { notIn: payees } }] },
    select: selection,
    orderBy: [{ datePhoto: "asc" }, { id: "asc" }],
  });
  const choix = rapprocherParHeure(
    restantes.map((v) => ({ cle: v.id, borneId: v.borneId, instant: v.horodatage.getTime() })),
    medias.map((m) => ({ ...m, id: 0n, borneId: m.borneId!, instant: m.datePhoto!.getTime(), media: m })),
    (actuel, autre) => meilleur(actuel.media, autre.media)
  );
  await Promise.all([...choix].map(async ([id, c]) => resultat.set(id, await versApercu(c.media, true))));
  return resultat;
}

/**
 * Pourquoi une vente n'a pas de photo (retour de Seb du 07/12 : « à cause de quoi ? ») : média de la séance reçu mais pas
 * encore téléchargé, en erreur ou supprimé ; sinon borne qui n'a jamais envoyé de photo à la Régie (PikCloud), ou plus
 * depuis un moment ; sinon photo de cette séance pas reçue. Clé : id de la vente.
 */
export async function raisonsSansPhoto(
  ventes: { id: bigint; borneId: number; borneIdentifiant: string; horodatage: Date; transactionIdModule: string; pikcloudUuid: string | null }[]
): Promise<Map<bigint, string>> {
  const resultat = new Map<bigint, string>();
  if (!ventes.length) return resultat;
  const seanceDe = await photoUuidsDesVentes(ventes);
  const uuids = [...new Set(seanceDe.values())];
  const [medias, dernieres] = await Promise.all([
    uuids.length
      ? prisma.media.findMany({ where: { photoUuid: { in: uuids } }, select: { photoUuid: true, mediaStatut: true, vignetteChemin: true }, orderBy: { id: "asc" } })
      : Promise.resolve([]),
    prisma.media.groupBy({ by: ["borneIdentifiant"], where: { borneIdentifiant: { in: [...new Set(ventes.map((v) => v.borneIdentifiant))] } }, _max: { datePhoto: true } }),
  ]);
  const derniere = new Map(dernieres.map((d) => [d.borneIdentifiant, d._max.datePhoto]));
  const JOUR = 86_400_000;
  for (const v of ventes) {
    const u = seanceDe.get(v.id);
    const m = u ? medias.filter((x) => x.photoUuid === u) : [];
    let raison: string;
    if (m.some((x) => x.mediaStatut === "A_TELECHARGER" || x.mediaStatut === "ABSENT")) raison = "Photo annoncée par PikCloud, téléchargement en cours";
    else if (m.some((x) => x.mediaStatut === "ERREUR")) raison = "Photo reçue mais pas téléchargeable (voir la page Imports)";
    else if (m.some((x) => x.mediaStatut === "PURGE")) raison = "Photo supprimée (durée de conservation dépassée)";
    else if (m.length) raison = "Photo reçue sans vignette";
    else {
      const d = derniere.get(v.borneIdentifiant);
      if (!d) raison = `La borne ${v.borneIdentifiant} n'a jamais envoyé de photo à la Régie (PikCloud) : événement non relié à la Régie ?`;
      else if (d.getTime() < v.horodatage.getTime() - JOUR)
        raison = `La borne ${v.borneIdentifiant} n'envoie plus ses photos à la Régie depuis le ${d.toLocaleDateString("fr-FR", { timeZone: "Europe/Paris" })}`;
      else raison = "Photo de cette séance pas (encore) reçue de PikCloud";
    }
    resultat.set(v.id, raison);
  }
  return resultat;
}
