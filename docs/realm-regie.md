# Comptes clients de la Régie : realm Keycloak « regie »

Décision du 20/11/2026 (option 2 « Régie autonome ») : les clients de la Régie (gérants de lieux, comptabilité d'une
entreprise cliente…) se connectent par un **realm Keycloak à eux**, séparé des salariés. Un client connecté n'a donc
aucune session dans le realm `konitys` et ne peut ouvrir aucune autre app interne.

- **Comptes** : créés par la Régie (page *Entreprises*, ou *Mon entreprise* pour un client admin), qui envoie l'e-mail d'invitation. Le client choisit lui-même son mot de passe.
- **Droits** : toujours définis dans l'Admin Panel. Un compte client reçoit un **profil** (par exemple « Client – chiffres », « Client – admin »). La Régie lit les droits de ce profil et les applique elle-même, en **refusant par défaut**.
- **Lieux visibles** : ceux de son entreprise, ou une partie d'entre eux.
- **Ce qui ne change pas** : les salariés et les apporteurs d'affaires restent dans le realm `konitys`, comme aujourd'hui.

Ce document liste ce qu'il faut créer, puis les variables à poser dans Coolify. Rien de secret ne va dans le code ni
dans ce dépôt.

---

## 1. Keycloak (à faire par l'admin Keycloak) — DEV puis PROD

Même serveur Keycloak que les salariés (`KEYCLOAK_URL`), nouveau realm.

### 1.1 Realm `regie`
| Réglage | Valeur |
|---|---|
| Nom | `regie` |
| Inscription libre (*User registration*) | **désactivée** (seule la Régie crée les comptes) |
| Connexion par e-mail (*Login with email*) | activée ; *Email as username* activé |
| Mot de passe oublié (*Forgot password*) | activé |
| Vérification de l'e-mail (*Verify email*) | activée |
| *Remember me* | au choix (conseillé : activé) |
| SMTP (*Email*) | l'expéditeur Selfizee habituel (l'invitation et le mot de passe oublié partent d'ici) |
| Nom affiché (*Display name*) | `Selfizee` (jamais « Régie » : ce sont des clients) |
| Thèmes (*Themes*) | *Login theme* et *Email theme* : `selfizee` (voir 1.4) |
| Expéditeur (*Email → From display name*) | `Selfizee` |
| Politique de mot de passe | au moins celle du realm `konitys` |
| Durées de session | comme `konitys` |

### 1.2 Client public `regie-selfizee` (dans le realm `regie`)
Le front s'y connecte quand l'e-mail tapé à l'accueil a un compte client actif.

| Réglage | Valeur |
|---|---|
| Client ID | `regie-selfizee` |
| Client authentication | **off** (client public) |
| Standard flow | on ; Direct access grants : off |
| Valid redirect URIs | l'adresse des clients `/*` : `https://regie-client.orkessidev.com/*` (DEV), `https://regie-client.<domaine prod>/*` ; et, tant que d'anciennes invitations circulent, l'adresse commune `/*` (`https://regie-selfizee.orkessidev.com/*`) |
| Web origins | les mêmes domaines (sans `/*`) |
| PKCE | `S256` (*Advanced → Proof Key for Code Exchange*) |
| Client scopes par défaut | `email`, `profile` (l'API a besoin de l'e-mail dans le jeton) |

### 1.3 Client confidentiel `regie-api` (dans le realm `regie`)
L'API de la Régie l'utilise pour créer les comptes, envoyer les invitations, activer ou désactiver un compte.

