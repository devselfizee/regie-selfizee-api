# Photos des événements booth dans la Régie

> Version 3 du 07/12/2026. La Régie **affiche** les photos que Booth garde. Elle ne les recopie pas et ne change pas
> leur chemin : la borne, PikCloud et le contrat des bornes restent tels quels.
>
> **État :**
> - **Booth :** en prod depuis le 07/12. Ce qu'il expose vraiment est décrit en 3.7.
> - **Régie :** en place (section 4), poussée les 07/12 et 08/12. `photo_uuid` gardé sans tirets partout depuis le
>   08/12.

## 1. Le problème

- Un événement booth programmé sur un lieu tourne sur une borne de la Régie. Ce peut être un créneau, un événement
  sur mesure ou l'événement booth par défaut du lieu, par exemple LIBM « Church défaut » sur CHURCH.
- Ses photos partent chez Booth. PikCloud les aiguille d'après la clé `platform` du JSON de séance, et le contrat des
  bornes (`mise-a-jour-evenements-bornes.md`) dit que les médias d'un événement booth restent chez booth.
- Ses ventes, elles, arrivent dans la Régie. Le parcours de la séance donne le code de l'événement
  (`parcours.evenement`). Le `photo_uuid` devrait venir avec le parcours (`parcours.photo_uuid`) ou avec la vente
  (`transactions.pikcloud_uuid`), mais **la borne ne l'envoie pas** : constaté le 07/12 sur la C95 (logiciel
  2.0.3495), ni dans le parcours ni dans les ventes. Voir 4, « photo_uuid retrouvé chez Booth ».
- Résultat :
  - dans la Régie, la vente n'a ni photo ni aperçu (« La borne C95 n'a jamais envoyé de photo à la Régie ») ;
  - la galerie du lieu ne montre rien pour ces créneaux.

## 2. Décision

- L'événement reste un événement booth. Booth garde les photos et continue de gérer le QR, sa page et ses mails.
- La Régie affiche les photos de Booth et ne stocke rien.
- **Aperçu d'une vente :** une simple adresse publique de Booth, construite à partir du code et du `photo_uuid`. Le
  navigateur la charge directement : aucun appel de serveur à serveur, aucun secret.
- **Galerie d'un créneau booth :** une route Booth protégée par un secret, car elle liste toutes les photos d'un code.

## 3. Modifications côté Booth (`selfizee-booth-next/selfizee-booth-backend`)

Ces modifications partent de la branche `sprint39`, dont le dernier commit date du 01/12/2026.

### 3.1 `photo_uuid` toujours enregistré : déjà fait

Depuis le 21/04/2026 (commit `671c2fc`), `saveInfoContact` garde le `photo_uuid` de la borne pour chaque photo, payée
ou non (`NextCloudHooksController.php`, vers la ligne 2890). Il n'y a rien à faire.

### 3.2 Index sur `photos.uuid`

Aucune migration n'indexe cette colonne. Or les pages publiques `/p/…` et `/p-status/…` cherchent déjà par uuid, et
la vignette (3.3) le fera à chaque ligne de la liste des ventes.

```php
class AddIndexUuidOnPhotos extends AbstractMigration
{
    public function change()
    {
        $this->table('photos')->addIndex(['uuid'])->update();
    }
}
```

### 3.3 Vignette publique par code et uuid (aperçus des ventes)

`GET /p-vignette/{code_event}/{photo_uuid}` répond :
- **302** vers la vignette de la photo : `url_thumb_bo`, ou `url_miniature_video` pour une vidéo ;
- **404** si la photo est absente ou supprimée.

**Accès :** public, comme `/p/{code_event}/{photo_uuid}`, qui montre déjà cette photo à qui a le lien. Le
`photo_uuid` ne se devine pas.

Il suffit de copier ce que fait déjà `statusByUuid` :
- **Route**, à côté de `/p-status/…` dans `config/routes.php` :

  ```php
  $routes->connect(
      '/p-vignette/:codeEvent/:photoUuid',
      ['controller' => 'Photos', 'action' => 'vignetteByUuid', 'lang' => 'fr'],
      [
          'pass' => ['codeEvent', 'photoUuid'],
          'codeEvent' => '[a-zA-Z0-9]+',
          'photoUuid' => '[a-zA-Z0-9\-]+',
      ]
  );
  ```

