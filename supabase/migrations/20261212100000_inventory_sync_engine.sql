-- Inventory sync engine (src/server/inventory/): provider-independent listings, the run log, the single-run
-- lock, and a read-compatible view. Isolated: nothing here reads or writes synced_listings, and nothing reads
-- these tables until INVENTORY_READ_SOURCE=inventory is set (docs/INVENTORY-SWITCH-RUNBOOK.md).
--
-- Privacy: no street address, no host/author id, no booking data; coordinates are stored rounded to 0.01°.
-- Like synced_listings, only the service role reads or writes: RLS on, no policies, grants revoked.

CREATE TABLE IF NOT EXISTS public.inventory_listings (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider             text NOT NULL CHECK (provider IN ('sharetribe', 'sunoblack')),
  provider_listing_id  text NOT NULL CHECK (length(provider_listing_id) BETWEEN 1 AND 200),
  slug                 text,
  url                  text,
  title                text NOT NULL,
  description          text NOT NULL DEFAULT '',
  category             text,
  listing_type         text,
  image_urls           text[] NOT NULL DEFAULT '{}',
  primary_image_url    text,
  price_amount_cents   integer CHECK (price_amount_cents IS NULL OR price_amount_cents >= 0),
  customer_price_cents integer CHECK (customer_price_cents IS NULL OR customer_price_cents >= 0),
  currency             text CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  unit                 text,
  max_guests           integer CHECK (max_guests IS NULL OR max_guests >= 1),
  amenities            text[] NOT NULL DEFAULT '{}',
  water_type           text,
  rating_average       numeric(3, 2),
  review_count         integer NOT NULL DEFAULT 0,
  city                 text,
  city_slug            text,
  state_code           text CHECK (state_code IS NULL OR state_code ~ '^[A-Z]{2}$'),
  country              text,
  location_source      text CHECK (location_source IS NULL OR location_source IN ('label', 'coordinates', 'address')),
  latitude             double precision CHECK (latitude IS NULL OR (latitude BETWEEN -90 AND 90 AND latitude = round(latitude::numeric, 2)::double precision)),
  longitude            double precision CHECK (longitude IS NULL OR (longitude BETWEEN -180 AND 180 AND longitude = round(longitude::numeric, 2)::double precision)),
  provider_created_at  timestamptz,
  provider_updated_at  timestamptz,
  content_hash         text NOT NULL,
  exclusion_reason     text,
  is_active            boolean NOT NULL DEFAULT true,
  first_seen_at        timestamptz NOT NULL DEFAULT now(),
  last_changed_at      timestamptz NOT NULL DEFAULT now(),
  deactivated_at       timestamptz,
  last_run_id          uuid,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_listing_id)
);

-- Plain (not partial) indexes: the readers filter through inventory_listings_compat, whose state/is_deleted are
-- derived columns a partial predicate can't match. Checked with EXPLAIN at 100,000 rows.
CREATE INDEX IF NOT EXISTS idx_inventory_listings_city ON public.inventory_listings (provider, state_code, city_slug);
CREATE INDEX IF NOT EXISTS idx_inventory_listings_geo ON public.inventory_listings (provider, latitude, longitude);
CREATE INDEX IF NOT EXISTS idx_inventory_listings_active ON public.inventory_listings (provider, is_active);

