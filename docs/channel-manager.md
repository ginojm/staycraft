# Channel Manager iCal — StayCraft

## Portée et limites

Le module échange des indisponibilités au format iCalendar (RFC 5545) avec Airbnb, Booking.com, Abritel/Vrbo et les calendriers iCal génériques. Il ne fait ni scraping, ni synchronisation API officielle, ni mouvement financier. L'import et l'export sont deux flux indépendants : ajouter le lien d'export StayCraft dans chaque plateforme et importer le lien de chaque plateforme dans StayCraft. Les événements importés ne sont **jamais** réexportés, pour éviter les boucles. Si Airbnb et Booking.com doivent échanger leurs indisponibilités mutuellement, connecter aussi leurs flux directement entre eux.

iCal est asynchrone et ne garantit jamais l'absence de double réservation. Une plateforme peut publier tardivement ou omettre certaines périodes. Les récurrences (`RRULE`/`RECURRENCE-ID`) sont refusées sans modifier les dernières indisponibilités connues : elles ne sont pas interprétées partiellement. Les règles propres aux plateformes (délais de préparation, restrictions, tarification, frais) ne sont pas importées. Les événements temporaires ne sont exportés que si une réservation `pending` encore valide existe ; les simples brouillons Checkout ne le sont pas.

La bibliothèque `ical.js` est utilisée pour parser RFC 5545 et les fuseaux, plutôt qu'un parseur maison. `ipaddr.js` classe les adresses IPv4/IPv6 lors de la protection SSRF.

## Architecture et données

