// Gentle HTTP for the link checks, which run against production (www.poolrentalnearme.com).
//
// - Requests from all workers of one checker start at least `gapMs` apart.
// - A 429 (rate limited) pauses every worker: for the response's Retry-After when it gives one, else 5 s,
//   doubling up to `maxWaitMs`. The request is then retried, up to `retries` times.
// - A response that is still 429 after that is returned as is. Callers report it as "not checked", never as
//   a broken link: a 429 says nothing about the page.
//
// Redirects are not followed (redirect: "manual"), as every checker inspects them itself.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Milliseconds to wait for a Retry-After header (seconds or an HTTP date), or null when absent or invalid. */
export function retryAfterMs(value, now = Date.now()) {
  if (!value) return null;
  const v = String(value).trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

export function createPoliteFetch({
  timeoutMs = 20000,
  gapMs = 250,
  retries = 4,
  baseWaitMs = 5000,
  maxWaitMs = 60000,
  log = (msg) => console.log(msg),
  fetchImpl = fetch,
} = {}) {
  let nextStart = 0; // earliest time the next request may start, shared by every worker
  let pausedUntil = 0; // set by a 429: no request starts before it
  const stats = { requests: 0, rateLimited: 0, retries: 0 };

  async function takeTurn() {
    for (;;) {
      const now = Date.now();
      const start = Math.max(nextStart, pausedUntil);
      if (start <= now) {
        nextStart = now + gapMs;
        return;
      }
      await sleep(start - now);
    }
  }

  async function once(url, init) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...init, signal: ctl.signal, redirect: "manual" });
    } finally {
      clearTimeout(timer);
    }
  }

  async function politeFetch(url, init = {}) {
    for (let attempt = 0; ; attempt++) {
      await takeTurn();
      stats.requests++;
      const res = await once(url, init);
      if (res.status !== 429) return res;
      stats.rateLimited++;
      if (attempt >= retries) return res;
      const wait = Math.min(
        maxWaitMs,
        retryAfterMs(res.headers.get("retry-after")) ?? baseWaitMs * 2 ** attempt,
      );
      const until = Date.now() + wait;
      if (until > pausedUntil) {
        pausedUntil = until;
        log(`  rate limited (429) on ${url}; every worker waits ${Math.round(wait / 1000)} s`);
      }
      stats.retries++;
      try {
        await res.body?.cancel();
      } catch {
        /* the body is not needed */
      }
    }
  }

  politeFetch.stats = stats;
  return politeFetch;
}

/** At most this many links may stay unchecked (still 429 after retries) before a run proves too little. */
export function uncheckedLimit(total) {
  return Math.max(3, Math.floor(total * 0.1));
}
