-- Models released since the first seed (owner noticed they were missing, 2026-12-02):
-- iPhone 18 Pro / 18 Pro Max and the foldable iPhone Duo (Sept 2026), the M5 MacBooks
-- (Oct 2025 and March 2026) and the touch-screen OLED MacBook Pro (Oct 2026).
-- Skips any name already added from the admin Device models page.
INSERT INTO "device_models" ("name", "brand", "profile_key", "category_key", "aliases", "sort_rank")
SELECT v.name, v.brand, v.profile_key, v.category_key, v.aliases, v.sort_rank
FROM (VALUES
  ('iPhone 18 Pro Max', 'Apple', 'iphone_new', 'phones', ARRAY['18 pro max', 'iphone 18 promax']::TEXT[], 1),
  ('iPhone 18 Pro', 'Apple', 'iphone_new', 'phones', ARRAY['18 pro']::TEXT[], 2),
  ('iPhone Duo', 'Apple', 'iphone_new', 'phones', ARRAY['iphone fold', 'fold', 'foldable', 'folding iphone']::TEXT[], 3),
  ('MacBook Air 13-inch (M5, 2026)', 'Apple', 'macbook_as', 'laptops', ARRAY['macbook air m5', 'mba m5']::TEXT[], 1),
  ('MacBook Air 15-inch (M5, 2026)', 'Apple', 'macbook_as', 'laptops', ARRAY['macbook air 15 m5']::TEXT[], 2),
  ('MacBook Pro 14-inch (M5, 2025)', 'Apple', 'macbook_as', 'laptops', ARRAY['macbook pro m5', 'mbp m5']::TEXT[], 3),
  ('MacBook Pro 14-inch (M5 Pro or Max, 2026)', 'Apple', 'macbook_as', 'laptops', ARRAY['macbook pro 14 m5 pro', 'macbook pro m5 max']::TEXT[], 4),
  ('MacBook Pro 16-inch (M5 Pro or Max, 2026)', 'Apple', 'macbook_as', 'laptops', ARRAY['macbook pro 16 m5 pro', 'macbook pro 16 m5 max']::TEXT[], 5),
  ('MacBook Pro 14-inch (touch screen, 2026)', 'Apple', 'macbook_as', 'laptops', ARRAY['touchscreen macbook', 'touch screen', 'oled macbook', 'macbook pro oled', 'proled']::TEXT[], 1),
  ('MacBook Pro 16-inch (touch screen, 2026)', 'Apple', 'macbook_as', 'laptops', ARRAY['touchscreen macbook 16', 'touch screen 16', 'oled macbook 16', 'macbook pro oled 16']::TEXT[], 2)
) AS v(name, brand, profile_key, category_key, aliases, sort_rank)
WHERE NOT EXISTS (SELECT 1 FROM "device_models" m WHERE lower(m."name") = lower(v.name));
