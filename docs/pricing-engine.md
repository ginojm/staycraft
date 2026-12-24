# Moteur tarifaire et financier StayCraft

## Source de vérité

Le module `server/pricing-engine.js` est l’unique source de calcul pour les devis de réservation. Il travaille en centimes entiers et produit un devis immuable contenant :

- le détail par nuit et la règle appliquée ;
- les services et options validés côté serveur ;
- la commission voyageur/hôte et sa base ;
- la taxe de séjour et la règle fiscale utilisée ;
- les totaux voyageur et revenu hôte.

`POST /api/pricing/quote` expose ce calcul à l’interface authentifiée. `POST /api/bookings` réutilise le même calcul dans la transaction qui crée le draft Stripe. Le montant transmis à Stripe est donc le montant du devis serveur, jamais un montant fourni par le navigateur.

## Activation progressive des commissions

La migration `029_pricing_engine.sql` crée une configuration globale inactive (`pricing_platform_settings.enabled = false`). Cette valeur n’active aucune nouvelle commission. Tant qu’aucune politique n’est activée, le comportement historique du produit est conservé : frais voyageur de 12 % sur le logement et les options, sans commission hôte.

Les politiques activées sont sélectionnées dans l’ordre suivant :

1. annonce ;
2. hôte ;
3. plateforme.

La période de validité est contrôlée par date. Une modification ne réécrit jamais les snapshots déjà associés à une réservation.

## Taxe touristique

Aucune taxe réelle n’est insérée par la migration. Une annonce dont `listing_tax_profiles.enabled` vaut `true` doit pointer vers une règle `tourist_tax_rules` validée et datée. Sinon le devis échoue explicitement avec une erreur de configuration. Cela évite d’inventer un montant pour une commune de Martinique ou une autre collectivité.

Les règles portent notamment la commune, le code INSEE, la catégorie, le classement, le plafond, les exemptions, le bénéficiaire, les dates de validité et la source documentaire.

## Snapshot et comptabilité

Après création de la réservation, `reservation_pricing_snapshots` conserve les entrées, les lignes par nuit et tous les montants calculés. `financial_transactions` reçoit des lignes idempotentes pour le montant voyageur, les commissions et la taxe. Les clés `pricing:<reservation>:<kind>` empêchent les doublons lors d’un retry webhook ou d’un redémarrage.

Les fonds Stripe continuent d’être encaissés comme aujourd’hui. Cette migration ne crée pas de compte Connect et n’active pas de reversement automatique.

## Déploiement

1. Déployer le code sur Staging.
2. Exécuter `npm run db:migrate` contre une base de test isolée puis Staging.
3. Vérifier le devis de référence : 4 nuits à 100 €, ménage 60 €, 2 voyageurs, commission voyageur 12 %, taxe 2 € par adulte et par nuit = **524,00 €**.
4. Créer et valider les politiques de commission et les règles de taxe avec leurs dates et leurs sources.
5. Activer les politiques séparément après validation métier.
6. Contrôler les snapshots et les écritures financières avant l’ouverture des nouvelles réservations.

Ne pas modifier les migrations historiques et ne pas renseigner de valeur fiscale sans source officielle validée.
