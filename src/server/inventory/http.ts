/**
 * JSON over HTTP with timeouts and bounded retries, for inventory providers. Retries network errors, timeouts,
 * 5xx and 429 (honouring Retry-After up to a cap), with exponential backoff and jitter. A 409 is the provider
 * asking for a restart and a 4xx is a contract or configuration fault: both surface at once, as SyncErrors.
 * Pure module.
 */
import { SyncError } from "./model.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type RetryOptions = {
  fetch?: FetchLike;
  /** Attempts in all, the first included. */
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
  sleep?: (ms: number) => Promise<void>;
  /** Called before each retry, for the run log. */
  onRetry?: (info: {
    attempt: number;
    status: number | null;
    error: string;
    delayMs: number;
  }) => void;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function getJsonWithRetry(url: string, options: RetryOptions = {}): Promise<unknown> {
  const doFetch = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const attempts = Math.max(1, options.attempts ?? 4);
  const base = options.baseDelayMs ?? 1_000;
  const cap = options.maxDelayMs ?? 30_000;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const sleep = options.sleep ?? defaultSleep;
  let lastError = "";
  let lastStatus: number | null = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let retryAfterMs: number | null = null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res: Response;
      try {
        res = await doFetch(url, {
          headers: { accept: "application/json", ...options.headers },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      lastStatus = res.status;
      if (res.ok) {
        const text = await res.text();
        try {
          return JSON.parse(text);
        } catch {
          throw new SyncError("malformed", `Not JSON from ${redact(url)}`, {
            status: res.status,
            bytes: text.length,
          });
        }
      }
      const body = await res.text().catch(() => "");
      if (res.status === 409)
        throw new SyncError("restart", `The provider asked for a restart (${redact(url)})`, {
          body: body.slice(0, 200),
        });
      if (res.status !== 429 && res.status < 500) {
        throw new SyncError(
          res.status === 401 || res.status === 403 ? "config" : "malformed",
          `HTTP ${res.status} from ${redact(url)}`,
          { status: res.status, body: body.slice(0, 200) },
        );
      }
      lastError = `HTTP ${res.status}`;
      const header = res.headers.get("retry-after");
      if (header !== null) {
        const seconds = Number(header);
        retryAfterMs = Number.isFinite(seconds)
          ? seconds * 1000
          : Math.max(0, Date.parse(header) - Date.now());
      }
    } catch (err) {
      if (err instanceof SyncError) throw err;
      lastStatus = null;
      lastError =
        err instanceof Error
          ? err.name === "AbortError"
            ? `timeout after ${timeoutMs} ms`
            : err.message
          : String(err);
    }
    if (attempt === attempts) break;
    const backoff = Math.min(cap, base * 2 ** (attempt - 1));
    const delayMs = Math.min(
      cap,
      Math.max(retryAfterMs ?? 0, backoff / 2 + Math.random() * (backoff / 2)),
    );
    options.onRetry?.({ attempt, status: lastStatus, error: lastError, delayMs });
    await sleep(delayMs);
  }
  throw new SyncError(
    "unavailable",
    `${redact(url)} failed after ${attempts} attempts: ${lastError}`,
    { status: lastStatus },
  );
}

/** A URL for logs: no query string beyond the first 40 characters (cursors can be long; tokens never belong in one). */
export function redact(url: string): string {
  const q = url.indexOf("?");
  return q < 0
    ? url
    : `${url.slice(0, q)}?${url.slice(q + 1, q + 41)}${url.length - q - 1 > 40 ? "…" : ""}`;
}

/**
 * Retries any call that fails the way a network or an overloaded API fails: a TypeError or AbortError from fetch,
 * or an error whose message carries "[5xx]" or "[429]" (the shape src/server/sharetribe.server.ts throws). Any
 * other error surfaces at once. After the last attempt, a SyncError "unavailable".
 */
export async function retryCall<T>(
  label: string,
  call: () => Promise<T>,
  options: Omit<RetryOptions, "fetch" | "headers" | "timeoutMs"> = {},
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 4);
  const base = options.baseDelayMs ?? 1_000;
  const cap = options.maxDelayMs ?? 30_000;
  const sleep = options.sleep ?? defaultSleep;
  let lastError = "";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await call();
    } catch (err) {
      if (err instanceof SyncError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      const transient =
        (err instanceof Error && (err.name === "TypeError" || err.name === "AbortError")) ||
        /\[(5\d\d|429)\]/.test(message) ||
        /ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed/i.test(message);
      if (!transient)
        throw new SyncError(
          /\[(401|403)\]/.test(message) ? "config" : "malformed",
          `${label}: ${message.slice(0, 300)}`,
        );
      lastError = message.slice(0, 300);
    }
    if (attempt === attempts) break;
    const backoff = Math.min(cap, base * 2 ** (attempt - 1));
    const delayMs = backoff / 2 + Math.random() * (backoff / 2);
    options.onRetry?.({ attempt, status: null, error: lastError, delayMs });
    await sleep(delayMs);
  }
  throw new SyncError("unavailable", `${label} failed after ${attempts} attempts: ${lastError}`);
}
