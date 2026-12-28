-- Official source: https://geo.api.gouv.fr/departements/972/communes
-- Only an exact commune name + FR + empty/known postal code is unambiguous.
-- Never change financial snapshots, periods, rates, or another valid INSEE code.
WITH official(name,code,postal_codes) AS (VALUES
('L''Ajoupa-Bouillon','97201',ARRAY['97216']::text[]),
('Les Anses-d''Arlet','97202',ARRAY['97217']::text[]),
('Basse-Pointe','97203',ARRAY['97218']::text[]),
('Le Carbet','97204',ARRAY['97221']::text[]),
('Case-Pilote','97205',ARRAY['97222']::text[]),
('Le Diamant','97206',ARRAY['97223']::text[]),
('Ducos','97207',ARRAY['97224']::text[]),
('Fonds-Saint-Denis','97208',ARRAY['97250']::text[]),
('Fort-de-France','97209',ARRAY['97200','97234']::text[]),
('Le François','97210',ARRAY['97240']::text[]),
('Grand''Rivière','97211',ARRAY['97218']::text[]),
('Gros-Morne','97212',ARRAY['97213']::text[]),
('Le Lamentin','97213',ARRAY['97232']::text[]),
('Le Lorrain','97214',ARRAY['97214']::text[]),
('Macouba','97215',ARRAY['97218']::text[]),
('Le Marigot','97216',ARRAY['97225']::text[]),
('Le Marin','97217',ARRAY['97290']::text[]),
('Le Morne-Rouge','97218',ARRAY['97260']::text[]),
('Le Prêcheur','97219',ARRAY['97250']::text[]),
('Rivière-Pilote','97220',ARRAY['97211']::text[]),
('Rivière-Salée','97221',ARRAY['97215']::text[]),
('Le Robert','97222',ARRAY['97231']::text[]),
('Saint-Esprit','97223',ARRAY['97270']::text[]),
('Saint-Joseph','97224',ARRAY['97212']::text[]),
('Saint-Pierre','97225',ARRAY['97250']::text[]),
('Sainte-Anne','97226',ARRAY['97227']::text[]),
('Sainte-Luce','97227',ARRAY['97228']::text[]),
('Sainte-Marie','97228',ARRAY['97230']::text[]),
('Schœlcher','97229',ARRAY['97233']::text[]),
('La Trinité','97230',ARRAY['97220']::text[]),
('Les Trois-Îlets','97231',ARRAY['97229']::text[]),
('Le Vauclin','97232',ARRAY['97280']::text[]),
('Le Morne-Vert','97233',ARRAY['97226']::text[]),
('Bellefontaine','97234',ARRAY['97222']::text[])
), candidates AS (
  SELECT p.listing_id,row_to_json(p)::jsonb AS before_state,o.code FROM listing_tax_profiles p
  JOIN listings l ON l.id=p.listing_id JOIN official o ON lower(trim(p.commune))=lower(o.name)
  WHERE p.country_code='FR' AND l.country='France' AND lower(trim(l.city))=lower(o.name)
    AND (p.code_insee IS NULL OR trim(p.code_insee)='' OR p.code_insee=ANY(o.postal_codes))
    AND p.code_insee IS DISTINCT FROM o.code
    AND NOT EXISTS (SELECT 1 FROM official other_commune WHERE other_commune.code=p.code_insee)
), corrected AS (
  UPDATE listing_tax_profiles p SET code_insee=c.code,department='972',region='02',updated_at=now()
  FROM candidates c WHERE p.listing_id=c.listing_id RETURNING p.*
)
INSERT INTO pricing_configuration_history(entity_type,entity_id,before_state,after_state)
SELECT 'tax_profile',c.listing_id,c.before_state,row_to_json(p)::jsonb || '{"correction_reason":"044_official_commune_reference"}'::jsonb
FROM candidates c JOIN corrected p ON p.listing_id=c.listing_id;

WITH official(name,code,postal_codes) AS (VALUES
('L''Ajoupa-Bouillon','97201',ARRAY['97216']::text[]),
('Les Anses-d''Arlet','97202',ARRAY['97217']::text[]),
('Basse-Pointe','97203',ARRAY['97218']::text[]),
('Le Carbet','97204',ARRAY['97221']::text[]),
('Case-Pilote','97205',ARRAY['97222']::text[]),
('Le Diamant','97206',ARRAY['97223']::text[]),
('Ducos','97207',ARRAY['97224']::text[]),
('Fonds-Saint-Denis','97208',ARRAY['97250']::text[]),
('Fort-de-France','97209',ARRAY['97200','97234']::text[]),
('Le François','97210',ARRAY['97240']::text[]),
('Grand''Rivière','97211',ARRAY['97218']::text[]),
('Gros-Morne','97212',ARRAY['97213']::text[]),
('Le Lamentin','97213',ARRAY['97232']::text[]),
('Le Lorrain','97214',ARRAY['97214']::text[]),
('Macouba','97215',ARRAY['97218']::text[]),
('Le Marigot','97216',ARRAY['97225']::text[]),
('Le Marin','97217',ARRAY['97290']::text[]),
('Le Morne-Rouge','97218',ARRAY['97260']::text[]),
('Le Prêcheur','97219',ARRAY['97250']::text[]),
('Rivière-Pilote','97220',ARRAY['97211']::text[]),
('Rivière-Salée','97221',ARRAY['97215']::text[]),
('Le Robert','97222',ARRAY['97231']::text[]),
('Saint-Esprit','97223',ARRAY['97270']::text[]),
('Saint-Joseph','97224',ARRAY['97212']::text[]),
('Saint-Pierre','97225',ARRAY['97250']::text[]),
('Sainte-Anne','97226',ARRAY['97227']::text[]),
('Sainte-Luce','97227',ARRAY['97228']::text[]),
('Sainte-Marie','97228',ARRAY['97230']::text[]),
('Schœlcher','97229',ARRAY['97233']::text[]),
('La Trinité','97230',ARRAY['97220']::text[]),
('Les Trois-Îlets','97231',ARRAY['97229']::text[]),
('Le Vauclin','97232',ARRAY['97280']::text[]),
('Le Morne-Vert','97233',ARRAY['97226']::text[]),
('Bellefontaine','97234',ARRAY['97222']::text[])
), candidates AS (
  SELECT t.id,row_to_json(t)::jsonb AS before_state,o.code FROM tourist_tax_rules t
  JOIN official o ON lower(trim(t.commune))=lower(o.name)
  WHERE t.country_code='FR' AND (t.code_insee IS NULL OR trim(t.code_insee)='' OR t.code_insee=ANY(o.postal_codes))
    AND t.code_insee IS DISTINCT FROM o.code
    AND NOT EXISTS (SELECT 1 FROM official other_commune WHERE other_commune.code=t.code_insee)
), corrected AS (
  UPDATE tourist_tax_rules t SET code_insee=c.code,department='972',region='02'
  FROM candidates c WHERE t.id=c.id RETURNING t.*
)
INSERT INTO pricing_configuration_history(entity_type,entity_id,before_state,after_state)
SELECT 'tax_rule',c.id,c.before_state,row_to_json(t)::jsonb || '{"correction_reason":"044_official_commune_reference"}'::jsonb
FROM candidates c JOIN corrected t ON t.id=c.id;
