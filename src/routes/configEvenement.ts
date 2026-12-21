import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { asynchrone, HttpError } from "../lib/http.js";
import { type UtilisateurRequest } from "../middleware/utilisateur.js";
import { avecGrilleDuLieu, avecInfosDuLieu, controler, heureSchema, infosLieuSchema, instantsDe, reglagesParDefaut, reglagesSchema, type Reglages } from "../config-evenement/reglages.js";
import { grilleEffective } from "../tarifs/grille.js";
import { genererConfig, lireModele, type HoraireOuverture } from "../config-evenement/generation.js";
import { genererZip } from "../config-evenement/zip.js";
import { calerCadres } from "../config-evenement/calage.js";
import { empreinteZip, preparerZip, validerZip } from "../config-evenement/zipBorne.js";
import { supprimer as supprimerFichier } from "../lib/stockage.js";
import { illustrationsAExporter } from "../config-evenement/illustrations.js";
import { chemins, cible, creerEvenement, evenementDe, infosLieuDe } from "../config-evenement/acces.js";
import { requirePerm, requireAnyPerm, userCan } from "../middleware/permissions.js";
import { aRepublier, reglagesEffectifs } from "../config-evenement/publication.js";

// Fiche événement d'un lieu (CDC page souvenir § 13) : la configuration de la borne, réservée aux admins.
// Montée sous /api/lieux, à côté des routes de la fiche lieu. Un lieu a son événement habituel et des
// événements ponctuels (Halloween, une soirée…), chacun avec son code, ses cadres et ses tarifs ; on passe
// de l'un à l'autre en tapant le code sur la borne. Chaque route existe pour les deux (acces.ts).
export const configEvenementRouter = Router();
const voir = requirePerm("evenements.view");
const modifier = requirePerm("evenements.edit");
// Infos du lieu reprises par la borne (nom affiché, avis, réseaux, assistance) : onglet Communication du lieu
const voirInfos = requireAnyPerm("evenements.view", "lieux.communication_edit");
const modifierInfos = requirePerm("lieux.communication_edit");

const hhmm = (d: Date) => d.toISOString().slice(11, 16);

/**
 * Sans le droit evenements.tarifs_edit (accès client qui fait ses événements, demande de Sébastien du 30/11/2026) :
 * les prix restent ceux d'avant. Le reste du bloc (codes promo, jeu, photo d'appel…) reste modifiable.
 */
function garderLesPrix(nouveaux: Reglages, avant: Reglages): Reglages {
  const a = avant.tarifs;
  return {
    ...nouveaux,
    tarifs: {
      ...nouveaux.tarifs,
      herite: a.herite,
      gratuit: a.gratuit,
      paliers: a.paliers,
      palierMisEnAvant: a.palierMisEnAvant,
      libelleMisEnAvant: a.libelleMisEnAvant,
      plusUnCents: a.plusUnCents,
      numeriqueCents: a.numeriqueCents,
      envoiPostal: { ...nouveaux.tarifs.envoiPostal, fraisCents: a.envoiPostal.fraisCents },
    },
  };
}

/** Cadres dessinés au studio pour cet événement (JSON Fabric, et rendu PNG pour le zip). */
const cadresDe = (evenementId: number, avecImage = false) =>
  prisma.cadreEvenement.findMany({ where: { configEvenementId: evenementId }, select: { compositionId: true, canvas: true, formatId: true, image: avecImage } });

async function charger(lieuId: number, eid: number | null) {
  const lieu = await prisma.lieu.findUnique({
    where: { id: lieuId },
    select: {
      id: true, enseigne: true, ville: true, dateInstallation: true, infosBorne: true,
      // Horaires de toute l'année (les horaires de saison ne sont pas transmis à la borne)
      horaires: { where: { saisonId: null }, select: { jourSemaine: true, ouverture: true, fermeture: true } },
    },
  });
  if (!lieu) throw new HttpError(404, "INTROUVABLE");
  const evenement = await evenementDe(lieuId, eid);
  const horaires: HoraireOuverture[] = lieu.horaires.map((h) => ({ jourSemaine: h.jourSemaine, ouverture: hhmm(h.ouverture), fermeture: hhmm(h.fermeture) }));
  // Tarifs par défaut du lieu (les siens, sinon ceux de base du parc) : repris par l'événement qui en hérite
  const tarifsLieu = await grilleEffective(lieuId);
  const infosLieu = await infosLieuDe(lieu);
  return { lieu, evenement, horaires, tarifsLieu, infosLieu };
}
type Charge = Awaited<ReturnType<typeof charger>>;

