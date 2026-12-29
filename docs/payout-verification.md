# Vérification des virements — GINOT-IMMO SAS / FoyalStays

## État et architecture

Le module s’ajoute à Paramètres → Configuration des virements (Administrateur ou Superhôte).
Le module historique `payouts` reste un registre de versements : il ne réalise pas
de virement Stripe. Les comptes `account_payout_methods` restent chiffrés et
seules les terminaisons IBAN/BIC sont exposées. Leur présence n’équivaut jamais
à une vérification bancaire par Stripe.

Aucun compte Connect n’était rattaché dans l’architecture initiale. Le nouveau
module accepte un compte existant approuvé, créé et vérifié dans les interfaces
sécurisées Stripe. Il ne crée ni compte Connect ni coordonnées externes, et ne
modifie pas le circuit d’encaissement des réservations.

Le circuit implémenté est :

1. Authentification Administrateur ou Superhôte actif avec e-mail vérifié, et autorisation explicite
   de la plateforme enregistrée pour cet environnement et cette banque.
2. Vérification du compte connecté et de son compte externe : versements autorisés,
   capacité transfers active, pas de motif de désactivation, banque
   reconnue `verified` (une simple validation de format ne suffit pas), EUR, pays et terminaison IBAN concordants, versements manuels requis.
3. Contrôle du solde disponible EUR de la plateforme et de la réserve de frais.
4. Réservation durable de la demande et du budget en PostgreSQL, avant tout appel
   financier. Montant serveur **50 centimes EUR**, libellé **FOYALSTAYS.FR**.
5. Transfer de 50 centimes vers le compte connecté avec clé d’idempotence persistante.
6. Payout de 50 centimes vers le compte externe explicitement autorisé, avec une
   autre clé persistante. Un Transfer n’est jamais considéré comme un virement réussi.
7. Confirmation uniquement par webhook authentifié et lecture de l’état courant
   Stripe, ou par rapprochement en lecture seule. La réponse de création est PENDING.

Le propriétaire de la plateforme doit confirmer que le compte connecté et le
type de service Stripe autorisent ce flux de fonds propres. Ce module n’assimile
pas le loyer variable à une commission et ne finance aucune dette propriétaire.

## Environnements et activation

Tous les contrôles sont indépendants des paiements voyageurs. Aucune activation
ou exécution automatique au démarrage, aux migrations, builds ou déploiements.

| Variable serveur | Défaut | Usage |
| --- | --- | --- |
| ENABLE_PAYOUT_TEST | false | Autorisation dédiée du test |
| ENABLE_PAYOUTS | false | Protection globale existante, impérative |
| ENABLE_STRIPE_PAYMENTS | false | Protection Stripe existante, impérative |
| PAYOUT_TEST_OWN_FUNDS_APPROVED | false | Approbation explicite du financement par fonds propres |
| PAYOUT_TEST_BUDGET_CENTS | 0 | Plafond global des montants et réserves de frais |
| PAYOUT_TEST_MAX_FEE_CENTS | 0 | Réserve de frais par demande, selon tarification approuvée |
| PAYOUT_TEST_APPROVER_IDS | vide | UUID des administrateurs ou Superhôtes explicitement habilités à superviser et approuver les bénéficiaires |

Local (`APP_ENV=development`) : simulation uniquement, même si d’autres flags
sont activés. Staging : Stripe test seulement, aucune clé live. Production : Stripe
live seulement, tous les contrôles requis. Une simulation en production est refusée.
Les contrôles existants de `config.js` restent inchangés.

Procédure d’activation Production (à effectuer séparément, **pas pendant le développement**) :

1. Valider le circuit, les fonds propres, les frais, le compte financier source et
   la politique comptable avec les responsables GINOT-IMMO SAS. Aucune imputation
   comptable ni aucun traitement TVA n’est inventé par le logiciel.
2. Faire vérifier le compte et la banque par Stripe, choisir un circuit EUR et
   configurer les versements manuels dans Stripe. Ne pas utiliser une banque en
   statut `new`, `validated`, `verification_failed` ou `errored` : seul `verified` est accepté.