- **Accès sans connexion :** ajouter `vignetteByUuid` aux deux listes où figure `statusByUuid`, dans
  `AppController.php` (vers la ligne 351, `Auth->allow`) et dans `PhotosController::isAuthorized` (vers la ligne 95).
- **Action :** dans `PhotosController.php`, à côté de `statusByUuid` :

  ```php
  /**
   * Vignette d'une photo par code événement + photo_uuid, pour l'aperçu des ventes dans la Régie.
   * Publique comme /p/{code_event}/{photo_uuid} : 302 vers la vignette, 404 si absente ou supprimée.
   */
  public function vignetteByUuid(string $codeEvent, string $photoUuid)
  {
      $this->autoRender = false;

      $photo = $this->Photos->find()
          ->innerJoinWith('Evenements', function ($q) use ($codeEvent) {
              return $q->where(['Evenements.code_logiciel' => $codeEvent, 'Evenements.deleted' => false]);
          })
          ->where([
              'Photos.uuid' => $photoUuid,
              'Photos.deleted' => false,
              'Photos.is_in_corbeille' => false,
              'Photos.is_validate' => true,
          ])
          ->order(['Photos.type_media' => 'ASC', 'Photos.id' => 'ASC']) // une image avant une vidéo
          ->first();

      if (empty($photo)) {
          return $this->response->withStatus(404);
      }
      $url = $photo->type_media == 'video' && !empty($photo->url_miniature_video)
          ? $photo->url_miniature_video
          : $photo->url_thumb_bo;
      if (empty($url)) {
          return $this->response->withStatus(404);
      }

      return $this->response
          ->withHeader('Cache-Control', 'public, max-age=300')
          ->withLocation($url)
          ->withStatus(302);
  }
  ```

  **À vérifier pendant l'écriture :**
  - les colonnes dont les champs virtuels `url_thumb_bo` et `url_miniature_video` ont besoin (`evenement_id`, `name`,
    `media_url`, `is_croppee`, `type_media_id`, `miniature_video`) ;
  - le tri par `type_media`, qui suppose un enum dans l'ordre `photo` puis `video`.

### 3.4 Liste des photos d'un code (galerie, avec secret)

`GET /api/regie/photos?code=LIBM&bornes=C95,C96&du=2026-12-05%2000:00:00&au=2026-12-07%2006:00:00&page=1&par_page=60`

**Contrôleur :** un contrôleur à part, `src/Controller/Api/RegiePhotosController.php`.
- Il est hors JWT : son action est dans `$this->Auth->allow([...])`.
- Il contrôle un secret partagé, reçu dans l'en-tête `X-Regie-Token` et comparé avec `hash_equals` à
  `env('REGIE_API_TOKEN')`. Secret absent ou faux : 401. Jamais de secret dans l'URL.

**Route :** à ajouter dans `Router::prefix('api', …)`, avant `$routes->fallbacks()` :

```php
$routes->connect('/regie/photos', ['controller' => 'RegiePhotos', 'action' => 'liste'], ['_method' => 'GET']);
```

**Paramètres :**
- **`code`** : obligatoire.
- **`bornes`** : numéros séparés par des virgules (`borne_infos.numero_borne`). La Régie l'envoie toujours, car un
  même code peut tourner sur des bornes hors Régie.
- **`du` / `au`** : bornes de `date_photo` en heure locale, facultatives.
- **`page`** commence à 1 ; **`par_page`** vaut 60 par défaut, 100 au plus.

**Photos renvoyées :** seulement les photos visibles (`deleted = 0`, `is_in_corbeille = 0`, `is_validate = 1`,
`deleted_via_rgpd = 0`), triées par `date_photo` décroissant.

**Réponse 200 :** `{ "total": 245, "page": 1, "par_page": 60, "photos": [ … ] }`. Un code inconnu donne `total: 0`.

**Une photo :**

