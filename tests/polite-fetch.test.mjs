// scripts/lib/polite-fetch.mjs: spacing between requests, 429 back-off and retry, and the give-up path.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createPoliteFetch, retryAfterMs, uncheckedLimit } from "../scripts/lib/polite-fetch.mjs";

function server(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve({ s, base: `http://127.0.0.1:${s.address().port}` }));
  });
}

test("Retry-After in seconds or as a date", () => {
  assert.equal(retryAfterMs("3"), 3000);
  assert.equal(retryAfterMs(null), null);
  assert.equal(retryAfterMs("soon"), null);
  const now = Date.parse("2026-12-12T10:00:00Z");
  assert.equal(retryAfterMs("Sat, 12 Dec 2026 10:00:02 GMT", now), 2000);
});

test("a 429 is retried after its Retry-After, then the page is returned", async () => {
  let hits = 0;
  const { s, base } = await server((req, res) => {
    hits++;
    if (hits <= 2) {
      res.writeHead(429, { "retry-after": "0" });
      return res.end("slow down");
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("ok");
  });
  try {
    const f = createPoliteFetch({ gapMs: 0, log: () => {} });
    const res = await f(`${base}/p/x`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
    assert.equal(hits, 3);
    assert.deepEqual(f.stats, { requests: 3, rateLimited: 2, retries: 2 });
  } finally {
    s.close();
  }
});

test("without Retry-After it waits baseWaitMs, doubling", async () => {
  const times = [];
  const { s, base } = await server((req, res) => {
    times.push(Date.now());
    res.writeHead(times.length <= 2 ? 429 : 200);
    res.end();
  });
  try {
    const f = createPoliteFetch({ gapMs: 0, baseWaitMs: 100, log: () => {} });
    assert.equal((await f(`${base}/`)).status, 200);
    assert.ok(times[1] - times[0] >= 90, `first wait ${times[1] - times[0]} ms`);
    assert.ok(times[2] - times[1] >= 190, `second wait ${times[2] - times[1]} ms`);
  } finally {
    s.close();
  }
});

test("still 429 after the retries: the 429 is returned for the caller to report as not checked", async () => {
  const { s, base } = await server((req, res) => {
    res.writeHead(429, { "retry-after": "0" });
    res.end();
  });
  try {
    const f = createPoliteFetch({ gapMs: 0, retries: 2, log: () => {} });
    const res = await f(`${base}/`);
    assert.equal(res.status, 429);
    assert.equal(f.stats.requests, 3);
  } finally {
    s.close();
  }
});

test("one 429 pauses every worker, and requests start gapMs apart", async () => {
  const starts = [];
  let limited = false;
  const { s, base } = await server((req, res) => {
    starts.push(Date.now());
    if (!limited) {
      limited = true;
      res.writeHead(429, { "retry-after": "1" });
      return res.end();
    }
    res.writeHead(200);
    res.end();
  });
  try {
    const f = createPoliteFetch({ gapMs: 50, log: () => {} });
    const t0 = Date.now();
    const statuses = await Promise.all(
      [1, 2, 3, 4].map((i) => f(`${base}/${i}`).then((r) => r.status)),
    );
    assert.deepEqual(statuses, [200, 200, 200, 200]);
    // The first request is limited; requests that start after it wait out the 1 s pause.
    const afterPause = starts.filter((t) => t - t0 >= 950).length;
    assert.ok(afterPause >= 2, `requests after the pause: ${afterPause}`);
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 45, "spacing");
  } finally {
    s.close();
  }
});

test("unchecked limit: 10%, at least 3", () => {
  assert.equal(uncheckedLimit(10), 3);
  assert.equal(uncheckedLimit(120), 12);
});

test("redirects are left to the caller", async () => {
  const { s, base } = await server((req, res) => {
    res.writeHead(301, { location: "/p/y" });
    res.end();
  });
  try {
    const res = await createPoliteFetch({ gapMs: 0 })(`${base}/p/x`);
    assert.equal(res.status, 301);
    assert.equal(res.headers.get("location"), "/p/y");
  } finally {
    s.close();
  }
});
