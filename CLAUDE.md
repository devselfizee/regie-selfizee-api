## 🔐 Droits Konitys — à appliquer à CHAQUE modification (obligatoire)

Cette app expose ses droits à l'Admin Panel Konitys (clé d'app : `regie`).
Référence complète : `docs/PERMISSIONS_APP_INTEGRATION.md`.

**Avant de terminer toute tâche qui modifie le code**, relis UNIQUEMENT ce que tu viens de changer et applique :

| Tu as ajouté… | Tu dois… |
|---|---|
| une route API qui écrit (POST/PUT/PATCH/DELETE) ou une lecture sensible | la protéger : `requirePerm('<entite>.<action>')` (Flask : `@require_perm(...)` sous `@app.route`), sauf si elle est déjà réservée aux admins au montage |
| un bouton / une action sensible (créer, modifier, supprimer, exporter, envoyer…) | React : l'entourer de `<Gate perm="...">` ou utiliser `usePerm` ; pages serveur : `data-perm="regie:<clé>"` |
| une page ou une route du frontend | ajouter `pages.<page>.view` au schéma + `<PageGuard perm="pages.<page>.view">` (pages serveur : `@require_perm` sur la route) |
| une clé qui n'existe pas encore | l'ajouter au schéma des droits (bon groupe, libellé français) et incrémenter `version` |

Règles :
- Clés sans préfixe d'app dans `requirePerm` / `Gate` / `usePerm` / `PageGuard` ; avec préfixe uniquement dans `data-perm`.
- Ne JAMAIS supprimer ni renommer une clé du schéma (droits orphelins en base). Fonction retirée → la clé reste ; signale-le.
- Jamais de contrôle codé en dur (`if (user.id === 141)`, test d'e-mail…). Les admins Keycloak passent déjà partout.
- Jamais de rôle propre à l'app, ni de rôle Keycloak autre que `admin` pour décider d'un accès : un droit du schéma à la place.
- Comptes clients de la Régie (realm Keycloak `regie`, option 2 du 20/11/2026, `docs/realm-regie.md`) : leurs droits viennent aussi de l'Admin Panel, via le profil attribué au compte (`users.profil_id`, choisi dans la Régie). Ils n'ont pas de `/me` : `requirePerm` / `userCan` lisent les droits du profil et **refusent par défaut** (jamais de fail-open, jamais admin, jamais « tous les lieux »). Ne jamais tester un compte client autrement que par ces helpers ; `estCompteRegie(req)` sert seulement à choisir le chemin.
- Périmètre des données (« les siens » / « tous ») : toujours via `peutVoirTout()` (mode fermé), jamais via `userCan()` ni via un rôle.
- Si l'API et le front sont dans deux dépôts : le schéma vit dans l'API ; une nouvelle page ou un nouveau bouton du front y ajoute sa clé.
- Ne jamais afficher la clé d'un droit à l'utilisateur ; le message de refus reste neutre.
- Le contrôle backend est obligatoire ; masquer un bouton ne suffit pas.
- Si `docs/PERMISSIONS_APP_INTEGRATION.md` montre que la mise en place de base manque (pas de schéma, pas d'endpoint public, pas de `requirePerm`), applique sa section 4 avant la demande en cours, et dis-le.

**Si le schéma a changé**, termine ta réponse par :
« Droits mis à jour (+N clés : …). Après déploiement : Admin Panel → Profils & Droits → `regie` → Rafraîchir. »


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

Dans cette API (copies du dossier : `docs/KONITYS_CONFORMITE.md` = 01-CONFORMITE.md, `docs/PERMISSIONS_APP_INTEGRATION.md` = 02-DROITS.md) :
- Le code est dans `src/konitys/` : `adminpanel/` (routes lues par l'Admin Panel, montées dans `src/app.ts` juste après le schéma des droits), `rabbitmq-http.ts`, `refSync.ts`, `publication.ts`, `demarrage.ts` (appelé dans `src/index.ts` après `listen`, jamais dans les tests). Tests : `tests/konitys.test.ts`.
- Clé de l'app : `regie` (`APP_NAME`, = `APP_KEY` du schéma des droits). Elle ne change jamais.
- Publier une table possédée : l'inscrire dans `TABLES_PUBLIEES` (`src/konitys/publication.ts`, avec ses colonnes `exclues` : secrets, données personnelles inutiles aux autres apps), puis appeler `publier('<table>', '<action>', id, acteur)` après chaque écriture validée (après le commit, jamais dans une transaction). `publishedEvents` en est tiré. **Demander au développeur avant d'inscrire une table** qui contient des données personnelles.
- Les tables se créent par migration Prisma, avec leur modèle dans `prisma/schema.prisma` (sinon `prisma migrate dev` voudra les supprimer) : c'est vrai pour une copie `<table>_ref` (`id` en clé primaire, colonnes nommées comme la source) comme pour `event_logs` et `ws_config`, dont les colonnes ne se renomment pas (contrat de l'Admin Panel).
- L'accès base du module passe par `src/konitys/db.ts` (adaptateur sur Prisma) : Prisma type les paramètres, d'où les `CAST(... AS ...)` dans son SQL. Les garder.
- `/adminpanel/*` (sauf `health` et `permissions-schema`) n'accepte qu'un jeton du realm `konitys` avec le rôle `admin` : jamais les en-têtes de développement (`X-Dev-*`), jamais le realm `regie` des clients. La console SQL reste en lecture seule (transaction `READ ONLY`).
