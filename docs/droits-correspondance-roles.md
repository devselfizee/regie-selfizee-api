# Profils et droits de la Régie (Admin Panel)

Liste complète, à jour au 10/12/2026 (schéma `src/permissions/schema.ts`, version 12, 85 clés). Les droits se cochent
dans l'Admin Panel : *Profils & Droits → `regie`*. Après un déploiement qui ajoute des clés : **Rafraîchir** d'abord,
sinon les nouvelles clés n'existent pas et les pages qui les demandent répondent « Accès non autorisé ».

Deux sortes de comptes :

- **Salariés Selfizee** (realm `konitys`) : un profil par métier (§ 1). Les admins Keycloak (`is_admin`) passent
  partout : rien à cocher pour eux. Pour donner tous les droits de la Régie sans faire un admin de la plateforme, cocher
  toutes les clés dans « Régie – administrateur ».
- **Clients des lieux et apporteurs** (realm `regie`, `docs/realm-regie.md`) : un petit profil par case cochée à
  l'invitation, cumulés (§ 2). Ils ne reçoivent que les droits de la liste fermée `DROITS_COMPTES_REGIE` ; les autres
  sont ignorés même cochés par erreur.

Les anciens rôles de la Régie (ADMIN, TECHNICIEN, COMMERCIAL, PARTENAIRE) correspondent aux trois premiers profils du
§ 1 ; les partenaires (clients) sont devenus des comptes du realm `regie` (§ 2).

## 1. Salariés Selfizee

✓ : à cocher. ○ : proposé, à confirmer (clés ajoutées depuis la bascule).

