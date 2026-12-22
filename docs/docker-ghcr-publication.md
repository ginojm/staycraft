# Publication Docker GHCR

## Diagnostic

Le workflow Staging construisait d'abord une image locale avec `docker build`, puis exécutait un `docker push` séparé. Le digest était ensuite déduit des métadonnées locales. Cette séquence laisse une publication partielle possible et ne vérifie pas nécessairement le manifeste réellement disponible dans GHCR; elle peut produire `unknown blob` lors d'une couche manquante ou incohérente.

## Publication Staging

Le job `publish` utilise désormais un builder BuildKit éphémère et `docker buildx build --push` en une seule opération. Il publie uniquement `linux/amd64`, avec le tag immuable `sha-${GITHUB_SHA}` et `--provenance=false` pour conserver un manifeste compatible avec le déploiement VPS actuel.

La publication utilise le cache GitHub Actions dans un scope Staging dédié. Trois tentatives sont effectuées avec temporisation progressive (`0`, `5`, `15` secondes), puis une dernière tentative sans cache BuildKit. Le builder est supprimé et la session GHCR est fermée par un `trap`, y compris en cas d'échec.

Après publication, le digest est lu dans le fichier de métadonnées Buildx, validé par expression régulière, puis vérifié avec `docker buildx imagetools inspect` sur la référence `IMAGE@DIGEST`. Le manifeste doit correspondre au digest attendu et exposer `linux/amd64`. Le digest transmis à SSH reste exactement `sha256:<64 caractères hexadécimaux>`.

## Production

Le workflow Production n'existe pas sur `develop` et ne doit pas y être recréé. Lors de son adaptation séparée sur `main`, reprendre exactement le job de publication Buildx, remplacer uniquement le scope de cache par un scope Production (`staycraft-production`) et conserver le même contrat de sortie `digest`. La publication et la vérification doivent réussir avant toute étape SSH `deploy <digest>`.

Les permissions `packages: write`, l'authentification avec `GITHUB_TOKEN`, les tags SHA, les healthchecks et les mécanismes de rollback restent inchangés. Aucun tag existant n'est supprimé.
