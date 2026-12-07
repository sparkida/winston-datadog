import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import winston from 'winston';
import { type DatadogResult, DatadogTransport, type DatadogTransportOptions } from '../src/index.js';
import { bodyOf, type FakeDatadog, startFakeDatadog } from './helpers.js';

type Rec = Record<string, unknown>;

describe('DatadogTransport (logs)', () => {
  let dd: FakeDatadog;
  beforeEach(async () => {
    dd = await startFakeDatadog();
  });
  afterEach(async () => {
    await dd.close();
    vi.unstubAllEnvs();
  });

  const make = (opts: DatadogTransportOptions = {}) =>
    new DatadogTransport({
      apiKey: 'test-key',
      intakeUrl: `${dd.url}/api/v2/logs`,
      hostname: 'test-host',
      service: 'svc',
      tags: ['env:test'],
      retryBaseDelayMs: 1,
      ...opts,
    });

  it('sends structured, gzipped records to the logs intake', async () => {
    const transport = make();
    const logger = winston.createLogger({ transports: [transport] });
    logger.info('hello world', { userId: 42, nested: { a: 1 } });
    logger.warn('careful', { ddtags: 'team:core' });
    await transport.flush();

    expect(dd.requests).toHaveLength(1);
    const [req] = dd.requests;
    expect(req?.method).toBe('POST');
    expect(req?.url).toBe('/api/v2/logs');
    expect(req?.headers['dd-api-key']).toBe('test-key');
    expect(req?.headers['content-encoding']).toBe('gzip');
    const [first, second] = bodyOf(dd);
    expect(first).toMatchObject({
      message: 'hello world',
      status: 'info',
      service: 'svc',
      ddsource: 'nodejs',
      hostname: 'test-host',
      ddtags: 'env:test',
      userId: 42,
      nested: { a: 1 },
    });
    expect(typeof first?.date).toBe('number');
    expect(second).toMatchObject({ message: 'careful', status: 'warning', ddtags: 'env:test,team:core' });
  });

  it('sends a batch as soon as batchSize is reached', async () => {
    const transport = make({ batchSize: 2, flushIntervalMs: 60_000 });
    const logger = winston.createLogger({ transports: [transport] });
    logger.info('a');
    logger.info('b');
    logger.info('c');
    await vi.waitFor(() => expect(dd.requests).toHaveLength(1));
    expect(bodyOf(dd, 0).map((r) => r.message)).toEqual(['a', 'b']);
    await transport.flush();
    expect(dd.requests).toHaveLength(2);
    expect(bodyOf(dd, 1).map((r) => r.message)).toEqual(['c']);
  });

  it('sends a partial batch after flushIntervalMs', async () => {
    const transport = make({ flushIntervalMs: 20 });
    winston.createLogger({ transports: [transport] }).info('tick');
    await vi.waitFor(() => expect(dd.requests).toHaveLength(1));
  });

  it('maps errors to Datadog error attributes', async () => {
    const transport = make({ compress: false });
    const logger = winston.createLogger({
      format: winston.format.errors({ stack: true }),
      transports: [transport],
    });
    logger.error(new Error('boom'));
    logger.info('with error meta', { error: new TypeError('bad type') });
    logger.error(new RangeError('out of range'));
    await transport.flush();
    const [a, b, c] = bodyOf(dd, 0);
    expect(dd.requests[0]?.headers['content-encoding']).toBeUndefined();
    expect(a).toMatchObject({ status: 'error', message: 'boom', error: { kind: 'Error', message: 'boom' } });
    expect(a).toHaveProperty('error.stack', expect.stringContaining('Error: boom'));
    expect(a).not.toHaveProperty('stack');
    expect(b?.error).toMatchObject({ kind: 'TypeError', message: 'bad type' });
    expect(c?.error).toMatchObject({ kind: 'RangeError', message: 'out of range' }); // kind read from the stack
  });

  it('keeps a user-supplied timestamp instead of adding date', async () => {
    const transport = make();
    const logger = winston.createLogger({ format: winston.format.timestamp(), transports: [transport] });
    logger.info('t');
    await transport.flush();
    const [rec] = bodyOf(dd, 0);
    expect(typeof rec?.timestamp).toBe('string');
    expect(rec).not.toHaveProperty('date');
  });

  it('applies statusMap overrides and passes unknown levels through', () => {
    const transport = make({ statusMap: { info: 'notice' } });
    expect(transport.toRecord({ level: 'info', message: 'x' }).status).toBe('notice');
    expect(transport.toRecord({ level: 'silly', message: 'x' }).status).toBe('debug');
    expect(transport.toRecord({ level: 'custom', message: 'x' }).status).toBe('custom');
  });

  it('serializes non-string messages, circular refs and BigInt safely', async () => {
    const transport = make();
    expect(transport.toRecord({ level: 'info', message: { obj: true } }).message).toBe('{"obj":true}');
    const circular: Rec = { name: 'loop' };
    circular.self = circular;
    transport.log({ level: 'info', message: 'm', circular, big: 10n }, () => {});
    await transport.flush();
    const [rec] = bodyOf(dd, 0);
    expect(rec).toMatchObject({ big: '10', circular: { name: 'loop', self: '[Circular]' } });
  });

  it('retries transient failures and emits result', async () => {
    dd.statuses.push(503, 500);
    const transport = make();
    const results: DatadogResult[] = [];
    transport.on('result', (r: DatadogResult) => results.push(r));
    transport.log({ level: 'info', message: 'retry me' }, () => {});
    await transport.flush();
    expect(dd.requests).toHaveLength(3);
    expect(results).toEqual([{ ok: true, statusCode: 202, body: {}, count: 1 }]);
  });

  it('emits warn (not error) when Datadog rejects a batch', async () => {
    dd.statuses.push(403);
    const transport = make();
    const warnings: Error[] = [];
    const results: DatadogResult[] = [];
    transport.on('warn', (e: Error) => warnings.push(e));
    transport.on('result', (r: DatadogResult) => results.push(r));
    transport.log({ level: 'info', message: 'nope' }, () => {});
    await transport.flush();
    expect(dd.requests).toHaveLength(1);
    expect(warnings[0]?.message).toMatch(/responded 403/);
    expect(results[0]).toMatchObject({ ok: false, statusCode: 403 });
  });

  it('emits warn on network failure after retries', async () => {
    const transport = make({ intakeUrl: 'http://127.0.0.1:1/nowhere', maxRetries: 1 });
    const warnings: Error[] = [];
    transport.on('warn', (e: Error) => warnings.push(e));
    transport.log({ level: 'info', message: 'lost' }, () => {});
    await transport.flush();
    expect(warnings[0]?.message).toMatch(/request failed/);
  });

  it('flushes pending records when the logger ends', async () => {
    const transport = make({ flushIntervalMs: 60_000 });
    const logger = winston.createLogger({ transports: [transport] });
    const finished = new Promise((resolve) => transport.on('finish', resolve));
    logger.info('last words');
    logger.end();
    await finished;
    expect(dd.requests).toHaveLength(1);
  });

  it('resolves credentials, site and tags from the environment', () => {
    vi.stubEnv('DD_API_KEY', 'env-key');
    vi.stubEnv('DD_SITE', 'datadoghq.eu');
    vi.stubEnv('DD_SERVICE', 'env-svc');
    vi.stubEnv('DD_ENV', 'prod');
    vi.stubEnv('DD_VERSION', '1.2.3');
    vi.stubEnv('DD_TAGS', 'team:a, region:b');
    const t = new DatadogTransport();
    expect(t.intakeUrl).toBe('https://http-intake.logs.datadoghq.eu/api/v2/logs');
    expect(t.service).toBe('env-svc');
    expect(t.tags).toEqual(['team:a', 'region:b', 'env:prod', 'version:1.2.3']);
  });

  it('builds the intake URL from site', () => {
    expect(make({ intakeUrl: undefined, site: 'us5.datadoghq.com' }).intakeUrl).toBe(
      'https://http-intake.logs.us5.datadoghq.com/api/v2/logs',
    );
  });

  it('passes dd-trace log injection through for trace correlation', () => {
    // Shape captured from dd-trace 6.x with logInjection: true.
    const dd = {
      trace_id: '6b17383d0000000038779437ced45674',
      span_id: '4068883755766666868',
      service: 'probe-svc',
      version: '9.9.9',
      env: 'test',
    };
    const fromTrace = make({ service: undefined, tags: [] }).toRecord({ level: 'info', message: 'in span', dd });
    expect(fromTrace).toMatchObject({ dd, service: 'probe-svc', ddtags: 'env:test,version:9.9.9' });

    const configured = make().toRecord({ level: 'info', message: 'in span', dd });
    expect(configured).toMatchObject({ dd, service: 'svc', ddtags: 'env:test,version:9.9.9' });
  });

  it('accepts datadog-winston options (ddtags, intakeRegion)', () => {
    const t = new DatadogTransport({ apiKey: 'k', ddtags: 'team:a,region:b', intakeRegion: 'eu' });
    expect(t.tags).toEqual(['team:a', 'region:b']);
    expect(t.intakeUrl).toBe('https://http-intake.logs.datadoghq.eu/api/v2/logs');
    expect(new DatadogTransport({ apiKey: 'k', tags: ['x'], ddtags: 'y' }).tags).toEqual(['x', 'y']);
    expect(new DatadogTransport({ apiKey: 'k', intakeRegion: 'eu', site: 'us5.datadoghq.com' }).intakeUrl).toContain(
      'us5.datadoghq.com',
    );
    expect(() => new DatadogTransport({ apiKey: 'k', intakeRegion: 'mars' })).toThrow(/unknown intakeRegion/);
  });

  it('caps concurrent requests and queues the rest', async () => {
    dd.holding = true;
    const transport = make({ batchSize: 1, maxConcurrentRequests: 2 });
    for (const m of ['a', 'b', 'c', 'd']) transport.log({ level: 'info', message: m }, () => {});
    await vi.waitFor(() => expect(dd.requests).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 30));
    expect(dd.requests).toHaveLength(2); // c and d wait for a free slot
    const flushed = transport.flush();
    dd.release();
    await flushed;
    expect(dd.requests.map((_, i) => bodyOf(dd, i)[0]?.message).sort()).toEqual(['a', 'b', 'c', 'd']); // queued requests may arrive in any order
  });

  it('drops the oldest queued records when the queue is full', async () => {
    dd.holding = true;
    const transport = make({ batchSize: 1, maxConcurrentRequests: 1, maxQueuedRecords: 2 });
    const warnings: (Error & { dropped?: number })[] = [];
    transport.on('warn', (e: Error) => warnings.push(e));
    for (const m of ['a', 'b', 'c', 'd', 'e']) transport.log({ level: 'info', message: m }, () => {});
    // a is in flight; b, c, d, e queued with room for 2 -> b and c dropped
    expect(warnings.map((w) => w.dropped)).toEqual([1, 1]);
    expect(warnings[0]?.message).toMatch(/send queue full/);
    const flushed = transport.flush();
    await vi.waitFor(() => expect(dd.requests).toHaveLength(1));
    dd.release();
    await flushed;
    expect(dd.requests.map((_, i) => bodyOf(dd, i)[0]?.message).sort()).toEqual(['a', 'd', 'e']);
  });

  it('maps the raw level even when colorize() rewrote info.level', async () => {
    const transport = make();
    const logger = winston.createLogger({
      format: winston.format.combine(winston.format.colorize(), winston.format.simple()),
      transports: [transport],
    });
    logger.error('red');
    await transport.flush();
    expect(bodyOf(dd)[0]).toMatchObject({ status: 'error' });
  });

  it('measures batch size in UTF-8 bytes', async () => {
    const transport = make({ flushIntervalMs: 60_000 });
    const euro = '€'.repeat(1_600_000); // 1.6M chars, 4.8 MB in UTF-8
    transport.log({ level: 'info', message: euro }, () => {});
    transport.log({ level: 'info', message: euro }, () => {});
    await transport.flush();
    expect(dd.requests).toHaveLength(2);
  });

  it('keeps sibling references to the same object', async () => {
    const transport = make();
    const user = { id: 1 };
    transport.log({ level: 'info', message: 'm', actor: user, target: user }, () => {});
    await transport.flush();
    expect(bodyOf(dd)[0]).toMatchObject({ actor: { id: 1 }, target: { id: 1 } });
  });

  it('survives a throwing result listener', async () => {
    const transport = make();
    transport.on('result', () => {
      throw new Error('listener bug');
    });
    transport.log({ level: 'info', message: 'm' }, () => {});
    await expect(transport.flush()).resolves.toBeUndefined();
    transport.log({ level: 'info', message: 'n' }, () => {});
    await transport.flush();
    expect(dd.requests).toHaveLength(2);
  });

  it('treats empty DD_SITE / DD_SERVICE as unset', () => {
    vi.stubEnv('DD_SITE', '');
    vi.stubEnv('DD_SERVICE', '');
    const t = new DatadogTransport({ apiKey: 'k' });
    expect(t.intakeUrl).toBe('https://http-intake.logs.datadoghq.com/api/v2/logs');
    expect(t.service).toBeUndefined();
  });

  it('requires an API key', () => {
    vi.stubEnv('DD_API_KEY', '');
    expect(() => new DatadogTransport()).toThrow(/API key is required/);
  });
});
