# Déploiement continu StayCraft

## Déclenchement

- `develop` déclenche le workflow Staging.
- `main` déclenche le workflow Production.
- `workflow_dispatch` reste disponible comme secours.
- Les déploiements sont sérialisés par une concurrence GitHub Actions.

## Paramètres permanents

Chaque environnement GitHub doit fournir une seule fois les variables et secrets suivants :

- `VPS_HOST`, `VPS_PORT`, `VPS_USER`, `VPS_KNOWN_HOSTS`.
- `VPS_SSH_PRIVATE_KEY`.
- `DEPLOY_SUSPENDED`, absent ou `false` en fonctionnement normal.

`DEPLOY_SUSPENDED=true` est le coupe-circuit d’urgence. Il bloque le job de déploiement sans modifier les tests ni la publication GHCR.

Les environnements GitHub `staging` et `production` doivent conserver leurs secrets séparés. Pour un fonctionnement autonome, l’environnement `production` doit être configuré sans approbation obligatoire ; le coupe-circuit reste disponible pour un arrêt volontaire.

## Contrat de la commande VPS

Le workflow transmet uniquement un digest GHCR validé au format `sha256:<64 caractères hexadécimaux>` via la commande SSH restreinte `deploy <digest>`.

Le serveur VPS doit faire respecter ce contrat :

1. Vérifier l’identité de l’appelant et le digest.
2. Vérifier la configuration Production (`APP_ENV=production`, `NODE_ENV=production`, base et secrets présents).
3. Créer et vérifier une sauvegarde PostgreSQL avant migration.
4. Appliquer les migrations avec le verrou de migration.
5. Déployer l’image par digest, jamais par tag mutable.
6. Attendre le healthcheck Docker et vérifier les endpoints HTTP/HTTPS.
7. Restaurer l’ancienne image uniquement si le schéma reste compatible.
8. Ne jamais restaurer automatiquement une ancienne base contenant des réservations, paiements ou transactions plus récentes.

Le dépôt ne contient pas le script forcé SSH du VPS ; sa conformité doit donc être vérifiée séparément avant activation de Production automatique.

## Tests CI

Les workflows fournissent uniquement `TEST_DATABASE_URL` et désactivent le chargement d’un `.env` local. Les tests qui importent l’application créent leur base temporaire et positionnent `DATABASE_URL` avant l’import ESM de `server/db.js`.