```json
{
  "uuid": "3f2c…",
  "borne": "C95",
  "date_photo": "2026-12-06 02:15:12",
  "type_media": "photo",
  "url_photo": "https://…",
  "url_vignette": "https://…",
  "count_print": 1,
  "test": false
}
```

| Champ | Source chez Booth |
| --- | --- |
| `uuid` | `photos.uuid`, `null` s'il est vide |
| `borne` | `borne_infos.numero_borne` (par `photos.borne_info_id`), `null` si la borne est inconnue |
| `date_photo` | `photos.date_photo`, en heure locale de la borne (Paris), format `AAAA-MM-JJ HH:MM:SS` |
| `type_media` | `photo` ou `video` |
| `url_photo` | champ virtuel `url_photo` |
| `url_vignette` | `url_thumb_bo` ; pour une vidéo, `url_miniature_video` |
| `count_print` | `photos.count_print` |
| `test` | `photos.test_mode` |

### 3.5 Configuration

- **Booth :** variable d'environnement `REGIE_API_TOKEN`, en dev et en prod (pour 3.4 seulement).
- **Régie :**
  - `BOOTH_URL` : racine publique de Booth, pour `/p-vignette/…` et `/p/…` ;
  - `BOOTH_API_TOKEN` : même valeur que `REGIE_API_TOKEN`.

### 3.6 Essais côté Booth

```bash
# Vignette : 302 vers l'image, 404 pour un uuid inconnu
curl -i "$BOOTH/p-vignette/LIBM/<photo_uuid d une séance>"

# Galerie : 200 avec le secret, 401 sans
curl "$BOOTH/api/regie/photos?code=LIBM&bornes=C95&du=2026-12-05%2000:00:00" -H "X-Regie-Token: $TOKEN"
curl -i "$BOOTH/api/regie/photos?code=LIBM"
```

### 3.7 Ce que Booth a livré (écarts avec 3.3 à 3.5)

- **Vignette :** écarte aussi les photos supprimées via le RGPD et celles refusées par la modération. Une vidéo sans
  miniature renvoie une image par défaut. Un 404 est servi avec `no-store`.
- **Liste :**
  - écarte aussi les fichiers masqués par Booth (originales non synchronisées…) ;
  - `bornes` vide donne zéro photo ; `bornes` absent donne toutes les bornes, à éviter ;
  - `du` / `au` acceptent aussi un `T`, l'heure sans les secondes ou une date seule (`au` vaut alors 23:59:59) ;
  - deux réponses en plus : **405** (autre méthode que GET) et **503** (secret pas configuré chez Booth) ;
  - `uuid`, `borne` et `date_photo` peuvent valoir `null`. Les photos sans date viennent en dernier, et un filtre
    `du` / `au` les exclut.
- **Pas de CORS :** la liste ne s'appelle que de serveur à serveur.
- **Instance :** la Régie de dev et la Régie de prod lisent toutes les deux **Booth prod**
  (`BOOTH_URL=https://booth.selfizee.fr`). `BOOTH_API_TOKEN` a la même valeur partout et est transmis à part.

## 4. Modifications côté Régie

### API (`regie-selfizee-api`)

**Ventes :** la liste, le détail et les dernières ventes du tableau de bord cherchent la photo d'une vente dans cet
ordre :
1. un média de la Régie par `photo_uuid` (existant) ;
2. **une photo Booth** (nouveau). Si le code de la séance (`parcours.evenement`) n'est pas un événement de la Régie,
   `photoUrl` vaut `BOOTH_URL/p-vignette/{code}/{photo_uuid}`. Une fois le `photo_uuid` connu, il n'y a aucun appel à
   Booth : c'est juste une adresse ;
3. un média de la Régie par borne et heure (approximatif, existant), **jamais pour une séance booth** : ce serait la
   photo d'une autre séance.

Une séance booth est marquée `photoBooth: true`. Le détail d'un paiement ajoute `lienBooth`, qui vaut
`BOOTH_URL/p/{code}/{photo_uuid}` (la page de la photo chez Booth).

