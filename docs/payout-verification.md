# Vérification des virements — GINOT-IMMO SAS / FoyalStays

## État et architecture

Le module s’ajoute à Paramètres → Configuration des virements (profil fonctionnel **Superhôte**, rôle technique **admin**).
Le module historique `payouts` reste un registre de versements : il ne réalise pas
de virement Stripe. Les comptes `account_payout_methods` restent chiffrés et
seules les terminaisons IBAN/BIC sont exposées. Leur présence n’équivaut jamais
à une vérification bancaire par Stripe.

Le module distingue **STRIPE_DIRECT** (compte principal et propre banque de la
plateforme) et **STRIPE_CONNECT** (compte connecté et sa banque). GINOT-IMMO SAS
doit utiliser STRIPE_DIRECT lorsque la banque est enregistrée sur le compte
Stripe principal. Aucun compte Connect artificiel n’est créé. Les rattachements
existants conservent STRIPE_CONNECT par migration additive. Aucun réglage Stripe
ni circuit d’encaissement des réservations n’est modifié automatiquement.

Le circuit implémenté est :

1. Authentification d’un profil Superhôte (rôle technique admin) actif avec e-mail vérifié, et autorisation explicite
   de la plateforme enregistrée pour cet environnement et cette banque.
2. Vérification du compte principal ou connecté et de son compte externe : versements autorisés,
   capacité transfers active en Connect seulement, pas de motif de désactivation, banque
   reconnue `verified` (une simple validation de format ne suffit pas), EUR, pays et terminaison IBAN concordants, versements manuels requis.
3. Contrôle du solde disponible EUR de la plateforme et de la réserve de frais.
4. Réservation durable de la demande et du budget en PostgreSQL, avant tout appel
   financier. Montant serveur **50 centimes EUR**, libellé **FOYALSTAYS.FR**.
5. Connect seulement : Transfer de 50 centimes vers le compte connecté avec clé persistante.
   Direct : **aucun Transfer**, le solde de la plateforme alimente directement le payout.
6. Payout de 50 centimes vers la destination explicitement autorisée, avec clé
   persistante. L’option Stripe-Account est omise en Direct, présente en Connect.
7. Confirmation uniquement par webhook authentifié et lecture de l’état courant
   Stripe, ou par rapprochement en lecture seule. La réponse de création est PENDING.

Le propriétaire de la plateforme doit confirmer que le compte connecté et le
type de service Stripe autorisent ce flux de fonds propres. Ce module n’assimile
pas le loyer variable à une commission et ne finance aucune dette propriétaire.

## Compte Stripe principal : vérification administrative et limites API

### SDK et sources officielles vérifiés

SDK installé : **stripe-node 23.1.0**, conservé sans mise à jour imposée.
Son `AccountResource.retrieve(null)` appelle `GET /v1/account` (compte propre).
Le test automatisé du SDK installé vérifie ce chemin et `POST /v1/payouts`.