/** Le config.json d'un événement enregistré, d'après ses réglages et ses cadres. */
async function configDe(charge: Charge, maintenant: Date, reglages?: Reglages) {
  const { evenement: e, horaires } = charge;
  if (!e) throw new HttpError(404, "PAS_ENCORE_ENREGISTRE", "Enregistrez d'abord la fiche événement");
  const r = reglages ?? reglagesEffectifs(e.reglages, charge);
  // Avec leur image : chaque zone photo est calée sur le trou vraiment percé dans le cadre (calage.ts)
  const cadres = await calerCadres(r, await cadresDe(e.id, true));
  return genererConfig({ code: e.code, motDePasseTableau: e.motDePasseTableau, reglages: r, horaires, maintenant, cadres, nomEvenement: e.habituel ? null : e.nom });
}

function reponse({ lieu, evenement: e, horaires, tarifsLieu, infosLieu }: Charge) {
  // Réglages enregistrés relus avec le schéma : les champs ajoutés depuis prennent leur défaut
  const reglages: Reglages = avecInfosDuLieu(avecGrilleDuLieu(e ? reglagesSchema.parse(e.reglages) : reglagesParDefaut(lieu), tarifsLieu.grille), infosLieu);
  return {
    id: e?.id ?? null,
    habituel: e ? e.habituel : true,
    nom: e?.nom ?? null,
    tarifsLieu,
    enregistre: Boolean(e),
    code: e?.code ?? null,
    // Mot de passe du tableau de bord de la borne (customerDashboardPassword du config.json), à donner à l'exploitant
    motDePasseTableau: e?.motDePasseTableau ?? null,
    version: e?.version ?? 0,
    publieeLe: e?.publieeLe ?? null,
    // Ce que la borne recevrait diffère-t-il de la dernière version publiée ? La fiche, mais aussi ce qu'elle
    // reprend du lieu : tarifs de base ou du lieu, infos et contacts, horaires (config-evenement/publication.ts)
    modifieDepuisPublication: e ? aRepublier(e, { tarifsLieu, infosLieu, horaires }) : false,
    reglages,
    horaires,
    controles: controler(reglages, horaires.length > 0),
  };
}

const nomSchema = z.string().trim().min(1).max(80);

// Nom et programmation saisis à la création ou à la copie d'un événement ; heures facultatives (toute la journée)
const saisieSchema = z.object({
  nom: nomSchema,
  dateDebut: z.iso.date(),
  dateFin: z.iso.date(),
  heureDebut: heureSchema.nullable().default(null),
  heureFin: heureSchema.nullable().default(null),
});
function lireSaisie(corps: unknown) {
  const saisie = saisieSchema.parse(corps);
  const { debut, fin } = instantsDe(saisie);
  if (fin <= debut) throw new HttpError(400, "DATES", "La fin est avant le début.");
  return saisie;
}

// ─── Infos du lieu pour la borne ────────────────────────────

/** Les infos du lieu et ses horaires (lus de la fiche du lieu, la borne se met en veille en dehors). */
async function infosEtHoraires(lieuId: number) {
  const { lieu, horaires, infosLieu } = await charger(lieuId, null);
  return { infos: infosLieu, enregistrees: lieu.infosBorne != null, horaires };
}

// GET /api/lieux/:id/infos-borne — nom affiché, ville, avis et réseaux, assistance (repris par chaque événement)
configEvenementRouter.get(
  "/:id/infos-borne",
  voirInfos,
  asynchrone(async (req, res) => {
    res.json(await infosEtHoraires(Number(req.params.id)));
  })
);

