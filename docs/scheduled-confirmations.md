# Sécurisation des confirmations automatiques

## Diagnostic

La création réelle d'une réservation est enregistrée par `reservations.created_at` (`TIMESTAMPTZ`, valeur par défaut `now()`). Le moteur existant déclenche la même fonction lors du démarrage, toutes les 60 secondes, après confirmation Stripe et lors d'une relance administrative. L'idempotence repose sur `scheduled_message_deliveries` et sa contrainte unique `(template_id, reservation_id)`; le verrou advisory PostgreSQL sérialise les workers concurrents.

## Configuration

`SCHEDULED_CONFIRMATIONS_NOT_BEFORE` est une date UTC ISO 8601 persistée dans la configuration de l'environnement, par exemple `2026-12-22T15:00:00Z`. Elle n'est jamais recalculée par l'application. Elle est obligatoire lorsque `APP_ENV=production` et `ENABLE_SCHEDULED_MESSAGES=true`; une absence est signalée par le worker et bloque tous les envois automatiques. Une valeur fournie mais invalide est refusée par la configuration.

En Staging, l'absence de cette variable conserve le comportement existant. Ne pas ajouter la valeur dans `.env` versionné: utiliser le gestionnaire de secrets ou le fichier d'environnement persistant du VPS.

## Déploiement Staging

1. Ajouter `SCHEDULED_CONFIRMATIONS_NOT_BEFORE` seulement si la recette doit tester la restriction; sinon le laisser vide.
2. Garder `ENABLE_SCHEDULED_MESSAGES=false` jusqu'à la recette.
3. Déployer l'image, vérifier les migrations et le healthcheck, puis activer le worker.
4. Créer une réservation avant et une après la date, confirmer les deux, puis vérifier que seule la seconde reçoit le modèle `confirmed`.
5. Vérifier la supervision: date, état de restriction, compteur historique, erreurs et historique des runs.

## Activation Production sécurisée

1. Faire une sauvegarde PostgreSQL et vérifier que le worker reste désactivé.
2. Déterminer l'instant d'activation en UTC, le conserver dans la configuration persistante Production et le faire valider manuellement.
3. Renseigner `SCHEDULED_CONFIRMATIONS_NOT_BEFORE` **avant** `ENABLE_SCHEDULED_MESSAGES=true`.
4. Redémarrer avec la configuration persistante; ne jamais utiliser une valeur calculée comme `now()`.
5. Vérifier le healthcheck, la supervision et le compteur des réservations historiques exclues.
6. Confirmer une réservation nouvellement créée après la date et vérifier un seul envoi. Vérifier qu'une réservation ancienne confirmée après la date reste exclue.

Un redémarrage ou un déploiement ne modifie pas la date. En cas de valeur absente, l'API peut rester supervisable mais les confirmations automatiques sont bloquées et l'erreur de configuration est visible.

## Validation CI/CD

Les contrôles utilisent Node.js 24 et un service PostgreSQL 17 isolé fourni par le job CI: `npm ci`, trois passages de `npm test`, `npm run build`, `npm audit --omit=dev`, `git diff --check`, `docker compose config` et construction de l'image Docker. Aucun contrôle ne doit utiliser la base Production. Le workflow Production ne doit jamais transmettre la valeur de cette variable dans les logs ni la recalculer.

## Fichiers modifiés

- `server/config.js`, `server/scheduled-messages.js`
- `server/security-config.test.js`, `.env.example`, `docker-compose.yml`
- `src/ScheduledMessages.tsx`
- `.github/workflows/staycraft-staging.yml`, `.github/workflows/staycraft-production.yml`
- `docs/scheduled-confirmations.md`
