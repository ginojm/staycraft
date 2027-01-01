# Vérification bancaire — GINOT-IMMO SAS / FoyalStays

## Validation locale du 31 décembre 2026

- 71 tests Node.js 24 / PostgreSQL 17 isolé : réussis, aucun ignoré.
- 10 tests Python des procédures de déploiement : réussis.
- Compilation TypeScript et build frontend : réussis.
- Parcours navigateur sur une base isolée et un adaptateur Stripe entièrement simulé :
  rattachement, confirmation de 1 EUR, état paid non définitif, réception bancaire
  confirmée, puis verrou conservé après actualisation. À 390 px : aucun débordement horizontal.
- Aucun virement réel ni modification de données Staging/Production.

Le plafond de frais accepté est conservé dans chaque nouvelle opération ;
le rapprochement ne remplace pas ce plafond par une configuration ultérieure.
Le plafond d'une opération déjà annoncée payée est immuable.

## Parcours courant simplifié

Dans Paramètres → Configuration des virements, le profil fonctionnel **Superhôte**
est un compte technique **admin**, actif et avec e-mail vérifié.

L’écran présente une carte bancaire masquée, les conditions manquantes et une
progression. Aucun champ acct_, ba_, mode Direct/Connect ou référence comptable
technique n’est demandé dans le parcours courant. Ces informations restent
résolues et contrôlées côté serveur ; les anciennes routes administratives
avancées ne sont pas un second moteur et restent protégées.

- « Compléter la configuration bancaire » propose uniquement une destination
  concordante et non ambiguë, obtenue de Stripe et de la banque locale.
- Une proposition signée expire après cinq minutes et est liée au responsable
  connecté et à sa banque locale. Le client ne peut pas substituer une destination.
- L’utilisateur doit réellement confirmer la comparaison au RIB professionnel.
  La référence interne de cette revue est alors générée automatiquement et auditée.
- Les références de financement et de politique comptable proviennent d’une
  permission déjà approuvée ou de la configuration serveur validée. Elles ne sont
  jamais inventées. Si elles manquent, l’écran affiche la configuration à compléter.
- Une seule action principale déclenche le virement : « Effectuer le virement de
  vérification », après une modale affichant montant, banque et réserve de frais.
- Après annonce paid de Stripe : rapprochement puis confirmation explicite de la
  réception sur le relevé bancaire. Aucun bouton de réinitialisation.

## Montant : 1,00 EUR pour les nouvelles demandes

Montant serveur : **100 centimes EUR**, méthode standard, libellé demandé
**FOYALSTAYS.FR**. La confirmation transmet explicitement le montant affiché et le
plafond de frais ; le serveur refuse une confirmation obsolète ou un montant libre.

