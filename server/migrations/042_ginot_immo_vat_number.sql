UPDATE billing_legal_entity_versions
SET vat_number = 'FR60910501089'
WHERE legal_name = 'GINOT-IMMO SAS'
  AND (vat_number IS NULL OR trim(vat_number) = '');
