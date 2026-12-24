# Éditeur d’annonces

## État actuel

La création d’une annonce utilise le brouillon hôte existant et conserve les données jusqu’à publication. Le formulaire comprend le prix standard, les frais de ménage, les frais de linge, les frais de service et les premières prestations facultatives. Après publication, l’hôte est redirigé vers la rubrique **Tarifs et frais** afin de compléter le catalogue de son logement.

Les frais et prestations sont stockés dans `listing_services` et sont lus par le moteur tarifaire central. Les réservations historiques restent protégées par leur snapshot tarifaire.

## Modification

Depuis l'espace hôte, le menu **Mes logements** charge les annonces appartenant à l'hôte. L'action **Modifier l'annonce** ouvre `HostListingEditor` sur l'identifiant réel de l'annonce, sans créer de nouveau logement. Les sections actuellement connectées sont la présentation, la localisation et les accès privés, les équipements, ainsi que **Tarifs et prestations**. Cette dernière réutilise le catalogue `listing_services` et `HostPricing` pour les frais obligatoires et les prestations facultatives.

API hôte : `GET /api/host/listings`, `GET /api/host/listings/:listingId` et `PATCH /api/host/listings/:listingId`. Le serveur vérifie systématiquement `host_id`; les routes ne permettent pas de modifier une annonce archivée ou appartenant à un autre hôte.

La modification administrative conserve les validations serveur, l’isolation des annonces et les informations existantes. Les frais de linge et de service sont synchronisés par code stable (`linen` et `service`) et désactivés lorsque leur montant est ramené à zéro. Une annonce archivée n’est pas modifiable par les routes existantes.

## Sécurité

- Les montants sont validés en centimes côté serveur.
- Les prestations ne sont jamais ajoutées silencieusement au panier voyageur lorsqu’elles sont facultatives.
- Les données privées de connexion restent séparées des informations publiques.
- Les permissions sont contrôlées côté API, et non uniquement dans React.

## Limites connues

La réorganisation avancée des photos, les traductions, le versionnement brouillon/publié par section et la publication concurrente restent des évolutions distinctes à planifier. Aucun bouton d’interface ne prétend fournir ces fonctions tant qu’elles ne sont pas reliées à une API.
