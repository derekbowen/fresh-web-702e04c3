/**
 * A Sharetribe Integration API GET for runners outside the app (scripts/inventory-sync.mjs). Same requests and
 * error shape as integrationGet in src/server/sharetribe.server.ts ("... failed [status]: ..."), so retryCall
 * classifies its failures the same way. Credentials come from the caller (the runner reads
 * SHARETRIBE_INTEG_CLIENT_ID / SHARETRIBE_INTEG_CLIENT_SECRET from its environment); nothing is logged. Pure module.
 */
import type { IntegrationGet } from "./sharetribe.ts";

const BASE = "https://flex-integ-api.sharetribe.com";

export function createIntegrationGet(options: {
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
  base?: string;
}): IntegrationGet {
  const doFetch = options.fetch ?? fetch;
  const base = options.base ?? BASE;
  let cached: { token: string; expiresAt: number } | null = null;

  async function token(): Promise<string> {
    if (cached && cached.expiresAt > Date.now() + 30_000) return cached.token;
    const res = await doFetch(`${base}/v1/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: options.clientId,
        client_secret: options.clientSecret,
        grant_type: "client_credentials",
        scope: "integ",
      }),
    });
    if (!res.ok)
      throw new Error(
        `Sharetribe integ auth failed [${res.status}]: ${(await res.text()).slice(0, 200)}`,
      );
    const json = (await res.json()) as { access_token: string; expires_in?: number };
    cached = { token: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000 };
    return json.access_token;
  }

  return async (path, query) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query))
      if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
    const res = await doFetch(
      `${base}/v1/integration_api${path}${params.size ? `?${params}` : ""}`,
      {
        headers: { Authorization: `Bearer ${await token()}`, Accept: "application/json" },
      },
    );
    if (!res.ok)
      throw new Error(
        `Sharetribe integ ${path} failed [${res.status}]: ${(await res.text()).slice(0, 200)}`,
      );
    return res.json();
  };
}
