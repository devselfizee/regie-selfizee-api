# Conformité d'une app à la plateforme Konitys — référence

> Document lu par Claude dans le cadre de la mission décrite dans `README.md` (même dossier).
> Il reprend ce qui **marche réellement** en DEV et en PROD : apps antennes, bornes et devis, Admin Panel,
> CRM. Le code du dossier `code/node/` a été testé de bout en bout le 30/12/2026 (connexion, auto-test
> RabbitMQ, réception d'un event dans une copie `_ref`, publication journalisée, routes `/adminpanel/*`).
> Les droits sont détaillés dans `02-DROITS.md`.

## 2. Ce que « conforme » veut dire

L'Admin Panel administre toutes les apps **sans connaître leur code** : il appelle chez chacune une
même série de routes `/adminpanel/*`. Les apps échangent leurs données par **RabbitMQ**.

```
                         ┌───────────── Admin Panel ─────────────┐
                         │ BDD · Bus & Events · WS API · Droits   │
                         │ Dépendances · Conformité               │
                         └──────────────┬─────────────────────────┘
                                        │ jeton Keycloak (rôle admin), via son proxy
                                        ▼
   ┌──────────── TON APP ────────────────────────────────────────────────┐
   │  /adminpanel/health              (public)                           │
   │  /adminpanel/permissions-schema  (public)                           │
   │  /adminpanel/db/*  /events/*  /ws/*  /health/rabbitmq   (admin)     │
   │                                                                     │
   │  publishEvent()  ──► PUBLIE ses tables :  {app}.{table}.{action}    │
   │  refSync         ◄── REÇOIT les tables des autres dans des *_ref    │
   │  event_logs      : journal de tout ce qui est publié ou reçu        │
   └──────────────┬───────────────────────────────▲──────────────────────┘
                  │ API HTTP de gestion RabbitMQ  │ (jamais AMQP)
                  ▼                               │
        ┌──────── RabbitMQ : exchange « konitysevents » (topic, durable) ───┐
        │  clés de routage {app}.{table}.{action}  ·  une queue par app     │
        └───────────────────────────────────────────────────────────────────┘
```

Les **8 critères** vérifiés par l'Admin Panel (page Conformité) :

| # | Critère | Vert si… |
|---|---|---|
| 1 | Module `/adminpanel/*` **complet** | toutes les routes de la section 3 répondent |
| 2 | App identifiée et inscrite | `permissions-schema.app` = clé de l'app ; l'app est inscrite dans l'Admin Panel (Administration des applications) **et** dans le Hub (section 6) |
| 3 | RabbitMQ par **l'API HTTP** | aucune trace d'`amqplib`, `pika` ou d'une autre bibliothèque AMQP ; `GET /adminpanel/health/rabbitmq` renvoie `ok: true` |
| 4 | Events publiés | les tables possédées sont déclarées (`events/published`), réellement publiées **et journalisées** dans `event_logs` |
| 5 | Abonnements `_ref` | `events/subscriptions` liste les copies, et un event entrant met la copie à jour |
| 6 | Propriété des tables | chaque table est soit possédée (publiée), soit une copie `*_ref` |
| 7 | Droits | schéma public, `requirePerm` sur les routes d'écriture, boutons et pages gardés |
| 8 | Auto-maintenance | section de la section 8 présente dans le `CLAUDE.md` de l'app |

« Vert » veut dire **« ça marche réellement »**, pas « le code a l'air installé ».

---

## 3. Le module `/adminpanel/*`

### 3.1 Routes obligatoires

| Route | Accès | Réponse |
|---|---|---|
| `GET /adminpanel/health` | **public** | `{ status: 'ok', app }` (sert à savoir si l'app est joignable) |
| `GET /adminpanel/permissions-schema` | **public** | schéma des droits (voir `02-DROITS.md` 3.1) |
| `GET /adminpanel/health/rabbitmq` | admin | `{ ok, routed, consumed, exchange, app }` : auto-test réel publication et lecture |
| `GET /adminpanel/db/tables` | admin | `{ data: [{ name, columns, rows }] }` |
| `GET /adminpanel/db/schema` | admin | `{ data: { name, tables, relationships, tableCount } }` |
| `POST /adminpanel/db/table-structure` | admin | `{ table }` → colonnes, index, contraintes |
| `POST /adminpanel/db/table-data` | admin | `{ table, page, limit }` (500 lignes au plus par page) → `{ data, total, page, limit, totalPages }` |
| `POST /adminpanel/db/query` | admin | `{ sql }`, **SELECT uniquement** |
| `GET /adminpanel/events` | admin | journal paginé et filtrable (`event_logs`) |
| `GET /adminpanel/events/published` | admin | `{ data: { events, appName, connected, exchange, lastError, mode, eventLog } }` |
| `GET /adminpanel/events/subscriptions` | admin | `{ data: { subscriptions: [{ ref_table, source_pattern, amqp_pattern, queue_name, columns_count }] } }` |
| `GET /adminpanel/events/stats` | admin | `{ data: { totals: { total, published, received, errors } } }` |
| `GET /adminpanel/events/sources` | admin | `{ data: [apps sources] }` |
| `GET /adminpanel/events/:id` · `DELETE /adminpanel/events` | admin | détail d'un event · vider le journal |
| `GET /adminpanel/ws/endpoints` | admin | `{ data: [...] }` (liste vide si l'app n'a pas d'API WS) |
| `GET/POST /adminpanel/ws/token` | admin | jeton d'accès à l'API WS de l'app |

`media` (fichiers téléversés) et `events/export/:format` sont facultatifs.

> ⚠️ **Une liste partielle vide l'écran, elle ne le dégrade pas.** L'onglet Bus & Events charge
> `published`, `subscriptions`, `stats` et `sources` **ensemble** : un seul 404 efface tout l'onglet.

### 3.2 Protection

- `health` et `permissions-schema` sont **publics**. Le gateway et l'Admin Panel les appellent sans jeton.
- Tout le reste exige un **jeton Keycloak** dont les rôles contiennent `admin`. Le module vérifie le jeton
  lui-même (JWKS Keycloak) et ne dépend pas de l'authentification de l'app.
- Le module est **monté avant toute autre protection de l'app** : mot de passe de site (basic auth),
  session, middleware d'authentification global. Sinon l'Admin Panel reçoit un 401 et l'app paraît
  injoignable.
- Le module a **son propre** `express.json()` : ne pas compter sur celui de l'app, qui peut être monté plus bas.

### 3.3 Inscription de l'app et adresses

Une app conforme n'est **pas connectée automatiquement** : l'Admin Panel ne connaît que les apps qu'un
admin a inscrites. Il y a deux inscriptions, faites à la main par un admin (section 6) à partir de la
**fiche d'inscription** que Claude prépare (section 5.9) :

| Où | Champs | À quoi ça sert |
|---|---|---|
| **Admin Panel → Administration des applications** (bouton d'ajout d'une app) | nom, **URL de l'API**, URL du front | onglets BDD, Bus & Events, WS API, Conformité, Dépendances, via le proxy de l'Admin Panel |
| **Admin Panel → Hub → Applications** | nom, URL, icône, couleur, catégorie | tuile dans le Hub, CORS du gateway, « Rafraîchir » des droits |

Règles pour l'**URL de l'API** :

- c'est l'adresse de base où répond `GET <url>/adminpanel/health`, **sans** `/api` final (l'Admin Panel le
  retire de toute façon) et sans barre oblique finale ;
- en HTTPS, sur un domaine **`.orkessi.com`** (PROD) ou **`.orkessidev.com`** (DEV). Une autre adresse est
  refusée par la protection anti-SSRF de l'Admin Panel : l'app reste « injoignable » ;
- convention : `https://<app>-api.orkessi.com` en PROD, `https://<app>-api.orkessidev.com` en DEV, ou
  l'URL du front si l'API est servie par le même domaine ;
- **une fiche par environnement** : l'Admin Panel DEV ne connaît que les URL DEV, et l'Admin Panel PROD que
  les URL PROD.

Pour les **droits**, le gateway part de l'URL inscrite dans le Hub. Il essaie dans l'ordre : l'URL elle-même, puis il essaie dans l'ordre : l'URL elle-même, puis
`<sous-domaine>-api.<domaine>`, `<sous-domaine>-gateway.<domaine>` et `api.<domaine>`. Pour chacune, il
teste `/adminpanel/...` puis `/api/adminpanel/...`. L'API de l'app doit donc être sur l'une de ces adresses.

---

## 4. RabbitMQ : la seule méthode qui marche

### 4.1 La règle

**Tout passe par l'API HTTP de gestion de RabbitMQ.** Jamais par le protocole AMQP : ni `amqplib`
(Node), ni `pika` (Python), ni `php-amqplib`, ni port 5672.

Sur l'infrastructure Konitys (Coolify), AMQP échoue **silencieusement**, à la publication comme à la
lecture. Plusieurs apps ont été « installées mais jamais testées » pour cette raison. L'API HTTP est
la seule méthode validée en réel, sur toutes les apps et sur le CRM.

| Opération | Appel HTTP |
|---|---|
| Vérifier la connexion | `GET {mgmt}/api/overview` |
| Déclarer l'exchange | `PUT {mgmt}/api/exchanges/{vhost}/konitysevents` · `{ type: 'topic', durable: true, auto_delete: false }` |
| Déclarer sa queue | `PUT {mgmt}/api/queues/{vhost}/{app}.ref_sync` · `{ durable: true, auto_delete: false }` |
| Lier la queue | `POST {mgmt}/api/bindings/{vhost}/e/konitysevents/q/{queue}` · `{ routing_key: '*.bornes.*' }` |
| **Publier** | `POST {mgmt}/api/exchanges/{vhost}/konitysevents/publish` · `{ routing_key, payload: '<JSON en texte>', payload_encoding: 'string', properties: { delivery_mode: 2, content_type: 'application/json', app_id } }` → `{ routed: true/false }` |
| **Consommer** (toutes les 3 s) | `POST {mgmt}/api/queues/{vhost}/{queue}/get` · `{ count: 10, ackmode: 'ack_requeue_false', encoding: 'auto' }` → liste de messages |

Authentification : **Basic** avec l'utilisateur et le mot de passe RabbitMQ. Le `{vhost}` est encodé
pour l'URL.

### 4.2 Quelle adresse pour l'API de gestion

| Où tourne l'app | Adresse `{mgmt}` |
|---|---|
| **Sur le Coolify Konitys**, cas normal | réseau interne : `http://rabbitmq:15672` (DEV) ou `http://rabbitmqprod:15672` (PROD). C'est le comportement par défaut du code de `code/node/`, déduit de `RABBITMQ_URL`. Le HTTPS est assuré par Traefik devant ; en interne, rien à chiffrer. |
| **Hébergée ailleurs** (autre serveur, ancien hébergement…) | **HTTPS** public : `https://plateform-rabbitmq.orkessidev.com` (DEV) ou `https://plateform-rabbitmq.orkessi.com` (PROD), à mettre dans `RABBITMQ_HTTP_URL`. L'accès est **filtré par adresse IP** : demander à l'administrateur de la plateforme d'autoriser l'IP du serveur. |
| **Poste du développeur** | pas de RabbitMQ : laisser `RABBITMQ_URL` vide. L'app doit démarrer et fonctionner normalement, la synchro est simplement inactive. |

> Une réponse **403**, ou une page HTML de vérification Cloudflare à la place du JSON, signifie que l'IP
> n'est pas autorisée. Ce n'est pas un bug du code : voir l'administrateur.

### 4.3 Conventions

- **Exchange** : `konitysevents`, de type topic, durable.
- **Vhost** : `plateform` en DEV, `plateformprod` en PROD.
- **Clé de routage** : `{app}.{table}.{action}`. `app` = `APP_NAME`, la clé canonique de l'app. Actions :
  `inserted`, `updated`, `deleted`, `archived`, `restored`.
- **Message publié** :
  ```json
  { "id": 42, "table": "contacts", "action": "updated", "app": "antennes",
    "data": { "id": 42, "...": "ligne complète après écriture" },
    "timestamp": "2026-12-30T10:00:00.000Z", "actor": { "id": "…", "email": "…" } }
  ```
  `data` contient la **ligne complète** : les consommateurs font un upsert, pas un patch.
- **Ancien format** encore émis par certaines apps : `{ source, type, data: { current } }`. Le consommateur
  de `code/node/refSync.js` accepte les deux.
- **Queue** : une seule par app, **toujours préfixée par l'app** : `{app}.ref_sync`. Deux apps sur une même
  queue se **volent** leurs messages.
- **Anti-boucle** : un consommateur ignore les messages dont l'app d'origine est lui-même.
- `routed: false` à la publication n'est **pas une erreur** : personne n'est encore abonné.

### 4.4 Publier ses tables (tables possédées)

Une table est **possédée** si l'app en est la source de vérité, c'est-à-dire qu'elle y écrit. Après **chaque**
écriture validée en base (après le commit) :

```js
await publishEvent('contacts', 'updated', ligneComplete, req.user);
```

Liste déclarée dans `publishedEvents` (route `events/published`) : `[{ table: 'contacts', actions: ['inserted','updated','deleted'] }]`.

**Ne pas publier** de secrets ni de colonnes inutiles aux autres : mots de passe, jetons, clés d'API.
Pour les données personnelles, n'exposer que ce dont les autres apps ont réellement besoin.

### 4.5 Recevoir les tables des autres (copies `_ref`)

- Une copie locale par table utile, nommée **`<table>_ref`**, avec **seulement les colonnes utiles** et la
  clé primaire `id`. Les colonnes reçues qui n'existent pas dans la copie sont ignorées : c'est voulu, et
  c'est ce qui empêche de recopier des secrets.
- `refSync` (`code/node/refSync.js`) **découvre seul** les tables `*_ref` au démarrage et abonne la queue `{app}.ref_sync`
  à `*.{table}.*` pour chacune.
- Une copie `_ref` est **en lecture seule** pour l'app : seul `refSync` y écrit.
- Remplissage initial : la queue ne reçoit que les changements **à venir**. Pour l'existant, utiliser
  l'Admin Panel → Dépendances → mode *snapshot*, qui exporte toutes les lignes, ou une copie de départ
  embarquée chargée si la table est vide.

### 4.6 Le journal `event_logs` (obligatoire)

Les routes `/adminpanel/events*` lisent la table `event_logs`. **Sans elle, l'onglet Events reste vide
alors que RabbitMQ marche.** C'est le piège le plus coûteux : tous les voyants sont verts, l'écran est vide.
Appeler `initEventLog(db)` au démarrage, **avant** `initRabbitMQ()`. Chaque publication et chaque réception
y est alors tracée (`direction` = `published` ou `received`).

### 4.7 Variables d'environnement

| Variable | DEV | PROD |
|---|---|---|
| `APP_NAME` | clé de l'app (`antennes`, `bornes`…) | idem |
| `RABBITMQ_URL` | `amqp://<user>:<mdp>@rabbitmq:5672/plateform` | `amqp://<user>:<mdp>@rabbitmqprod:5672/plateformprod` |
| `RABBITMQ_EXCHANGE` | `konitysevents` | `konitysevents` |
| `RABBITMQ_HTTP_URL` | vide sur Coolify ; `https://plateform-rabbitmq.orkessidev.com` si l'app est ailleurs | vide ; `https://plateform-rabbitmq.orkessi.com` si ailleurs |
| `RABBITMQ_ENABLED` | `true` (facultatif ; `false` coupe tout) | `true` |
| `KEYCLOAK_JWKS_URL` | `https://plateform-auth.orkessidev.com/realms/konitys/protocol/openid-connect/certs` | `https://plateform-auth.orkessi.com/realms/konitys/protocol/openid-connect/certs` |
| `KEYCLOAK_ISSUER` | `https://plateform-auth.orkessidev.com/realms/konitys` | `https://plateform-auth.orkessi.com/realms/konitys` |
| `GATEWAY_URL` (droits) | `https://plateform-gateway.orkessidev.com` | `https://plateform-gateway.orkessi.com` |

`RABBITMQ_URL` sert seulement à fournir l'hôte, l'utilisateur, le mot de passe et le vhost : le code
n'ouvre **jamais** de connexion AMQP. Les identifiants se demandent à l'administrateur de la
plateforme. Ils ne sont **jamais** écrits dans le code ni dans un fichier commité : uniquement dans
les variables Coolify.

---

## 5. Instructions pour Claude

Tu appliques ce document sur l'app courante. Règles générales :

- **Idempotent** : ne fais que ce qui manque ou ce qui est faux, et ne casse rien qui marche.
- **Ne pousse rien**. Travaille sur une branche, puis rends le rapport de la section 5.9.
- Ne touche pas aux **autres apps** de la plateforme.
- N'écris **aucun secret** dans le code. Les identifiants viennent des variables d'environnement.
- Si un choix change le comportement pour les utilisateurs (table à publier qui contient des données
  personnelles, rôles existants à migrer…), **demande** au développeur au lieu de deviner.

### 5.1 État des lieux (toujours en premier)

Détecte et note :

1. **Stack** : langage, framework, point d'entrée de l'API, accès à la base (pg, ORM, SQLAlchemy…), ESM ou CommonJS.
2. **Module `/adminpanel/*`** : présent ? complet par rapport à la section 3.1 ? monté avant les autres protections ?
3. **RabbitMQ** : cherche `amqplib`, `amqp.connect`, `createChannel`, `pika`, `BlockingConnection`,
   `php-amqplib`, `:5672` dans le code et les dépendances.
4. **Tables** : celles que l'app possède (elle y écrit) et ses copies `*_ref`. Repère aussi les tables qui
   ressemblent à des copies **sans** suffixe `_ref`.
5. **Table `event_logs`** et son initialisation au démarrage.
6. **Droits** : schéma, `requirePerm`, gardes de pages et de boutons (voir `02-DROITS.md` 4.1).
7. **`CLAUDE.md`** : section de maintenance présente ?

Annonce ensuite au développeur un **plan court** de ce que tu vas poser ou corriger.

### 5.2 Node / Express : poser le module

1. Copie les fichiers du dossier **`code/node/`** dans l'API, par exemple dans `api/lib/konitys/`. Garde l'arborescence :
   `rabbitmq-http.js`, `refSync.js`, `adminpanel/index.js`, `adminpanel/permissions-schema.js`,
   `adminpanel/middleware/auth.js`, `adminpanel/routes/{db,events,ws}.js`.
2. Les fichiers sont en **ESM** (`import` / `export`). Si l'app est en CommonJS, convertis-les en
   `require` / `module.exports` sans rien changer d'autre. En TypeScript, garde la logique à l'identique.
3. Dépendances : `npm install jsonwebtoken jwks-rsa`. Express est déjà là. Aucune autre dépendance :
   `fetch` natif suffit (Node 18 ou plus).
4. **Accès base** : le module attend un objet `db` avec `db.query(sql, params)` qui renvoie `{ rows }`,
   comme `pg.Pool`. Avec un ORM, passe le pool `pg` sous-jacent ou écris un petit adaptateur. Avec MySQL,
   adapte les requêtes `information_schema` (`table_schema = DATABASE()`) et les `$1` en `?`.
5. **Monte** le routeur **avant** toute autre authentification :
   ```js
   import createAdminPanelRouter from './lib/konitys/adminpanel/index.js';
   import * as rabbitmq from './lib/konitys/rabbitmq-http.js';
   import { getSubscriptions } from './lib/konitys/refSync.js';

   app.use(createAdminPanelRouter({
     db, rabbitmq,
     appName: process.env.APP_NAME,
     publishedEvents: [/* { table, actions } — section 5.4 */],
     getSubscriptions,
     wsEndpoints: [/* { method, path, description } si l'app a une API WS */],
     keycloak: { jwksUri: process.env.KEYCLOAK_JWKS_URL, issuer: process.env.KEYCLOAK_ISSUER },
   }));
   // … puis seulement ensuite : sessions, basic auth, authentification globale, autres routes
   ```
6. Adapte `adminpanel/permissions-schema.js` à l'app (section 5.6).

### 5.3 Node / Express : RabbitMQ et démarrage

1. **Si `amqplib` est présent** : remplace chaque usage par le helper `code/node/rabbitmq-http.js`.
   - `channel.publish` ou `sendToQueue` → `publishEvent(table, action, data, actor)` ;
   - `channel.consume` → `refSync`, ou `startConsumer(queue, handler)` pour un besoin particulier ;
   - connexion AMQP → `initRabbitMQ({ queue, bindings })`.

   Supprime ensuite la dépendance (`npm uninstall amqplib`) et toute connexion AMQP restante.
2. Au démarrage, **après** `app.listen`, jamais dans les tests :
   ```js
   import { initEventLog } from './lib/konitys/rabbitmq-http.js';
   import { demarrerRefSync } from './lib/konitys/refSync.js';
   await initEventLog(db);                 // journal : AVANT RabbitMQ
   demarrerRefSync(db).catch((e) => console.error('[RefSync]', e.message));
   ```
   `demarrerRefSync` initialise RabbitMQ, déclare la queue `{APP_NAME}.ref_sync` avec ses liaisons et lance la
   lecture. Sans `RABBITMQ_URL`, il ne fait rien et l'app tourne normalement.
3. **Une seule** boucle de lecture par app : le helper n'a qu'un minuteur. Pour consommer autre chose que des
   `_ref`, ajoute une liaison sur la même queue et répartis dans le handler, sans lancer un second consommateur.

### 5.4 Publier les tables possédées

1. Liste les tables possédées et **fais valider la liste** au développeur, en particulier celles qui contiennent
   des données personnelles.
2. Après chaque écriture validée en base, ajoute `publishEvent(table, action, ligneComplete, req.user)` avec la
   ligne complète relue après l'écriture. Pour une suppression : au minimum `{ id }`.
3. Renseigne `publishedEvents` avec les mêmes tables et actions.
4. Ne publie jamais les colonnes secrètes : retire-les de `data`.

### 5.5 Copies `_ref`

1. Pour chaque table d'une autre app dont l'app a besoin, crée **par migration** `<table>_ref` avec `id`
   en clé primaire et les seules colonnes utiles. Les noms de colonnes doivent être identiques à la source.
2. Une table de copie existante sans suffixe `_ref` : **propose** le renommage au développeur, ne l'impose pas.
   S'il refuse, documente-la comme copie dans la réponse.
3. N'écris jamais dans une `_ref` depuis le code applicatif.

### 5.6 Droits

Applique la **section 4** de `02-DROITS.md`. Elle couvre : schéma, `requirePerm`
sur chaque route d'écriture, gardes de pages et de boutons, page 403, variables `GATEWAY_URL`, migration
des rôles propres à l'app. Le schéma est servi par `GET /adminpanel/permissions-schema`, déjà monté en public
par le module de `code/node/`. Mets-y la clé canonique `app` = `APP_NAME`.

### 5.7 Autres stacks (Python / Flask, PHP…)

Le contrat est le même ; seul le langage change. Porte **fidèlement** le code de `code/node/` :

- les routes de la section 3.1, avec les **mêmes formes de réponse** et les mêmes accès publics ou admin ;
- vérification du jeton Keycloak par JWKS (RS256, `issuer`, rôle `admin` dans `realm_access` ou `resource_access`) ;
- RabbitMQ par les appels HTTP de la section 4.1, avec la même logique de publication, de lecture par
  intervalle, d'anti-boucle, de journal et d'auto-test ;
- le même `refSync` : découverte des `*_ref`, upsert limité aux colonnes existantes, conversions de type,
  suppression pour `deleted`, `archived` ou `removed`.

Python : `requests` ou `httpx`, `PyJWT` avec `PyJWKClient`, un Blueprint Flask monté sans décorateur
d'authentification pour les deux routes publiques. Une app **SQLite** expose seulement la découverte et les
droits, sans flux `_ref`.

### 5.8 Vérifier (obligatoire, en réel)

1. Tests de l'app : tous verts.
2. Démarre l'app **sans** `RABBITMQ_URL` : elle doit tourner normalement, `/adminpanel/health` → 200, et
   `/adminpanel/db/tables` **sans jeton** → 401.
3. Si le développeur peut fournir les variables DEV, ou si l'app est déployée : `GET /adminpanel/health/rabbitmq`
   avec un jeton admin doit renvoyer `{ "ok": true, "routed": true, "consumed": true }`. Sinon **rouge** :
   corrige, ne déclare pas « fait ».
4. Si possible, écris un test automatisé du `refSync` : un event au format standard et un à l'ancien format
   mettent la copie à jour, une colonne inconnue est ignorée, `deleted` supprime, un event de l'app elle-même
   est ignoré.

### 5.9 Rapport final

Termine par :

- les 8 critères en 🟢 (vérifié en réel), 🟠 (posé mais pas vérifié en réel) ou 🔴 (manquant) ;
- ce qui a été posé, corrigé ou supprimé (`amqplib`…) ;
- les tables publiées et les copies `_ref`, avec les questions restées ouvertes ;
- les **étapes manuelles** de la section 6 et les **variables** de la section 4.7 à mettre dans Coolify ;
- la **fiche d'inscription**, prête à recopier par un admin, une par environnement. Déduis les valeurs du
  code et de la configuration : domaines dans `.env`, configuration du front, `docker-compose`, CORS,
  `README`. Respecte les règles de la section 3.3. Marque **« à confirmer »** toute valeur que tu n'as pas
  trouvée, plutôt que de l'inventer :

  ```text
  FICHE D'INSCRIPTION — <APP_NAME>                       Environnement : DEV
  Admin Panel → Administration des applications
    Nom ............ <Nom lisible>
    URL de l'API ... https://<app>-api.orkessidev.com     (GET <url>/adminpanel/health → 200)
    URL du front ... https://<app>.orkessidev.com
  Admin Panel → Hub → Applications
    Nom ............ <Nom lisible>      URL ... https://<app>.orkessidev.com
    Icône / couleur / catégorie : <proposition>
  Clé de l'app (APP_NAME, permissions-schema.app) : <app>
  ```

  Si l'app est déjà déployée, vérifie l'URL de l'API avec `curl -s <url>/adminpanel/health` et note le résultat
  sur la fiche ;
- le rappel de cliquer « Rafraîchir » dans Admin Panel → Profils & Droits si le schéma a changé.

---

## 6. Étapes manuelles après déploiement (développeur ou administrateur)

1. **Variables** de la section 4.7 dans Coolify, puis redéployer.
2. **Inscription** (un admin, avec la **fiche d'inscription** du rapport de Claude, section 3.3) :
   - **Admin Panel → Administration des applications** : ajouter l'app avec son nom, l'URL de l'API et
     l'URL du front. Le statut doit passer à **actif** : s'il reste « injoignable », vérifier
     `<url de l'API>/adminpanel/health` ;
   - **Admin Panel → Hub → Applications** : créer la tuile de l'app.
3. **Admin Panel → Profils & Droits** : choisir l'app, cliquer **« Rafraîchir »**, puis cocher les droits dans
   les profils.
4. **Admin Panel → Dépendances**, si l'app consomme des tables d'autres apps : consommateur = l'app ;
   pour **chaque app source**, cocher **uniquement** les tables utiles, en mode *live*, puis **Enregistrer**.
   N'enregistrer que ce qui sert : pas de tables de contacts ou de données personnelles inutiles.
5. Si l'app est hébergée hors du Coolify Konitys : faire autoriser son IP sur l'API RabbitMQ (section 4.2).

---

## 7. Contrôler que c'est vert

Sans jeton :

```bash
curl -s https://<api-de-l-app>/adminpanel/health               # {"status":"ok","app":"<app>"}
curl -s https://<api-de-l-app>/adminpanel/permissions-schema   # {"app":"<app>", "groups":[…]}
curl -s -o /dev/null -w "%{http_code}\n" https://<api-de-l-app>/adminpanel/db/tables   # 401
```

Dans l'Admin Panel, sur la fiche de l'app :

| Onglet | Attendu |
|---|---|
| Conformité | l'app est verte |
| BDD | les tables s'affichent, et leurs lignes au clic |
| Bus & Events | connecté, mode `http-api`, abonnements listés, statistiques présentes |
| WS API | liste des endpoints, ou liste vide |
| Profils & Droits | les droits de l'app apparaissent après « Rafraîchir » |

**Test bout en bout** :
- **réception** : modifier une ligne dans l'app source (par exemple une borne dans l'app bornes). La copie
  `_ref` doit être à jour quelques secondes plus tard, et `events/stats` doit afficher `received` en hausse
  avec `errors` = 0 ;
- **publication** : modifier une ligne possédée par l'app. L'event doit apparaître en `published` dans le journal.

---

## 8. Section à ajouter dans le `CLAUDE.md` de l'app

Claude copie ce bloc dans le `CLAUDE.md` à la racine de l'app, ou le met à jour s'il existe déjà :

```markdown
## Conformité plateforme Konitys (à maintenir à chaque modification)

Référence : le dossier de conformité Konitys (README.md, 01-CONFORMITE.md, 02-DROITS.md).
Avant de terminer chaque réponse, sur les fichiers touchés :
1. Nouvelle route d'écriture → requirePerm('<clé>') + clé ajoutée au permissions-schema.
   Nouvelle page → pages.<x>.view + garde. Nouveau bouton d'action → garde + clé.
   Ne jamais retirer ni renommer une clé. Si le schéma change : le dire, et rappeler « Rafraîchir »
   dans Admin Panel > Profils & Droits.
2. Nouvelle table possédée → publishEvent après chaque écriture + ajout dans publishedEvents.
3. Besoin d'une table d'une autre app → migration <table>_ref (colonnes utiles seulement) ;
   refSync la découvre seul. Jamais d'écriture applicative dans une _ref.
4. RabbitMQ uniquement par l'API HTTP de gestion (rabbitmq-http). Jamais amqplib / pika / port 5672.
5. Le module /adminpanel reste monté avant toute autre authentification ; health et
   permissions-schema restent publics.
6. Aucun secret dans le code, dans les events publiés, ni dans les copies _ref.
```

---

## 9. Pièges déjà rencontrés (et leur correction)

| Symptôme | Cause | Correction |
|---|---|---|
| Publication « réussie » mais rien n'arrive, ou consommateur muet | `amqplib` / AMQP sur Coolify | API HTTP de gestion (section 4) |
| App « injoignable » dans l'Admin Panel alors qu'elle tourne | `/adminpanel/health` derrière l'authentification de l'app | monter le module **avant** toute protection (section 3.2) |
| 401 sur toutes les routes admin depuis l'Admin Panel | basic auth ou session de l'app appliqué avant le module | idem |
| Onglet Bus & Events entièrement vide | une des routes `published`, `subscriptions`, `stats` ou `sources` manque | module **complet** (section 3.1) |
| Voyants verts, journal vide | `event_logs` jamais créée ni alimentée | `initEventLog(db)` au démarrage (section 4.6) |
| Messages qui disparaissent au hasard | deux apps lisent la même queue | queue `{APP_NAME}.ref_sync` (section 4.3) |
| Boucle infinie d'events | l'app consomme ses propres events | anti-boucle sur l'app d'origine (déjà dans `refSync`) |
| Copie `_ref` incomplète | la queue ne transporte que les changements à venir | remplissage initial par snapshot (section 4.5) |
| Mot de passe ou contact personnel recopié chez un consommateur | copie `_ref` avec toutes les colonnes | ne garder que les colonnes utiles ; ne pas publier les secrets |
| 403 ou page Cloudflare sur l'API RabbitMQ | app hors Coolify, IP non autorisée | faire autoriser l'IP (section 4.2) |
| « Rafraîchir » des droits échoue | API introuvable depuis l'URL inscrite au Hub | section 3.3 |
| App « injoignable » dès l'inscription | URL de l'API avec `/api`, hors `.orkessi.com` / `.orkessidev.com`, ou mauvais environnement | règles de la section 3.3 |
| App conforme mais absente de l'Admin Panel | jamais inscrite : la conformité ne l'inscrit pas | section 6, étape 2 |
| Rien n'est bloqué malgré les `requirePerm` | `GATEWAY_URL` absent (fonctionnement *fail-open*) | variable `GATEWAY_URL` |

---