3. Désigner les responsables via `PAYOUT_TEST_APPROVER_IDS` dans le gestionnaire
   de configuration sécurisé. Une simple auto-déclaration de rôle ne suffit pas.
4. Enregistrer l’autorisation du bénéficiaire via la section réservée ou l’API,
   avec identifiants `acct_…`, `ba_…`, banque locale correspondante et références
   de financement/comptabilité validées. Cette opération vérifie Stripe mais ne paie pas.
5. Configurer le webhook Stripe Connect sur `/api/stripe/webhook` pour les événements
   payout.created, payout.updated, payout.paid, payout.failed, payout.canceled.
   La clé de signature `STRIPE_WEBHOOK_SECRET` doit correspondre à cet endpoint et
   recevoir aussi les événements de réservation existants. Ne pas remplacer un secret
   existant sans procédure de rotation et vérification des deux circuits.
6. Confirmer la tarification effective avec Stripe et fixer le budget et la réserve
   adaptés. Le minimum de payout dépend du compte/circuit : Stripe fait autorité.
   Un rejet du montant ou du libellé est conservé comme incident, sans augmentation
   automatique du montant et sans nouvelle tentative financière automatique.
7. Activer explicitement les flags requis. Cela n’envoie rien ; l’utilisateur doit
   encore se reconnecter (JWT signé de moins de 5 minutes), ouvrir la confirmation,
   vérifier montant, banque masquée et libellé puis cliquer « Confirmer le virement ».
8. Attendre la confirmation Stripe et vérifier la concordance avec le relevé bancaire.
   Le libellé est demandé à Stripe ; sa présentation finale par la banque n’est pas garantie.

## Données et verrou définitif

Migration additive : `046_payout_verification.sql`, aucune migration historique modifiée.

- `payout_verification_permissions` : bénéficiaire, banque, compte connecté/externe,
  approbateur, environnement, références de financement et comptabilité.
- `payout_verification_tests` : une demande par bénéficiaire administrateur ou Superhôte/environnement, montant et
  devise contraints, clés d’idempotence, références, statuts, frais et verrou de succès.
- `payout_verification_audit` : piste d’audit des décisions et transitions, sans IBAN.
- `payout_verification_events` : déduplication persistante des événements Stripe.

Une réussite remplit `succeeded_at` et `success_locked_at`. Un trigger interdit
l’effacement de ce verrou et la suppression de l’historique ; une contrainte unique
interdit plusieurs droits de test en Production pour un même bénéficiaire. Changer de banque,
se déconnecter, redémarrer, redéployer ou recevoir un retour de fonds ne réinitialise rien.
Les autorisations ne sont jamais déduites automatiquement des baux ou profils fiscaux.

Le verrou de budget global et les transactions sérialisent les demandes concurrentes.
Les doubles clics sont bloqués dans l’interface et une répétition API renvoie 409.
Le budget réserve conservativement 50 centimes + réserve de frais pour chaque ligne
Stripe, y compris les résultats incertains. Ne pas libérer ce budget sans rapprochement.

## Statuts et incidents

- NOT_TESTED : aucune demande.
- PROCESSING : demande persistée avant les appels Stripe.
- PENDING : création du payout reçue, règlement non confirmé.
- SUCCEEDED : Stripe confirme `paid` et les caractéristiques sont concordantes.
- FAILED : contrôle préalable refusé ou échec confirmé par Stripe.
- RECONCILIATION_REQUIRED : résultat inconnu, appel interrompu ou référence non identifiée.
- REVERSED : fonds retournés après un premier succès, verrou de succès conservé.

En cas de timeout, **ne jamais refaire un POST de création**. Le rapprochement
cherche le payout par référence ou métadonnée persistante et ne crée jamais de
Transfer/Payout. S’il ne trouve pas exactement un payout, le dossier reste bloqué.
Un Transfer potentiellement exécuté sans Payout exige une analyse administrative
des fonds résiduels ; aucun second financement automatique et aucune reprise aveugle
après l’expiration de la fenêtre d’idempotence Stripe.