**Raison « sans photo » :** pour une séance booth, « Photo pas trouvée chez Booth (événement booth {code}) » (sans
`BOOTH_URL` : « Photo chez Booth (événement booth {code}), pas affichable ici ») au lieu de « événement non relié à
la Régie ».

**photo_uuid retrouvé chez Booth (07/12) :** la borne n'envoyant pas le `photo_uuid` (voir 1), la Régie le cherche dans
la liste de Booth (route 3.4, secret) :
- seulement pour un code programmé comme booth sur un lieu (`evenements_booth`) : la séance sans `photo_uuid` d'un
  événement de la Régie supprimé depuis garde son rapprochement par l'heure ;
- même code, même borne, photo prise entre le début et la fin du parcours, bornes comprises. Les deux heures viennent
  de l'horloge de la borne, qui ne fait qu'une séance à la fois. Plusieurs photos dans la séance : la photo plutôt que
  la vidéo, puis la première ;
- un appel par code et par borne pour toutes les séances à chercher d'une page (100 photos par page, 5 pages au plus) ;
- l'identifiant trouvé est **écrit dans `parcours.photo_uuid`** : seul l'identifiant est gardé, la photo reste chez
  Booth. La séance n'est plus cherchée ensuite ;
- une séance sans photo chez Booth n'est redemandée qu'après 10 minutes (1 minute si Booth ne répond pas) ; la vente
  s'affiche toujours, sans photo ;
- la galerie d'un créneau fait le chemin inverse : chaque photo d'une page relie la séance sans `photo_uuid` dont elle
  tombe dans le parcours, ce qui marque aussitôt les photos vendues.

**Format du photo_uuid (07/12) :** le logiciel 2.0 génère une empreinte de 64 hexadécimaux. Les schémas des ventes
(`pikcloud_uuid`) et des parcours (`photo_uuid`) l'acceptent désormais, en plus de l'UUID avec ou sans tirets ;
`transactions.pikcloud_uuid` passe en texte (64 caractères au plus), comme `medias.photo_uuid` le 16/11. À la
réception, l'identifiant est gardé en minuscules, sans tirets (voir « Tirets » ci-dessous) : même clé partout. Avant,
une vente ou un parcours avec une empreinte aurait été refusé en entier. Quand la borne enverra le `photo_uuid`, la
recherche chez Booth ne servira plus.

**Tirets (08/12) :** la C260 (événement 9KDM) envoie un UUID de 32 hexadécimaux sans tirets ; Booth le garde ainsi,
la Régie le gardait avec tirets (forme canonique). L'adresse avec tirets répondait 404 : « Photo pas trouvée chez
Booth » alors que la photo y était. Booth n'a aucun identifiant avec tiret (vérifié sur 680 photos : 32 ou 64
hexadécimaux).

Décision du 08/12 : **la Régie garde le `photo_uuid` sans tirets, partout**, comme la borne (journal, QR imprimé),
PikCloud et Booth. La valeur en base est celle qu'on lit dans le journal de la borne ou chez Booth.
- **Réception** (`identifiantSeance`, `src/synchro-pikcloud/json-seance.ts`) : 32 ou 64 hexadécimaux en minuscules.
  Un UUID reçu avec tirets perd ses tirets ; une empreinte de 64 passe en minuscules.
- **Page souvenir** (`src/souvenir/jeton.ts`) : le jeton est lu avec ou sans tirets. Les liens déjà envoyés (mails,
  QR) restent valables ; rien à changer côté page-souvenir, qui ne fait que transmettre le jeton.
