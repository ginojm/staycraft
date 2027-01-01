# Versements et gestion financière mensuelle — FoyalStays

## Résultats de validation locale — 31 décembre 2026

- Trois exécutions complètes finales : **77/77 tests réussis** à chaque fois,
  aucun test ignoré, Node.js **24.24.0**, PostgreSQL **17.12** isolé.
- Tests Python des politiques de déploiement : **10/10** réussis.
- `npm run build`, `docker compose build app`, `docker compose config --quiet`
  et `git diff --check` : réussis. Audit production : **0 vulnérabilité**.
- Les avertissements non bloquants du build concernent la taille du bundle
  et les directives de la bibliothèque d'icônes.
- Recette navigateur Docker isolée : Superhôte, 3 réservations ; hôte, ses 2
  seules réservations, aucun contrôle administratif ni donnée de l'autre hôte.
- À 390 px : aucun débordement horizontal de la page ; tableau contenu et
  modale de détail dans le viewport avec les 17 champs de montants.
- Émission du relevé hôte depuis la modale de confirmation, présence dans
  l'historique, téléchargement après redémarrage, PDF/version/SHA-256 conservés.
- Application locale reconstruite et relancée sur `http://localhost:8080` ;
  recette séparée sur `http://localhost:8084`, avec données **TEST** uniquement.
  Les deux contrôles de santé répondent `ok / connected`.
- Migrations 049–052 appliquées localement ; aucun fichier `.env` réel modifié,
  aucune donnée métier supprimée, aucun changement de rôle, aucun virement réel.
- Branche `develop`, changements non commités. Aucun push ni déploiement distant.

## Utilisation

Le rôle technique `admin` est le Superhôte. Le menu **Versements** est accessible
aux comptes `admin` et `host` actifs et vérifiés. Un voyageur n'a aucun accès API.
Le Superhôte dispose aussi de cette vue dans Paramètres > Versements.

1. Choisir le mois d'encaissement (mois courant par défaut). Le fuseau est
   **America/Martinique**. Les dates de séjour sont affichées séparément.
2. Affiner par hôte (administration), logement, dates, paiement, versement,
   canal, moyen de paiement et recherche. Le tri et la pagination portent sur
   l'ensemble des résultats filtrés ; CSV/PDF comprennent toutes leurs lignes.
3. Ouvrir une réservation pour sa ventilation complète. Les groupes de colonnes
   évitent de juxtaposer tous les montants dans le tableau principal.
4. Les valeurs **À vérifier** sont inconnues ou insuffisamment justifiées : elles
   ne valent pas zéro. Une synthèse incomplète ne doit pas servir à un virement.
5. Dans Vue d'ensemble, **Rapprocher avec Stripe** ne fait que lire les paiements,
   remboursements, frais, soldes et payouts. Une connexion récente est nécessaire.
6. Après contrôle du relevé bancaire, enregistrer la réception d'un payout payé.
   Les quatre derniers caractères d'un IBAN ne sont jamais une preuve de réception.
7. Dans Versements aux hôtes, rapprocher une ligne de versement existante avec
   sa réservation, son montant réellement reçu et sa référence bancaire.
8. Dans Fiscalité, conserver les justificatifs puis enregistrer les reversements
   de taxe de séjour et leur période de rattachement. Cette action ne paie rien.

### Configurer une répartition

Le bouton **Configurer un logement** crée une version prospective, associée au
véritable contrat et au propriétaire de ce logement. Renseigner :

- Modèle commercial réellement applicable : bail à loyer variable ou commission
  explicitement autorisée par le contrat. L'interface n'accorde aucun mandat.
- Référence du contrat, date de prise d'effet, bénéficiaires du ménage, du linge
  et des prestations ; indiquer « non facturé » seulement si le prix est nul.
- Pour les commissions hôte : taux de TVA et redevable réellement validés.
  Aucun taux réglementaire n'est proposé par défaut, notamment en Martinique.
- Facturation mensuelle distincte uniquement si le contrat la justifie.

Les paramètres tarifaires restent dans Tarification ; les baux dans Facturation
et baux. La version sélectionnée et le bail applicable sont figés avec le devis.
Une modification ultérieure ne recalcule pas une réservation historique. Les
anciens dossiers sans version ne sont pas enrichis à partir du contrat actuel.
Lorsqu'aucun bénéficiaire historique n'a été figé, le dossier reste visible au
Superhôte avec « Hôte historique à identifier » ; le propriétaire actuel n'est
pas présumé être le bénéficiaire passé et n'acquiert pas l'accès à ces données.

### Documents