| Clé | Libellé | Administrateur | Technicien | Commercial |
|---|---|:-:|:-:|:-:|
| **Accès** | | | | |
| `app.access` | Accéder à la Régie | ✓ | ✓ | ✓ |
| **Pages** | | | | |
| `pages.tableau_de_bord.view` | Tableau de bord | ✓ |  | ✓ |
| `pages.analyse_geo.view` | Analyse géographique | ✓ |  | ✓ |
| `pages.analyse.view` | Analyse | ✓ |  | ✓ |
| `pages.comportements.view` | Comportements | ✓ |  | ✓ |
| `pages.alertes.view` | Alertes | ✓ | ✓ | ✓ |
| `pages.mentions.view` | Mes mentions | ✓ | ✓ | ✓ |
| `pages.lieux.view` | Liste des lieux | ✓ | ✓ | ✓ |
| `pages.prospects.view` | Prospects | ✓ |  | ✓ |
| `pages.bornes.view` | Liste des bornes | ✓ | ✓ |  |
| `pages.monitoring.view` | Monitoring live | ✓ | ✓ |  |
| `pages.papier.view` | Papier des bornes | ✓ | ✓ |  |
| `pages.journal.view` | Journal des bornes | ✓ | ✓ |  |
| `pages.commissions.view` | Commissions | ✓ |  |  |
| `pages.paiements.view` | Paiements | ✓ |  |  |
| `pages.codes_remise.view` | Codes de remise | ✓ |  |  |
| `pages.cartes_lieu.view` | Cartes du lieu (menu) | ✓ | ○ | ○ |
| `pages.rapprochement.view` | Rapprochement | ✓ |  |  |
| `pages.rentabilite.view` | Rentabilité | ✓ |  |  |
| `pages.utilisateurs.view` | Utilisateurs | ✓ |  |  |
| `pages.parametres.view` | Paramètres | ✓ |  |  |
| `pages.apporteurs.view` | Apporteurs d'affaires | ✓ |  |  |
| `pages.entreprises.view` | Entreprises clientes | ✓ |  |  |
| **Lieux** | | | | |
| `lieux.view_own` | Voir ses lieux | ✓ | ✓ | ✓ |
| `lieux.view_any` | Voir tous les lieux | ✓ | ✓ | ✓ ¹ |
| `lieux.create` | Créer un lieu | ✓ |  | ✓ |
| `lieux.edit` | Modifier un lieu | ✓ |  | ✓ |
| `lieux.tarifs_edit` | Tarif d'un lieu | ✓ |  | ✓ |
| `lieux.commercial_edit` | Choisir le commercial responsable | ✓ |  |  |
| `lieux.communication_edit` | Communication d'un lieu | ✓ |  |  |
| **Chiffres** | | | | |
| `ventes.view` | CA et statistiques | ✓ |  | ✓ |
| `ventes.marges_view` | Marges et commissions dans les stats | ✓ |  |  |
| `ventes.export` | Exporter (Excel, PDF) | ✓ |  | ✓ |
| `privatisations.edit` | Privatisations d'un lieu | ✓ |  | ○ |
| **Suivi** | | | | |
| `suivi.view` | Suivi d'un lieu | ✓ | ✓ | ✓ |
| `suivi.comment` | Commenter, mentionner | ✓ | ✓ | ✓ |
| `contexte.edit` | Journal d'un lieu | ✓ | ✓ | ✓ |
| **Alertes** | | | | |
| `alertes.techniques_view` | Alertes techniques | ✓ | ✓ |  |
| `alertes.ventes_view` | Alertes de vente | ✓ |  | ✓ |
| `alertes.traiter` | Traiter une alerte | ✓ | ✓ | ✓ |
| `alertes.regles_edit` | Règles d'alerte | ✓ |  |  |
| **Bornes** | | | | |
| `bornes.view` | Voir les bornes | ✓ | ✓ |  |
| `bornes.edit` | Créer, modifier, affecter une borne | ✓ | ✓ |  |
| `interventions.edit` | Interventions | ✓ | ✓ |  |
| `couts.edit` | Coûts des bornes | ✓ | ✓ |  |
| `supervision.view` | État en direct (monitoring, papier) | ✓ | ✓ |  |
| `mqtt.manage` | Comptes MQTT des bornes | ✓ | ○ |  |
| `imports.manage` | Envois des bornes | ✓ | ✓ |  |
| **Événements** | | | | |
| `evenements.view` | Voir la configuration | ✓ |  |  |
| `evenements.edit` | Créer, modifier, publier | ✓ |  |  |
| `evenements.tarifs_edit` | Tarifs d'un événement | ✓ |  |  |
| `illustrations.edit` | Bibliothèque d'illustrations | ✓ |  |  |
| `studio.ia` | IA du studio de cadres (génération d'images, détourage) : payante, jamais pour un compte client | ✓ |  |  |
| **Photos** | | | | |
| `medias.view` | Photos et vidéos | ✓ |  | ✓ |
| `medias.manage` | Relancer les téléchargements | ✓ |  |  |
| `souvenir.contacts_view` | Contacts des invités | ✓ |  | ✓ |
| `souvenir.contacts_selfizee_view` | Contacts opt-in Selfizee | ✓ |  |  |
| **Argent** | | | | |
| `commissions.view` | Commissions et contrats | ✓ |  |  |
| `commissions.edit` | Gérer contrats, reversements | ✓ |  |  |
| `paiements.view` | Détail des paiements | ✓ |  |  |
| `paiements.rembourser` | Remboursement d'une vente | ✓ |  |  |
| `rapprochement.view` | Rapprochement monétique | ✓ |  |  |
| `rapprochement.edit` | Importer, rapprocher | ✓ |  |  |
| `rentabilite.view` | Rentabilité des bornes | ✓ |  |  |
| `rentabilite.edit` | Coût d'achat, amortissement | ✓ |  |  |
| `codes_remise.view` | Codes de remise | ✓ |  |  |
| `codes_remise.edit` | Générer, désactiver des codes | ✓ |  |  |
| `cartes_lieu.view` | Voir les cartes des lieux | ✓ | ○ | ○ |
| `cartes_lieu.edit` | Gérer les cartes (lots, crédit, réglages, messages des invités) | ✓ |  |  |
| `cartes_lieu.activer` | Activer les cartes (mode B) | ✓ |  | ○ |
| **Apporteurs** | | | | |
| `apporteurs.manage` | Gérer les apporteurs | ✓ |  |  |
| **Commercial** | | | | |
| `prospects.view` | Prospects, concurrents | ✓ |  | ✓ |
| `prospects.edit` | Créer, modifier des prospects | ✓ |  | ✓ |
| `concurrents.edit` | Gérer les concurrents | ✓ |  | ✓ |
| `concurrents.delete` | Supprimer un concurrent | ✓ |  |  |
| `marketing.edit` | Calendrier marketing | ✓ |  | ✓ |
| **Administration** | | | | |
| `utilisateurs.manage` | Utilisateurs de la Régie | ✓ |  |  |
| `entreprises.manage` | Entreprises clientes et leurs comptes | ✓ |  |  |
| `entreprises.se_connecter_comme` | Se connecter à la place d'un client | ✓ |  |  |
| `referentiel.edit` | Listes et réglages | ✓ |  |  |
| `cartes_test.edit` | Cartes bancaires de test | ✓ |  |  |
| `demo.manage` | Données de démonstration | ✓ |  |  |

¹ Depuis le 09/11/2026, les commerciaux voient tous les lieux. Pour revenir à « ses lieux seulement », décocher `lieux.view_any`.

Clés réservées aux comptes du realm `regie` (jamais dans un profil salarié) : `pages.mes_apports.view`,
`apporteurs.view_own`, `pages.mon_entreprise.view`, `comptes_entreprise.manage`.

## 2. Clients des lieux et apporteurs (realm `regie`)

Un profil par case ; le compte cumule les droits des cases cochées. Les ids de ces profils vont dans
`REGIE_PROFILS_CLIENTS` (Coolify), celui de l'apporteur dans `REGIE_PROFIL_APPORTEUR`. Ne jamais cocher
`lieux.view_any` : il serait de toute façon ignoré.

| Profil (= une case) | Droits `regie` |
|---|---|
| Client – stats CA | `app.access`, `lieux.view_own`, `pages.tableau_de_bord.view`, `ventes.view`, `pages.paiements.view`, `paiements.view` (+ `ventes.export`, `pages.analyse.view`, `pages.comportements.view` si voulu) |
| Client – configuration | `app.access`, `lieux.view_own`, `evenements.view` (+ `evenements.edit` pour modifier) |
| Client – commissions | `app.access`, `lieux.view_own`, `pages.commissions.view`, `commissions.view` |
| Client – photos | `app.access`, `lieux.view_own`, `medias.view` (+ `souvenir.contacts_view` pour les contacts des invités) |
| Client – cartes du lieu | `app.access`, `lieux.view_own`, `cartes_lieu.view`, `cartes_lieu.activer` |
| Client – admin de son entreprise | `app.access`, `pages.mon_entreprise.view`, `comptes_entreprise.manage` |
| Régie – apporteur d'affaires | `app.access`, `pages.mes_apports.view`, `apporteurs.view_own` |

« Client – cartes du lieu » (10/12/2026) : onglet Cartes de ses lieux (chiffres, évolution par semaine, liste des
cartes, sans UID) et page « Activer une carte » pour le personnel du comptoir. Ni crédit, ni réglages, ni lots :
`cartes_lieu.edit` reste à Selfizee et serait ignoré pour un client.

## 3. Destinataires des alertes

Ils ne dépendent pas d'un profil. Dans la page Utilisateurs de la Régie, deux cases par personne : « E-mails des
alertes » (alertes Warning et Critique, et récapitulatif quotidien) et « SMS des alertes » (alertes critiques). Le
commercial responsable d'un lieu reçoit en plus les e-mails des alertes de vente de ce lieu.