// PUT /api/lieux/:id/infos-borne { infos } — les enregistre ; les événements du lieu les reprennent
configEvenementRouter.put(
  "/:id/infos-borne",
  modifierInfos,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const lieuId = Number(req.params.id);
    const infos = infosLieuSchema.parse(z.object({ infos: z.unknown() }).parse(req.body).infos);
    const avant = await prisma.lieu.findUnique({ where: { id: lieuId }, select: { infosBorne: true } });
    if (!avant) throw new HttpError(404, "INTROUVABLE");
    await prisma.$transaction([
      prisma.lieu.update({ where: { id: lieuId }, data: { infosBorne: infos } }),
      prisma.auditLog.create({
        data: { userId: req.utilisateur?.id ?? null, entite: "lieu", entiteId: String(lieuId), action: "MODIFICATION", avant: avant.infosBorne ?? Prisma.DbNull, apres: { infosBorne: infos } },
      }),
    ]);
    res.json(await infosEtHoraires(lieuId));
  })
);

// ─── Événements ponctuels du lieu ───────────────────────────

// GET /api/lieux/:id/evenements-ponctuels — la liste, du plus récent au plus ancien
configEvenementRouter.get(
  "/:id/evenements-ponctuels",
  voir,
  asynchrone(async (req, res) => {
    const lieuId = Number(req.params.id);
    const [liste, contexte] = await Promise.all([
      prisma.configEvenement.findMany({
        where: { lieuId, habituel: false },
        select: { id: true, nom: true, code: true, habituel: true, motDePasseTableau: true, reglages: true, version: true, publieeLe: true, updatedAt: true, configPubliee: true },
      }),
      // Tarifs, infos et horaires du lieu : ce que chaque événement en reprend
      charger(lieuId, null),
    ]);
    const { grille } = contexte.tarifsLieu;
    res.json(
      liste
        .map((e) => {
          const r = avecGrilleDuLieu(reglagesSchema.parse(e.reglages), grille);
          const { paliers, palierMisEnAvant, libelleMisEnAvant, plusUnCents, numeriqueCents } = r.tarifs;
          return {
            id: e.id, nom: e.nom, code: e.code, dateDebut: r.lieu.dateDebut, dateFin: r.lieu.dateFin,
            heureDebut: r.lieu.heureDebut, heureFin: r.lieu.heureFin,
            // Reprend les tarifs du lieu (chaîne d'héritage de l'onglet Configuration)
            tarifsHerites: r.tarifs.herite,
            gratuit: r.tarifs.gratuit,
            // Tarifs pratiqués par l'événement (ceux du lieu s'il en hérite), affichés dans la liste
            tarifs: { paliers, palierMisEnAvant, libelleMisEnAvant, plusUnCents, numeriqueCents },
            version: e.version, publieeLe: e.publieeLe, modifieDepuisPublication: aRepublier(e, contexte),
          };
        })
        .sort((a, b) => b.dateDebut.localeCompare(a.dateDebut))
    );
  })
);

// GET /api/lieux/:id/evenements/installations — pour chaque événement du lieu (par code) et chaque borne installée dans
// le lieu : sa dernière étape (demandé, envoyé, téléchargé, installé, échec) et la dernière version installée, d'après le
// journal des téléchargements (retour de Sébastien du 16/11 : savoir si la mise à jour est arrivée sur la borne). Avec
// la version du logiciel de chaque borne (heartbeat) : un événement booth sur mesure (avenant du 24/11/2026) demande le
// logiciel livré avec l'avenant.
configEvenementRouter.get(
  "/:id/evenements/installations",
  voir,
  asynchrone(async (req, res) => {
    const lieuId = Number(req.params.id);
    const maintenant = new Date();
    const [affectations, derniers, installes] = await Promise.all([
      prisma.affectationBorne.findMany({
        where: { lieuId, debut: { lte: maintenant }, OR: [{ fin: null }, { fin: { gt: maintenant } }], borne: { supprimeLe: null } },
        // dernierHeartbeat : une borne qui ne donne plus signe de vie ne viendra pas chercher la nouvelle version
        select: { borne: { select: { id: true, identifiant: true, logicielVersion: true, dernierHeartbeat: true } } },
        orderBy: { borne: { identifiant: "asc" } },
      }),
      prisma.$queryRaw<{ borne_id: number; code: string; version: number; etat: string; message: string | null; created_at: Date }[]>`
        SELECT DISTINCT ON (borne_id, code) borne_id, code, version, etat::text, message, created_at
        FROM installations_evenement WHERE lieu_id = ${lieuId} ORDER BY borne_id, code, id DESC`,
      prisma.$queryRaw<{ borne_id: number; code: string; version: number; created_at: Date }[]>`
        SELECT DISTINCT ON (borne_id, code) borne_id, code, version, created_at
        FROM installations_evenement WHERE lieu_id = ${lieuId} AND etat = 'INSTALLE' ORDER BY borne_id, code, id DESC`,
    ]);
    const codes = [...new Set(derniers.map((d) => d.code))];
    res.json({
      bornes: affectations.map((a) => a.borne),
      // { [code]: { [borneId]: { dernier, installe } } }
      parCode: Object.fromEntries(
        codes.map((code) => [
          code,
          Object.fromEntries(
            affectations.map(({ borne }) => {
              const d = derniers.find((x) => x.borne_id === borne.id && x.code === code);
              const i = installes.find((x) => x.borne_id === borne.id && x.code === code);
              return [
                borne.id,
                {
                  dernier: d ? { etat: d.etat, version: d.version, le: d.created_at, message: d.message } : null,
                  installe: i ? { version: i.version, le: i.created_at } : null,
                },
              ];
            })
          ),
        ])
      ),
    });
  })
);

