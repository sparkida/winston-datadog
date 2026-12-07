import type TransportStream from 'winston-transport';
import { BaseDatadogTransport } from './base.js';
import {
  type DatadogConnectionOptions,
  defaultHostname,
  extractMeta,
  rawLevel,
  safeStringify,
  serializeError,
  toTagList,
} from './shared.js';

/** Datadog log statuses understood by the Logs intake. */
export type DatadogLogStatus = 'emergency' | 'alert' | 'critical' | 'error' | 'warning' | 'notice' | 'info' | 'debug';

export interface DatadogTransportOptions extends TransportStream.TransportStreamOptions, DatadogConnectionOptions {
  /** `service` attribute. Defaults to `process.env.DD_SERVICE`. */
  service?: string;
  /** `ddsource` attribute (selects the log pipeline). Default: `nodejs`. */
  ddsource?: string;
  /** `hostname` attribute. Default: `os.hostname()`. */
  hostname?: string;
  /**
   * Tags sent as `ddtags` on every record. Array or comma-separated string.
   * Default: `process.env.DD_TAGS` plus `env:$DD_ENV` and `version:$DD_VERSION` when those are set.
   */
  tags?: string[] | string;
  /** Map winston level -> Datadog status. Merged over the defaults (see `DEFAULT_STATUS_MAP`). */
  statusMap?: Record<string, DatadogLogStatus | (string & {})>;
  /** Send a batch once it holds this many records. Max 1000. Default: 100. */
  batchSize?: number;
  /** Send a partial batch after this many milliseconds. Default: 1000. */
  flushIntervalMs?: number;
  /** Gzip request bodies. Default: true. */
  compress?: boolean;
  /** Override the intake URL (proxies, tests). Default: `https://http-intake.logs.<site>/api/v2/logs`. */
  intakeUrl?: string;
  /** Comma-separated tags, added to `tags`. Accepted so `datadog-winston` options work unchanged. */
  ddtags?: string;
  /**
   * Short region name (`us1`, `us3`, `us5`, `eu`, `ap1`, `ap2`, `gov`) used when `site` is not set.
   * Accepted so `datadog-winston` options work unchanged; prefer `site`.
   */
  intakeRegion?: string;
}

/** Winston (npm + syslog) level -> Datadog status. Unknown levels pass through as-is. */
export const DEFAULT_STATUS_MAP: Readonly<Record<string, DatadogLogStatus>> = Object.freeze({
  // npm levels
  error: 'error',
  warn: 'warning',
  info: 'info',
  http: 'info',
  verbose: 'debug',
  debug: 'debug',
  silly: 'debug',
  // syslog levels
  emerg: 'emergency',
  alert: 'alert',
  crit: 'critical',
  warning: 'warning',
  notice: 'notice',
});

/** Datadog accepts at most 1000 records and 5 MB (uncompressed) per request. */
const MAX_BATCH_COUNT = 1000;
const MAX_BATCH_BYTES = 4_500_000;
const TIMESTAMP_KEYS = ['timestamp', '@timestamp', 'date', '_timestamp'];

const REGION_SITES: Record<string, string> = {
  us: 'datadoghq.com',
  us1: 'datadoghq.com',
  us3: 'us3.datadoghq.com',
  us5: 'us5.datadoghq.com',
  eu: 'datadoghq.eu',
  eu1: 'datadoghq.eu',
  ap1: 'ap1.datadoghq.com',
  ap2: 'ap2.datadoghq.com',
  gov: 'ddog-gov.com',
};

/**
 * Winston transport that ships logs to the Datadog Logs HTTP intake (v2), batched and gzipped.
 *
 * @example
 * const logger = winston.createLogger({
 *   transports: [new DatadogTransport({ apiKey: process.env.DD_API_KEY, service: 'api' })],
 * });
 */
export class DatadogTransport extends BaseDatadogTransport {
  readonly name = 'datadog';
  readonly intakeUrl: string;
  readonly service: string | undefined;
  readonly ddsource: string;
  readonly hostname: string;
  readonly tags: string[];
  readonly statusMap: Record<string, string>;
  readonly batchSize: number;
  readonly flushIntervalMs: number;
  readonly compress: boolean;

