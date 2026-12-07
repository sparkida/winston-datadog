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
  /**
   * Events API v1: `normal` or `low`. Events API v2: `'1'` (highest) to `'5'`; `low` is sent as `'5'`
   * and `normal` is left out (Datadog's default). Default: `normal`.
   */
  priority: 'normal' | 'low' | '1' | '2' | '3' | '4' | '5';
  /** Host to associate with the event. Default: `os.hostname()`. */
  host: string;
  /** Tags applied to the event. Default: `['env:' + (NODE_ENV || 'local')]`. */
  tags: string[];
  /** Arbitrary string used to group events (max 100 characters). */
  aggregationKey?: string;
  /** Source type, e.g. `my apps`, `jenkins`, `git`. v2 has no such field; it is sent as `custom.source_type_name`. */
  sourceTypeName?: string;
}

export interface DatadogEventTransportOptions extends TransportStream.TransportStreamOptions, DatadogConnectionOptions {
  /** Datadog application key. Not required to post events; sent as `DD-APPLICATION-KEY` when given. */
  appKey?: string;
  /**
   * Service the events belong to, sent as a `service:<name>` tag (which is how Datadog sets an
   * event's service). Defaults to `process.env.DD_SERVICE`. Skipped if the tags already have `service:`.
   */
  service?: string;
  /** Initial event fields. Merged over the built-in defaults. */
  defaults?: Partial<DatadogEventDefaults>;
  /** Use the log message as the event title instead of `defaults.title`. Default: false. */
  useTextAsTitle?: boolean;
  /** Map winston level -> `alert_type`. Merged over `DEFAULT_ALERT_TYPE_MAP`. */
  levelMap?: Record<string, DatadogAlertType>;
  /** Gzip request bodies. Default: false. */
  compress?: boolean;
  /**
   * Which Events API to use. Default: `v2`, which every Datadog org accepts. `v1` (what 1.x used)
   * is deprecated and only works for orgs that used it before; new orgs get a 403.
   */
  apiVersion?: 'v2' | 'v1';
  /**
   * Override the endpoint URL (proxies, tests). Default: `https://event-management-intake.<site>/api/v2/events`
   * for v2, `https://api.<site>/api/v1/events` for v1.
   */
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
/** Title limit for Events API v1. v2 allows 500 characters. */
export const MAX_EVENT_TITLE_LENGTH = 100;
const MAX_EVENT_TITLE_LENGTH_V2 = 500;
const MAX_EVENT_TAGS_V2 = 100;

const builtInDefaults = (): DatadogEventDefaults => ({
  title: 'LOG',
  priority: 'normal',
  host: defaultHostname(),
  tags: [`env:${process.env.NODE_ENV || 'local'}`],
});

/**
 * Winston transport that posts each log as a Datadog **event** (Events API v2 by default,
 * v1 optionally), the behaviour of winston-datadog 1.x. Events are meant for notable, low-volume
 * occurrences (deploys, alerts); use `DatadogTransport` for regular logging.
 */
export class DatadogEventTransport extends BaseDatadogTransport {
  readonly name = 'datadog-events';
  readonly apiUrl: string;
  readonly apiVersion: 'v2' | 'v1';
  readonly compress: boolean;
  readonly service: string | undefined;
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
    this.apiVersion = opts.apiVersion ?? 'v2';
    this.service = opts.service ?? (process.env.DD_SERVICE || undefined);
    this.apiUrl =
      opts.apiUrl ??
      (this.apiVersion === 'v1'
        ? `https://api.${this.site}/api/v1/events`
        : `https://event-management-intake.${this.site}/api/v2/events`);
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

  /** Build the Events API payload (v1 or v2, per `apiVersion`) for one winston `info` object. */
  toEvent(info: Record<string, unknown>): Record<string, unknown> {
    return this.apiVersion === 'v1' ? this.toEventV1(info) : this.toEventV2(info);
  }

  private toEventV2(info: Record<string, unknown>): Record<string, unknown> {
    const d = this.defaults;
    const message = messageOf(info);
    const alertType = this.levelMap[rawLevel(info)] ?? 'info';
    const details: Record<string, unknown> = {
      status: alertType === 'error' ? 'error' : alertType === 'warning' ? 'warn' : 'ok',
    };
    const priority = d.priority === 'low' ? '5' : d.priority === 'normal' ? undefined : d.priority;
    if (priority) details.priority = priority;
    if (d.sourceTypeName) details.custom = { source_type_name: d.sourceTypeName };

    const attributes: Record<string, unknown> = {
      title: truncate(this.useTextAsTitle && message ? message : d.title, MAX_EVENT_TITLE_LENGTH_V2),
      message: truncate(buildText(message, info), MAX_EVENT_TEXT_LENGTH),
      category: 'alert',
      integration_id: 'custom-events',
      host: d.host,
      tags: this.eventTags().slice(0, MAX_EVENT_TAGS_V2),
      timestamp: new Date().toISOString(),
      attributes: details,
    };
    if (d.aggregationKey) attributes.aggregation_key = truncate(d.aggregationKey, 100);
    return { data: { type: 'event', attributes } };
  }

  private eventTags(): string[] {
    const tags = [...this.defaults.tags];
    if (this.service && !tags.some((t) => t.startsWith('service:'))) tags.push(`service:${this.service}`);
    return tags;
  }

  private toEventV1(info: Record<string, unknown>): Record<string, unknown> {
    const d = this.defaults;
    const message = messageOf(info);
    const event: Record<string, unknown> = {
      title: truncate(this.useTextAsTitle && message ? message : d.title, MAX_EVENT_TITLE_LENGTH),
      text: truncate(buildText(message, info), MAX_EVENT_TEXT_LENGTH),
      priority: d.priority === 'low' || d.priority === 'normal' ? d.priority : 'normal',
      host: d.host,
      tags: this.eventTags(),
      alert_type: this.levelMap[rawLevel(info)] ?? 'info',
      date_happened: Math.floor(Date.now() / 1000),
    };
    if (d.aggregationKey) event.aggregation_key = truncate(d.aggregationKey, 100);
    if (d.sourceTypeName) event.source_type_name = d.sourceTypeName;
    return event;
  }
}

function messageOf(info: Record<string, unknown>): string {
  return typeof info.message === 'string' ? info.message : info.message == null ? '' : safeStringify(info.message);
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