- [Création d’un payout vers sa propre banque](https://docs.stripe.com/api/payouts/create) : destination explicite, montant en centimes, EUR, méthode standard et libellé demandé.
- [Lecture d’un compte](https://docs.stripe.com/api/accounts/retrieve).
- [Lecture d’une banque externe](https://docs.stripe.com/api/external_account_bank_accounts/retrieve) : la documentation décrit essentiellement les comptes connectés, et ne garantit pas que toutes les données d’une banque principale sont accessibles à toutes les clés et tous les comptes.

Le logiciel lit d’abord le compte propre via la clé courante. Il recherche la
destination `ba_…` explicitement choisie dans `external_accounts.data`. Si elle
n’est pas exposée, il essaie une lecture explicite par compte et identifiant de
banque. Si Stripe interdit cette lecture, **le rattachement est refusé**. Le logiciel
ne choisit jamais la banque par défaut ni la première banque de la liste.

L’identité vérifiable est la combinaison : compte principal obtenu par la clé,
identifiant bancaire exact, empreinte Stripe stable, titulaire et nom légal lorsqu’ils
sont disponibles, pays FR/configuré, EUR, terminaison IBAN concordante, statut
bank `verified`, référence et confirmation de revue du RIB par un administrateur
désigné. L’enseigne commerciale n’est pas assimilée au nom légal. Un IBAN finissant
par **2836**, seul, n’est jamais une preuve suffisante. Les noms et les quatre
derniers caractères affichés viennent de la banque locale et de Stripe, pas de
valeurs GINOT inventées ou automatiquement enregistrées par ce correctif.

### Bouton « Rattacher au compte Stripe principal »

Accessible uniquement au profil admin actif/vérifié explicitement désigné dans
PAYOUT_TEST_APPROVER_IDS. Ce bouton ne paie rien et ne crée aucun compte Connect.

1. Lire l’identité et les destinations masquées disponibles par l’API.
2. Choisir explicitement `ba_…`, ou saisir l’identifiant obtenu et confirmé auprès
   de Stripe si la liste est partielle. Ne pas saisir un IBAN complet dans une référence.
3. Comparer le RIB professionnel dans les interfaces sécurisées, fournir une
   référence administrative de cette revue et la confirmer explicitement.
4. Fournir les références existantes de fonds propres et politique comptable.
5. Enregistrer : le serveur vérifie Stripe, stocke compte/banque/empreinte, auteur,
   référence de revue et date de vérification. Il ne modifie pas les droits au test.

Une session de moins de cinq minutes est requise pour le rattachement Direct et
pour l’exécution du test. Le mode, la banque et l’empreinte sont copiés dans la
demande avant tout appel financier. Ils ne peuvent plus changer après un succès.

Si la lecture du compte ou de la banque, le statut `verified`, l’empreinte ou une
identité suffisante ne sont pas disponibles : demander à Stripe de confirmer les
capacités de lecture de la clé et la procédure de vérification de la banque
principale, et conserver le test bloqué. Une attestation manuelle fondée seulement
sur 2836 ne contourne pas cette protection. Aucun fallback vers un Connect artificiel.

La fréquence des virements du compte principal n’est ni modifiée ni imposée :
aucun appel de mise à jour du compte ou de ses réglages n’est fait. En Connect,
la condition existante de versements manuels reste appliquée.

### Webhooks, rapprochement et comptabilité Direct

Les événements Direct n’ont généralement pas `event.account` : cette absence
est autorisée uniquement pour une demande figée STRIPE_DIRECT. Une valeur de
compte fournie mais différente est refusée. Le rapprochement relit le compte propre,
vérifie son id contre le compte approuvé, puis récupère le payout sans contexte
Connect. Pour STRIPE_CONNECT, event.account et Stripe-Account restent obligatoires.
Signature, mode, montant 50, devise eur, banque, métadonnées et référence sont
toujours contrôlés ; `payouts.create()` ne suffit jamais à produire SUCCEEDED.

Le mouvement Direct est étiqueté `internal_transfer` : sortie du solde Stripe
vers la banque de GINOT-IMMO SAS, pas revenu, commission ou paiement d’une dette
propriétaire. Les frais réels et retours sont rapprochés séparément. La référence
de politique comptable approuvée reste requise ; aucun numéro de compte ni
traitement TVA n’est inventé et aucune réservation/facture artificielle n’est créée.

### Activation réelle après déploiement — sans exécution automatique

1. Déployer l’image approuvée et laisser appliquer la nouvelle migration
   `047_payout_verification_direct.sql`. Ne pas modifier 046 ni les anciens droits.
2. Conserver ENABLE_PAYOUTS=false. Vérifier la propagation des cinq variables
   dédiées par les commandes manuelles de conservation de politique plus bas.
   Le Compose commun couvre Local/Staging ; l’override Production et le wrapper
   de release conservent les mêmes variables ; le workflow CI les désactive.
3. Conserver ENABLE_PAYOUT_TEST=false pendant le rattachement. Enregistrer le
   mode Direct via le bouton avec le compte principal identifié et la banque
   professionnelle réellement vérifiée (terminaison 2836 attendue, à contrôler).
4. Utiliser « Vérifier auprès de Stripe ». En cas de refus, résoudre les conditions
   affichées avec Stripe sans modifier artificiellement les données ni contourner les contrôles.
5. Faire confirmer par les responsables la provenance de fonds propres non dus
   à des tiers, le plafond total et les frais du circuit. L’API ne fournit pas ici
   de devis de frais garanti ; la réserve approuvée reste nécessaire et les frais
   réellement constatés sont rapprochés après le versement.
6. Activer volontairement ENABLE_PAYOUT_TEST et OWN_FUNDS_APPROVED, un budget
   suffisant et les responsables UUID dans le fichier de politique persistant,
   selon les commandes VPS déjà décrites. Recharger uniquement l’image approuvée.
7. Se reconnecter, vérifier banque masquée, montant et libellé puis confirmer
   manuellement le virement. Stripe peut refuser 0,50 EUR selon le compte/circuit :
   le montant n’est jamais augmenté automatiquement. Le libellé affiché par la
   banque n’est pas garanti même lorsqu’il est accepté comme demandé par Stripe.
8. Attendre la confirmation du prestataire, puis rapprocher le relevé bancaire.
   Tout succès conserve le verrou, même en cas de changement ultérieur de banque ou de mode.

Les commandes VPS existantes restent la procédure d’activation des flags. Aucun
appel POST de paiement n’est exécuté par une migration, un build ou une release.
Si une ancienne demande Connect est en PRECHECK_FAILED sans aucun appel financier,
un responsable peut approuver la nouvelle portée Direct par la route de reprise
exceptionnelle ; l’ancienne portée et la clé sont auditées. Une demande incertaine,
déjà soumise ou réussie ne peut pas être renouvelée ou réinitialisée.

## Environnements et activation

Tous les contrôles sont indépendants des paiements voyageurs. Aucune activation
ou exécution automatique au démarrage, aux migrations, builds ou déploiements.

| Variable serveur | Défaut | Usage |
| --- | --- | --- |
| ENABLE_PAYOUT_TEST | false | Autorisation dédiée du test |
| ENABLE_PAYOUTS | false | Versements ordinaires uniquement ; reste false et n’est pas une condition du test dédié |
| ENABLE_STRIPE_PAYMENTS | false | Protection Stripe existante, impérative |
| PAYOUT_TEST_OWN_FUNDS_APPROVED | false | Approbation explicite du financement par fonds propres |
| PAYOUT_TEST_BUDGET_CENTS | 0 | Plafond global des montants et réserves de frais |
| PAYOUT_TEST_MAX_FEE_CENTS | 0 | Réserve de frais par demande, selon tarification approuvée |
| PAYOUT_TEST_APPROVER_IDS | vide | UUID des comptes de rôle admin explicitement habilités à superviser et approuver les bénéficiaires |

Local (`APP_ENV=development`) : simulation uniquement, même si d’autres flags
sont activés. Staging : Stripe test seulement, aucune clé live. Production : Stripe
live seulement, tous les contrôles requis. Une simulation en production est refusée.
Les contrôles existants de `config.js` restent inchangés.

Le test possède une politique indépendante : `ENABLE_PAYOUT_TEST`, paiements
Stripe actifs dans le bon mode, approbation des fonds propres, budget suffisant
pour 50 centimes + réserve de frais et au moins un responsable désigné. Les
permissions bancaires, contrôles Connect, session récente et verrou restent
ensuite obligatoires. `ENABLE_PAYOUTS=false` ne bloque pas cette opération limitée
et ne devient jamais true du fait de son activation. Les routes ordinaires
`POST /api/admin/payouts` restent bloquées, y compris si le test dédié est autorisé.

Procédure d’activation Production (à effectuer séparément, **pas pendant le développement**) :

1. Valider le circuit, les fonds propres, les frais, le compte financier source et
   la politique comptable avec les responsables GINOT-IMMO SAS. Aucune imputation
   comptable ni aucun traitement TVA n’est inventé par le logiciel.
2. Faire vérifier le compte et la banque par Stripe, choisir un circuit EUR et,
   en Connect uniquement, vérifier la configuration manuelle existante. Ne pas modifier
   automatiquement la fréquence du compte principal. Ne pas utiliser une banque en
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
7. Activer explicitement les flags dédiés requis, **sans activer ENABLE_PAYOUTS**.
   Cela n’envoie rien ; l’utilisateur doit
   encore se reconnecter (JWT signé de moins de 5 minutes), ouvrir la confirmation,
   vérifier montant, banque masquée et libellé puis cliquer « Confirmer le virement ».
8. Attendre la confirmation Stripe et vérifier la concordance avec le relevé bancaire.
   Le libellé est demandé à Stripe ; sa présentation finale par la banque n’est pas garantie.

## Données et verrou définitif

Migrations additives : `046_payout_verification.sql` puis `047_payout_verification_direct.sql`, aucune migration historique modifiée.

- `payout_verification_permissions` : bénéficiaire, banque, compte connecté/externe,
  approbateur, environnement, références de financement et comptabilité.
- `payout_verification_tests` : une demande par bénéficiaire Superhôte (admin)/environnement, montant et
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

Toutes les routes suivantes exigent un profil Superhôte (rôle admin) actif et vérifié ; les mutations
sont limitées à 8 requêtes/15 minutes par utilisateur. Les montants libres, bénéficiaires
et champs inattendus sont refusés sur les demandes de virement.

- GET `/api/admin/payout-verification` : compte masqué, droit et état courant.
- GET `/api/admin/payout-verification/principal-account` : compte propre et destinations masquées lisibles, approbateurs seulement, sans choix automatique.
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
en utilisant `isSuperhostUser` et `superhostRole='admin'` de `config.js`.
**Superhôte est une appellation fonctionnelle, pas un nouveau rôle technique.**
Les rôles `host` et `user`, l’ancienne valeur `superhost`, les comptes désactivés
et les comptes sans e-mail vérifié sont refusés par ce module. Aucun rôle n’est
déduit d’une adresse e-mail, des données envoyées par le frontend ou du JWT.

| Droit | Condition supplémentaire |
| --- | --- |
| A. Consulter sa configuration, vérifier sa banque, rapprocher sa demande | Identité connectée : aucune sélection d’un autre bénéficiaire dans ces routes |
| B. Exécuter son virement de vérification | Permission bancaire explicite, banque personnelle, approbateur actuellement habilité, mode/environnement, flags, session récente, plafond et contrôles Stripe |
| C. Superviser les demandes d’autres bénéficiaires | UUID dans `PAYOUT_TEST_APPROVER_IDS`, en plus du rôle privilégié actif et vérifié |
| D. Autoriser les bénéficiaires et rattachements Stripe | Même habilitation explicite ; cible de rôle admin active et vérifiée, banque appartenant à la cible |
| E. Autoriser exceptionnellement une nouvelle tentative | Même habilitation explicite ; uniquement les pré-échecs sans mouvement déjà autorisés par le service |

Le rôle `admin` seul ne donne donc **ni autorisation de virement ni droit de
supervision bancaire inter-comptes**. Un administrateur bénéficiaire peut consulter
son compte sans appartenir à la liste des approbateurs. Le frontend ne charge le
tableau de supervision que si l’API annonce `canSupervise=true`, et masque les
actions de configuration/reprise selon `canApprove` et `canAuthorizeRetry`.

Les champs historiques `superhost_id` restent inchangés : ils désignent ici le
bénéficiaire, de rôle `admin`. Leur nom n’est pas un contrôle de rôle. Aucun changement de rôle ni
aucune migration des données existantes n’est nécessaire. Les permissions enregistrées
par un approbateur `admin` actif, vérifié et désigné sont reconnues, sans permettre
à un administrateur non désigné de s’accorder lui-même cette autorisation.

L’API distingue les motifs d’inéligibilité : banque manquante, absence d’autorisation
explicite, absence de rattachement Stripe, virement désactivé et test déjà effectué.
Le contrôle de lecture personnel ne renvoie plus « Superhôte autorisé requis »
pour un administrateur actif et vérifié.

Le module ne gère pas l’onboarding d’un nouveau compte Connect. Selon le mode,
configurer la banque du compte principal ou le compte connecté existant via Stripe
avant toute activation réelle. Les tests emploient
des mocks et PostgreSQL isolé, jamais les bases métier ni les clés live.

## Fichiers concernés

- [Migration additive](../server/migrations/046_payout_verification.sql)
- [Migration des modes Direct et Connect](../server/migrations/047_payout_verification_direct.sql)
- [Configuration serveur dédiée](../server/payout-verification-config.js)
- [Adaptateur Stripe](../server/payout-verification-provider.js)
- [Service, états et routes](../server/payout-verification.js)
- [Tests isolés](../server/payout-verification.test.js)
- [Tests Direct, SDK installé et webhooks principaux](../server/payout-verification-direct.test.js)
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
- Suite Node.js avec Direct et Connect : 67 tests, zéro échec et zéro test ignoré.
- Outil de conservation VPS : 10 tests Python standard, sans accès VPS ni appel financier.
- Cas ajoutés : accès du profil Superhôte via admin uniquement, refus de l’ancienne valeur superhost et des autres profils ou comptes inactifs/non vérifiés,
  permissions bancaires séparées, supervision réservée, approbateur admin, isolation et conservation du rôle admin.
- Compilation TypeScript/Vite, audit npm de production, contrôle du diff,
  validation Compose et construction de l’image Docker Node.js 24.
- Vérification navigateur sur une base UI dédiée : banque masquée, confirmation
  explicitement simulée, réussite, verrou après actualisation et affichage mobile
  de 390 px sans débordement. Zéro écriture financière créée par la simulation.
- Parcours Direct validé sur Staging isolé avec Stripe mocké : rattachement au compte
  principal, choix explicite de la destination 2836, revue du RIB et vérification ;
  aucun payout exécuté depuis le navigateur, aucun Transfer et aucune écriture financière.
  Le serveur Staging distant et le compte Stripe réel n’ont pas été modifiés ou validés par cet essai.
- Aucun virement réel, aucune modification Staging/Production, aucun commit/push.

La compatibilité du compte Stripe réel (montant minimum, droits sur les versements
manuels, frais et libellé) devra être validée avant activation ; elle n’est pas
prétendue acquise par les mocks ou par la simulation locale.

## Audit du profil Superhôte dans les autres modules

La référence métier est désormais explicite : `admin` = Superhôte. Aucun rôle en
base, contrainte SQL ou migration historique n’est modifié par ce correctif.

| Zone auditée | Constat et traitement |
| --- | --- |
| `payout-verification` | Corrigé : bénéficiaires, approbateurs, gardes API et destinataires SQL des alertes exigent admin actif/vérifié. Les droits financiers restent distincts et explicites. |
| `src/App.tsx` | Corrigé : le menu fonctionnel Superhôte se fonde uniquement sur admin. Suppression des droits UI déduits de l’ancien rôle superhost et d’une adresse e-mail particulière. |
| Paiements du compte / informations du compte | Corrigé : les panneaux de versements personnels reconnaissent host ou admin ; un Superhôte admin n’est plus présenté comme non-hôte. Aucun accès bancaire inter-comptes ajouté. |
| `config.js`, calendriers, messagerie et middleware privilégié général | Héritage identifié : `privilegedRoles`/`isPrivilegedUser` acceptent encore admin et l’ancienne valeur superhost. Ils restent une compatibilité historique hors du module financier corrigé. Leur restriction globale nécessite un changement dédié et les tests de tous ces modules ; aucune conversion automatique de compte. |
| Choix / affectation d’hôte dans `server/index.js` | Incohérence identifiée : les listes explicites de rôles incluent superhost mais pas admin, alors que le contrôle administratif général accepte admin. À aligner dans un changement dédié au rattachement des annonces. |
| Suppression de comptes dans `server/index.js` | Incohérence identifiée : une protection spécifique nomme superhost, et ne constitue pas une protection uniforme de tous les comptes admin. Ne pas utiliser cette route pour nettoyer les rôles. |
| Liste des hôtes de tarification | Incohérence identifiée : liste explicite user/superhost/admin sans host. Ne change pas l’autorisation des virements. |
| Anciennes migrations et type `AccountProfile` | La valeur historique superhost reste représentable pour lire les données existantes ; elle ne confère pas d’accès au module des virements. Les anciennes migrations ne doivent pas être réécrites. |

Les tests du module de virements créent désormais leurs bénéficiaires et responsables
avec le rôle admin, sans créer de compte de rôle superhost. Les valeurs héritées
sont seulement testées comme entrées refusées de la politique pure. Les données
bancaires, autorisations, historiques et verrous existants restent attachés aux mêmes UUID.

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
2. Réinjecte uniquement ses six variables dans le .env, en gardant les autres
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
    paymentsEnabled: true, ownFundsApproved: true, budgetCents: 50, maxFeeCents: 0,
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
```

Les valeurs entre chevrons sont à remplacer par des valeurs réellement approuvées,
pas à copier littéralement. Le budget doit couvrir au moins 50 + la réserve de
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
