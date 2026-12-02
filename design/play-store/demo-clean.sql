BEGIN;
DELETE FROM auctions WHERE gadget_id IN (SELECT id FROM gadgets WHERE specifications->>'demo' = 'store');
DELETE FROM gadgets WHERE specifications->>'demo' = 'store';
COMMIT;