  private buffer: string[] = [];
  private bufferBytes = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(opts: DatadogTransportOptions = {}) {
    super({ ...opts, site: opts.site ?? regionToSite(opts.intakeRegion) });
    this.intakeUrl = opts.intakeUrl ?? `https://http-intake.logs.${this.site}/api/v2/logs`;
    this.service = opts.service ?? (process.env.DD_SERVICE || undefined);
    this.ddsource = opts.ddsource ?? 'nodejs';
    this.hostname = opts.hostname ?? defaultHostname();
    this.tags =
      opts.tags !== undefined || opts.ddtags !== undefined
        ? [...toTagList(opts.tags), ...toTagList(opts.ddtags)]
        : defaultTags();
    this.statusMap = { ...DEFAULT_STATUS_MAP, ...opts.statusMap };
    this.batchSize = Math.min(Math.max(1, opts.batchSize ?? 100), MAX_BATCH_COUNT);
    this.flushIntervalMs = opts.flushIntervalMs ?? 1000;
    this.compress = opts.compress ?? true;
  }

  override log(info: Record<string, unknown>, next: () => void): void {
    setImmediate(() => this.emit('logged', info));

    const record = safeStringify(this.toRecord(info));
    const bytes = Buffer.byteLength(record, 'utf8');
    if (this.bufferBytes + bytes > MAX_BATCH_BYTES) this.drainBuffer();
    this.buffer.push(record);
    this.bufferBytes += bytes + 1;

    if (this.buffer.length >= this.batchSize) {
      this.drainBuffer();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.drainBuffer(), this.flushIntervalMs);
      this.timer.unref();
    }
    next();
  }

  override close(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    super.close();
  }

  /** Build the JSON record sent to Datadog for one winston `info` object. */
  toRecord(info: Record<string, unknown>): Record<string, unknown> {
    const { message } = info;
    const level = rawLevel(info);
    const meta = extractMeta(info, ['level', 'message', 'ddtags']);

    if (typeof meta.stack === 'string') {
      const existing = isPlainObject(meta.error) ? meta.error : {};
      meta.error = {
        // format.errors() copies message and stack but not name, so read the class from the stack.
        kind: typeof meta.name === 'string' ? meta.name : errorKindFromStack(meta.stack),
        message: typeof message === 'string' ? message : undefined,
        ...existing,
        stack: meta.stack,
      };
      delete meta.stack;
    } else if (meta.error instanceof Error) {
      meta.error = serializeError(meta.error);
    }

    if (!TIMESTAMP_KEYS.some((k) => k in meta)) meta.date = Date.now();

    // dd-trace log injection adds `dd: { trace_id, span_id, service, env, version }`. It is sent
    // as-is (Datadog links logs to traces on `dd.trace_id` / `dd.span_id`) and fills in `service`
    // and the `env:` / `version:` tags when the transport doesn't set them.
    const trace = isPlainObject(info.dd) ? info.dd : undefined;
    const service = this.service ?? (typeof trace?.service === 'string' ? trace.service : undefined);

    const tags = [...this.tags, ...toTagList(info.ddtags)];
    for (const key of ['env', 'version'] as const) {
      const value = trace?.[key];
      if (typeof value === 'string' && value && !tags.some((t) => t.startsWith(`${key}:`)))
        tags.push(`${key}:${value}`);
    }
    const record: Record<string, unknown> = {
      ddsource: this.ddsource,
      hostname: this.hostname,
      ...(service ? { service } : {}),
      ...meta,
      message: typeof message === 'string' ? message : message === undefined ? '' : safeStringify(message),
      status: this.statusMap[level] ?? level,
    };
    if (tags.length) record.ddtags = tags.join(',');
    return record;
  }

  protected override drainBuffer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.buffer.length === 0) return;
    const records = this.buffer;
    this.buffer = [];
    this.bufferBytes = 0;
    this.send({
      url: this.intakeUrl,
      headers: {},
      body: `[${records.join(',')}]`,
      count: records.length,
      compress: this.compress,
    });
  }
}

function defaultTags(): string[] {
  const tags = toTagList(process.env.DD_TAGS);
  if (process.env.DD_ENV) tags.push(`env:${process.env.DD_ENV}`);
  if (process.env.DD_VERSION) tags.push(`version:${process.env.DD_VERSION}`);
  return tags;
}

function regionToSite(region: string | undefined): string | undefined {
  if (!region) return undefined;
  const site = REGION_SITES[region.toLowerCase()];
  if (!site) throw new TypeError(`winston-datadog: unknown intakeRegion "${region}"; use the \`site\` option instead.`);
  return site;
}

/** `TypeError: boom\n    at ...` -> `TypeError`. */
function errorKindFromStack(stack: string): string {
  return /^([A-Za-z_$][\w$]*)(?::|\n|$)/.exec(stack)?.[1] ?? 'Error';
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Error);
}
