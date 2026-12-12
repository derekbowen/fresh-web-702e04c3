-- Duplicate geographic pages: PREPARED, NOT APPLIED. Nothing below runs unless someone uncomments it.
-- See docs/MIGRATION-PREP.md, "Duplicate geographic pages". Two of the four pages are protected
-- (scripts/seo-guardrail.targets.json): /p/sacramentobestprivatepools and /p/riverside. Under the standing
-- policy (docs/INFRASTRUCTURE.md) no title, canonical, H1, URL or robots change touches them without
-- Derek's sign-off, so every option keeps the protected page as it is and moves only its unprotected twin.

-- 1. Read-only: the rows as they are now (run before deciding, and again after any change).
SELECT slug, url_path, status, template_type, canonical_override, redirect_to, legacy_slugs, seo_title, title, updated_at
FROM public.content_pages
WHERE slug IN ('sacramento', 'sacramentobestprivatepools', 'riverside');

-- 2. Decide with Search Console, last 16 months, Pages report filtered to each URL:
--      /p/sacramento, /p/sacramentobestprivatepools, /riverside, /p/riverside
--    and the Queries tab for each: which page earns the clicks and impressions for "pool rental sacramento",
--    "private pool rental sacramento", "pool rental riverside" and similar. If both pages of a pair earn
--    clicks for different queries, they are not duplicates: leave them, and stop here.

-- 3a. Option A, Sacramento: point the unprotected city page's canonical at the protected article.
--     Effect: /p/sacramento keeps answering 200 with its content and its links; Google is asked to index
--     /p/sacramentobestprivatepools for both; the sitemap drops /p/sacramento (canonicalIsElsewhere).
--     Rollback: set canonical_override back to NULL.
-- UPDATE public.content_pages SET canonical_override = '/p/sacramentobestprivatepools', updated_at = now()
-- WHERE slug = 'sacramento' AND canonical_override IS NULL;

-- 3b. Option B, Sacramento: redirect the city page to the article (301).
--     Effect: /p/sacramento answers 301 (content-page-lookup.ts honours status 'redirect' + redirect_to);
--     the sitemap drops it (redirectShadowedSlugs). /p/all-locations still links it (p.all-locations.tsx),
--     one hop. Rollback: status back to 'published', redirect_to NULL.
-- UPDATE public.content_pages SET status = 'redirect', redirect_to = '/p/sacramentobestprivatepools', updated_at = now()
-- WHERE slug = 'sacramento' AND status = 'published';

-- 4. Riverside: /riverside is a code route (src/routes/riverside.tsx), not a content row, so its options are
--    code changes, prepared in docs/MIGRATION-PREP.md: canonical to /p/riverside (one line, `path`), or a 301
--    route plus removal from STATIC_URLS. /p/riverside (protected) is not touched by either.
