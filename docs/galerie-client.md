# Galerie client d'un événement (galerie.selfizee.fr)

> **Adresse pour le moment : `galerie-dev.selfizee.fr`** (décision du 22/12/2026), par défaut de `GALERIE_URL`.
> `galerie.selfizee.fr` ensuite : DNS, certificat, puis `GALERIE_URL=https://galerie.selfizee.fr` sur l'API. La page
> n'a rien à changer : elle reconnaît les adresses `galerie.…` et `galerie-<nom>.…` (proxy.ts).

Demande du 22/12/2026. Maquette validée : `maquettes/galerie-client-v1.html` (dossier de travail, hors dépôt).

Une galerie publique par événement : toutes les photos et vidéos de l'événement, payées ou non, pour l'organisateur et
ses invités. Elle couvre les événements de la Régie (habituel compris) et les événements booth (photos lues chez Booth).
L'admin ou le commercial la crée depuis la Régie, puis la partage par e-mail (lien + code d'accès).

## Accès

- **Lien** : `https://galerie-dev.selfizee.fr/g/<clé>` (adresse donnée par `GALERIE_URL`). La clé fait 22 caractères base64url (128 bits) : impossible à deviner.
  C'est le lien envoyé par e-mail ; il ouvre la galerie directement.
- **Code d'accès** : 8 caractères, affiché `K7PX-2M9Q`, sans 0, O, 1, I ni L. Pour qui tape l'adresse
  de la galerie sans le lien. Saisie tolérante : minuscules, espaces et tiret acceptés.
- **Pas le code de l'événement** : R + 3 caractères, il est imprimé dans le QR de chaque tirage ; il ouvrirait la
  galerie entière à n'importe quel invité, et se devine en quelques milliers d'essais.
- Depuis la Régie : nouveau lien et nouveau code (les anciens ne marchent plus), date de fin facultative, désactivation.

Une galerie est **ouverte** si elle est active et que son dernier jour (heure de Paris, inclus) n'est pas passé. Sans
date de fin, elle reste ouverte ; chaque photo de la Régie disparaît quand même au bout de 90 jours (conservation).
La date de fin n'est montrée au visiteur qu'à partir de 7 jours avant.

## Côté Régie : `/api/galeries/:sorte/:id`

`sorte` : `evenement` (id de `config_evenements`) ou `booth` (id de `evenements_booth`). Droit
`medias.galerie_partager` (admin et commercial pour l'instant ; pas les comptes clients), sur les lieux du périmètre de
l'utilisateur (404 sinon).

| Méthode | Chemin | Effet |
|---|---|---|
| GET | `/api/galeries/:sorte/:id` | `{ galerie }` ; `null` tant qu'elle n'est pas créée |
| POST | `/api/galeries/:sorte/:id` | crée la galerie (201) ; déjà créée : la rend (200) |
| PATCH | `/api/galeries/:sorte/:id` | `{ finLe?: "AAAA-MM-JJ" \| null, active?: boolean }` ; date passée refusée (400) |
| POST | `/api/galeries/:sorte/:id/renouveler` | nouveau lien et nouveau code |
| POST | `/api/galeries/:sorte/:id/envois` | `{ destinataires: email[1..20], message ≤ 2000, copie?: boolean }` |

Vue `galerie` : `lien`, `code` (affiché), `active`, `ouverte`, `finLe`, `visites`, `telechargements`,
`derniereVisite`, `creeLe`, `sujet` et `messageParDefaut` (pour la fenêtre de partage et son aperçu), `envois` (les 20
derniers : `destinataires`, `envoyeLe`, `par`, `erreur`).

Envoi : un mail par adresse (aucun destinataire ne voit les autres), expéditeur `SENDER_SELFIZEE` comme les mails
souvenir, copie à l'utilisateur s'il la demande. 409 si la galerie est fermée, 502 si aucun mail n'est parti. Le
message n'est pas gardé ; l'envoi (à qui, par qui, quand, échec) l'est, dans `galeries_envois`.

## Côté page : `/souvenir/v1/galeries` (serveur de galerie.selfizee.fr)

Le projet de la page souvenir sert aussi `galerie.selfizee.fr`. Son **serveur** appelle l'API avec le même secret que la
page souvenir (`X-Souvenir-Token` = `SOUVENIR_API_SECRET`), jamais le navigateur. Le navigateur lit seulement les
fichiers, sur URL signée.

### `POST /souvenir/v1/galeries/acces` `{ code }`

→ `200 { cle }`, puis la page redirige vers `/g/<cle>`. `404 CODE_INCONNU`, `410 GALERIE_INDISPONIBLE` (désactivée ou
date passée). **La limite d'essais par IP est à tenir par la page** (elle connaît l'IP du visiteur), comme pour les
codes de séance : par exemple 10 essais par quart d'heure. L'API ajoute un garde-fou global (2 000 essais toutes les
10 minutes, puis 429).