Un responsable explicitement autorisé peut approuver une nouvelle tentative
uniquement après `PRECHECK_FAILED`, sans référence ni appel financier exécuté.
Une nouvelle clé est alors créée et l’ancienne conservée dans l’audit. Les échecs
après Transfer/Payout, incertitudes, succès et retours restent non renouvelables.

Le webhook vérifie la signature avec le mécanisme existant, le mode live/test,
l’environnement, le compte connecté, le montant, la devise, la banque, les
métadonnées et la référence. Il relit l’état actuel chez Stripe plutôt que de
faire confiance à l’ordre des événements. Un retour annule la conclusion opérationnelle
et crée une alerte administrative, sans rendre le test de nouveau disponible.

## Comptabilité et notifications

Une catégorie spécifique « Vérification bancaire – Virement de test » est
enregistrée dans `financial_transactions`, type technique `adjustment`, sans lien
réservation. Le montant est négatif pour la sortie, avec bénéficiaire, compte source,
politique validée et référence de payout dans les métadonnées. Frais et retour de
fonds sont des écritures séparées, idempotentes. Aucun tarif fiscal ou compte comptable
n’est deviné. Le rapprochement reste pending tant que les frais ne sont pas connus,
et review_required en cas de retour ou dépassement de la réserve autorisée.

Une notification interne est créée dans la même transaction, une seule fois.
L’e-mail est réclamé par une mise à jour atomique (`not_sent → sending`) puis marqué
sent/uncertain. SMTP ne permet pas une garantie exactly-once après une panne réseau :
une livraison incertaine n’est **jamais renvoyée automatiquement**, afin d’éviter
les doublons. Contrôler les journaux du prestataire SMTP avant une reprise manuelle.
Une simulation est explicitement marquée comme telle dans l’interface et les messages.

## Routes

Toutes les routes suivantes exigent un administrateur ou Superhôte actif et vérifié ; les mutations
sont limitées à 8 requêtes/15 minutes par utilisateur. Les montants libres, bénéficiaires
et champs inattendus sont refusés sur les demandes de virement.

- GET `/api/admin/payout-verification` : compte masqué, droit et état courant.
- POST `/api/admin/payout-verification/check` : vérification Stripe, sans mouvement.
- POST `/api/admin/payout-verification` : demande fixe, corps `{}`, session récente.
- POST `/api/admin/payout-verification/simulate` : `{outcome: success|failure|uncertain}` hors production.
- POST `/api/admin/payout-verification/reconcile` : lecture fournisseur, sans nouvel envoi.
- GET `/api/admin/payout-verification/supervision?status=…` : supervision, 500 lignes maximum.
- PUT `/api/admin/payout-verification/permissions/:userId` : approbateurs désignés seulement.
- POST `/api/admin/payout-verification/:testId/authorize-retry` : approbateurs désignés, pré-échec sans mouvement uniquement.
- POST `/api/stripe/webhook` : endpoint existant, signature obligatoire, événements Connect et Checkout.

### Séparation des droits administratifs et personnels

La politique commune est définie dans `server/payout-verification-access.js`,
en réutilisant `isPrivilegedUser` et les rôles existants de `config.js` : `admin`
et `superhost`. Les rôles `host` et `user`, les comptes désactivés et les comptes
sans e-mail vérifié sont refusés. Aucun rôle n’est déduit d’une adresse e-mail,
des données envoyées par le frontend ou d’une simple déclaration du compte.

