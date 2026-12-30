import express, { type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import { authMiddleware, estCompteRegie } from "./middleware/auth.js";
import { entreprisesRouter } from "./routes/entreprises.js";
import { monEntrepriseRouter } from "./routes/monEntreprise.js";
import { ingestionRouter } from "./routes/ingestion.js";
import { importsRouter } from "./routes/imports.js";
import { referentielRouter } from "./routes/referentiel.js";
import { lieuxRouter } from "./routes/lieux.js";
import { accesLieuRouter } from "./routes/accesLieu.js";
import { affectationsRouter, bornesRouter } from "./routes/bornes.js";
import { statsRouter } from "./routes/stats.js";
import { analyseLieuxRouter } from "./routes/analyseLieux.js";
import { analysePaiementsRouter } from "./routes/analysePaiements.js";
import { ficheLieuStatsRouter } from "./routes/ficheLieuStats.js";
import { exportRouter } from "./routes/exports.js";
import { utilisateursRouter } from "./routes/utilisateurs.js";
import { commissionsRouter, reversementsRouter } from "./routes/commissions.js";
import { alertesRouter } from "./routes/alertes.js";
import { segmentsRouter } from "./routes/segments.js";
import { rapprochementRouter } from "./routes/rapprochement.js";
import { previsionsRouter } from "./routes/previsions.js";
import { prospectsRouter } from "./routes/prospects.js";
import { ventesRouter } from "./routes/ventes.js";
import { assistanceRouter } from "./routes/assistance.js";
import { assistanceInviteRouter } from "./routes/assistanceInvite.js";
import { cartesTestRouter } from "./routes/cartesTest.js";
import { codesRemiseRouter } from "./routes/codesRemise.js";
import { cartesLieuRouter } from "./routes/cartesLieu.js";
import { privatisationsRouter } from "./routes/privatisations.js";
import { supervisionRouter } from "./routes/supervision.js";
import { mqttBornesRouter, mqttRouter } from "./routes/mqtt.js";
import { calendrierMarketingRouter } from "./routes/calendrierMarketing.js";
import { concurrentsRouter } from "./routes/concurrents.js";
import { demoRouter } from "./routes/demo.js";
import { contexteRouter, evenementsLieuRouter, evenementsRouter } from "./routes/contexte.js";
import { coutsBornesRouter, coutsRouter, interventionsRouter, rentabiliteRouter } from "./routes/couts.js";
import { mesPhotosRouter } from "./routes/mesPhotos.js";
import { synchroPikcloudRouter } from "./routes/synchroPikcloud.js";
import { souvenirRouter } from "./routes/souvenir.js";
import { galeriesPubliquesRouter, galeriesRouter } from "./routes/galeries.js";
import { cartesPublicRouter } from "./routes/cartesPublic.js";
import { webhookStripeRouter } from "./routes/webhookStripe.js";
import { webhookMailjetRouter } from "./routes/webhookMailjet.js";
import { rgpdRouter } from "./routes/rgpd.js";
import { modelesMailRouter } from "./routes/modelesMail.js";
import { iaStudioRouter, imagesStudioPublicRouter, imagesStudioRouter } from "./routes/imagesStudio.js";
import { telechargementsEvenementsRouter } from "./routes/telechargementsEvenements.js";
import { historiqueRouter } from "./routes/historique.js";
import { apporteursRouter } from "./routes/apporteurs.js";
import { mediasLieuRouter, mediasRouter } from "./routes/medias.js";
import { souvenirLieuRouter } from "./routes/souvenirLieu.js";
import { configEvenementRouter } from "./routes/configEvenement.js";
import { evenementsBoothRouter } from "./routes/evenementsBooth.js";
import { listeEvenementsRouter } from "./routes/listeEvenements.js";
import { exigerSuperAdmin } from "./lib/superAdmin.js";
import { cadresEvenementRouter } from "./routes/cadresEvenement.js";
import { illustrationsEvenementRouter } from "./routes/illustrationsEvenement.js";
import { illustrationsSeriesRouter } from "./routes/illustrationsSeries.js";
import { commentairesRouter, suiviLieuRouter } from "./routes/suivi.js";
import { tarifsLieuRouter, tarifsRouter } from "./routes/tarifs.js";
import { utilisateurCourant, verifierAccesLieu, type UtilisateurRequest } from "./middleware/utilisateur.js";
import { requirePerm } from "./middleware/permissions.js";
import { reponseErreur } from "./lib/http.js";
import { buildPermissionsSchema } from "./permissions/schema.js";
import creerRouteurAdminPanel from "./konitys/adminpanel/index.js";
import { configKeycloak } from "./konitys/adminpanel/auth.js";
import { db as dbKonitys } from "./konitys/db.js";
import * as rabbitmq from "./konitys/rabbitmq-http.js";
import { getSubscriptions } from "./konitys/refSync.js";
import { EVENTS_PUBLIES } from "./konitys/publication.js";

// BigInt (ids des transactions, lots…) sérialisé en chaîne dans les réponses JSON
(BigInt.prototype as unknown as { toJSON: () => string }).toJSON = function () {
  return this.toString();
};

/**
 * Origines autorisées de la plateforme RGPD (RGPD_CORS_ORIGIN, séparées par des virgules). Le navigateur envoie
 * l'origine sans slash final : on le retire de la valeur saisie ; vide ou absente : toutes les origines.
 */
export function originesRgpd(valeur = process.env.RGPD_CORS_ORIGIN): string | string[] {
  const o = (valeur ?? "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  return o.length ? o : "*";
}

export function creerApp() {
  const app = express();
  app.set("trust proxy", true); // derrière le reverse proxy Coolify

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  // Droits Konitys : schéma public lu par le gateway (Admin Panel → Profils & Droits → Rafraîchir), sans jeton.
  // Les deux chemins essayés par le gateway, déclarés avant l'authentification de /api.
  app.get(["/adminpanel/permissions-schema", "/api/adminpanel/permissions-schema"], cors(), (_req, res) => {
    res.json(buildPermissionsSchema());
  });

  // Plateforme Konitys : module /adminpanel/* (base, Bus & Events, API WS, auto-test RabbitMQ) lu par l'Admin Panel.
  // Monté ICI, avant toute autre authentification, et après le schéma des droits ci-dessus : il a sa propre
  // protection (jeton Keycloak du realm Konitys, rôle admin) ; /adminpanel/health est public par contrat.
  app.use(
    creerRouteurAdminPanel({
      db: dbKonitys,
      rabbitmq,
      appName: rabbitmq.appName(),
      publishedEvents: EVENTS_PUBLIES,
      getSubscriptions,
      wsEndpoints: [], // pas d'API WS pour les autres apps aujourd'hui
      keycloak: configKeycloak(),
    })
  );

  // Ingestion bornes : authentification par clé borne, pas de CORS (machine à machine)
  app.use(
    "/ingest/v1",
    express.json({ limit: process.env.INGEST_BODY_LIMIT ?? "2mb" }),
    ingestionRouter
  );

  // Page publique « Mes photos » (invités, sans connexion) : deux routes, limitées en fréquence
  app.use(
    "/public/v1/mes-photos",
    cors({ origin: process.env.CORS_ORIGIN?.split(",").map((s) => s.trim()) ?? "*" }),
    express.json({ limit: "2kb" }),
    mesPhotosRouter
  );

  // Page de l'invité d'une carte du lieu (/c/<jeton>, sans connexion) : crédit, passages, message à l'assistance
  app.use(
    "/public/v1/cartes",
    cors({ origin: process.env.CORS_ORIGIN?.split(",").map((s) => s.trim()) ?? "*" }),
    express.json({ limit: "8kb" }),
    cartesPublicRouter
  );

  // Page souvenir (myevent.selfizee.fr) : séances et codes pour son serveur (secret partagé), visuels sur URL signée
  app.use("/souvenir/v1", express.json({ limit: "8kb" }), souvenirRouter);
  // Galerie client (galerie.selfizee.fr, servie par le même projet) : même secret, fichiers sur URL signée
  app.use("/souvenir/v1", express.json({ limit: "8kb" }), galeriesPubliquesRouter);

  // Page d'assistance des invités (page-assistance) : conversations sur une séance, pour son serveur (secret partagé)
  app.use("/assistance/v1", express.json({ limit: "8kb" }), assistanceInviteRouter);

  // Plateforme RGPD (rgpd.orkessi.com, dev : rgpd.orkessidev.com) : données d'une adresse sur le lien chiffré envoyé par mail, sans connexion
  app.use(
    "/rgpd/v1",
    cors({ origin: originesRgpd() }),
    express.json({ limit: "8kb" }),
    rgpdRouter
  );

  // Images du studio de cadres, servies sans jeton (nom = empreinte SHA-256, cache long) ; envoi sous /api/studio/images
  app.use("/studio/v1/images", cors(), imagesStudioPublicRouter);

  // Webhook PikCloud : médias des séances, secret partagé X-Synchro-Token, pas de CORS (machine à machine)
  app.use("/webhooks/v1/pikcloud", express.json({ limit: "64kb" }), synchroPikcloudRouter);
  // Webhook Mailjet : rebonds des mails de la page souvenir, clé partagée dans l'URL (?cle=MAILJET_WEBHOOK_SECRET)
  // Stripe : recharge en ligne des cartes du lieu (corps brut, signature vérifiée dans le routeur)
  app.use("/webhooks/v1/stripe", webhookStripeRouter);
  app.use("/webhooks/v1/mailjet", express.json({ limit: "1mb" }), webhookMailjetRouter);

  // Cadres du studio : rendu PNG + JSON Fabric avec ses illustrations, jusqu'à 25 Mo (lu avant la limite générale)
  app.use(["/api/lieux/:id/evenement/cadres", "/api/lieux/:id/evenements-ponctuels/:eid/cadres"], express.json({ limit: "30mb" }));
  // Image du studio en data URL : 15 Mo au plus, soit environ 20 Mo en base64
  app.use("/api/studio/images", express.json({ limit: "25mb" }));
  // Photos d'exemple (illustrations) : une image en data URL, 15 Mo au plus
  app.use(["/api/lieux/:id/evenement/illustrations", "/api/lieux/:id/evenements-ponctuels/:eid/illustrations", "/api/illustrations-series"], express.json({ limit: "15mb" }));

  // Back-office : CORS + Keycloak
  app.use(
    "/api",
    cors({
      origin: process.env.CORS_ORIGIN?.split(",").map((s) => s.trim()) ?? "*",
      credentials: true,
      // Nom des fichiers exportés (CSV, PDF) : sinon le navigateur cache cet en-tête au front
      exposedHeaders: ["Content-Disposition"],
    }),
    // Relevés monétiques envoyés en texte CSV dans le JSON : quelques Mo
    express.json({ limit: "20mb" }),
    authMiddleware,
    utilisateurCourant,
    // Compte client de la Régie (realm « regie ») : refus par défaut ; il lui faut au moins l'accès à l'application
    // (sauf /utilisateurs/moi, qui dit au front qui il est et ce qu'il peut faire)
    (req: Request, res: Response, next: NextFunction) => (estCompteRegie(req) && req.path !== "/utilisateurs/moi" ? requirePerm("app.access")(req, res, next) : next())
  );
  // Droits Konitys (docs/PERMISSIONS_APP_INTEGRATION.md) : lecture du domaine au montage, une clé par route d'écriture
  // dans les routeurs. Les lieux, stats et exports filtrent en plus selon le périmètre (lieux.view_any / view_own).
  app.use("/api/utilisateurs", utilisateursRouter);
  // Entreprises clientes et leurs comptes (option 2 du 20/11/2026)
  app.use("/api/entreprises", entreprisesRouter);
  app.use("/api/mon-entreprise", monEntrepriseRouter);
  app.use("/api/referentiel", referentielRouter);
  // Périmètre (commercial, partenaire) : toute route d'un lieu, y compris ses événements, ses cadres et son studio,
  // répond 404 hors des lieux de l'utilisateur. Les routeurs ne vérifiaient que le droit, pas le lieu.
  app.use("/api/lieux/:id", (req: UtilisateurRequest, _res, next) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return next();
    verifierAccesLieu(req.utilisateur, id).then(() => next(), next);
  });
  app.use("/api/lieux", lieuxRouter);
  // Accès au lieu : localisation des clés (texte, photos), disponibilité des contacts
  app.use("/api/lieux", accesLieuRouter);
  app.use("/api/lieux", evenementsLieuRouter);
  app.use("/api/lieux", configEvenementRouter);
  // Créneaux d'événements booth programmés sur un lieu (avenant du 18/11/2026)
  app.use("/api/lieux", evenementsBoothRouter);
  app.use("/api/lieux", cadresEvenementRouter);
  app.use("/api/lieux", illustrationsEvenementRouter);
  app.use("/api/illustrations-series", illustrationsSeriesRouter);
  app.use("/api/lieux", suiviLieuRouter);
  app.use("/api/lieux", tarifsLieuRouter);
  // Galerie des médias PikCloud du lieu (droits vérifiés dans les routes : lieux du commercial, lieu du partenaire)
  app.use("/api/lieux", mediasLieuRouter);
  // Page souvenir du lieu : entonnoir et contacts opt-in lieu (mêmes droits que la galerie)
  app.use("/api/lieux", souvenirLieuRouter);
  app.use("/api/medias", mediasRouter);
  // Galerie client d'un événement : création, réglages, partage par e-mail (droit medias.galerie_partager)
  app.use("/api/galeries", galeriesRouter);
  app.use("/api/tarifs", tarifsRouter);
  app.use("/api/commentaires", requirePerm("suivi.view"), commentairesRouter);
  app.use("/api/evenements", evenementsRouter);
  // Tous les événements de borne : super admins (ADMIN_EMAILS) seulement
  app.use("/api/config-evenements", exigerSuperAdmin, listeEvenementsRouter);
  app.use("/api/imports", requirePerm("imports.manage"), importsRouter);
  app.use("/api/bornes", requirePerm("bornes.view"), bornesRouter);
  app.use("/api/bornes", requirePerm("bornes.view"), coutsBornesRouter);
  app.use("/api/couts", requirePerm("bornes.view"), coutsRouter);
  app.use("/api/interventions", requirePerm("bornes.view"), interventionsRouter);
  app.use("/api/rentabilite", requirePerm("rentabilite.view"), rentabiliteRouter);
  app.use("/api/affectations", requirePerm("bornes.view"), affectationsRouter);
  app.use("/api/stats/segments", requirePerm("ventes.view"), segmentsRouter);
  app.use("/api/stats/contexte", requirePerm("ventes.view"), contexteRouter);
  // Analyses des maquettes du 10/11 : avant /api/stats (les paiements ont leur propre droit)
  app.use("/api/stats/lieux-analyse", requirePerm("ventes.view"), analyseLieuxRouter);
  app.use("/api/stats/paiements-analyse", requirePerm("paiements.view"), analysePaiementsRouter);
  app.use("/api/stats/fiche-lieu", requirePerm("ventes.view"), ficheLieuStatsRouter);
  app.use("/api/stats", requirePerm("ventes.view"), statsRouter);
  app.use("/api/export", requirePerm("ventes.export"), exportRouter);
  app.use("/api/previsions", requirePerm("ventes.view"), previsionsRouter);
  app.use("/api/prospects", requirePerm("prospects.view"), prospectsRouter);
  app.use("/api/ventes", requirePerm("paiements.view"), ventesRouter);
  // Assistance aux invités : fiche d'une séance (débité ou non, impression, état de la borne) et conversations des invités, en lecture seule
  app.use("/api/assistance", requirePerm("paiements.view"), assistanceRouter);
  app.use("/api/cartes-test", requirePerm("cartes_test.edit"), cartesTestRouter);
  app.use("/api/codes-remise", requirePerm("codes_remise.view"), codesRemiseRouter);
  app.use("/api/cartes-lieu", requirePerm("cartes_lieu.view"), cartesLieuRouter);
  app.use("/api/privatisations", requirePerm("ventes.view"), privatisationsRouter);
  app.use("/api/supervision", requirePerm("supervision.view"), supervisionRouter);
  // MQTT : état en direct et comptes des appareils (document de Sébastien du 30/11/2026)
  app.use("/api/bornes", requirePerm("bornes.view"), mqttBornesRouter);
  app.use("/api/mqtt", mqttRouter);
  app.use("/api/calendrier-marketing", calendrierMarketingRouter);
  app.use("/api/concurrents", requirePerm("prospects.view"), concurrentsRouter);
  app.use("/api/demo", requirePerm("demo.manage"), demoRouter);
  app.use("/api/commissions", commissionsRouter);
  app.use("/api/reversements", reversementsRouter);
  app.use("/api/alertes", alertesRouter);
  app.use("/api/modeles-mail", modelesMailRouter);
  app.use("/api/studio/images", imagesStudioRouter);
  app.use("/api/studio/ia", iaStudioRouter);
  app.use("/api/telechargements-evenements", requirePerm("bornes.view"), telechargementsEvenementsRouter);
  app.use("/api/historique", historiqueRouter);
  // Apporteurs d'affaires : leur point mensuel (apporteurs.view_own), leur gestion (apporteurs.manage)
  app.use("/api/apporteurs", apporteursRouter);
  app.use("/api/rapprochement", requirePerm("rapprochement.view"), rapprochementRouter);

  app.use((err: Error & { type?: string; status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    if (err.type === "entity.parse.failed") {
      return res.status(400).json({ error: "JSON_INVALIDE" });
    }
    if (err.type === "entity.too.large") {
      return res.status(413).json({ error: "LOT_TROP_GROS" });
    }
    const connue = reponseErreur(err);
    if (connue) return res.status(connue.status).json(connue.body);
    console.error(err);
    res.status(500).json({ error: "ERREUR_INTERNE" });
  });

  return app;
}