// POST /api/lieux/:id/evenements-ponctuels { nom, dateDebut, dateFin, heureDebut?, heureFin? } — crée un événement ponctuel : il
// reprend les réglages de l'événement habituel (ou ceux par défaut) et les tarifs du lieu, sans aucun format
// (on ajoute ceux qu'on personnalise ; « Dupliquer » sert à repartir d'un événement avec ses formats)
configEvenementRouter.post(
  "/:id/evenements-ponctuels",
  modifier,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const lieuId = Number(req.params.id);
    const saisie = lireSaisie(req.body);
    const { lieu, evenement: habituel } = await charger(lieuId, null);
    const base = habituel ? reglagesSchema.parse(habituel.reglages) : reglagesParDefaut(lieu);
    const reglages: Reglages = {
      ...base,
      lieu: { ...base.lieu, dateDebut: saisie.dateDebut, dateFin: saisie.dateFin, heureDebut: saisie.heureDebut, heureFin: saisie.heureFin },
      // Payant, aux tarifs du lieu, même si l'événement par défaut est gratuit
      tarifs: { ...base.tarifs, herite: true, gratuit: false },
      gabarits: { choisis: [], accueil: [] },
    };
    const e = await creerEvenement({ lieuId, habituel: false, nom: saisie.nom, reglages });
    await prisma.auditLog.create({
      data: { userId: req.utilisateur?.id ?? null, entite: "config_evenement", entiteId: String(e.id), action: "CREATION", apres: { lieuId, ...saisie } },
    });
    res.status(201).json(reponse(await charger(lieuId, e.id)));
  })
);

// POST …/dupliquer { nom, dateDebut, dateFin, heureDebut?, heureFin? } — crée un événement ponctuel copié de celui-ci (l'habituel ou
// un ponctuel) : mêmes réglages (formats, tarifs, options, thème) et mêmes cadres, aux dates saisies, avec
// son propre code et mot de passe ; à publier comme un nouveau. L'événement copié ne change pas.
configEvenementRouter.post(
  chemins("/dupliquer"),
  modifier,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const { lieuId, eid } = cible(req);
    const saisie = lireSaisie(req.body);
    const source = await evenementDe(lieuId, eid);
    if (!source) throw new HttpError(400, "PAS_ENCORE_ENREGISTRE", "Enregistrez d'abord la fiche événement");
    const base = reglagesSchema.parse(source.reglages);
    const reglages: Reglages = {
      ...base,
      lieu: { ...base.lieu, dateDebut: saisie.dateDebut, dateFin: saisie.dateFin, heureDebut: saisie.heureDebut, heureFin: saisie.heureFin },
    };
    const e = await creerEvenement({ lieuId, habituel: false, nom: saisie.nom, reglages });
    // Les cadres gardent leur composition : les réglages copiés pointent sur les mêmes identifiants
    const cadres = await prisma.cadreEvenement.findMany({
      where: { configEvenementId: source.id },
      select: { compositionId: true, gabarit: true, nom: true, formatId: true, gabaritStudioId: true, nbPoses: true, canvas: true, image: true, vignette: true, dessin: true },
    });
    if (cadres.length) await prisma.cadreEvenement.createMany({ data: cadres.map((c) => ({ ...c, lieuId, configEvenementId: e.id })) });
    // Les photos d'exemple suivent aussi
    const illustrations = await prisma.illustrationEvenement.findMany({
      where: { configEvenementId: source.id },
      select: { cible: true, forme: true, largeur: true, hauteur: true, image: true, vignette: true },
      orderBy: { id: "asc" },
    });
    if (illustrations.length) await prisma.illustrationEvenement.createMany({ data: illustrations.map((i) => ({ ...i, configEvenementId: e.id })) });
    await prisma.auditLog.create({
      data: {
        userId: req.utilisateur?.id ?? null, entite: "config_evenement", entiteId: String(e.id), action: "CREATION",
        apres: { lieuId, ...saisie, copieDe: { id: source.id, code: source.code, nom: source.nom }, cadres: cadres.length },
      },
    });
    res.status(201).json({ id: e.id, nom: e.nom, code: e.code, cadres: cadres.length });
  })
);

