-- Shadow comparison: the existing Sharetribe mirror (synced_listings) against the sync engine's Sharetribe rows
-- (inventory_listings, provider 'sharetribe'), as public pages would see them. Read-only. Run in the Supabase
-- SQL editor during runbook step 3; every count should match, or each difference should have a reason the
-- engine records (excluded test/config listing, rounded coordinates, a city the gazetteer corrected).

-- 1. Published listings each side would show.
SELECT
  (SELECT count(*) FROM public.synced_listings WHERE state = 'published' AND is_deleted = false) AS synced_published,
  (SELECT count(*) FROM public.inventory_listings WHERE provider = 'sharetribe' AND is_active) AS engine_active,
  (SELECT count(*) FROM public.inventory_listings WHERE provider = 'sharetribe' AND is_active AND exclusion_reason IS NULL) AS engine_public,
  (SELECT count(*) FROM public.inventory_listings WHERE provider = 'sharetribe' AND is_active AND exclusion_reason IS NOT NULL) AS engine_excluded;

-- 2. Listings on one side only (should be empty, apart from excluded ones on the engine side).
SELECT 'only in synced_listings' AS side, s.sharetribe_id, s.title
FROM public.synced_listings s
LEFT JOIN public.inventory_listings i ON i.provider = 'sharetribe' AND i.provider_listing_id = s.sharetribe_id AND i.is_active
WHERE s.state = 'published' AND s.is_deleted = false AND i.id IS NULL
UNION ALL
SELECT 'only in inventory_listings', i.provider_listing_id, i.title
FROM public.inventory_listings i
LEFT JOIN public.synced_listings s ON s.sharetribe_id = i.provider_listing_id AND s.state = 'published' AND s.is_deleted = false
WHERE i.provider = 'sharetribe' AND i.is_active AND s.id IS NULL
ORDER BY 1, 3;

-- 3. Same listing, different page-facing values (slug decides the URL; price, city and state decide which
--    page a card appears on and what it shows).
SELECT s.sharetribe_id, s.title,
       NULLIF(s.slug, i.slug) AS synced_slug, NULLIF(i.slug, s.slug) AS engine_slug,
       NULLIF(s.price_amount, i.price_amount_cents) AS synced_price, NULLIF(i.price_amount_cents, s.price_amount) AS engine_price,
       s.city AS synced_city, i.city AS engine_city, s.state_code AS synced_state, i.state_code AS engine_state,
       i.location_source
FROM public.synced_listings s
JOIN public.inventory_listings i ON i.provider = 'sharetribe' AND i.provider_listing_id = s.sharetribe_id
WHERE s.state = 'published' AND s.is_deleted = false AND i.is_active
  AND (s.slug IS DISTINCT FROM i.slug
       OR s.price_amount IS DISTINCT FROM i.price_amount_cents
       OR lower(s.city) IS DISTINCT FROM lower(i.city)
       OR s.state_code IS DISTINCT FROM i.state_code)
ORDER BY s.state_code, s.city;

-- 4. Listings per state, side by side (state hubs); only states that differ.
SELECT coalesce(a.st, b.st) AS state_code, a.n AS synced, b.n AS engine_public
FROM (SELECT coalesce(state_code, '(none)') st, count(*) n FROM public.synced_listings WHERE state = 'published' AND is_deleted = false GROUP BY 1) a
FULL JOIN (SELECT coalesce(state_code, '(none)') st, count(*) n FROM public.inventory_listings WHERE provider = 'sharetribe' AND is_active AND exclusion_reason IS NULL GROUP BY 1) b
  ON a.st = b.st
WHERE a.n IS DISTINCT FROM b.n
ORDER BY 1;

-- 5. The engine's last runs.
SELECT status, mode, started_at, present_after, inserted_count, updated_count, deactivated_count, excluded_count,
       price_mismatch_count, error_code, left(error_message, 120) AS error
FROM public.inventory_sync_runs WHERE provider = 'sharetribe' ORDER BY started_at DESC LIMIT 10;
