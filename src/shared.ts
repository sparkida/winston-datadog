import { hostname as osHostname } from 'node:os';
import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';

const gzip = promisify(gzipCb);

/** Datadog sites. Any other string is accepted as a custom site domain. */
export type DatadogSite =
  | 'datadoghq.com'
  | 'us3.datadoghq.com'
  | 'us5.datadoghq.com'
  | 'datadoghq.eu'
  | 'ap1.datadoghq.com'
  | 'ap2.datadoghq.com'
  | 'ddog-gov.com'
  | (string & {});

export const DEFAULT_SITE = 'datadoghq.com';

/** Options shared by both transports. */
export interface DatadogConnectionOptions {
  /** Datadog API key. Defaults to `process.env.DD_API_KEY`. */
  apiKey?: string;
  /** Datadog site, e.g. `datadoghq.eu`. Defaults to `process.env.DD_SITE` or `datadoghq.com`. */
  site?: DatadogSite;
  /** Request timeout in milliseconds. Default: 10000. */
  timeoutMs?: number;
  /** How many times to retry a failed request (network error, 408, 429, 5xx). Default: 3. */
  maxRetries?: number;
  /** Base delay for exponential backoff between retries, in milliseconds. Default: 500. */
  retryBaseDelayMs?: number;
  /** Requests allowed in flight at once; further batches wait in a queue. Default: 4. */
  maxConcurrentRequests?: number;
  /**
   * Most records allowed to wait in that queue. When Datadog is slow or unreachable and the queue
   * is full, the oldest queued records are dropped and reported with a `'warn'`. Default: 10000.
   */
  maxQueuedRecords?: number;
}

/** What the transport emits as `'result'` after each request to Datadog completes. */
export interface DatadogResult {
  /** True when Datadog answered with a 2xx status. */
  ok: boolean;
  /** HTTP status code (0 when the request never got a response). */
  statusCode: number;
  /** Parsed JSON response body, or the raw text when it is not JSON. */
  body: unknown;
  /** Number of log records carried by the request. */
  count: number;
}

export function resolveApiKey(apiKey: string | undefined): string {
  const key = apiKey ?? process.env.DD_API_KEY;
  if (!key) {
    throw new TypeError(
      'winston-datadog: an API key is required. Pass `apiKey` or set the DD_API_KEY environment variable.',
    );
  }
  return key;
}

export function resolveSite(site: string | undefined): string {
  return (site || process.env.DD_SITE || DEFAULT_SITE).replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

export const defaultHostname = (): string => osHostname();

/** Tags given as an array or a comma/space-separated string (like `DD_TAGS`), normalized to an array. */
export function toTagList(tags: unknown): string[] {
  if (Array.isArray(tags)) return tags.filter((t) => t != null && t !== '').map(String);
  if (typeof tags === 'string') {
    return tags.split(/[,\s]+/).filter(Boolean);
  }
  return [];
}

export interface SerializedError {
  kind: string;
  message: string;
  stack?: string;
}

export function serializeError(err: Error): SerializedError {
  const out: SerializedError = { kind: err.name || 'Error', message: err.message };
  if (err.stack) out.stack = err.stack;
  return out;
}

/** JSON.stringify that survives circular references, BigInt and Error values. */
export function safeStringify(value: unknown): string {
  // Only objects on the current path count as circular; an object referenced twice side by side is fine.
  const ancestors: unknown[] = [];
  return JSON.stringify(value, function (this: unknown, _key: string, val: unknown) {
    if (typeof val === 'bigint') return val.toString();
    if (val instanceof Error) return serializeError(val);
    if (val === null || typeof val !== 'object') return val;
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
    if (ancestors.includes(val)) return '[Circular]';
    ancestors.push(val);
    return val;
  });
}

/** The level before formats like `colorize()` rewrote `info.level`. */
export function rawLevel(info: Record<string | symbol, unknown>): string {
  const level = info[Symbol.for('level')] ?? info.level;
  return level == null ? 'info' : String(level);
}

/** Own enumerable string keys of a winston info object, minus the given keys. */
export function extractMeta(info: Record<string, unknown>, omit: readonly string[]): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  for (const key of Object.keys(info)) {
    if (!omit.includes(key)) meta[key] = info[key];
  }
  return meta;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isRetryable = (status: number) => status === 408 || status === 429 || status >= 500;

export interface PostOptions {
  url: string;
  headers: Record<string, string>;
  body: string;
  compress: boolean;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
}

/** POST JSON to Datadog with optional gzip and retry on transient failures. Never throws for HTTP errors. */
export async function postJson(opts: PostOptions): Promise<{ statusCode: number; body: unknown }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...opts.headers };
  let payload: string | Uint8Array = opts.body;
  if (opts.compress) {
    payload = new Uint8Array(await gzip(opts.body));
    headers['Content-Encoding'] = 'gzip';
  }

  let attempt = 0;
  for (;;) {
    try {
      const res = await fetch(opts.url, {
        method: 'POST',
        headers,
        body: payload,
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
      const text = await res.text();
      if (isRetryable(res.status) && attempt < opts.maxRetries) {
        await sleep(backoff(opts.retryBaseDelayMs, attempt++, res.headers.get('retry-after')));
        continue;
      }
      return { statusCode: res.status, body: parseBody(text) };
    } catch (err) {
      if (attempt < opts.maxRetries) {
        await sleep(backoff(opts.retryBaseDelayMs, attempt++, null));
        continue;
      }
      throw err;
    }
  }
}

function backoff(base: number, attempt: number, retryAfter: string | null): number {
  const seconds = retryAfter ? Number(retryAfter) : Number.NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60_000);
  const exp = base * 2 ** attempt;
  return exp / 2 + Math.random() * (exp / 2);
}

function parseBody(text: string): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
