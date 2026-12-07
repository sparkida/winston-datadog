import TransportStream from 'winston-transport';
import { type DatadogConnectionOptions, type DatadogResult, postJson, resolveApiKey, resolveSite } from './shared.js';

export interface SendOptions {
  url: string;
  headers: Record<string, string>;
  body: string;
  count: number;
  compress: boolean;
}

/**
 * Plumbing shared by both transports: credentials, request tracking, retries,
 * and `'result'` / `'warn'` events. Not exported.
 */
export abstract class BaseDatadogTransport extends TransportStream {
  protected readonly apiKey: string;
  protected readonly site: string;
  protected readonly timeoutMs: number;
  protected readonly maxRetries: number;
  protected readonly retryBaseDelayMs: number;
  protected readonly maxConcurrentRequests: number;
  protected readonly maxQueuedRecords: number;
  private readonly inflight = new Set<Promise<void>>();
  /** Requests waiting for a free slot, oldest first. */
  private readonly queue: SendOptions[] = [];
  private queuedRecords = 0;

  constructor(opts: DatadogConnectionOptions & TransportStream.TransportStreamOptions) {
    super(opts);
    this.apiKey = resolveApiKey(opts.apiKey);
    this.site = resolveSite(opts.site);
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.retryBaseDelayMs = opts.retryBaseDelayMs ?? 500;
    this.maxConcurrentRequests = Math.max(1, opts.maxConcurrentRequests ?? 4);
    this.maxQueuedRecords = Math.max(1, opts.maxQueuedRecords ?? 10_000);
  }

  /** Resolves once every queued record has been sent (or has failed). Never rejects. */
  async flush(): Promise<void> {
    this.drainBuffer();
    while (this.inflight.size > 0 || this.queue.length > 0) {
      await Promise.all(this.inflight);
    }
  }

  /** Called by winston on `logger.close()` / `logger.remove(transport)`. */
  override close(): void {
    void this.flush().then(() => this.emit('closed'));
  }

  /** Writable hook: flush everything before the stream reports `'finish'`. */
  override _final(callback: (error?: Error | null) => void): void {
    this.flush().then(() => callback(), callback);
  }

  /** Subclasses with a buffer send it here; the default has nothing to drain. */
  protected drainBuffer(): void {}

  /** Send now if a slot is free, otherwise queue; drops the oldest queued records past `maxQueuedRecords`. */
  protected send(req: SendOptions): void {
    if (this.inflight.size < this.maxConcurrentRequests) {
      this.start(req);
      return;
    }
    this.queue.push(req);
    this.queuedRecords += req.count;

    let dropped = 0;
    // Never drop the request just queued, even if it alone is over the limit.
    while (this.queuedRecords > this.maxQueuedRecords && this.queue.length > 1) {
      const oldest = this.queue.shift() as SendOptions;
      this.queuedRecords -= oldest.count;
      dropped += oldest.count;
    }
    if (dropped > 0) {
      const err = wrapError(
        `send queue full (maxQueuedRecords=${this.maxQueuedRecords}); dropped ${dropped} oldest record(s)`,
        undefined,
      );
      this.emit('warn', Object.assign(err, { dropped }));
    }
  }

  private start(req: SendOptions): void {
    // A throwing 'result' / 'warn' listener must not reject this promise: nothing awaits it outside
    // flush(), so the rejection would be unhandled and crash the process.
    const p = this.doSend(req)
      .catch(() => {})
      .finally(() => {
        this.inflight.delete(p);
        const next = this.queue.shift();
        if (next) {
          this.queuedRecords -= next.count;
          this.start(next);
        }
      });
    this.inflight.add(p);
  }

  private async doSend(req: SendOptions): Promise<void> {
    let result: DatadogResult;
    try {
      const res = await postJson({
        url: req.url,
        headers: { 'DD-API-KEY': this.apiKey, ...req.headers },
        body: req.body,
        compress: req.compress,
        timeoutMs: this.timeoutMs,
        maxRetries: this.maxRetries,
        retryBaseDelayMs: this.retryBaseDelayMs,
      });
      result = {
        ok: res.statusCode >= 200 && res.statusCode < 300,
        statusCode: res.statusCode,
        body: res.body,
        count: req.count,
      };
    } catch (err) {
      result = { ok: false, statusCode: 0, body: null, count: req.count };
      this.emit(
        'warn',
        wrapError(`request failed: ${(err as Error)?.message ?? err}; ${req.count} record(s) dropped`, err, result),
      );
      this.emit('result', result);
      return;
    }
    if (!result.ok) {
      this.emit(
        'warn',
        wrapError(`Datadog responded ${result.statusCode}; ${req.count} record(s) dropped`, undefined, result),
      );
    }
    this.emit('result', result);
  }
}

function wrapError(message: string, cause: unknown, result?: DatadogResult): Error {
  const err = new Error(`winston-datadog: ${message}`, { cause });
  if (result) Object.assign(err, { result });
  return err;
}