CREATE TABLE IF NOT EXISTS public.inventory_sync_runs (
  id               uuid PRIMARY KEY,
  provider         text NOT NULL,
  mode             text NOT NULL,
  status           text NOT NULL CHECK (status IN ('running', 'success', 'success_with_warnings', 'failed', 'skipped', 'dry_run')),
  started_at       timestamptz NOT NULL,
  finished_at      timestamptz,
  since            timestamptz,
  high_water_mark  timestamptz,
  active_before    integer NOT NULL DEFAULT 0,
  present_after    integer NOT NULL DEFAULT 0,
  provider_total   integer,
  inserted_count   integer NOT NULL DEFAULT 0,
  updated_count    integer NOT NULL DEFAULT 0,
  reactivated_count integer NOT NULL DEFAULT 0,
  deactivated_count integer NOT NULL DEFAULT 0,
  excluded_count   integer NOT NULL DEFAULT 0,
  invalid_count    integer NOT NULL DEFAULT 0,
  rejected_count   integer NOT NULL DEFAULT 0,
  price_mismatch_count integer NOT NULL DEFAULT 0,
  error_code       text,
  error_message    text,
  stats            jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_inventory_sync_runs_recent ON public.inventory_sync_runs (provider, started_at DESC);

-- The last successful sync per provider, for monitoring and the status endpoint.
CREATE OR REPLACE VIEW public.inventory_sync_last_success WITH (security_invoker = true) AS
SELECT DISTINCT ON (provider) provider, id AS run_id, finished_at, present_after, high_water_mark
FROM public.inventory_sync_runs
WHERE status IN ('success', 'success_with_warnings')
ORDER BY provider, finished_at DESC;

CREATE TABLE IF NOT EXISTS public.inventory_sync_lock (
  name        text PRIMARY KEY,
  owner       text NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);

-- Which provider's rows the public view shows. Flipping it is the instant, reversible part of the switch.
CREATE TABLE IF NOT EXISTS public.inventory_settings (
  key        text PRIMARY KEY,
  value      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.inventory_settings (key, value) VALUES ('public_provider', 'sharetribe') ON CONFLICT (key) DO NOTHING;

-- Lock: one sync at a time. A run takes the lock when it is free or its lease has run out, renews it while it
-- reads, and releases it at the end; a run that dies leaves a lease that expires on its own.
CREATE OR REPLACE FUNCTION public.inventory_sync_try_lock(p_owner text, p_ttl_seconds integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE got text;
BEGIN
  INSERT INTO public.inventory_sync_lock AS l (name, owner, acquired_at, expires_at)
  VALUES ('inventory', p_owner, now(), now() + make_interval(secs => p_ttl_seconds))
  ON CONFLICT (name) DO UPDATE
    SET owner = EXCLUDED.owner, acquired_at = EXCLUDED.acquired_at, expires_at = EXCLUDED.expires_at
    WHERE l.expires_at < now() OR l.owner = EXCLUDED.owner
  RETURNING owner INTO got;
  RETURN got IS NOT DISTINCT FROM p_owner;
END $$;

CREATE OR REPLACE FUNCTION public.inventory_sync_renew_lock(p_owner text, p_ttl_seconds integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE public.inventory_sync_lock SET expires_at = now() + make_interval(secs => p_ttl_seconds)
  WHERE name = 'inventory' AND owner = p_owner;
  RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION public.inventory_sync_release_lock(p_owner text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  DELETE FROM public.inventory_sync_lock WHERE name = 'inventory' AND owner = p_owner;
$$;

-- The read-compatible view: inventory_listings shaped exactly like synced_listings, for the public provider
-- only. Readers switch to it with INVENTORY_READ_SOURCE=inventory (src/lib/inventory-read-source.ts).
-- Excluded (test/config) and inactive listings read as closed/deleted, so every existing reader's
-- "published and not deleted" filter keeps them off public pages. No address and no author, ever.
CREATE OR REPLACE VIEW public.inventory_listings_compat WITH (security_invoker = true) AS
SELECT
  l.id,
  l.provider_listing_id                                   AS sharetribe_id,
  COALESCE(l.slug, l.provider_listing_id)                 AS slug,
  l.title,
  NULLIF(l.description, '')                               AS description,
  l.price_amount_cents                                    AS price_amount,
  l.currency                                              AS price_currency,
  l.latitude,
  l.longitude,
  NULL::text                                              AS address,
  l.city,
  l.state_code,
  l.city_slug,
  l.category,
  l.amenities,
  l.max_guests                                            AS capacity,
  l.image_urls,
  l.primary_image_url,
  NULL::text                                              AS author_id,
  CASE WHEN l.is_active AND l.exclusion_reason IS NULL THEN 'published' ELSE 'closed' END AS state,
  NOT l.is_active                                         AS is_deleted,
  '{}'::jsonb                                             AS public_data,
  jsonb_build_object('provider', l.provider, 'url', l.url, 'customer_price_cents', l.customer_price_cents) AS metadata,
  l.provider_created_at                                   AS st_created_at,
  l.updated_at                                            AS last_synced_at,
  l.first_seen_at                                         AS created_at,
  COALESCE(l.provider_updated_at, l.last_changed_at)      AS updated_at
FROM public.inventory_listings l
WHERE l.provider = (SELECT value FROM public.inventory_settings WHERE key = 'public_provider');

ALTER TABLE public.inventory_listings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_sync_lock ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_settings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.inventory_listings, public.inventory_sync_runs, public.inventory_sync_lock, public.inventory_settings,
  public.inventory_listings_compat, public.inventory_sync_last_success FROM anon, authenticated;
REVOKE ALL ON FUNCTION public.inventory_sync_try_lock(text, integer), public.inventory_sync_renew_lock(text, integer),
  public.inventory_sync_release_lock(text) FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.inventory_listings, public.inventory_sync_runs, public.inventory_sync_lock, public.inventory_settings TO service_role;
GRANT SELECT ON public.inventory_listings_compat, public.inventory_sync_last_success TO service_role;
GRANT EXECUTE ON FUNCTION public.inventory_sync_try_lock(text, integer), public.inventory_sync_renew_lock(text, integer),
  public.inventory_sync_release_lock(text) TO service_role;
