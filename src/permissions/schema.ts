// Droits Konitys de la Régie — voir docs/PERMISSIONS_APP_INTEGRATION.md
// Schéma lu par le gateway (Admin Panel → Profils & Droits → « Rafraîchir ») sur GET /adminpanel/permissions-schema.
// Règles : ne jamais supprimer ni renommer une clé (droits orphelins en base) ; incrémenter `version` à chaque modification.

export const APP_KEY = "regie";

type Droit = { key: string; label: string; description?: string };
type Groupe = { key: string; label: string; permissions: Droit[] };

const GROUPES: Groupe[] = [
  { key: "access", label: "Accès à l'application", permissions: [{ key: "app.access", label: "Accéder à la Régie" }] },
  {
    key: "pages",
    label: "Navigation (pages)",
    permissions: [
      { key: "pages.tableau_de_bord.view", label: "Voir le tableau de bord" },
      { key: "pages.analyse_geo.view", label: "Voir l'analyse géographique" },
      { key: "pages.analyse.view", label: "Voir l'analyse" },
      { key: "pages.comportements.view", label: "Voir les comportements" },
      { key: "pages.alertes.view", label: "Voir la page des alertes" },
      { key: "pages.mentions.view", label: "Voir « Mes mentions »" },
      { key: "pages.lieux.view", label: "Voir la liste des lieux" },
      { key: "pages.prospects.view", label: "Voir les prospects" },
      { key: "pages.bornes.view", label: "Voir la liste des bornes" },
      { key: "pages.monitoring.view", label: "Voir le monitoring live" },
      { key: "pages.papier.view", label: "Voir le papier des bornes" },
      { key: "pages.journal.view", label: "Voir le journal des bornes (suivi technique)" },
      { key: "pages.commissions.view", label: "Voir les commissions" },
      { key: "pages.paiements.view", label: "Voir les paiements" },
      { key: "pages.codes_remise.view", label: "Voir les codes de remise" },
      { key: "pages.cartes_lieu.view", label: "Voir les cartes sans contact des lieux" },
      { key: "pages.rapprochement.view", label: "Voir le rapprochement" },
      { key: "pages.rentabilite.view", label: "Voir la rentabilité" },
      { key: "pages.utilisateurs.view", label: "Voir les utilisateurs" },
      { key: "pages.parametres.view", label: "Voir les paramètres" },
      { key: "pages.apporteurs.view", label: "Voir la page des apporteurs d'affaires" },
      { key: "pages.mes_apports.view", label: "Voir « Mes apports » (tableau de bord d'un apporteur d'affaires)" },
      { key: "pages.entreprises.view", label: "Voir les entreprises clientes (comptes clients de la Régie)" },
      { key: "pages.mon_entreprise.view", label: "Voir « Mon entreprise » (client admin : les comptes de son entreprise)" },
    ],
  },
  {
    key: "lieux",
    label: "Lieux",
    permissions: [
      { key: "lieux.view_own", label: "Voir ses lieux", description: "Ceux dont il est le commercial responsable ; pour un client, le ou les lieux rattachés dans la page Utilisateurs." },
      { key: "lieux.view_any", label: "Voir tous les lieux" },
      { key: "lieux.create", label: "Créer un lieu" },
      { key: "lieux.edit", label: "Modifier un lieu", description: "Fiche, horaires, contacts, saisons et fermetures." },
      { key: "lieux.tarifs_edit", label: "Modifier le tarif d'un lieu" },
      { key: "lieux.commercial_edit", label: "Choisir le commercial responsable d'un lieu", description: "Sans ce droit, celui qui crée un lieu en devient le responsable et ne peut pas le changer." },
      { key: "lieux.communication_edit", label: "Modifier la communication d'un lieu", description: "Nom affiché, avis, réseaux, assistance (repris par la borne)." },
    ],
  },
  {
    key: "ventes",
    label: "Chiffres et statistiques",
    permissions: [
      { key: "ventes.view", label: "Voir le chiffre d'affaires et les statistiques", description: "Tableau de bord, analyse, comportements, onglets Statistiques et Comportement d'un lieu." },
      { key: "ventes.marges_view", label: "Voir les marges et les commissions dans les statistiques" },
      { key: "ventes.export", label: "Exporter les chiffres (Excel, PDF)" },
      { key: "privatisations.edit", label: "Ajouter et modifier les privatisations d'un lieu", description: "Forfait vendu (ou offert) au lieu pour un événement en gratuit ; compte dans son chiffre d'affaires." },
    ],
  },
  {
    key: "suivi",
    label: "Suivi des lieux",
    permissions: [
      { key: "suivi.view", label: "Voir le suivi d'un lieu (timeline)" },
      { key: "suivi.comment", label: "Commenter et mentionner dans le suivi" },
      { key: "contexte.edit", label: "Ajouter des événements au journal d'un lieu", description: "Soirée spéciale, travaux, déplacement de la borne…" },
    ],
  },
  {
    key: "alertes",
    label: "Alertes",
    permissions: [
      { key: "alertes.techniques_view", label: "Voir les alertes techniques", description: "Borne muette, consommables, refus de paiement…" },
      { key: "alertes.ventes_view", label: "Voir les alertes de vente", description: "Baisse de CA, zéro vente, pic suspect, vente hors horaires." },
      { key: "alertes.traiter", label: "Prendre en charge, résoudre, ignorer et commenter une alerte" },
      { key: "alertes.regles_edit", label: "Modifier les règles d'alerte" },
    ],
  },
  {
    key: "bornes",
    label: "Bornes et parc",
    permissions: [
      { key: "bornes.view", label: "Voir les bornes" },
      { key: "bornes.edit", label: "Créer et modifier une borne, l'affecter, renouveler sa clé" },
      { key: "interventions.edit", label: "Saisir les interventions sur les bornes" },
      { key: "couts.edit", label: "Saisir les coûts des bornes" },
      { key: "supervision.view", label: "Voir l'état en direct des bornes (monitoring, papier)" },
      {
        key: "mqtt.manage",
        label: "Gérer les comptes MQTT des bornes",
        description: "Créer le compte MQTT d'une borne, de son agent ou de son routeur, réinitialiser son mot de passe, le désactiver. Le mot de passe n'est affiché qu'une fois.",
      },
      { key: "imports.manage", label: "Consulter et traiter les envois des bornes", description: "Journal des bornes, erreurs d'import, rejouer un lot." },
    ],
  },
  {
    key: "evenements",
    label: "Configuration des bornes (événements)",
    permissions: [
      { key: "evenements.view", label: "Voir la configuration et les événements d'un lieu" },
      { key: "evenements.edit", label: "Créer, modifier et publier les événements, cadres et illustrations" },
      {
        key: "evenements.tarifs_edit",
        label: "Modifier les tarifs d'un événement",
        description: "Prix des tirages, paliers, version numérique, envoi postal. Sans ce droit, un événement garde les tarifs qu'il avait (ceux du lieu à la création).",
      },
      { key: "illustrations.edit", label: "Gérer la bibliothèque des séries d'illustrations" },
      // Plus contrôlée depuis le 21/12/2026 (décision : l'IA du studio va avec la modification des cadres,
      // `evenements.edit`). La clé reste : on ne retire jamais une clé du schéma.
      {
        key: "studio.ia",
        label: "IA du studio de cadres (plus utilisé)",
        description: "Sans effet : l'IA du studio (génération d'images, détourage) est ouverte à tous ceux qui peuvent modifier les cadres.",
      },
    ],
  },
  {
    key: "medias",
    label: "Photos et vidéos",
    permissions: [
      { key: "medias.view", label: "Voir les photos et vidéos des séances" },
      { key: "medias.manage", label: "Relancer les téléchargements de médias" },
      {
        key: "medias.galerie_partager",
        label: "Créer et partager la galerie client d'un événement",
        description: "Lien et code d'accès de la galerie publique (galerie.selfizee.fr), date de fin, désactivation, envoi par e-mail. Sur les lieux de son périmètre.",
      },
      { key: "souvenir.contacts_view", label: "Voir et exporter les contacts laissés par les invités (page souvenir)", description: "Données personnelles : e-mails des invités." },
      {
        key: "souvenir.contacts_selfizee_view",
        label: "Voir aussi les contacts opt-in Selfizee (page souvenir)",
        description: "Invités qui ont accepté les nouveautés Selfizee sans forcément les bons plans du lieu : réservé à Selfizee, jamais au lieu.",
      },
    ],
  },
  {
    key: "argent",
    label: "Argent",
    permissions: [
      { key: "commissions.view", label: "Voir les commissions et les contrats" },
      { key: "commissions.edit", label: "Gérer les contrats, reversements et relevés de commission" },
      { key: "paiements.view", label: "Voir le détail des paiements et des ventes" },
      { key: "paiements.rembourser", label: "Enregistrer le remboursement d'une vente" },
      { key: "rapprochement.view", label: "Voir le rapprochement monétique" },
      { key: "rapprochement.edit", label: "Importer des relevés et rapprocher" },
      { key: "rentabilite.view", label: "Voir la rentabilité des bornes" },
      { key: "rentabilite.edit", label: "Saisir le coût d'achat et l'amortissement des bornes" },
      { key: "codes_remise.view", label: "Voir les codes de remise" },
      { key: "codes_remise.edit", label: "Générer, désactiver et supprimer des codes de remise" },
      { key: "cartes_lieu.view", label: "Voir les cartes sans contact des lieux", description: "UID, solde, plafonds et historique des cartes Mifare présentées aux bornes." },
      { key: "cartes_lieu.edit", label: "Gérer les cartes sans contact des lieux", description: "Enregistrer une carte, la recharger ou en retirer du crédit, régler ses plafonds, la désactiver." },
      { key: "cartes_lieu.activer", label: "Activer les cartes du lieu", description: "Page « Activer une carte » : le personnel du lieu active une carte vendue au comptoir (numéro ou QR code), sa valeur est alors créditée. Pour un compte client : les cartes de ses lieux seulement." },
    ],
  },
  {
    key: "apporteurs",
    label: "Apporteurs d'affaires",
    permissions: [
      { key: "apporteurs.view_own", label: "Voir ses propres apports", description: "Chiffre généré par les lieux qu'il a apportés et sa commission, mois par mois. Rien d'autre (ni photos, ni fiches)." },
      { key: "apporteurs.manage", label: "Gérer les apporteurs d'affaires", description: "Rattacher un apporteur à des lieux, régler son taux de commission, voir ce que chacun touche." },
    ],
  },
  {
    key: "commercial",
    label: "Commercial",
    permissions: [
      { key: "prospects.view", label: "Voir les prospects et les emplacements des concurrents" },
      { key: "prospects.edit", label: "Créer et modifier des prospects" },
      { key: "concurrents.edit", label: "Gérer les concurrents et leurs emplacements" },
      { key: "concurrents.delete", label: "Supprimer un concurrent" },
      { key: "marketing.edit", label: "Modifier le calendrier marketing" },
    ],
  },
  {
    key: "administration",
    label: "Administration",
    permissions: [
      { key: "utilisateurs.manage", label: "Gérer les utilisateurs de la Régie", description: "Ajout, lieux d'un client, SMS des alertes, désactivation." },
      {
        key: "entreprises.manage",
        label: "Gérer les entreprises clientes et leurs comptes",
        description: "Créer une entreprise, lui rattacher des lieux, créer et inviter ses comptes clients (connexion séparée des salariés), choisir leur profil.",
      },
      {
        key: "entreprises.se_connecter_comme",
        label: "Se connecter à la place d'un compte client",
        description: "Voir la Régie comme le client la voit, avec ses droits et ses lieux, pour l'aider ou vérifier son accès. Chaque connexion et chaque modification faite à sa place sont notées dans l'historique. Jamais pour un compte client.",
      },
      {
        key: "comptes_entreprise.manage",
        label: "Gérer les comptes de son entreprise (client admin)",
        description: "Pour un client : inviter des collègues, choisir leur profil et les lieux qu'ils voient, parmi ceux de son entreprise.",
      },
      { key: "referentiel.edit", label: "Modifier les listes et réglages (paramètres)" },
      { key: "cartes_test.edit", label: "Gérer les cartes bancaires de test" },
      { key: "demo.manage", label: "Charger ou effacer les données de démonstration" },
    ],
  },
];

