# MQTT des bornes : état en direct et événements

Régie Selfizee · v1.0 du 01/12/2026 · d'après « Broker MQTT Selfizee — mise en place » (Sébastien, 30/11/2026)

Ce document s'adresse à Sébastien (logiciel des bornes). Il décrit ce que la borne (l'application Selfizee) et son **agent** (le
service Windows) publient sur notre broker MQTT, et ce que la Régie en fait.

**Cette version ne contient pas encore les commandes** (relancer l'appli, redémarrer Windows, mode atelier…). Elles
viendront dans une prochaine version : les sujets `commande` et `reponse` sont déjà réservés et les droits des comptes
déjà posés, mais la Régie n'envoie rien pour l'instant.

## Connexion

| | |
|---|---|
| Adresse | `mqtts://mqtt.selfizee.fr:8883` (TLS 1.2 minimum, certificat Let's Encrypt) |
| Protocole | MQTT 3.1.1 ou 5 |
| Comptes | un par client MQTT : `borne-<id>` pour l'application, `agent-<id>` pour l'agent (ex. `borne-S476`, `agent-S476`) |
| Mot de passe | 32 caractères, créé dans la Régie (fiche de la borne, bloc « Connexion MQTT ») et **affiché une seule fois** : à poser sur la borne à sa préparation (registre, chiffré par DPAPI pour l'agent) |
| `client_id` | égal au nom du compte (`agent-S476`) |
| Keepalive | 30 à 60 s conseillé |
| Reconnexion | automatique : 5 s, puis jusqu'à 60 s entre deux essais |

`<id>` est l'identifiant de la borne dans la Régie (le même que `borne_id` des ventes et du heartbeat).

## Sujets

Un seul arbre : `selfizee/<type>/<id>/<canal>`, en minuscules pour le type et le canal. Un compte ne peut publier et
lire que sous **son** préfixe (`selfizee/agent/S476/…`) ; tout le reste est refusé par le broker.

| Sujet | Qui publie | QoS | Retenu | Contenu |
|---|---|---|---|---|
| `selfizee/<type>/<id>/etat` | l'appareil | 1 | **oui** | son état complet (ci-dessous) ; `{"en_ligne":false}` publié par le broker à la coupure (testament) |
| `selfizee/<type>/<id>/telemetrie` | l'appareil | 0 | non | mesures périodiques (libre, objet JSON) ; la Régie garde la dernière |
| `selfizee/<type>/<id>/evenement` | l'appareil | 1 | non | un fait daté (ci-dessous) ; la Régie les garde 90 jours |
| `selfizee/<type>/<id>/commande` | la tour de contrôle | 1 | non | *prochaine version* |
| `selfizee/<type>/<id>/reponse` | l'appareil | 1 | non | *prochaine version* |

`<type>` : `borne` pour l'application, `agent` pour le service Windows.

Chaque message est un **objet JSON** en UTF-8, de **64 Ko au plus** : un message vide, illisible, qui n'est pas un
objet ou plus gros est ignoré.

### Testament (last will)

À la connexion, chaque client déclare son testament : sujet `selfizee/<type>/<id>/etat`, message
`{"en_ligne":false}`, QoS 1, **retenu**. Le broker le publie seul si le client disparaît (PC éteint, réseau coupé,
appli gelée). Juste après la connexion, le client publie son état complet, retenu, avec `"en_ligne": true`.

## État de l'agent (`selfizee/agent/<id>/etat`)

```json
{
  "en_ligne": true,
  "demarre_le": "2026-12-01T07:58:12Z",
  "mode": "animation",
  "appli": "lancee",
  "appli_depuis": "2026-12-01T08:00:40Z",
  "redemarrages_derniere_heure": 0,
  "disque_libre_go": 41.5,
  "cpu_pct": 23,
  "secteur": true,
  "version": "1.0.0"
}
```

| Champ | Valeurs |
|---|---|
| `en_ligne` | `true` (le testament dit `false`) |
| `demarre_le` | dernier démarrage de Windows, ISO 8601 UTC |
| `mode` | `animation` ou `atelier` |
| `appli` | `lancee` ou `arretee` |
| `appli_depuis` | depuis quand l'appli est dans cet état, ISO 8601 UTC |
| `redemarrages_derniere_heure` | nombre de redémarrages de l'appli sur la dernière heure |
| `disque_libre_go`, `cpu_pct` | nombres |
| `secteur` | `true` sur secteur, `false` sur batterie |
| `version` | version de l'agent |

À republier (retenu) à chaque changement, et au moins toutes les 5 minutes.

## État de la borne (`selfizee/borne/<id>/etat`)

```json
{
  "en_ligne": true,
  "statut": "accueil",
  "evenement": { "code": "R12345", "version": 4 },
  "logiciel_version": "2026.11.3",
  "imprimante": { "etat": "prete", "papier_restant": 310, "tirages_en_attente": 0 },
  "terminal": { "etat": "pret" },
  "camera": { "etat": "prete" },
  "reseau": { "source": "wifi", "signal": -61 },
  "disque_libre_go": 41.5,
  "secteur": true,
  "cpu_pct": 18
}
```

| Champ | Valeurs |
|---|---|
| `statut` | `accueil`, `seance`, `admin`, `panne`, `eteinte` |
| `evenement` | code et version de l'événement en cours |
| `imprimante.etat` | `prete`, `panne`, `papier` (plus de papier) ; `papier_restant`, `tirages_en_attente` |
| `reseau.source` | `wifi` ou `4g` ; `signal` en dBm |

Les champs inconnus sont gardés tels quels : on peut en ajouter sans attendre la Régie.

## Événements (`selfizee/<type>/<id>/evenement`)

```json
{ "type": "appli_plante_en_boucle", "le": "2026-12-01T21:04:00Z", "message": "3 redémarrages en 10 minutes", "details": { "redemarrages": 3 } }
```

| Champ | |
|---|---|
| `type` | obligatoire, voir la liste |
| `le` | obligatoire, ISO 8601 UTC |
| `message` | facultatif, texte court lisible |
| `details` | facultatif, objet libre |

Types publiés par l'agent :

| `type` | Quand |
|---|---|
| `appli_tombee` | l'appli s'est arrêtée sans qu'on le demande |
| `appli_relancee` | l'agent (ou le gardien) l'a relancée |
| `appli_plante_en_boucle` | par exemple 3 redémarrages en 10 minutes |
| `appli_stable` | l'appli tourne de nouveau normalement après une boucle (par exemple 30 minutes sans redémarrage) |
| `windows_redemarre` | Windows vient de démarrer |
| `mode_atelier`, `mode_animation` | passage dans ce mode |

L'application peut publier ses propres types (vente, refus en série, panne d'imprimante, coupure secteur…) : la
Régie les garde et les affiche, sans alerte pour l'instant.

## Ce que fait la Régie

- **État en direct** : fiche de la borne (bloc « Connexion MQTT ») et Live monitoring (en ligne / hors ligne).
- **Alerte « Borne hors ligne »** (avertissement) : l'état de l'agent ou de la borne passe à `en_ligne: false` et le
  reste 3 minutes, pour une borne installée dans un lieu actif. Résolue seule au retour en ligne.
- **Alerte « Appli qui plante en boucle »** (critique, mail et SMS) : événement `appli_plante_en_boucle` de l'agent.
  Résolue par l'événement `appli_stable`, ou par un état de l'agent avec `appli: "lancee"` et
  `redemarrages_derniere_heure: 0`.
- Le serveur HTTP de monitoring (heartbeat, ventes) reste en place : MQTT ajoute l'immédiat.