**Prévisualiser PDF** est sans émission. **Générer le récapitulatif financier
mensuel / mon récapitulatif mensuel** fige le mois entier et son périmètre hôte,
indépendamment des filtres de recherche et de logement. Un relevé peut expliquer
des anomalies ; il ne constitue jamais une facture ou un ordre de paiement.

Une demande répétée rend le même document. L'historique propose le PDF et un
dossier ZIP comprenant le relevé et les factures/avoirs effectivement associés
au snapshot de ce document. Aucun e-mail n'est envoyé automatiquement.
Le dossier individuel d'un hôte ne divulgue pas les factures voyageurs : il
contient ses propres pièces mensuelles. Le dossier global des factures voyageurs
reste réservé au Superhôte.

**Générer la facture mensuelle** est réservé au Superhôte, pour un hôte sélectionné,
une période terminée, des commissions mensuelles contractuellement autorisées,
des paiements complets et rapprochés, une TVA/redevable documentés et une adresse
destinataire. Les mêmes commissions ne peuvent être refacturées. Pour un bail,
le document est un relevé de loyer variable : pas une facture de commission.
La société ne se facture pas à elle-même. La séquence centrale existante est
utilisée ; les factures voyageurs ne sont pas régénérées par ce module.

### Remboursements et clôture

Les remboursements ne sont pas répartis arbitrairement au prorata sur le net
hôte. Depuis le détail d'une réservation, le Superhôte peut saisir une ventilation
adossée à un avoir émis et correspondant à cette réservation, au remboursement,
à sa TVA et à sa taxe. Le total doit concorder en centimes et respecter les droits
initiaux. Les cas non représentables par cette ventilation (plusieurs pièces,
TVA de commission à corriger séparément, ajustements complexes) restent bloqués
pour revue comptable ; aucun montant n'est inventé pour les rendre éligibles.

**Clôturer la période** concerne le mois entier, toutes les propriétés. Seul un
mois terminé, sans incohérence ni configuration manquante, peut être clôturé.
L'état financier, les identités et les références sont conservés sans possibilité
de modification/suppression. Les vues des mois clôturés utilisent cet état figé,
avec les restrictions de chaque hôte. Les consultations sur une période libre
restent une lecture du journal courant, distincte de l'état clôturé.

Un remboursement tardif apparaît à sa date effective, par exemple en mars pour
une réservation encaissée en janvier. Il ne réécrit ni janvier clôturé ni le PDF
déjà émis. Sa ventilation et ses pièces rectificatives doivent être approuvées.
Les écritures génériques `adjustment` non qualifiées sont signalées ; elles ne
sont pas automatiquement imputées à un hôte. La clôture ne déclenche aucun virement.

## Sources et règles comptables

Ce module est une **projection** des moteurs existants, pas un second moteur de
tarification, d'encaissement ou de virement.

| Source | Usage |
| --- | --- |
| payment_transactions | Paiements réellement confirmés, complets ou partiels |
| payment_refunds | Remboursements réussis, rapprochés par identifiant fournisseur |
| reservation_pricing_snapshots | Montants HT, taxes, commissions et devis d'origine |
| reservation_addons / listing_service_orders | Prestations du devis / commandes distinctes à rapprocher |
| pricing_platform_settings / pricing_commission_policies / listing_pricing_rules | Utilisés uniquement par le calcul tarifaire existant |
| tourist_tax_rules | Utilisées par le devis, jamais réinterprétées au reporting |
| financial_transactions | Frais Stripe et signalement des ajustements existants |
| commercial_leases | Contrat, taux, assiette et validations réellement applicables |
| owner_revenue_statements | Relevés de baux existants, jamais présumés être un paiement |
| billing_invoices / billing_invoice_lines | Pièces émises, séquence centrale, avoirs |
| billing_legal_entity_versions | Identité réelle utilisée lors de l'émission |
| payouts | Enregistrements manuels, non assimilés à une réception bancaire |

Tous les montants calculés sont des centimes entiers, avec contrôle d'entier sûr
et multiplication/arrondi rationnels via BigInt. Aucun calcul financier n'est
délégué au navigateur. Les arrondis de ventilation sont réconciliés avec le total
exact du devis existant, sans changer le prix payé.

- **Commission** : le brut hôte exclut déjà taxe et commission voyageur. On ne
  les déduit pas de nouveau. Seuls les services attribués à l'hôte entrent dans
  son brut ; les services conservés par la société n'en sont donc pas déduits
  une seconde fois. Commission hôte et TVA à sa charge sont déduites une fois.