export function buildPermissionsSchema() {
  return { app: APP_KEY, label: "Régie Selfizee", version: 14, groups: GROUPES };
}

/**
 * Droits qu'un compte du realm « regie » (client d'une entreprise, apporteur d'affaires) peut recevoir de ses profils :
 * les autres sont ignorés pour lui, même cochés par erreur dans un de ses profils de l'Admin Panel. Retour de Seb du
 * 05/12/2026 : la fiche d'un lieu (onglet Informations, modification) et le suivi sont pour Selfizee seulement.
 * Les quatre blocs de Seb : stats CA (tableau de bord, analyses, ventes du lieu), configuration, commissions, photos.
 */
export const DROITS_COMPTES_REGIE = new Set([
  "app.access",
  "lieux.view_own",
  // Stats CA : tableau de bord et analyses de ses lieux, page des ventes (paiements)
  "pages.tableau_de_bord.view",
  "pages.analyse.view",
  "pages.comportements.view",
  "ventes.view",
  "ventes.export",
  "pages.paiements.view",
  "paiements.view",
  // Live monitoring des bornes de ses lieux (18/12/2026) : /supervision et /mqtt/etats limités à ses lieux
  "pages.monitoring.view",
  "supervision.view",
  // Configuration des événements de ses lieux
  "evenements.view",
  "evenements.edit",
  // Commissions
  "pages.commissions.view",
  "commissions.view",
  // Photos des séances et contacts laissés par les invités
  "medias.view",
  "souvenir.contacts_view",
  // Cartes du lieu (avenant « gestion des cartes ») : voir les cartes de ses lieux (onglet Cartes) et les activer au
  // comptoir (mode B). Ni crédit ni réglages : cartes_lieu.edit reste à Selfizee.
  "cartes_lieu.view",
  "cartes_lieu.activer",
  // Client admin : les comptes de son entreprise
  "pages.mon_entreprise.view",
  "comptes_entreprise.manage",
  // Apporteur d'affaires
  "pages.mes_apports.view",
  "apporteurs.view_own",
]);

/** Toutes les clés du schéma (contrôle des fautes de frappe dans les tests) */
export const CLES = new Set(GROUPES.flatMap((g) => g.permissions.map((p) => p.key)));