### `GET /souvenir/v1/galeries/:cle?page=1&type=photo|video|gif&ordre=recent|ancien&achetees=1`

`404` clé inconnue, `410 GALERIE_INDISPONIBLE` galerie fermée, `502 BOOTH_INDISPONIBLE` si Booth ne répond pas.

```json
{
  "galerie": { "titre": "Soirée de Noël 2026", "lieu": "Le Grand Salon", "ville": "Bordeaux", "code": "RAAB", "booth": false, "finLe": null },
  "total": 64, "page": 1, "parPage": 48,
  "compteurs": { "photo": 51, "video": 9, "gif": 4 },
  "achetees": 12,
  "du": "2026-12-19", "au": "2026-12-20",
  "medias": [
    { "id": "…", "type": "photo", "prisLe": "2026-12-20T00:47:00.000Z",
      "vignette": "https://…?exp=…&sig=…", "ecran": "https://…", "telechargement": "https://…",
      "partage": "1a.3f2c…e9.Xk2…", "achetee": true }
  ]
}
```

- `titre` : nom de l'événement ; l'habituel d'un lieu, sans nom, prend le nom du lieu.
- `code` : code de l'événement (Régie : R + 3 caractères ; booth : code Booth), affiché dans l'en-tête de la galerie.
  Jamais renvoyé avec une photo partagée seule : le code booth ouvre la galerie Booth (myevent.selfizee.fr).
- `finLe` : dernier jour, seulement s'il tombe dans les 7 jours ; sinon `null` (rien à afficher).
- `compteurs` : pour n'afficher que les filtres utiles (événement booth : jamais de GIF).
- `achetee` / `achetees` / `achetees=1` (demande du 23/12 : voir les photos achetées, pas le prix) : média dont la
  séance est payée, par la même règle que la galerie de la Régie (vraie vente du lieu reliée par le photo_uuid ou le
  parcours, sinon rapprochée par la borne et l'heure ; booth : ventes du lieu reliées à la séance Booth). Jamais de
  montant. `achetees` : nombre de médias achetés de l'événement, tous types ; `achetees=1` ne garde qu'eux (avec
  `type`). Absent avec une photo partagée seule.
- Ordre par défaut : les plus récentes d'abord. 48 médias par page : la page charge la suite en défilant.
- `vignette` : JPEG d'environ 480 px de large ; `null` pour une vidéo de la Régie (montrer la vidéo elle-même,
  `preload="metadata"`). `ecran` : photo réduite à 1600 px, GIF et vidéo tels quels ; les vidéos acceptent les
  requêtes `Range` (lecture sur iPhone). `telechargement` : le fichier d'origine, en pièce jointe.
- URLs valables 6 heures : recharger la page de médias au-delà.
- Médias montrés : ceux reçus de la borne, hors séances de test, pas encore effacés (90 jours ou demande RGPD).
- `partage` : jeton du lien d'**une** photo (« Copier le lien », WhatsApp, e-mail) : la page l'ouvre sous `/photo/<jeton>`.
  Numéro de la galerie, identifiant du média et signature (secret `SOUVENIR_API_SECRET`, clé de la galerie comprise) :
  le jeton ne contient pas la clé de la galerie et ne mène qu'à cette photo. Il ne vaut plus rien quand la galerie est
  fermée, quand son lien est renouvelé ou quand la photo est retirée. `null` si le média n'a pas d'identifiant stable.
- Aucune URL de fichier ne contient la clé de la galerie (numéro de galerie à la place) : la personne qui reçoit une
  photo ne peut pas remonter à la galerie entière.

### `POST /souvenir/v1/galeries/:cle/visite`

Compte une visite (`204`). À envoyer une fois par visiteur et par jour (cookie de la page), pas à chaque page de médias.