| Droit | Condition supplémentaire |
| --- | --- |
| A. Consulter sa configuration, vérifier sa banque, rapprocher sa demande | Identité connectée : aucune sélection d’un autre bénéficiaire dans ces routes |
| B. Exécuter son virement de vérification | Permission bancaire explicite, banque personnelle, approbateur actuellement habilité, mode/environnement, flags, session récente, plafond et contrôles Stripe |
| C. Superviser les demandes d’autres bénéficiaires | UUID dans `PAYOUT_TEST_APPROVER_IDS`, en plus du rôle privilégié actif et vérifié |
| D. Autoriser les bénéficiaires et rattachements Stripe | Même habilitation explicite ; cible admin/superhost active et vérifiée, banque appartenant à la cible |
| E. Autoriser exceptionnellement une nouvelle tentative | Même habilitation explicite ; uniquement les pré-échecs sans mouvement déjà autorisés par le service |

Le rôle `admin` seul ne donne donc **ni autorisation de virement ni droit de
supervision bancaire inter-comptes**. Un administrateur bénéficiaire peut consulter
son compte sans appartenir à la liste des approbateurs. Le frontend ne charge le
tableau de supervision que si l’API annonce `canSupervise=true`, et masque les
actions de configuration/reprise selon `canApprove` et `canAuthorizeRetry`.

Les champs historiques `superhost_id` restent inchangés : ils désignent ici le
bénéficiaire, qui peut conserver le rôle `admin`. Aucun changement de rôle ni
aucune migration des données existantes n’est nécessaire. Les permissions enregistrées
par un approbateur `admin` actif, vérifié et désigné sont reconnues, sans permettre
à un administrateur non désigné de s’accorder lui-même cette autorisation.

L’API distingue les motifs d’inéligibilité : banque manquante, absence d’autorisation
explicite, absence de rattachement Stripe, virement désactivé et test déjà effectué.
Le contrôle de lecture personnel ne renvoie plus « Superhôte autorisé requis »
pour un administrateur actif et vérifié.

Le module ne gère pas l’onboarding d’un nouveau compte Connect. Il faut configurer
le compte existant via Stripe avant toute activation réelle. Les tests emploient
des mocks et PostgreSQL isolé, jamais les bases métier ni les clés live.

## Fichiers concernés

- [Migration additive](../server/migrations/046_payout_verification.sql)
- [Configuration serveur dédiée](../server/payout-verification-config.js)
- [Adaptateur Stripe](../server/payout-verification-provider.js)
- [Service, états et routes](../server/payout-verification.js)
- [Tests isolés](../server/payout-verification.test.js)
- [Politique d’autorisation commune](../server/payout-verification-access.js)
- [Tests de la politique](../server/payout-verification-access.test.js)
- [Enregistrement des routes et webhook](../server/index.js)
- [Notification e-mail](../server/mail.js)
- [Écran personnel et supervision conditionnelle](../src/PayoutVerification.tsx)
- [Styles responsives](../src/payout-verification.css)
- [Navigation Paramètres](../src/Settings.tsx)
- [Confirmation commune](../src/ConfirmDialog.tsx)
- [Variables Compose](../docker-compose.yml)
- [Exemple de configuration, sans secrets](../.env.example)
- Cette documentation : `docs/payout-verification.md`.

## Validation de développement

- Node.js 24.24.0 et PostgreSQL 17.12 dans les conteneurs isolés.
- Suite complète après correction des autorisations : 60 tests, zéro échec et zéro test ignoré.
- Cas ajoutés : accès admin/superhost, refus des autres profils et des comptes inactifs/non vérifiés,
  permissions bancaires séparées, supervision réservée, approbateur admin, isolation et conservation du rôle admin.
- Compilation TypeScript/Vite, audit npm de production, contrôle du diff,
  validation Compose et construction de l’image Docker Node.js 24.
- Vérification navigateur sur une base UI dédiée : banque masquée, confirmation
  explicitement simulée, réussite, verrou après actualisation et affichage mobile
  de 390 px sans débordement. Zéro écriture financière créée par la simulation.
- Aucun virement réel, aucune modification Staging/Production, aucun commit/push.

La compatibilité du compte Stripe réel (montant minimum, droits sur les versements
manuels, frais et libellé) devra être validée avant activation ; elle n’est pas
prétendue acquise par les mocks ou par la simulation locale.
