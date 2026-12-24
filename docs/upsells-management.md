# Gestion des prestations supplémentaires

## Catalogue par logement

Chaque logement peut disposer de prestations réutilisables dans l’éditeur **Tarifs et frais**. Une prestation possède un nom, une catégorie, un prix en centimes, une unité de facturation, des quantités min/max, un état actif et un mode de validation (`auto`, `host_approval`, `on_request`). Les catégories couvrent l’arrivée/départ, la restauration, le confort, le transport et les expériences.

La migration `030_upsell_management.sql` enrichit `listing_services` sans créer de deuxième catalogue. Elle ajoute les champs de description, photo, disponibilité, délai minimum, canaux de vente et métadonnées. Aucun prix fictif n’est inséré.

## Moteur tarifaire

Les prestations obligatoires sont intégrées par le moteur tarifaire. Les prestations facultatives doivent être explicitement sélectionnées par le voyageur. Les commissions sont déterminées par la politique de commission existante ; elles ne sont pas recalculées dans l’interface.

## Commandes

La table `listing_service_orders` fournit le socle idempotent des commandes futures : réservation, voyageur, quantité, prix validé côté serveur, statuts de paiement et de réalisation, clé d’idempotence et rattachement Stripe. La création de commandes et leur paiement Stripe doivent être activés avec les routes métier dédiées avant toute commercialisation en production.

## Déploiement

Appliquer la migration avec le mécanisme standard `npm run db:migrate` sur une base isolée en staging. Vérifier les droits hôte, la disponibilité réelle et les snapshots avant d’activer des prestations obligatoires en production.
