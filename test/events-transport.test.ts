import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import winston from 'winston';
import { DatadogEventTransport, type DatadogEventTransportOptions, type DatadogResult } from '../src/index.js';
import { bodyOf, type FakeDatadog, startFakeDatadog } from './helpers.js';

type Rec = Record<string, unknown>;

describe('DatadogEventTransport (events)', () => {
  let dd: FakeDatadog;
  beforeEach(async () => {
    dd = await startFakeDatadog({ status: 'ok', event: { id: 1 } });
  });
  afterEach(async () => {
    await dd.close();
    vi.unstubAllEnvs();
  });

  const make = (opts: DatadogEventTransportOptions = {}) =>
    new DatadogEventTransport({
      apiKey: 'test-key',
      apiUrl: `${dd.url}/api/v1/events`,
      defaults: { host: 'test-host', tags: ['env:test'] },
      retryBaseDelayMs: 1,
      ...opts,
    });

  it('posts one event per log with the 1.x payload shape', async () => {
    const transport = make({ appKey: 'app-key' });
    const results: DatadogResult[] = [];
    transport.on('result', (r: DatadogResult) => results.push(r));
    const logger = winston.createLogger({ transports: [transport] });
    logger.warn('disk filling up', { pct: 91 });
    await transport.flush();

    expect(dd.requests).toHaveLength(1);
    const req = dd.requests[0];
    expect(req?.url).toBe('/api/v1/events');
    expect(req?.headers['dd-api-key']).toBe('test-key');
    expect(req?.headers['dd-application-key']).toBe('app-key');
    expect(req?.json).toMatchObject({
      title: 'LOG',
      text: 'disk filling up | {"pct":91}',
      priority: 'normal',
      host: 'test-host',
      tags: ['env:test'],
      alert_type: 'warning',
    });
    expect(typeof bodyOf<Rec>(dd).date_happened).toBe('number');
    expect(results[0]).toEqual({ ok: true, statusCode: 202, body: { status: 'ok', event: { id: 1 } }, count: 1 });
  });

  it('formats errors with their stack', () => {
    const transport = make();
    const err = new Error('Server broke!');
    const event = transport.toEvent({ level: 'error', message: 'Server broke!', stack: err.stack });
    expect(event.alert_type).toBe('error');
    expect(event.text).toMatch(/^Server broke! \| Error: Server broke!/);
  });

  it('uses meta alone when there is no message', () => {
    expect(make().toEvent({ level: 'info', message: '', foo: 'bar' }).text).toBe('{"foo":"bar"}');
  });

  it('supports useTextAsTitle and truncates title/text', () => {
    const transport = make({ useTextAsTitle: true });
    const long = 'x'.repeat(5000);
    const event = transport.toEvent({ level: 'info', message: long });
    expect((event.title as string).length).toBe(100);
    expect((event.text as string).length).toBe(4000);
  });

  it('lets defaults be mutated at runtime and reset', () => {
    const transport = make({
      defaults: { title: 'Deploys', tags: ['a'], aggregationKey: 'k', sourceTypeName: 'my apps' },
    });
    transport.defaults.title = 'Changed';
    transport.defaults.tags.push('b');
    expect(transport.toEvent({ level: 'info', message: 'm' })).toMatchObject({
      title: 'Changed',
      tags: ['a', 'b'],
      aggregation_key: 'k',
      source_type_name: 'my apps',
    });
    transport.resetDefaults();
    expect(transport.toEvent({ level: 'info', message: 'm' })).toMatchObject({ title: 'Deploys', tags: ['a'] });
  });

  it('ignores undefined fields in defaults', () => {
    const t = make({ defaults: { title: undefined, host: undefined, tags: ['a'] } });
    expect(t.toEvent({ level: 'info', message: 'm' })).toMatchObject({ title: 'LOG', tags: ['a'] });
    expect(typeof t.defaults.host).toBe('string');
  });

  it('maps levels through levelMap', () => {
    const transport = make({ levelMap: { info: 'success' } });
    expect(transport.toEvent({ level: 'info', message: 'm' }).alert_type).toBe('success');
    transport.levelMap.verbose = 'snapshot';
    expect(transport.toEvent({ level: 'verbose', message: 'm' }).alert_type).toBe('snapshot');
    expect(transport.toEvent({ level: 'weird', message: 'm' }).alert_type).toBe('info');
  });

  it('uses NODE_ENV for default tags and DD_SITE for the URL', () => {
    vi.stubEnv('NODE_ENV', 'staging');
    vi.stubEnv('DD_SITE', 'us3.datadoghq.com');
    const t = new DatadogEventTransport({ apiKey: 'k' });
    expect(t.defaults.tags).toEqual(['env:staging']);
    expect(t.apiUrl).toBe('https://api.us3.datadoghq.com/api/v1/events');
  });
});
