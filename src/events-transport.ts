import type TransportStream from 'winston-transport';
import { BaseDatadogTransport } from './base.js';
import {
  type DatadogConnectionOptions,
  defaultHostname,
  extractMeta,
  rawLevel,
  safeStringify,
  toTagList,
} from './shared.js';

/** `alert_type` values accepted by the Datadog Events API. */
export type DatadogAlertType = 'error' | 'warning' | 'info' | 'success' | 'user_update' | 'recommendation' | 'snapshot';

/** Fields applied to every event. Mutate `transport.defaults` at runtime, or pass them to the constructor. */
export interface DatadogEventDefaults {
  /** Event title (max 100 characters). Default: `LOG`. */
  title: string;
  /** `normal` or `low`. Default: `normal`. */
  priority: 'normal' | 'low';
  /** Host to associate with the event. Default: `os.hostname()`. */
  host: string;
  /** Tags applied to the event. Default: `['env:' + (NODE_ENV || 'local')]`. */
  tags: string[];
  /** Arbitrary string used to group events (max 100 characters). */
  aggregationKey?: string;
  /** Source type, e.g. `my apps`, `jenkins`, `git`. */
  sourceTypeName?: string;
}

export interface DatadogEventTransportOptions extends TransportStream.TransportStreamOptions, DatadogConnectionOptions {
  /** Datadog application key. Not required to post events; sent as `DD-APPLICATION-KEY` when given. */
  appKey?: string;
  /** Initial event fields. Merged over the built-in defaults. */
  defaults?: Partial<DatadogEventDefaults>;
  /** Use the log message as the event title instead of `defaults.title`. Default: false. */
  useTextAsTitle?: boolean;
  /** Map winston level -> `alert_type`. Merged over `DEFAULT_ALERT_TYPE_MAP`. */
  levelMap?: Record<string, DatadogAlertType>;
  /** Gzip request bodies. Default: false. */
  compress?: boolean;
  /** Override the endpoint URL (proxies, tests). Default: `https://api.<site>/api/v1/events`. */
  apiUrl?: string;
}

/** Winston (npm + syslog) level -> event `alert_type`. Unknown levels become `info`. */
export const DEFAULT_ALERT_TYPE_MAP: Readonly<Record<string, DatadogAlertType>> = Object.freeze({
  error: 'error',
  warn: 'warning',
  info: 'info',
  http: 'info',
  verbose: 'info',
  debug: 'info',
  silly: 'info',
  emerg: 'error',
  alert: 'error',
  crit: 'error',
  warning: 'warning',
  notice: 'info',
});

export const MAX_EVENT_TEXT_LENGTH = 4000;
export const MAX_EVENT_TITLE_LENGTH = 100;

const builtInDefaults = (): DatadogEventDefaults => ({
  title: 'LOG',
  priority: 'normal',
  host: defaultHostname(),
  tags: [`env:${process.env.NODE_ENV || 'local'}`],
});

/**
 * Winston transport that posts each log as a Datadog **event** (Events API v1),
 * the behaviour of winston-datadog 1.x. Events are meant for notable, low-volume
 * occurrences (deploys, alerts); use `DatadogTransport` for regular logging.
 */
export class DatadogEventTransport extends BaseDatadogTransport {
  readonly name = 'datadog-events';
  readonly apiUrl: string;
  readonly compress: boolean;
  /** Fields applied to every event. Safe to mutate; `resetDefaults()` restores the constructor values. */
  defaults: DatadogEventDefaults;
  /** Use the log message as the event title. */
  useTextAsTitle: boolean;
  /** Winston level -> `alert_type`. Safe to mutate. */
  levelMap: Record<string, DatadogAlertType>;

  private readonly appKey: string | undefined;
  private readonly initialDefaults: DatadogEventDefaults;

  constructor(opts: DatadogEventTransportOptions = {}) {
    super(opts);
    this.appKey = opts.appKey ?? process.env.DD_APP_KEY;
    this.apiUrl = opts.apiUrl ?? `https://api.${this.site}/api/v1/events`;
    this.compress = opts.compress ?? false;
    this.useTextAsTitle = opts.useTextAsTitle ?? false;
    this.levelMap = { ...DEFAULT_ALERT_TYPE_MAP, ...opts.levelMap };
    const given = Object.fromEntries(Object.entries(opts.defaults ?? {}).filter(([, v]) => v !== undefined));
    this.initialDefaults = { ...builtInDefaults(), ...given };
    if (opts.defaults?.tags) this.initialDefaults.tags = toTagList(opts.defaults.tags);
    this.defaults = cloneDefaults(this.initialDefaults);
  }

  /** Restore `defaults` to the values the transport was constructed with. */
  resetDefaults(): void {
    this.defaults = cloneDefaults(this.initialDefaults);
  }

  override log(info: Record<string, unknown>, next: () => void): void {
    setImmediate(() => this.emit('logged', info));
    this.send({
      url: this.apiUrl,
      headers: this.appKey ? { 'DD-APPLICATION-KEY': this.appKey } : {},
      body: safeStringify(this.toEvent(info)),
      count: 1,
      compress: this.compress,
    });
    next();
  }

  /** Build the Events API payload for one winston `info` object. */
  toEvent(info: Record<string, unknown>): Record<string, unknown> {
    const d = this.defaults;
    const message =
      typeof info.message === 'string' ? info.message : info.message == null ? '' : safeStringify(info.message);
    const event: Record<string, unknown> = {
      title: truncate(this.useTextAsTitle && message ? message : d.title, MAX_EVENT_TITLE_LENGTH),
      text: truncate(buildText(message, info), MAX_EVENT_TEXT_LENGTH),
      priority: d.priority,
      host: d.host,
      tags: [...d.tags],
      alert_type: this.levelMap[rawLevel(info)] ?? 'info',
      date_happened: Math.floor(Date.now() / 1000),
    };
    if (d.aggregationKey) event.aggregation_key = truncate(d.aggregationKey, 100);
    if (d.sourceTypeName) event.source_type_name = d.sourceTypeName;
    return event;
  }
}

/** Same text layout as 1.x: `message | <stack>` or `message | <json meta>`. */
function buildText(message: string, info: Record<string, unknown>): string {
  let detail: string | undefined;
  if (typeof info.stack === 'string') {
    detail = info.stack;
  } else {
    const meta = extractMeta(info, ['level', 'message']);
    if (Object.keys(meta).length > 0) detail = safeStringify(meta);
  }
  if (!detail) return message;
  return message ? `${message} | ${detail}` : detail;
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) : s;
}

function cloneDefaults(d: DatadogEventDefaults): DatadogEventDefaults {
  return { ...d, tags: [...d.tags] };
}