La migration `023_channel_manager.sql` ajoute `calendar_connections` (URL AES-256-GCM, ETag, état), `calendar_external_events` (UID unique par connexion, dates d'arrivée et de départ exclusif), `calendar_manual_blocks`, `calendar_export_tokens` (SHA-256 du jeton), `calendar_sync_logs`, `calendar_conflicts` et `calendar_payment_reconciliations`. Les événements externes ne créent ni voyageur, ni réservation interne, ni transaction Stripe. Le fuseau `listings.calendar_timezone` est par défaut `Europe/Paris` et initialisé à `America/Martinique` pour les logements dont le pays ou la région est exactement « Martinique » ; un propriétaire peut le modifier via l'API.

Les réservations, blocs manuels et événements externes actifs forment l'occupation. Les dates sont des nuits `[check_in, check_out)`. Les événements horodatés sont convertis en dates locales ; une fin non située à minuit inclut la nuit correspondante. Le même verrou transactionnel sur la ligne `listings` est pris avant création de brouillon, rapprochement d'un paiement, import d'un calendrier et ajout/suppression d'un bloc. La contrainte PostgreSQL d'exclusion des réservations internes reste active. La recherche avec `checkIn`/`checkOut`, la route publique de disponibilité et les contrôles de paiement tiennent compte de ces sources.

Un calendrier activé n'ayant jamais réussi ou dont la dernière réussite dépasse le seuil `CALENDAR_SYNC_STALE_AFTER_MINUTES` suspend les nouvelles réservations du logement. Une erreur réseau, un document invalide ou une récurrence non prise en charge conserve les dernières indisponibilités ; seul un calendrier vide **valide** les retire. La désactivation de `ENABLE_CALENDAR_SYNC` arrête uniquement le worker, sans effacer les événements. Désactiver ou supprimer individuellement une connexion réouvre en revanche ses dates ; confirmer cet impact avec le propriétaire.

Les chevauchements importés avec une réservation interne, un bloc manuel ou un autre calendrier créent des conflits consultables par le propriétaire et des notifications pour le propriétaire et les administrateurs actifs vérifiés. Les conflits sont classés `possible_mirror` (une indisponibilité peut avoir été recopiée entre plateformes) ou `direct_overlap` (bloc manuel superposé). La résolution est manuelle et historisée dans `calendar_conflict_actions` ; aucune réservation confirmée n'est annulée automatiquement. Deux calendriers peuvent refléter la même indisponibilité sans constituer deux réservations certaines : examiner les sources avant d'agir.

Si un paiement Stripe déjà accepté rencontre une indisponibilité lors de la confirmation, le rapprochement PostgreSQL est annulé ; un remboursement Stripe est demandé avec une clé d'idempotence stable et enregistré dans `calendar_payment_reconciliations`. Un remboursement non confirmé reste `pending` ou `error` et doit être rapproché manuellement. Un webhook renvoyé après un remboursement confirmé n'engendre pas de nouvelle réservation. La vérification de signature, du mode Stripe, des montants et des métadonnées existantes est conservée. Une transaction payée sans brouillon ni réservation est une erreur explicite, jamais un succès silencieux.

## Configuration

| Variable | Défaut | Usage |
| --- | --- | --- |
| `ENABLE_CALENDAR_SYNC` | `false` | Bloque le worker, les tests de connexion et les imports manuels ; consultation et configuration restent accessibles |
| `CALENDAR_SYNC_INTERVAL_MINUTES` | `15` | Intervalle entre deux imports réussis |
| `CALENDAR_SYNC_TIMEOUT_MS` | `15000` | Timeout HTTPS |
| `CALENDAR_SYNC_LOOKAHEAD_DAYS` | `730` | Horizon d'import à partir d'aujourd'hui |
| `CALENDAR_SYNC_MAX_RETRIES` | `3` | Niveau maximal du backoff exponentiel |
| `CALENDAR_SYNC_CONCURRENCY` | `3` | Nombre maximal de flux simultanés par worker |
| `CALENDAR_SYNC_STALE_AFTER_MINUTES` | `360` | Seuil de suspension de nouvelles réservations |
| `CALENDAR_SYNC_MAX_FILE_BYTES` | `2097152` | Taille maximale du flux non compressé |
| `CALENDAR_URL_ENCRYPTION_KEY` | vide | 32 octets aléatoires hexadécimaux, nécessaires pour créer ou importer des liens ; obligatoire au démarrage si le worker est activé |

`ENABLE_AIRBNB_SYNC` est un ancien paramètre sans moteur iCal associé. Il ne déclenche pas ce module et ne remplace pas `ENABLE_CALENDAR_SYNC`. Quand le nouveau flag est désactivé, aucune requête d'import iCal n'est lancée, y compris depuis l'interface. Les connexions déjà configurées restent visibles et les anciennes dates importées restent prises en compte. Ne jamais réutiliser les liens d'import comme liens d'export. Le secret de chiffrement doit être conservé durablement et sauvegardé de manière sécurisée ; sa perte rend les URL déjà enregistrées indéchiffrables. Ne pas le modifier au cours d'un déploiement ordinaire.

En staging, ajouter les neuf variables ci-dessus au Compose du VPS, avec `ENABLE_CALENDAR_SYNC=false` initialement et une **nouvelle** clé de chiffrement propre à staging. Conserver `APP_ENV=staging`, Stripe Sandbox, Mailpit et tous les autres flags sensibles existants. En production, garder `ENABLE_CALENDAR_SYNC=false` à la première installation, utiliser une clé distincte et ne l'activer qu'après recette et surveillance. La migration 023 doit être exécutée avant le démarrage du nouveau code. Ne pas renseigner la clé dans les fichiers versionnés. Le workflow staging sur `develop` exécute tests, compilation et construction ; le workflow production fourni est déclenché manuellement depuis `main`, pas par cette branche.

## API

Toutes les routes `channel` ci-dessous exigent un JWT, un compte actif, une adresse vérifiée et la propriété du logement, sauf administrateur actif vérifié. Le rôle `superhost` ne donne pas accès aux logements d'autrui. Les erreurs de validation retournent `400`, l'absence de droit `403`/`404`, les conflits de synchronisation `409` et les erreurs distantes `422`/`502`.

| Méthode et route | Corps / résultat |
| --- | --- |
| `GET /api/channel` | Connexions, événements actifs, blocs et conflits autorisés ; jamais d'URL d'import en clair |
| `POST /api/channel/connections/test` | `{listingId,url}` ; valide HTTPS, télécharge et parse sans persistance |
| `POST /api/channel/connections` | `{listingId,platform,name,url,enabled}` ; ajoute la connexion |
| `PATCH /api/channel/connections/:id` | `platform`, `name`, `url` ou `enabled` facultatifs |
| `DELETE /api/channel/connections/:id` | Supprime connexion et événements associés |
| `POST /api/channel/connections/:id/sync` | Synchronisation immédiate |
| `GET /api/channel/connections/:id/logs` | 100 derniers résultats |
| `PATCH /api/channel/listings/:listingId/timezone` | `{timezone}` : identifiant IANA valide |
| `POST /api/channel/blocks` | `{listingId,checkIn,checkOut,kind,note}` |
| `DELETE /api/channel/blocks/:id` | Supprime un bloc |
| `PATCH /api/channel/conflicts/:id` | `{status:"resolved"|"dismissed",note}` |
| `POST /api/channel/listings/:listingId/export-token` | Révoque l'ancien jeton, retourne une nouvelle URL une seule fois |
| `DELETE /api/channel/listings/:listingId/export-token` | Révoque le jeton actif |
| `GET /api/calendars/export/:token.ics` | Export public par jeton secret, sans données personnelles et sans événements importés |

`GET /api/channel` retourne aussi `capabilities.syncEnabled`, utilisé par le frontend pour bloquer les boutons d'import quand le flag est désactivé. `GET /api/listings/:id/availability` retourne `blocked` avec source et plateforme, plus `stale`. `GET /api/listings?checkIn=YYYY-MM-DD&checkOut=YYYY-MM-DD` exclut les logements non fiables ou occupés. Les dates et les UID exportés sont stables ; une rotation de jeton ne modifie pas les UID.

## Sécurité et exploitation

Seules les URL HTTPS sur le port 443, sans identifiants URL et résolvant exclusivement vers des IP publiques, sont admises. La connexion est épinglée à l'IP contrôlée pour prévenir le DNS rebinding ; les redirections ne sont pas suivies. TLS vérifie les certificats. Les réponses compressées sont refusées, la taille et la complexité iCal sont plafonnées, et les appels manuels sont limités par IP. Les URL importées sont chiffrées, jamais renvoyées dans l'API et les erreurs publiques n'affichent pas leur contenu. Les jetons d'export sont aléatoires, hachés et révocables ; le calendrier exporté est sans nom, courriel, montant ou conversation.

Les URL d'export dans le chemin peuvent apparaître dans les journaux d'accès Traefik, d'un CDN, de sauvegardes ou de navigateurs. Vérifier la configuration de journalisation et masquer le segment `/api/calendars/export/…` avant activation. Le mode privé/no-store limite le cache, mais les plateformes peuvent garder des copies et ne détectent pas la révocation instantanément. Une rotation du jeton requiert de mettre à jour le lien sur les plateformes externes.

Surveiller `calendar_connections.status`, `last_success_at`, `next_sync_at`, `calendar_sync_logs`, les conflits ouverts et les lignes `calendar_payment_reconciliations` dont `status <> 'refunded'`. Pour un remboursement `pending`, vérifier l'état du remboursement auprès de Stripe Sandbox avant toute nouvelle action. Pour `error`, examiner le PaymentIntent et utiliser la même clé d'idempotence `unavailable:<session_id>` ; ne jamais rembourser manuellement deux fois. Pour un paiement inconnu sans brouillon ni réservation, rechercher la session et son PaymentIntent dans Stripe, rapprocher les journaux applicatifs et ouvrir un incident financier ; ne pas créer automatiquement une réservation fictive.

## Recette et rollback

1. Migrer une base PostgreSQL 17 temporaire, exécuter les tests automatisés avec `TEST_DATABASE_URL`, puis tester les routes avec deux propriétaires distincts.
2. En staging, connecter uniquement des calendriers fictifs ou explicitement autorisés ; vérifier import, export, annulations, erreurs réseau, conflit et renouvellement de jeton.
3. Vérifier dans Stripe Sandbox le cas d'une session payée pendant une importation concurrente et la ligne de réconciliation correspondante. Aucun test ne doit utiliser de clé Live.
4. Valider visuellement les vues mois/semaine, l'accessibilité et le comportement mobile ; vérifier les journaux Traefik sans exposer de jeton.
5. Activer le worker d'abord pour peu de logements, surveiller la fraîcheur et les erreurs, puis étendre progressivement.

Pour un rollback opérationnel, remettre `ENABLE_CALENDAR_SYNC=false` et redémarrer l'application sans supprimer la migration ni les données. Les dates déjà importées restent bloquées tant que les connexions restent actives. Un retour à une ancienne image après migration exige une vérification spécifique : l'ancienne image ignore les nouvelles tables, donc les dates externes ne seront plus prises en compte et il faut suspendre les nouvelles réservations jusqu'au rétablissement du nouveau moteur. Ne jamais effacer les tables pour « réparer » un import. Aucune fusion ou activation n'est automatique.

## Préparation Staging et sauvegardes

Avant la fusion, ajouter à `/opt/projects/staycraft/staging/.env` puis à `/opt/projects/staycraft/production/.env` les neuf variables de la table ci-dessus. Garder `ENABLE_CALENDAR_SYNC=false` dans les deux environnements. Exécuter séparément `openssl rand -hex 32` sur chaque environnement pour obtenir la valeur de `CALENDAR_URL_ENCRYPTION_KEY` ; ne jamais réutiliser la même clé, l'afficher dans un journal ou la versionner. Dans chaque `compose.yml`, transmettre ces neuf variables au service applicatif, avec les mêmes valeurs par défaut que dans `docker-compose.yml` du dépôt. La clé doit être sauvegardée avec les secrets d'environnement et restaurée **avec** la base ; Restic de PostgreSQL seul ne suffit pas à déchiffrer les URL d'import. Tester une restauration isolée avant activation.

Le routeur Traefik candidat `deploy/staging-calendar-export.traefik.yml` n'ouvre que `GET`/`HEAD` sur le chemin exact `/api/calendars/export/<jeton>.ics`, sous HTTPS, et désactive les journaux d'accès, métriques et traces de ce routeur. Le routeur Staging ordinaire doit rester séparé, avec sa liste IP et Authelia/2FA. Vérifier la version Traefik, le nom de l'entry point, le réseau et le nom DNS du service applicatif avant d'installer ce fichier ; le Compose VPS n'est pas présent dans le dépôt. Vérifier aussi les journaux globaux, l'APM et les sauvegardes de journaux : les URL d'export sont des secrets et la configuration proposée ne prouve pas à elle seule qu'aucun système externe ne les capture.

Pour revenir à une ancienne image qui ne lit pas les événements externes, mettre d'abord `ENABLE_STRIPE_PAYMENTS=false` dans le Compose **si cette image prend en charge ce contrôle côté serveur**, vérifier que `POST /api/bookings` et le Checkout retournent 503, puis seulement basculer l'image. Si l'ancienne image ne sait pas bloquer ces routes, retirer son accès public ou arrêter l'application jusqu'au rétablissement du code Channel Manager. Laisser `ENABLE_CALENDAR_SYNC=false` et conserver toutes les tables de la migration 023. Ne réautoriser les réservations qu'après restauration du nouveau code et contrôle des disponibilités.

Références : [RFC 5545](https://datatracker.ietf.org/doc/html/rfc5545/), [aide Airbnb sur la synchronisation](https://www.airbnb.com/help/article/99), [OWASP SSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html).