| Réglage | Valeur |
|---|---|
| Client ID | `regie-api` |
| Client authentication | **on** (confidentiel) |
| Standard flow / Direct access | off |
| Service accounts | **on** |
| Rôles du compte de service | client `realm-management` → `manage-users`, `view-users` (rien d'autre) |

Récupérer son secret (*Credentials*) et le poser dans Coolify (`KEYCLOAK_REGIE_ADMIN_CLIENT_SECRET`), jamais ailleurs.

### 1.4 Thème « selfizee » (pages de connexion et e-mails) — 07/12/2026
Retour de Seb du 05/12 : les e-mails et les pages de mot de passe doivent être à la charte Selfizee, en HTML, sans
« Régie » ni « votre administrateur ». Le thème est dans ce dépôt : `keycloak/themes/selfizee/`.

| Partie | Contenu |
|---|---|
| `login/` | connexion, choix du mot de passe, vérification d'adresse, lien expiré : logo Selfizee, fond sombre, carte blanche, bouton rose ; textes français revus (`messages_fr.properties`) |
| `email/` | invitation (`executeActions`), mot de passe oublié, vérification d'adresse : HTML à la charte + versions texte ; objets revus |

Installation (admin Keycloak) :
1. Copier le dossier `selfizee` dans `/opt/keycloak/themes/` du conteneur Keycloak (volume persistant), ou l'empaqueter
   en JAR dans `/opt/keycloak/providers/`.
2. Redémarrer Keycloak (Restart dans Coolify).
3. Realm `regie` → *Realm settings → Themes* : *Login theme* = `selfizee`, *Email theme* = `selfizee` ; *General* :
   *Display name* = `Selfizee` ; *Email* : *From display name* = `Selfizee`. Puis Restart (sinon l'ancien réglage reste servi).
   *Localization* : *Internationalization* activée, langues `fr` (et `en` si voulu), *Default locale* = `fr` ; sans ça,
   les pages restent en anglais (« Sign in to your account »).
   Contrôle : la page de connexion des clients montre le logo Selfizee sur fond sombre, une carte blanche, un bouton
   rose et « Connexion à votre espace client » ; si c'est « REGIE » sur fond gris, le thème n'est pas appliqué.
4. En prod : changer `logoUrl` et `espaceClientUrl` dans `email/theme.properties` (adresse publique de l'espace client).

---

## 2. Plateforme (équipe Admin Panel / gateway)

Les comptes clients n'existent pas dans le realm `konitys` : le gateway ne peut pas leur répondre sur
`/api/permissions/me`. La Régie lit donc elle-même **les droits du profil** attribué au compte, avec un compte de service.

### 2.1 Client confidentiel `regie-droits` (dans le realm **`konitys`**)
| Réglage | Valeur |
|---|---|
| Client ID | `regie-droits` |
| Client authentication | on ; Service accounts : on ; Standard flow : off |
| Rôles | aucun rôle d'écriture (surtout pas `admin`) |

### 2.2 Lecture des droits sur le gateway (réponse de la plateforme du 23/11/2026)
Le jeton du compte de service est **accepté** : sur ces routes le gateway vérifie seulement la signature (clés du realm
`konitys`) et l'émetteur (`iss`). Aucun rôle n'est demandé.

| Route | Usage par la Régie |
|---|---|
| `GET /api/permissions/profiles` | nom des profils (choix du profil d'un compte client) |
| `GET /api/permissions/profiles/:id/permissions` | droits du profil, **hérités compris** (`?app_key=` est ignoré, on lit `data.direct.regie` et `data.inherited.regie`) |
| `GET /api/permissions/profiles/:id/composition` | profils inclus directs `{ id, nom, alias }` (information seulement : les hérités sont déjà dans `/permissions`) |

Forme de `/permissions` : `{ data: { direct: { regie: { clé: true | false } }, inherited: { regie: { clé: [ { id, name } ] } } } }`.
Un droit est effectif s'il vaut `true` dans `direct` ou s'il est présent dans `inherited`. `:id` est l'id numérique du
profil ; un profil inexistant répond `direct: {}` (pas de 404), donc aucun droit.

**Émetteur du jeton** : le jeton doit être demandé à l'**adresse publique** de Keycloak (celle de `KEYCLOAK_URL`, la même
que le front), jamais au nom interne du conteneur : l'`iss` serait différent et le gateway répondrait 401. Il dure 5 min ;
la Régie le garde en cache et le renouvelle 30 s avant l'expiration.

**Sécurité** : si le gateway ne répond pas ou refuse, le compte client n'a **aucun droit** (refus par défaut). Les
salariés gardent le comportement actuel.

### 2.3 Profils à créer dans l'Admin Panel
Après déploiement : *Profils & Droits → `regie` → Rafraîchir*.

**Un profil par case (07/12/2026, retour de Seb du 05/12).** À l'invitation, on coche les accès du compte ; chaque case est
un petit profil de l'Admin Panel, et le compte cumule les droits des profils cochés. Créer :

| Profil (= une case) | Droits `regie` |
|---|---|
| Client – stats CA | `app.access`, `lieux.view_own`, `pages.tableau_de_bord.view`, `ventes.view`, `pages.paiements.view`, `paiements.view` (+ `ventes.export`, `pages.analyse.view`, `pages.comportements.view` si voulu) |
| Client – configuration | `app.access`, `lieux.view_own`, `evenements.view` (+ `evenements.edit` pour modifier) |
| Client – commissions | `app.access`, `lieux.view_own`, `pages.commissions.view`, `commissions.view` |
| Client – photos | `app.access`, `lieux.view_own`, `medias.view` (+ `souvenir.contacts_view` pour les contacts des invités) |
| Client – admin de son entreprise | `app.access`, `pages.mon_entreprise.view`, `comptes_entreprise.manage` |

Ce que voit le client : avec « stats CA », le tableau de bord (limité à ses lieux) et les ventes ; sans, il arrive sur
son lieu, dans le premier onglet permis (configuration, commissions ou photos).

**Liste fermée.** Un compte du realm `regie` ne reçoit que les droits de `DROITS_COMPTES_REGIE`
(`src/permissions/schema.ts`) : ceux du tableau ci-dessus et ceux des apporteurs. Les autres (fiche du lieu,
modification, suivi, alertes, bornes, administration…) sont ignorés même s'ils sont cochés par erreur dans un profil
client. L'onglet Informations d'un lieu n'est jamais montré à un client.

Noter les **ids** de ces profils : ils vont dans `REGIE_PROFILS_CLIENTS` (seuls ces profils peuvent être cochés pour un
compte client, par Selfizee comme par un client admin). Les comptes existants gardent leur profil, devenu leur première
case cochée (migration `20261207100000_profils_comptes_clients`).

**Apporteurs d'affaires (03/12/2026).** Ils sont aussi dans le realm `regie`, sans entreprise. Créer un profil
« Régie – apporteur d'affaires » avec seulement `app.access`, `pages.mes_apports.view` et `apporteurs.view_own`, et mettre
son id dans `REGIE_PROFIL_APPORTEUR` (pas dans `REGIE_PROFILS_CLIENTS`). La page Apporteurs propose alors « Inviter un
apporteur » ; un compte régie sans entreprise n'entre qu'avec ce profil. Sans cette variable, rien ne change : les
apporteurs restent des comptes Konitys.
Un **client** d'une entreprise peut aussi être apporteur : on le choisit directement dans « Rattacher un apporteur à un
lieu ». Tant qu'il a au moins un lieu d'apport, les droits du profil apporteur s'ajoutent à ceux de son profil client.

---

## 3. Variables d'environnement (Coolify)

### API
| Variable | Valeur |
|---|---|
| `KEYCLOAK_REGIE_REALM` | `regie` |
| `KEYCLOAK_REGIE_ADMIN_CLIENT_ID` | `regie-api` |
| `KEYCLOAK_REGIE_ADMIN_CLIENT_SECRET` | secret du client `regie-api` |
| `KEYCLOAK_REGIE_FRONT_CLIENT_ID` | `regie-selfizee` (lien de l'invitation) |
| `KONITYS_DROITS_CLIENT_ID` | `regie-droits` |
| `KONITYS_DROITS_CLIENT_SECRET` | secret du client `regie-droits` |
| `REGIE_PROFILS_CLIENTS` | ids des profils clients, séparés par des virgules |
| `REGIE_PROFIL_APPORTEUR` | id du profil « Régie – apporteur d'affaires » (apporteurs invités dans le realm `regie`) |
| `APP_URL` | déjà posée : URL du front des salariés |
| `APP_URL_CLIENTS` | adresse des clients, ex. `https://regie-client.orkessidev.com` : le lien de l'invitation y ramène (vide : pas de retour vers la Régie après l'invitation) |
| `CORS_ORIGIN` | ajouter l'adresse des clients aux origines déjà listées (séparées par des virgules) |

### Front (build)
| Variable | Valeur |
|---|---|
| `NEXT_PUBLIC_KEYCLOAK_REGIE_REALM` | `regie` (vide : l'accueil envoie tout le monde vers la connexion salarié) |
| `NEXT_PUBLIC_DOMAINE_CLIENTS` | domaine des clients, ex. `regie-client.orkessidev.com` : sur ce domaine, connexion client directe ; sur l'autre, connexion salarié directe. Vide : **les clients ne peuvent pas se connecter** (plus de page d'accueil qui demande l'e-mail depuis le 07/12/2026) |

### Deux adresses (02/12/2026)
Le même front répond sur deux domaines : `regie-selfizee.…` pour les salariés (realm `konitys`) et `regie-client.…`
pour les clients (realm `regie`), sans écran « e-mail ». Pour l'ajouter sur un environnement :
1. DNS (Cloudflare) : `regie-client` → même cible que le front des salariés.
2. Coolify, front Régie : ajouter `https://regie-client.<domaine>` au champ *Domains* (séparé par une virgule), poser
   `NEXT_PUBLIC_DOMAINE_CLIENTS`, puis **redéployer** (variable de build).
3. Keycloak, client `regie-selfizee` du realm `regie` : *Valid redirect URIs*, *Valid post logout redirect URIs* et
   *Web origins* (ci-dessus). En DEV (03/12/2026), la console enregistre mais Keycloak garde l’ancienne version du client
   (erreurs « Paramètre invalide : redirect_uri », puis CORS sur `/token`) jusqu’à un **Restart** du service Keycloak.
4. Coolify, API Régie : `APP_URL_CLIENTS` et `CORS_ORIGIN`, puis redéployer.

Une ancienne invitation (`/?compte=client` sur l'adresse des salariés) est renvoyée vers l'adresse des clients.

---

## 4. Recette (DEV)
1. *Entreprises* → nouvelle entreprise, deux lieux.
2. Nouveau compte (profil « Client régie – admin »), e-mail d'invitation reçu, mot de passe choisi.
3. Adresse des clients (ou, avec une seule adresse, page d'accueil → e-mail du client) → connexion client : seuls les deux lieux, seules les pages du profil.
4. Avec ce compte, ouvrir une autre app Konitys : refus (pas de session `konitys`).
5. *Mon entreprise* → inviter un collègue limité à un lieu ; il ne voit que ce lieu.
6. Désactiver l'entreprise : plus aucun de ses comptes n'entre.
7. Mettre un mauvais `KONITYS_DROITS_CLIENT_SECRET` : le client n'a plus aucun droit ; les salariés ne sont pas touchés.
