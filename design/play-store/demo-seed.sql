-- Local dev DB only. Temporary demo auctions for the Google Play screenshots. Marker: gadgets.specifications->>'demo' = 'store'.
-- Remove with design/play-store/demo-clean.sql.
BEGIN;
WITH seller AS (SELECT 'a64f859b-e7cf-4967-b9f1-4b53221353a6'::uuid AS id),
rows(title, brand, model, cat, cond, specs, imgs, start_p, cur_p, bids, ends, views) AS (VALUES
  ('iPhone 12 Pro · 256 GB · Pacific Blue', 'Apple', 'iPhone 12 Pro', 'smartphones', 'excellent',
     '{"storage":"256 GB","colour":"Pacific Blue","battery_health":91,"network":"Unlocked"}'::jsonb,
     ARRAY['/uploads/1784449215708-211864519.jpg','/uploads/1784449312026-436975521.jpg','/uploads/1784449316477-838227220.jpg'],
     250000, 385000, 14, interval '46 minutes', 312),
  ('iPhone 12 · 128 GB · Purple', 'Apple', 'iPhone 12', 'smartphones', 'good',
     '{"storage":"128 GB","colour":"Purple","battery_health":86,"network":"Unlocked"}'::jsonb,
     ARRAY['/uploads/1784418930954-548461300.jpg'], 180000, 245000, 6, interval '5 hours 10 minutes', 148),
  ('PS5 Slim · Disc edition', 'Sony', 'PlayStation 5 Slim', 'gaming', 'excellent',
     '{"storage":"1 TB","edition":"Disc"}'::jsonb,
     ARRAY['/uploads/demo-gamepad.jpg'], 400000, 520000, 9, interval '7 hours 3 minutes', 201),
  ('MacBook Air M2 · 256 GB · Midnight', 'Apple', 'MacBook Air M2', 'laptops', 'excellent',
     '{"storage":"256 GB","colour":"Midnight","battery_health":94,"memory":"8 GB"}'::jsonb,
     ARRAY['/uploads/demo-laptop.jpg'], 700000, 890000, 11, interval '9 hours 38 minutes', 266),
  ('AirPods Max · Space Grey', 'Apple', 'AirPods Max', 'headphones', 'good',
     '{"colour":"Space Grey"}'::jsonb,
     ARRAY['/uploads/demo-headphones.jpg'], 300000, 410000, 4, interval '1 day 2 hours', 97),
  ('Apple Watch Series 9 · 45 mm', 'Apple', 'Apple Watch Series 9', 'smartwatches', 'excellent',
     '{"size":"45 mm","colour":"Midnight","battery_health":97}'::jsonb,
     ARRAY['/uploads/demo-watch.jpg'], 200000, 260000, 3, interval '1 day 5 hours', 84)
),
g AS (
  INSERT INTO gadgets (seller_id, category_id, title, description, brand, model, condition, specifications, images, status, seller_attested_at)
  SELECT (SELECT id FROM seller), c.id, r.title,
         'Clean, fully working ' || r.model || '. Checked at the hub before delivery.',
         r.brand, r.model, r.cond, r.specs || '{"demo":"store"}'::jsonb, r.imgs, 'listed', now() AT TIME ZONE 'UTC'
  FROM rows r JOIN gadget_categories c ON c.slug = r.cat
  RETURNING id, title
)
INSERT INTO auctions (gadget_id, seller_id, starting_price, current_price, bid_increment, start_time, end_time, status, total_bids, view_count)
SELECT g.id, (SELECT id FROM seller), r.start_p, r.cur_p, 5000,
       (now() AT TIME ZONE 'UTC') - interval '1 day', (now() AT TIME ZONE 'UTC') + r.ends, 'active', r.bids, r.views
FROM g JOIN rows r ON r.title = g.title;
COMMIT;