### `GET /souvenir/v1/galeries/photo/:jeton`

La photo partagée seule (page `/photo/<jeton>`) : `{ galerie: { titre, lieu, ville }, media }` (même forme qu'un média
de la liste, URLs signées 6 heures), sans clé ni compteurs. `404` jeton faux ou photo plus là (autre événement, lien
renouvelé, média effacé), `410 GALERIE_INDISPONIBLE` galerie fermée, `502 BOOTH_INDISPONIBLE`. `Cache-Control: no-store`.

### Fichiers : `GET /souvenir/v1/galeries/f/:galerie/:uuid/:format?exp=&sig=`

Lus par le navigateur. `v` vignette, `e` grand format, `t` téléchargement (compte un téléchargement ; les morceaux
suivants d'une même lecture, en `Range`, ne comptent pas). `404` si l'URL est mal signée ou expirée, la galerie
fermée, ou le média d'un autre événement. Cache privé jusqu'à l'expiration de l'URL, `noindex`, `no-referrer`.
Lisibles par le script de la page (`Access-Control-Allow-Origin: *`). Depuis le 22/12, Partager envoie toujours le lien
de la photo seule, jamais le fichier (la photo partagée en fichier n'arrivait pas par Gmail sur téléphone) ; l'aperçu
du lien (og:image de `/photo/<jeton>`) montre la photo.

### Événements booth (lot 4, 22/12/2026)

- **Liste** : lue chez Booth (`/api/regie/photos`, secret `BOOTH_API_TOKEN`, côté API seulement) sur la période et les
  bornes du créneau, **en entier** (pages de 100, 4 appels à la fois, 10 000 photos au plus), puis gardée 2 minutes :
  le visiteur qui défile, filtre ou trie ne relance pas la lecture. Séances de test retirées ; filtres, tri par date
  de prise de vue (sans date en dernier), `total` et `compteurs` faits par l'API. Pas de GIF chez Booth.
- **Fichiers** : vignettes et lecture des vidéos à l'écran : adresses publiques de Booth. Photo à l'écran (réduite à
  1600 px) et téléchargements (photo et vidéo) : relayés par l'API, ci-dessous.

#### `GET /souvenir/v1/galeries/b/:galerie/:source/:format?exp=&sig=`

`source` : l'adresse du fichier chez Booth, la date de prise de vue et vidéo ou non, en JSON base64url, **dans le
chemin signé** : la route ne relaie que ce que la galerie a listé, jamais une adresse choisie par le visiteur. Rien
n'est envoyé à Booth que l'adresse publique du fichier (pas de secret). `e` : photo réduite à 1600 px (pas de vidéo) ;
`t` : fichier d'origine en pièce jointe, `selfizee-<code>-<AAAA_MM_JJ_HH_MM_SS>.<ext>`, compté comme téléchargement
(`Range` transmis à Booth ; la suite d'une même lecture ne compte pas). `404` : URL mal signée ou expirée, galerie
fermée, fichier plus chez Booth ; `502 BOOTH_INDISPONIBLE` : Booth ne répond pas. Même CORS et même cache que les
fichiers de la Régie.

## Côté page (lot 3, dépôt page-souvenir, fait le 22/12/2026)

- Routage par hôte : `galerie.*` ou `galerie-<nom>.*` (galerie-dev.selfizee.fr pour le moment) → accueil avec saisie du code, `/g/<clé>` → galerie,
  `/photo/<jeton>` → photo partagée seule (sans lien vers la galerie). Sur cette adresse, les autres pages (« Mes
  photos », séances…) renvoient à souvenir.selfizee.fr (adresse des QR des tirages), lien « Mes photos » compris.
- Thème sombre par défaut, thème clair au choix du visiteur.
- Bandeau « Disponible jusqu'au … » quand `finLe` n'est pas nul.
- Grande photo : glisser, flèches, Télécharger, Partager (lien `/photo/<jeton>`), Diaporama. Pas de lien « Retirer
  cette photo » pour le moment (retiré le 22/12 : rien dans la Régie pour traiter la demande) ; contact sur « Vie privée ».
- Sur téléphone, un seul bouton de langue (drapeau en cours) qui ouvre la liste des trois.
- Pas de nom de domaine sans enregistrement DNS et certificat pour `galerie-dev.selfizee.fr` (puis `galerie.selfizee.fr`).
