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
  private readonly inflight = new Set<Promise<void>>();

  constructor(opts: DatadogConnectionOptions & TransportStream.TransportStreamOptions) {
    super(opts);
    this.apiKey = resolveApiKey(opts.apiKey);
    this.site = resolveSite(opts.site);
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.retryBaseDelayMs = opts.retryBaseDelayMs ?? 500;
  }

  /** Resolves once every queued record has been sent (or has failed). Never rejects. */
  async flush(): Promise<void> {
    this.drainBuffer();
    while (this.inflight.size > 0) {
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

  protected send(req: SendOptions): void {
    const p = this.doSend(req).finally(() => this.inflight.delete(p));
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
      this.emit('warn', wrapError(`request failed: ${(err as Error)?.message ?? err}`, err));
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