// POST /api/lieux/:id/evenements-ponctuels/:eid/devenir-defaut { supprimer? } — l'événement par défaut reprend le
// contenu de cet événement (réglages, cadres, photos d'exemple) et garde son code : les bornes réglées sur le par
// défaut n'ont rien à retaper ; il passe « modifié depuis la publication », à publier. Avec `supprimer`, l'événement
// d'origine est supprimé ensuite (son code ne fonctionne plus) ; sinon il reste dans la liste.
configEvenementRouter.post(
  "/:id/evenements-ponctuels/:eid/devenir-defaut",
  modifier,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const { lieuId, eid } = cible(req);
    const { supprimer } = z.object({ supprimer: z.boolean().default(false) }).parse(req.body ?? {});
    const source = await evenementDe(lieuId, eid);
    const { lieu, evenement: habituel } = await charger(lieuId, null);
    const contenu = reglagesSchema.parse(source!.reglages);
    // Le par défaut garde ses propres dates (il couvre tout le temps hors programmation)
    const datesDefaut = (habituel ? reglagesSchema.parse(habituel.reglages) : reglagesParDefaut(lieu)).lieu;
    const reglages: Reglages = {
      ...contenu,
      lieu: { ...contenu.lieu, dateDebut: datesDefaut.dateDebut, dateFin: datesDefaut.dateFin, heureDebut: datesDefaut.heureDebut, heureFin: datesDefaut.heureFin },
    };
    const defaut = habituel ?? (await creerEvenement({ lieuId, habituel: true, nom: null, reglages }));
    const [cadres, illustrations] = await Promise.all([
      prisma.cadreEvenement.findMany({
        where: { configEvenementId: source!.id },
        select: { compositionId: true, gabarit: true, nom: true, formatId: true, gabaritStudioId: true, nbPoses: true, canvas: true, image: true, vignette: true, dessin: true },
      }),
      prisma.illustrationEvenement.findMany({
        where: { configEvenementId: source!.id },
        select: { cible: true, forme: true, largeur: true, hauteur: true, image: true, vignette: true },
        orderBy: { id: "asc" },
      }),
    ]);
    await prisma.$transaction([
      prisma.configEvenement.update({ where: { id: defaut.id }, data: { reglages: reglages as Prisma.InputJsonObject, updatedAt: new Date() } }),
      prisma.cadreEvenement.deleteMany({ where: { configEvenementId: defaut.id } }),
      prisma.illustrationEvenement.deleteMany({ where: { configEvenementId: defaut.id } }),
      prisma.cadreEvenement.createMany({ data: cadres.map((c) => ({ ...c, lieuId, configEvenementId: defaut.id })) }),
      prisma.illustrationEvenement.createMany({ data: illustrations.map((i) => ({ ...i, configEvenementId: defaut.id })) }),
      ...(supprimer ? [prisma.configEvenement.delete({ where: { id: source!.id } })] : []),
    ]);
    await prisma.auditLog.create({
      data: {
        userId: req.utilisateur?.id ?? null, entite: "config_evenement", entiteId: String(defaut.id), action: "MODIFICATION",
        // L'ancien contenu du par défaut est remplacé : ses réglages sont gardés ici (ses cadres ne le sont pas)
        ...(habituel ? { avant: { reglages: habituel.reglages as Prisma.InputJsonValue } } : {}),
        apres: { devientDefaut: { id: source!.id, code: source!.code, nom: source!.nom }, cadres: cadres.length, origineSupprimee: supprimer },
      },
    });
    res.json({ id: defaut.id, code: defaut.code, cadres: cadres.length, origineSupprimee: supprimer });
  })
);

