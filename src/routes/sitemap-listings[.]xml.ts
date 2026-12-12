import { createFileRoute } from "@tanstack/react-router";
import { sitemapGoneResponse } from "@/lib/sitemap";

/**
 * Retired at the move to the new marketplace: 410 Gone.
 *
 * This file listed the Sharetribe listings mirrored into `synced_listings`, at
 * /l/{slug}/{sharetribe_id}. Those addresses now redirect to the listings'
 * new pages, and a sitemap must list only the final address. The new
 * marketplace lists its own listing pages in /sitemap-marketplace.xml, which
 * robots.txt names; this app no longer lists any /l/ page.
 */
export const Route = createFileRoute("/sitemap-listings.xml")({
  server: {
    handlers: {
      GET: () =>
        sitemapGoneResponse(
          "Pool listings moved to the new marketplace, which lists them in /sitemap-marketplace.xml.",
        ),
    },
  },
});