- **Booth** (`lib/photosBooth.ts`) : adresses (vignette, page) et comparaisons (photos vendues, recherche par
  l'heure) prennent la même forme.
- **Base** : migration `20261208150000_photo_uuid_sans_tirets`, qui convertit les cinq colonnes :
  - `transactions.pikcloud_uuid` ;
  - `parcours.photo_uuid` ;
  - `medias.photo_uuid` ;
  - `souvenir_inscriptions.photo_uuid` ;
  - `souvenir_journal.photo_uuid`.

  Toute autre valeur est laissée telle quelle. Une inscription qui ferait doublon avec une autre de la même adresse
  est laissée telle quelle, pour ne pas heurter la contrainte d'unicité. Elle passe après
  `20261208100000_parcours_photo_uuid_forme`, qui avait d'abord ramené les anciens parcours à la forme avec tirets. La
  valeur d'origine des parcours reste dans `parcours.brut`.

**Séance à cheval sur minuit (08/12) :** la borne date l'identifiant du parcours au début de la séance et celui de la
vente au paiement. Exemple réel sur la C260 :
- parcours `C260-20261204-VEVNQF`, du 04/12 à 13:16 au 05/12 à 00:46, avec son `photo_uuid` ;
- ventes `C260-20261205-VEVNQF-1` à `-7`, payées entre 00:43 et 00:46.

Comme la Régie reliait la vente au parcours par l'identifiant exact, ces ventes restaient sans parcours : pas de code
d'événement, donc ni aperçu Booth ni lien. La Régie cherche maintenant, pour la même borne et le même code de séance,
le parcours du même jour d'abord, puis celui des deux jours d'avant (`seancesPossibles`, `src/codes/codes.ts`). C'est
appliqué aux aperçus, au récap de la commande (parcours et paiements de la séance) et aux photos vendues de la galerie.

**Galerie :** nouvelle route `GET /api/lieux/:id/medias/booth/:bid?du=&au=&page=` (`src/routes/medias.ts`, logique dans
`src/lib/photosBooth.ts`). Le résumé de la galerie (`/api/lieux/:id/medias/resume`) liste aussi les créneaux booth du
lieu (`booth`), pour le sélecteur.
- Droit `medias.view`, avec vérification de l'accès au lieu.
- Elle appelle la route 3.4 avec :
  - le code du créneau ;
  - les bornes affectées au lieu sur la période ;
  - la période du créneau (pour un booth par défaut, la période choisie dans la galerie).
- Délai de 5 s. Toute réponse autre qu'un 200 lisible donne **502 `BOOTH_INDISPONIBLE`** ; sans `BOOTH_URL` ou
  `BOOTH_API_TOKEN`, **503 `BOOTH_NON_CONFIGURE`**. La galerie affiche le message.
- Sans borne affectée au lieu sur la période, ou si la période choisie est hors du créneau, Booth n'est pas appelé.
- Chaque photo est marquée « vendue » si son uuid correspond à une vente.
- `ventes` (24/12/2026) : `{ seancesPayees, montantTtcCents }` de l'événement sur la période, comme pour la galerie des
  événements de la Régie. Ce sont les vraies ventes du lieu (acceptées, hors cartes de test) dont la séance porte le
  code de l'événement et touche la période ; une séance compte une fois, quel que soit son nombre de paiements. Le
  calcul se fait dans la Régie seule : une séance payée compte même si sa photo n'est pas (ou plus) chez Booth.

**Environnement :** `BOOTH_URL` et `BOOTH_API_TOKEN` (Coolify, dev et prod).

**Droits :** aucune nouvelle clé.

### Back-office (`regie-selfizee-web`)

- **Liste des ventes et détail d'un paiement :**
  - une vignette Booth s'affiche comme les autres ;
  - si l'image ne se charge pas (404 chez Booth), on revient à la case « ? » avec le message « Photo pas trouvée chez
    Booth » ;
  - dans le détail, un bouton « Voir chez Booth » ouvre `lienBooth` ;
  - dans le détail (24/12/2026), un bouton « Télécharger » sous la photo : `GET /api/ventes/:id/photo-booth` relaie le
    fichier d'origine depuis Booth, en pièce jointe (`selfizee-<code>-<date>.jpg`). Rien n'est copié dans la Régie.
    L'adresse du fichier (`url_photo`) est relue dans la liste de Booth (secret) par le code, la borne et la période du
    parcours à 10 minutes près, et reconnue par son `photo_uuid`. Droit de voir les photos (`medias.view`) et vente dans
    le périmètre ; le récap l'annonce par `photoBoothTelechargeable`. Contrairement à « Voir chez Booth », ce
    téléchargement ne compte pas de scan dans les statistiques de Booth.
- **Page « Photos » du menu** (tous lieux, 24/12/2026) : elle ne lit que les photos des événements de la Régie, et le
  dit sous son titre. `GET /api/medias` annonce en plus les événements booth des lieux affichés sur la période (`booth`,
  30 au plus, et `boothTotal`) : créneaux qui touchent la période, et booth par défaut. La page les propose dans un
  bandeau, à côté de « Événements Régie » : le bouton enfoncé dit ce qui est lu, et les photos de l'événement booth
  choisi s'affichent sur place (`GalerieBooth`, un seul appel à Booth, au moment du choix), avec un lien vers la même
  galerie dans la fiche du lieu. La ligne de résumé de l'événement booth donne ses photos, ses séances payées et le
  montant encaissé (`ventes`). Le bandeau donne aussi le **total de la période**, événements Régie et booth réunis, avec
  le détail des deux : `GET /api/medias` renvoie `ventesBooth` (séances payées et montant de tous les événements booth
  annoncés, pas seulement les 30 listés), que la page ajoute à `ventes`. Une séance compte une fois, même si deux
  événements du lieu portent le même code sur la même période ; une vente que la galerie a déjà attribuée à une photo de
  la Régie par la borne et l'heure n'est pas recomptée côté booth. Pour un lieu sans aucune photo de la Régie sur la
  période, son événement booth s'affiche de lui-même (le créneau programmé plutôt que le booth par défaut). Les photos
  booth de plusieurs lieux ne sont pas fondues dans une seule liste : il faudrait interroger Booth pour chaque lieu à
  chaque affichage. Avant, un lieu en booth donnait une page vide et « 0 séance payée », sans rien qui dise pourquoi.
- **Galerie du lieu** (`GalerieMedias`) :
  - les créneaux booth apparaissent dans le sélecteur d'événement (« LIBM · Church défaut (booth) ») ;
  - les vignettes viennent de Booth ;
  - la fenêtre d'une photo affiche la photo Booth avec la mention « Photo chez Booth ».
- **Ligne du créneau booth** (`EvenementsLieu`) : un lien « Galerie ». **Pas encore fait** : des modifications locales
  (zip verrouillé, revue du 03/12) touchent ces lignes. En attendant, la galerie s'ouvre par l'onglet Photos du lieu,
  ou par `?onglet=photos&evenement=booth:<id>`.

## 5. Ordre de livraison

1. **Booth, en dev :** 3.2 et 3.3. Cela suffit pour les aperçus des ventes.
2. **Régie :** les aperçus des ventes, testables dès que `/p-vignette/…` répond.
3. **Booth puis Régie :** 3.4 et la galerie.
4. **Essai :** la vente C95 de LIBM du 06/12 à 02:16 (séance 6H2UNW) doit montrer son aperçu. Premier essai du 07/12 :
   pas d'aperçu, la borne n'envoie pas le `photo_uuid` ; d'où la recherche chez Booth par l'heure (4). Sa photo chez
   Booth : `b8f649fa…`, prise à 02:15:40, dans la séance (02:15:13 → 02:16:41).
5. **Prod :** Booth d'abord, la Régie ensuite.

## 6. Limites acceptées

- **La Régie ne garde rien.** Une photo supprimée chez Booth (corbeille, RGPD, purge) n'a plus d'aperçu : la case
  « ? » revient.
- **Ni page souvenir ni mails Régie** pour ces séances : Booth s'en charge.
- **La vignette est publique**, comme la page `/p/{code}/{uuid}` qui montre déjà la photo.
- **Une séance sans parcours** n'a pas de code d'événement dans la Régie, donc pas d'aperçu Booth. C'est le cas d'une
  borne trop ancienne pour envoyer ses parcours.

## 7. Questions ouvertes

- ~~Quelle instance de Booth la Régie de dev doit-elle lire ?~~ Booth prod, en dev comme en prod (réponse de Booth du
  07/12).
- **Équipe borne :** envoyer le `photo_uuid` dans le parcours (et `pikcloud_uuid` avec la vente), y compris pour un
  événement booth. La Régie accepte l'empreinte de 64 caractères depuis le 07/12.