// DELETE /api/lieux/:id/evenements-ponctuels/:eid — supprime un événement ponctuel et ses cadres
configEvenementRouter.delete(
  "/:id/evenements-ponctuels/:eid",
  modifier,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const { lieuId, eid } = cible(req);
    const e = await evenementDe(lieuId, eid);
    await prisma.configEvenement.delete({ where: { id: e!.id } });
    await prisma.auditLog.create({
      data: { userId: req.utilisateur?.id ?? null, entite: "config_evenement", entiteId: String(e!.id), action: "SUPPRESSION", avant: { nom: e!.nom, code: e!.code } },
    });
    res.status(204).end();
  })
);

// ─── Fiche d'un événement (habituel ou ponctuel) ────────────

// GET …/evenement — réglages enregistrés, ou réglages par défaut tirés de la fiche (habituel pas encore enregistré)
configEvenementRouter.get(
  chemins(),
  voir,
  asynchrone(async (req, res) => {
    const { lieuId, eid } = cible(req);
    res.json(reponse(await charger(lieuId, eid)));
  })
);

// PUT …/evenement { reglages, nom? } — enregistre ; l'habituel reçoit son code au premier enregistrement.
// Les cadres des compositions retirées sont supprimés.
configEvenementRouter.put(
  chemins(),
  modifier,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const { lieuId, eid } = cible(req);
    const corps = z.object({ reglages: z.unknown(), nom: nomSchema.optional() }).parse(req.body);
    const saisis = reglagesSchema.parse(corps.reglages);
    const { evenement, lieu } = await charger(lieuId, eid);
    const reglages = (await userCan(req, "evenements.tarifs_edit"))
      ? saisis
      : garderLesPrix(saisis, evenement ? reglagesSchema.parse(evenement.reglages) : reglagesParDefaut(lieu));

    const e = evenement
      ? await prisma.configEvenement.update({ where: { id: evenement.id }, data: { reglages, ...(!evenement.habituel && corps.nom ? { nom: corps.nom } : {}) } })
      : await creerEvenement({ lieuId, habituel: true, nom: null, reglages });
    await prisma.cadreEvenement.deleteMany({ where: { configEvenementId: e.id, compositionId: { notIn: reglages.gabarits.choisis.map((c) => c.id) } } });
    await prisma.auditLog.create({
      data: { userId: req.utilisateur?.id ?? null, entite: "config_evenement", entiteId: String(e.id), action: evenement ? "MODIFICATION" : "CREATION", apres: reglages },
    });
    res.json(reponse(await charger(lieuId, eid)));
  })
);

// GET …/config.json[?publiee=1] — le config.json des réglages enregistrés, ou celui publié
configEvenementRouter.get(
  chemins("/config.json"),
  voir,
  asynchrone(async (req, res) => {
    const { lieuId, eid } = cible(req);
    const charge = await charger(lieuId, eid);
    const e = charge.evenement;
    if (!e) throw new HttpError(404, "PAS_ENCORE_ENREGISTRE", "Enregistrez d'abord la fiche événement");
    let config: unknown;
    if (req.query.publiee) {
      if (!e.configPubliee) throw new HttpError(404, "PAS_ENCORE_PUBLIE", "Cet événement n'a pas encore été publié");
      config = e.configPubliee;
    } else {
      config = await configDe(charge, e.updatedAt);
    }
    res.setHeader("Content-Disposition", `attachment; filename="config-${e.code}.json"`);
    res.type("application/json").send(JSON.stringify(config, null, 2));
  })
);