La documentation [Stripe — minimums des payouts](https://docs.stripe.com/payouts#minimum-payout-amounts)
indique **1 EUR pour la France**. Ne pas confondre minimum de payout et minimum
d’encaissement. La compatibilité du compte et du circuit reste vérifiée par Stripe.
Aucun montant n’est augmenté après un refus du prestataire.

**Historique conservé** : les opérations précédentes de 50 centimes ne sont pas
converties, supprimées ou rejouées. Elles sont rapprochées avec leur montant
persisté de 50. Une ancienne réussite consomme déjà le droit global de production.
Une nouvelle autorisation de 100 centimes après un ancien pré-échec sans appel
financier crée une opération distincte, conserve la ligne et la clé antérieures
et nécessite l’action explicite d’un responsable désigné. Aucun changement automatique
du montant précédemment autorisé n’est permis par PostgreSQL.

## Identité bancaire et fonds propres

L’API vérifie le compte principal, la destination explicite, l’empreinte Stripe,
le titulaire/nom légal disponible, le pays, EUR, les derniers chiffres et le
statut bancaire vérifié. **2836 seul n’est jamais une preuve d’identité**.

Les données sont récupérées du compte et de la configuration réellement autorisés.
L’IBAN complet n’est pas renvoyé ni journalisé. Le nom de banque est affiché s’il
est disponible. La présence d’un IBAN chiffré local n’est pas une preuve de
vérification par Stripe.

Si les capacités de la clé ou du compte ne permettent pas une lecture suffisamment
fiable : aucun compte par défaut ou premier résultat n’est choisi. L’écran renvoie
vers le Dashboard Stripe et une vérification administrative. Les chemins techniques
de rattachement avancé restent destinés aux responsables habilités, hors parcours normal.

Le solde Stripe disponible est un contrôle de disponibilité, **pas une preuve que
les fonds appartiennent à GINOT-IMMO SAS**. La politique de financement approuvée
doit identifier des fonds propres disponibles après exclusion des fonds clients
à conserver, remboursements et dettes envers propriétaires. L’exploitant doit
valider cette propriété et les frais du circuit avant d’activer l’autorisation.
L’application ne déduit pas la propriété de fonds d’un simple solde positif.

## Circuit utilisé

Le compte professionnel principal emploie exclusivement **STRIPE_DIRECT** :
Payout depuis le solde propre Stripe vers la destination approuvée, sans Transfer,
PaymentIntent, Checkout, carte ou compte Connect artificiel. Aucun réglage de
fréquence de payout du compte principal n’est modifié automatiquement.

L’adaptateur Connect reste disponible pour la compatibilité des historiques et
des usages techniques existants. Le parcours courant GINOT-IMMO SAS refuse
l’exécution Connect. Une reprise administrative de ce parcours exige un
rattachement Direct approuvé.

SDK conservé : stripe-node **23.1.0**. Ses chemins propres GET /v1/account
(via accounts.retrieve(null)) et POST /v1/payouts sont testés sans réseau réel.
[Création d’un payout](https://docs.stripe.com/api/payouts/create) ;
[lecture d’un compte](https://docs.stripe.com/api/accounts/retrieve) ;
[banques externes, dont la documentation vise principalement Connect](https://docs.stripe.com/api/external_account_bank_accounts/retrieve).
Les limites d’accès aux banques du compte principal ne sont pas contournées.

## États et verrou global

| Présentation | Condition |
| --- | --- |
| Non vérifié | Banque absente |
| Configuration requise | Autorisation, rattachement, mode Stripe ou financement incomplet |
| Prêt pour vérification | Conditions dédiées remplies, aucun test déjà réservé |
| Virement demandé | Demande persistée avant l’appel externe |
| Virement en cours | Payout créé, pas encore annoncé payé |
| Virement annoncé payé / attente de réception | Stripe retourne paid, rapprochement en cours ou réception pas encore confirmée |
| Compte bancaire vérifié | paid actuellement concordant, rapprochement matched, réception effective confirmée |
| Virement échoué | Échec confirmé |
| Vérification manuelle requise | Résultat incertain, banque changée ou échec tardif |
| Test définitivement verrouillé | Succès Stripe enregistré, même si les fonds sont ultérieurement retournés |

La création HTTP d’un payout ne suffit jamais à valider le compte. Après paid,
le bouton d’envoi n’est plus disponible et le responsable confirme la réception
effective et sa date sur le relevé. L’API relit d’abord l’état courant Stripe,
vérifie montant, destination, référence et frais rapprochés, puis enregistre
l’auteur, la date de réception et une référence interne de confirmation.

En **production**, le droit est unique pour **GINOT_IMMO_SAS**, pas par utilisateur,
banque, compte Stripe ou navigateur. La table payout_verification_company_rights
et les triggers PostgreSQL le protègent en plus du verrou transactionnel et des
clés d’idempotence. Une nouvelle connexion, un autre admin, un redémarrage, une
release ou un changement d’IBAN ne réinitialisent rien.

Une migration reprend les succès historiques sans fabriquer de réception bancaire.
Si plusieurs anciens dossiers existent, ils sont tous conservés ; l’existence
d’un seul succès historique suffit à bloquer tout nouvel envoi de production.

Un timeout n’entraîne aucun nouvel appel de création : le rapprochement recherche
la référence/métadonnée persistée et ne fait que lire Stripe. Une nouvelle tentative
reste réservée à l’autorisation administrative explicite après un pré-échec confirmé
sans aucun appel financier. Les échecs bancaires après soumission, résultats incertains
et retours après paid restent bloqués pour revue ; aucune relance automatique.
Les anciennes clés et les nouvelles autorisations restent dans la piste d’audit.

Un failed tardif retire la conclusion « compte bancaire vérifié », garde les preuves
de réception et le verrou de droit et déclenche une alerte administrative.
Les événements sont signés, dédupliqués et rapprochés avec l’état actuel chez Stripe,
sans dépendre de leur ordre d’arrivée. L’absence de event.account n’est acceptée
qu’en Direct, avec relecture de l’identité du compte propre ; Connect exige son compte.
Les montants des webhooks sont comparés à la demande persistée (50 historique ou 100).

## Autorisations et paramètres

La politique commune utilise admin actif/vérifié. PAYOUT_TEST_APPROVER_IDS désigne
les responsables de rattachement, supervision et reprises. Le rôle admin seul
n’autorise aucun mouvement. La réception peut être confirmée par le bénéficiaire
authentifié ou un responsable bancaire désigné, sur la demande correspondante.

| Variable | Défaut | Rôle |
| --- | --- | --- |
| ENABLE_PAYOUTS | false | Versements ordinaires ; reste false |
| ENABLE_PAYOUT_TEST | false | Autorisation dédiée du test |
| ENABLE_STRIPE_PAYMENTS | false | Infrastructure Stripe nécessaire |
| PAYOUT_TEST_OWN_FUNDS_APPROVED | false | Fonds propres expressément approuvés |
| PAYOUT_TEST_BUDGET_CENTS | 0 | Plafond total, nouvelles demandes de 100 + réserve de frais |
| PAYOUT_TEST_MAX_FEE_CENTS | 0 | Réserve/plafond de frais explicitement approuvé |
| PAYOUT_TEST_APPROVER_IDS | vide | UUID existants des responsables de rôle admin |
| PAYOUT_TEST_FUNDING_ACCOUNT | vide | Référence réelle de fonds propres, si aucune permission ne la contient déjà |
| PAYOUT_TEST_ACCOUNTING_POLICY_REFERENCE | vide | Politique comptable réellement validée, si aucune permission existante |

Les nouvelles références serveur doivent être approuvées par le responsable
financier ; leur simple présence dans la configuration ne remplace ni cette
approbation, ni l’autorisation du bénéficiaire, ni le contrôle Stripe. Une réserve
nulle n’est acceptable que si l’absence de frais a été confirmée. L’API ne fournit
pas ici un devis garanti de frais ; leur valeur constatée est rapprochée séparément.

Development : simulation clairement identifiée, aucun mouvement réel.
Staging : Stripe test seulement, mocks pour CI ; aucune consommation du droit
de production. Production : Stripe live, autorisation spécifique, authentification
de moins de cinq minutes, montant et frais explicitement confirmés.
Toutes les autorisations sont désactivées par défaut.

## Données, comptabilité et routes

Migration additive **048_company_bank_verification.sql**, sans modification de
046 ou 047. Ajout du droit global, des preuves de réception et du nom de banque.
Les montants, verrous, ids et clés des historiques restent inchangés.

Le mouvement est un virement interne entre le compte Stripe et la banque GINOT.
Il ne crée ni réservation, ni facture voyageur, revenu locatif, commission ou taxe.
Le registre financier emploie adjustment et internal_transfer avec référence
de politique validée. Aucun compte d’imputation ou traitement TVA n’est inventé.
Les écritures reprennent le montant persisté et leurs clés de rapprochement sont uniques.

- GET /api/admin/payout-verification : carte et droit, état courant, montant et réserve de frais.
- GET /api/admin/payout-verification/setup : propositions masquées signées, ou configuration manquante.
- POST /api/admin/payout-verification/link-principal : confirmation de la proposition, résolution et audit côté serveur.
- POST /api/admin/payout-verification : confirmedAmountCents=100 et confirmedFeeCents affichés obligatoires.
- POST /api/admin/payout-verification/reconcile : lecture Stripe uniquement.
- POST /api/admin/payout-verification/confirm-receipt : received=true et receivedOn, session récente et contrôle du payout.
- POST /api/admin/payout-verification/simulate : hors production seulement.
- Les routes avancées permissions, principal-account, supervision et authorize-retry restent protégées et ne sont pas le parcours courant.

La notification paid ne présente pas le compte comme définitivement vérifié.
Les livraisons d’e-mail incertaines ne sont pas répétées automatiquement, pour
éviter les doublons SMTP. Les logs et références ne contiennent ni IBAN complet
non protégé ni clé Stripe.

## Validation fonctionnelle et technique

1. Sur une base isolée, compte admin actif/vérifié et banque fictive GINOT.
2. Configurer Stripe test ou mocks, responsables et références financières de test.
3. Compléter la configuration via le bouton, comparer le compte affiché, confirmer
   la proposition. Aucun identifiant technique à saisir dans l’interface.
4. Confirmer le virement de 1,00 EUR avec sa réserve de frais ; vérifier l’état demandé/pending.
5. Simuler paid ou rapprocher par API : l’écran attend la réception, sans badge vert final.
6. Confirmer la date de réception : badge vert et cadenas ; aucune nouvelle demande.
7. Tester autre admin, double clic, redémarrage, timeout, failed tardif et banque changée.
8. Vérifier la conservation d’un historique de 50 centimes avant migration et le
   refus d’une conversion de son montant.

Tests Node/PostgreSQL : **71**, plus **10 tests Python de déploiement**.
Les scénarios de paiement utilisent exclusivement mocks/Stripe test.
Aucun virement réel n’est exécuté pendant développement, migrations, tests,
construction Docker ou déploiement. La validation distante du compte Stripe réel
reste une opération manuelle ultérieure.

## Fichiers principaux

- [Moteur et routes](../server/payout-verification.js)
- [Politique et montant](../server/payout-verification-config.js), [constantes](../server/payout-verification-amount.js)
- [Autorisations](../server/payout-verification-access.js), [adaptateur Stripe](../server/payout-verification-provider.js)
- [Migration additive](../server/migrations/048_company_bank_verification.sql)
- [Écran simplifié](../src/PayoutVerification.tsx), [styles](../src/payout-verification.css)
- [Notifications](../server/mail.js), [enregistrement API](../server/index.js)
- [Tests globaux et historiques](../server/payout-verification-company.test.js), [parcours guidé](../server/payout-verification-setup.test.js)
- [Tests moteur](../server/payout-verification.test.js), [Direct/SDK/webhooks](../server/payout-verification-direct.test.js), [configuration](../server/payout-verification-config.test.js)
- [Compose](../docker-compose.yml), [modèle](../.env.example), [politique persistante VPS](../deploy/payout-verification-policy.py)
- [Override production](../deploy/production-payout-verification.compose.yml), [modèle de politique](../deploy/payout-verification.env.example), [tests de déploiement](../deploy/tests/test_payout_verification_policy.py)

Les modifications de vignettes dans la messagerie déjà présentes dans l’espace
de travail sont conservées et ne font pas partie de cette refonte bancaire.

## Audit de ENABLE_PAYOUTS et intégration des releases

- `server/config.js` conserve son parsing, sa valeur false par défaut et ses
  contrôles de cohérence. Aucune modification de cette protection existante.
- `server/payouts.js` utilise ce flag pour ses capacités et pour refuser les
  écritures de versements ordinaires. Ce verrou reste inchangé.
- `server/payout-verification-config.js` ne lit plus ce flag : seule la politique
  spécifique du test est évaluée. Les tests prouvent le parcours de vérification
  avec ENABLE_PAYOUTS=false et le refus simultané d’une écriture ordinaire.
- Compose et le modèle d’environnement exposaient déjà les cinq variables dédiées ;
  leurs valeurs par défaut restent false/0/vide. Le modèle de politique VPS est
  [payout-verification.env.example](../deploy/payout-verification.env.example).
- Le workflow Staging force les autorisations désactivées et teste aussi l’outil
  de conservation de configuration. Les scénarios financiers restent mockés.

Le script réel `/usr/local/sbin/staycraft-production-release` n’est pas versionné
dans ce dépôt et n’a pas été lu ou modifié sur le VPS pendant ce développement.
Il est donc **interdit de le remplacer par une version supposée**. L’outil
[payout-verification-policy.py](../deploy/payout-verification-policy.py) fournit une
intégration conservatrice : dry-run, sauvegarde puis remplacement des appels
littéraux `docker compose` par un wrapper. Les formats inconnus ou déjà modifiés
sont refusés et nécessitent une revue du script réel.

La configuration persistante réside hors du dossier réécrit par les releases,
dans `/etc/staycraft/production-payout-verification.env`. Chaque appel Compose du
script intégré :

1. Valide cette politique (pas d’eval shell, aucun secret attendu).
2. Réinjecte uniquement ses huit variables dans le .env, en gardant les autres
   lignes inchangées et sans les afficher.
3. Génère `compose.payout-verification.yml`, appliqué **après** les fichiers Compose
   originaux et imposant ENABLE_PAYOUTS=false.
4. Exécute uniquement la commande Compose demandée. Aucun appel de création de
   virement, de transfert ou de paiement n’est effectué par l’outil.

Cette mise à jour effective de Compose utilise un override : le `compose.yml`
généré par le script VPS n’est pas réécrit à l’aveugle et peut continuer à imposer
ENABLE_PAYOUTS=false. Un fichier de politique absent ou incohérent bloque la
release plutôt que de perdre silencieusement les autorisations enregistrées.

### Commandes manuelles sur le VPS — installation désactivée

Ces commandes sont à exécuter par l’exploitant dans un shell Bash du VPS. Elles
ne sont pas exécutées automatiquement par le développement ou GitHub Actions.
Renseigner les **vrais répertoires existants** : aucun chemin de projet non connu
n’est présumé. Python 3 et Docker Compose doivent être installés.

```bash
set -euo pipefail
read -r -p 'Répertoire Production contenant compose.yml et .env : ' PROD_DIR
read -r -p 'Répertoire contenant le checkout ou artefact du correctif : ' SOURCE_DIR
PROD_DIR="$(realpath -e -- "$PROD_DIR")"
SOURCE_DIR="$(realpath -e -- "$SOURCE_DIR")"
test -f "$PROD_DIR/compose.yml"
test -f "$PROD_DIR/.env"
test -f "$SOURCE_DIR/deploy/payout-verification-policy.py"
test -f /usr/local/sbin/staycraft-production-release
command -v python3
docker compose version

BACKUP_DIR="/root/staycraft-payout-policy-$(date -u +%Y%m%dT%H%M%SZ)"
sudo install -d -m 0700 "$BACKUP_DIR"
sudo cp -p -- "$PROD_DIR/compose.yml" "$BACKUP_DIR/compose.yml"
sudo cp -p -- "$PROD_DIR/.env" "$BACKUP_DIR/dotenv"
sudo cp -p -- /usr/local/sbin/staycraft-production-release "$BACKUP_DIR/staycraft-production-release"

sudo install -d -m 0755 /usr/local/lib/staycraft
sudo install -d -m 0700 /etc/staycraft
sudo install -m 0755 -- "$SOURCE_DIR/deploy/payout-verification-policy.py" /usr/local/lib/staycraft/payout-verification-policy.py
HELPER=/usr/local/lib/staycraft/payout-verification-policy.py
POLICY=/etc/staycraft/production-payout-verification.env
if ! sudo test -e "$POLICY"; then
  sudo python3 "$HELPER" init --policy "$POLICY"
fi
sudo chmod 0600 "$POLICY"

# Met à jour .env et le Compose effectif par override ; ne lance aucun service.
sudo python3 "$HELPER" apply --directory "$PROD_DIR" --policy "$POLICY"
sudo python3 "$HELPER" check --directory "$PROD_DIR" --policy "$POLICY"

# Analyse seule : aucune modification du script à cette étape.
sudo python3 "$HELPER" install-hook \
  --release-script /usr/local/sbin/staycraft-production-release \
  --directory "$PROD_DIR" --policy "$POLICY"

# Après revue du dry-run : sauvegarde automatique du script puis intégration.
sudo python3 "$HELPER" install-hook \
  --release-script /usr/local/sbin/staycraft-production-release \
  --directory "$PROD_DIR" --policy "$POLICY" --apply
sudo bash -n /usr/local/sbin/staycraft-production-release
sudo python3 "$HELPER" compose --directory "$PROD_DIR" --policy "$POLICY" -- config --quiet
```

L’installateur refuse notamment les commandes Compose construites dynamiquement,
les invocations en ligne non reconnues et les hooks déjà installés. En cas de
refus, **ne pas forcer une substitution globale** : revoir la copie sauvegardée
du script et intégrer le wrapper à ses points d’appel réels. La fonction ajoutée
est visible dans la sauvegarde/diff local du VPS ; aucune release n’est exécutée
par `install-hook`. Un contrôle `bash -n` reste requis avant la prochaine release.

### Autorisation dédiée — action manuelle distincte

Déployer d’abord l’image contenant la nouvelle politique indépendante, par la
procédure de release réelle avec son digest approuvé. Le simple ajout des variables
ne corrige pas une ancienne image qui exige encore ENABLE_PAYOUTS=true. Ne pas
inventer les arguments du script de release absent du dépôt.

Après cette release, le contrôle suivant teste uniquement une fonction de politique
avec des valeurs fictives : il ne modifie aucun flag réel et n’appelle pas Stripe.
Le résultat doit être `true` ; sinon, arrêter la procédure et vérifier l’image.

```bash
sudo python3 "$HELPER" compose --directory "$PROD_DIR" --policy "$POLICY" -- exec -T app node --input-type=module -e '
  import { verificationExecutionAllowed } from "./server/payout-verification-config.js";
  const probe = { environment: "production", stripeMode: "live", enabled: true,
    paymentsEnabled: true, ownFundsApproved: true, budgetCents: 100, maxFeeCents: 0,
    approvers: ["00000000-0000-4000-8000-000000000001"], payoutsEnabled: false };
  console.log(verificationExecutionAllowed(probe));
'
```

Ne réaliser cette étape qu’après validation des fonds propres, des bénéficiaires,
du circuit Stripe et des frais réels. Ne pas modifier le .env seul : les releases
restaurent la politique persistante, qui est la source de vérité pour ces variables.

```bash
sudoedit /etc/staycraft/production-payout-verification.env
```

Renseigner explicitement :

```dotenv
ENABLE_PAYOUTS=false
ENABLE_PAYOUT_TEST=true
PAYOUT_TEST_OWN_FUNDS_APPROVED=true
PAYOUT_TEST_BUDGET_CENTS=<PLAFOND_TOTAL_APPROUVE_EN_CENTIMES>
PAYOUT_TEST_MAX_FEE_CENTS=<RESERVE_DE_FRAIS_APPROUVEE_EN_CENTIMES>
PAYOUT_TEST_APPROVER_IDS=<UUID_EXISTANTS_DES_RESPONSABLES_SEPARES_PAR_VIRGULE>
PAYOUT_TEST_FUNDING_ACCOUNT=<REFERENCE_SOURCE_DE_FONDS_VALIDEE>
PAYOUT_TEST_ACCOUNTING_POLICY_REFERENCE=<REFERENCE_POLITIQUE_COMPTABLE_VALIDEE>
```

Les valeurs entre chevrons sont à remplacer par des valeurs réellement approuvées,
pas à copier littéralement. Le budget doit couvrir au moins 100 + la réserve de
frais, et le module déduit conservativement les demandes déjà enregistrées. Une
réserve de zéro n’est appropriée que si l’absence de frais a été confirmée pour
ce circuit. Ces valeurs ne créent aucune permission bancaire à elles seules.

```bash
sudo python3 "$HELPER" apply --directory "$PROD_DIR" --policy "$POLICY"
sudo python3 "$HELPER" compose --directory "$PROD_DIR" --policy "$POLICY" -- config --quiet
# Recharge seulement l’application avec l’image/configuration déjà validées.
sudo python3 "$HELPER" compose --directory "$PROD_DIR" --policy "$POLICY" -- up -d --no-deps app
# N’affiche que les drapeaux et montants de politique, aucun secret ni IBAN.
sudo python3 "$HELPER" compose --directory "$PROD_DIR" --policy "$POLICY" -- exec -T app node -e '
  for (const key of ["APP_ENV","STRIPE_MODE","ENABLE_STRIPE_PAYMENTS","ENABLE_PAYOUTS","ENABLE_PAYOUT_TEST","PAYOUT_TEST_OWN_FUNDS_APPROVED","PAYOUT_TEST_BUDGET_CENTS","PAYOUT_TEST_MAX_FEE_CENTS"])
    console.log(key + "=" + (process.env[key] || "absent"));
'
sudo python3 "$HELPER" check --directory "$PROD_DIR" --policy "$POLICY"
```

Pour désactiver le test, remettre ENABLE_PAYOUT_TEST=false et
PAYOUT_TEST_OWN_FUNDS_APPROVED=false dans le fichier persistant, puis refaire apply
et up. Ne jamais effacer les demandes, leur verrou ou les écritures financières.
Un résultat incertain doit continuer à être rapproché sans nouvel envoi.

La commande de release habituelle, avec ses paramètres et digest approuvés, reste
inchangée après intégration du hook. Ne pas inventer une invocation de release :
son interface réelle et sa validation d’image restent celles du script installé.
Après une release, exécuter `check` et vérifier les drapeaux filtrés ci-dessus.