- **Bail** : le loyer est calculé par la fonction commune aux relevés existants,
  selon l'assiette hébergement/exploitation HT ou TTC. Il n'est jamais nommé
  commission. Les recettes d'exploitation comprennent les annexes contractuelles.
- Les « recettes propres identifiées HT » sont une ventilation de gestion, pas
  une détermination automatique du chiffre d'affaires reconnu en comptabilité.
  En bail, le loyer dû est une charge ; le brut des ventes reste distinct de la
  marge conservée après cette charge.
- La TVA provient du snapshot fiscal, non d'un taux uniforme lu au moment du
  rapport. Les anciens devis contenant une TVA de commission déjà intégrée et
  une ventilation ambiguë sont signalés, jamais réécrits.
- Le net éligible exige un encaissement complet et une répartition validée. Les
  acomptes sans ventilation documentée bloquent l'attribution et la clôture.
- Une réservation terminée, confirmée, gratuite ou importée iCal n'est jamais
  à elle seule une preuve d'encaissement ou de virement.
- Une commande de prestation postérieure marquée payée, mais sans rapprochement
  financier complet, est signalée séparément et bloque la clôture : elle n'est
  ni ignorée dans les contrôles ni ajoutée deux fois au devis. Les encaissements
  ne sont certifiés que par leurs transactions effectives.

## Rapprochement Stripe

Le module lit les sessions/PaymentIntents/charges, leur balance transaction et les
remboursements paginés. Il vérifie mode, EUR, capture, montant et rattachement.
Il conserve une observation minimale sans numéro bancaire complet ni clé secrète.
Les frais proviennent de la balance transaction, pas d'un pourcentage estimé.
Un paiement déjà confirmé n'est pas annulé si la lecture complémentaire échoue :
le dossier reste à rapprocher. Le contrôle complémentaire est aussi tenté après
la réconciliation Checkout existante. Les webhooks restent soumis aux vérifications
cryptographiques et de mode de l'application.

Les événements de litige et remboursement déclenchent une relecture des charges
déjà rattachées. Un litige bloque l'éligibilité. Les notifications payout du
compte principal actualisent les observations connues ; un échec tardif empêche
de compter la réception comme définitivement acquise, sans effacer sa preuve.

Distinctions : encaissement voyageur ≠ disponibilité Stripe ≠ payout plateforme
≠ droit contractuel hôte ≠ virement bancaire hôte. Aucun rapprochement arbitraire
d'un paiement individuel avec un payout manuel. Le rapprochement manuel exige
la preuve externe du mouvement, pas seulement la ligne `payouts.status='paid'`.