/** Le zip de l'événement pour ces réglages et ce config.json (cadres, aperçus, photos d'exemple, kit). */
async function zipDe(evenementId: number, lieuId: number, config: Awaited<ReturnType<typeof configDe>>, reglages: Reglages, maintenant: Date) {
  return genererZip({
    config, modele: lireModele(), reglages, cadres: await cadresDe(evenementId, true),
    illustrations: await illustrationsAExporter(reglages, evenementId, lieuId),
    maintenant,
  });
}

// POST …/publier — fige le config.json (nouvelle version) et le zip chargé par la borne, si aucun contrôle ne bloque.
// Toujours permis, même sans rien à publier : c'est « Republier », qui donne une nouvelle version à télécharger aux bornes.
configEvenementRouter.post(
  chemins("/publier"),
  modifier,
  asynchrone<UtilisateurRequest>(async (req, res) => {
    const { lieuId, eid } = cible(req);
    const charge = await charger(lieuId, eid);
    const e = charge.evenement;
    if (!e) throw new HttpError(400, "PAS_ENCORE_ENREGISTRE", "Enregistrez d'abord la fiche événement");
    const reglages = reglagesEffectifs(e.reglages, charge);
    const erreurs = controler(reglages, charge.horaires.length > 0).filter((x) => x.niveau === "erreur");
    if (erreurs.length) {
      res.status(400).json({ error: "CONTROLES", message: erreurs.map((x) => x.message).join(" "), controles: erreurs });
      return;
    }
    const maintenant = new Date();
    const config = await configDe(charge, maintenant, reglages);
    // Zip figé avec la version : la borne charge exactement ce qui a été publié (/ingest/v1/evenements)
    const zip = await zipDe(e.id, e.lieuId, config, reglages, maintenant);
    // Écrit avant d'enregistrer la version : si le disque refuse, la publication échoue et l'ancienne version reste servie
    const attente = await preparerZip(e.code, e.version + 1, zip);
    const publie = await prisma.$transaction(async (db) => {
      // Seulement si personne n'a publié entre-temps : la version doit être celle du zip rangé
      const maj = await db.configEvenement.updateMany({
        where: { id: e.id, version: e.version },
        // updatedAt posé à la date de publication : « modifié depuis » repart de zéro
        data: { version: e.version + 1, publieeLe: maintenant, configPubliee: config as Prisma.InputJsonValue, updatedAt: maintenant, ...empreinteZip(e.code, e.version + 1, zip) },
      });
      if (!maj.count) return false;
      await db.auditLog.create({
        data: { userId: req.utilisateur?.id ?? null, entite: "config_evenement", entiteId: String(e.id), action: "PUBLICATION", apres: { code: e.code, version: e.version + 1 } },
      });
      return true;
    }).catch(async (err) => {
      await supprimerFichier(attente).catch(() => undefined);
      throw err;
    });
    if (!publie) {
      await supprimerFichier(attente).catch(() => undefined);
      throw new HttpError(409, "PUBLICATION_CONCURRENTE", "L'événement vient d'être publié par quelqu'un d'autre : rechargez la fiche.");
    }
    // Renommé après l'enregistrement de la version : une publication concurrente perdante n'écrase rien
    await validerZip(e.code, e.version + 1, attente);
    res.json(reponse(await charger(lieuId, eid)));
  })
);

// GET …/zip — le zip de l'événement (config.json, cadres, aperçus, éléments du kit),
// recalculé à chaque appel : il suit les réglages et les cadres enregistrés
configEvenementRouter.get(
  chemins("/zip"),
  voir,
  asynchrone(async (req, res) => {
    const { lieuId, eid } = cible(req);
    const charge = await charger(lieuId, eid);
    const e = charge.evenement;
    if (!e) throw new HttpError(404, "PAS_ENCORE_ENREGISTRE", "Enregistrez d'abord la fiche événement");
    const reglages = reglagesEffectifs(e.reglages, charge);
    const config = await configDe(charge, e.updatedAt, reglages);
    const zip = await zipDe(e.id, e.lieuId, config, reglages, e.updatedAt);
    res.setHeader("Content-Disposition", `attachment; filename="evenement-${e.code}.zip"`);
    res.type("application/zip").send(zip);
  })
);