Références : [charges Stripe](https://docs.stripe.com/api/charges/retrieve),
[balance transactions](https://docs.stripe.com/api/balance_transactions/object),
[payouts](https://docs.stripe.com/api/payouts/list).

## API

Toutes les routes sont sous `/api/finance`, authentifiées, avec contrôle serveur
du rôle et du bénéficiaire. Les écritures administratives exigent une connexion
de moins de 15 minutes. Aucune de ces routes ne crée de mouvement Stripe.

| Méthode / route | Fonction |
| --- | --- |
| GET /overview | Synthèse, graphiques, réservations, pagination, contrôles |
| GET /reservations/:id | Détail dans le périmètre autorisé et la période |
| GET /export.csv | Tous les résultats filtrés ; montants en centimes EUR |
| GET /preview.pdf | Aperçu non émis, multipage |
| GET /contracts | Versions contractuelles autorisées |
| POST /contracts | Nouvelle version prospective, administration |
| POST /reconcile | Lecture Stripe, 200 paiements maximum par période |
| GET /documents | Historique du mois et du bénéficiaire autorisé |
| POST /documents | Émission idempotente statement/invoice, confirmation explicite |
| GET /documents/:id/pdf | PDF protégé du document figé |
| GET /documents/:id/archive | ZIP protégé des pièces applicables, 64 Mo maximum |
| POST /close | Clôture globale, contrôle et snapshot immuable |
| POST /refunds/allocate | Ventilation approuvée avec avoir concordant |
| POST /bank-receipts | Preuve de réception bancaire d'un payout principal payé |
| POST /tax-remittances | Justificatif de taxe effectivement reversée |
| POST /settlements/confirm | Rapprochement d'un versement hôte déjà réalisé |

Filtres : `month=YYYY-MM`, `start/end`, `ownerId` (administration), `listingId`,
`paymentStatus`, `payoutStatus`, `channel`, `method`, `search`, `sort`, `direction`,
`page/pageSize`. Une période libre ne dépasse pas 366 jours. Une identité d'hôte
non autorisée est refusée ; un document/réservation d'autrui répond 404.

## Migration et fichiers

La migration additive [049](../server/migrations/049_monthly_financial_reporting.sql)
ajoute les versions contractuelles, allocations figées, observations et preuves,
documents, couverture de facturation, clôtures et audit. Elle ajoute les champs
de confirmation de paiement **sans inventer de date historique**. Elle ne modifie
ni montant, ni snapshot, ni rôle existant. Les anciennes dates techniques ne sont
qu'une aide à la recherche tant que le prestataire n'a pas été rapproché.

[050](../server/migrations/050_financial_reporting_indexes.sql) ajoute les index
de lecture pour les périodes, paiements et rapprochements à grande échelle.
[051](../server/migrations/051_financial_evidence_integrity.sql) interdit la
réutilisation d'un avoir pour plusieurs ventilations et conserve les versions
successives des observations du prestataire, y compris les échecs tardifs.
[052](../server/migrations/052_monthly_document_renderings.sql) conserve les
octets PDF, la version de rendu et leur SHA-256. Un téléchargement ultérieur
rend le fichier émis, même après évolution du code de mise en page.

Des triggers interdisent les modifications/suppressions des nouveaux historiques
et des factures déjà émises. Le test existant de suppression a été adapté pour
utiliser un nouveau brouillon : on ne remet plus une facture émise en brouillon.

Fichiers de cette refonte :

- [Écran](../src/Payouts.tsx), [styles](../src/payouts.css), [menu hôte/admin](../src/App.tsx).
- [API](../server/financial-routes.js), [projection](../server/financial-reporting.js),
  [allocation](../server/financial-allocation.js), [loyer commun](../server/contract-rent.js).
- [Rapprochement](../server/financial-stripe-reconciliation.js),
  [documents/CSV/ZIP](../server/monthly-financial-documents.js), [PDF commun](../server/invoice-pdf.js).
- [Enregistrement / Checkout / webhooks](../server/index.js),
  [snapshot du devis](../server/pricing-engine.js), [baux existants](../server/billing.js).
- [Ancienne API de versements](../server/payouts.js), [paiements du compte](../server/account-payments.js).
- [Tests unitaires](../server/financial-reporting.test.js),
  [tests d'intégration](../server/financial-reporting.integration.test.js),
  [test de conservation des factures](../server/legal-entities.integration.test.js).

Les modifications préexistantes de messagerie et de vérification bancaire sont
conservées. Aucune nouvelle variable d'activation financière n'est nécessaire.
`ENABLE_PAYOUTS` n'est pas activé ; les variables de vérification bancaire restent
indépendantes et désactivées par défaut. Aucun fichier `.env` réel n'est modifié.

## Validation locale et staging

1. Sauvegarder selon la procédure normale ; appliquer les migrations avec le
   service applicatif habituel. Ne pas modifier une migration déjà appliquée.
2. Garder Stripe exclusivement en mode test en staging. Conserver versements
   ordinaires et tests financiers désactivés pendant cette recette.
3. Sur une base de recette isolée, créer deux hôtes et un administrateur vérifiés,
   des contrats explicites et des réservations de test clairement identifiées.
4. Vérifier l'absence de fuite avec filtres, IDs directs, CSV, PDF, ZIP et accès
   aux documents. Changer le propriétaire d'une annonce et vérifier que les
   droits financiers historiques restent au bénéficiaire du snapshot.
5. Contrôler un acompte, un paiement complet, un remboursement et son avoir,
   les différents responsables des prestations et les taux fiscaux validés.
6. Rapprocher Stripe en lecture seule. Comparer montants et frais dans le
   Dashboard ; tester les notifications dupliquées et un litige en mode test.
7. Prévisualiser puis émettre un relevé et une facture justifiée. Répéter : même
   identifiant, même PDF et aucune consommation supplémentaire de la séquence.
8. Clôturer un mois terminé. Ajouter un remboursement tardif dans sa période
   effective : le mois clôturé et les documents déjà émis restent inchangés.
9. Vérifier bureau et mobile, les deux profils, recherche, tri et pagination.

Commandes de validation : `npm test` sur un PostgreSQL 17 isolé avec Node.js 24,
`npm run build`, `docker compose build app`, `docker compose config --quiet`,
`git diff --check`. Ne jamais donner l'URL d'une base métier aux tests.

Les tests d'intégration créent une base temporaire dédiée, appliquent toutes les
migrations et la suppriment après le test. Stripe est intégralement simulé ; les
méthodes de création de payout/Transfer lèvent une erreur si elles sont appelées.
Aucun déploiement, encaissement ou virement réel n'est nécessaire à cette recette.
