/**
 * Live smoke test against a real Datadog account. Skipped unless DD_API_KEY is set.
 *   DD_API_KEY=... [DD_SITE=datadoghq.eu] npm run test:live
 */
import { describe, expect, it } from 'vitest';
import winston from 'winston';
import { DatadogEventTransport, type DatadogResult, DatadogTransport } from '../src/index.js';

const enabled = Boolean(process.env.DD_API_KEY);

describe.skipIf(!enabled)('live Datadog', () => {
  it('accepts a batch of logs', async () => {
    const transport = new DatadogTransport({ service: 'winston-datadog-ci', tags: ['source:ci'] });
    const results: DatadogResult[] = [];
    transport.on('result', (r: DatadogResult) => results.push(r));
    const logger = winston.createLogger({ transports: [transport] });
    logger.info('winston-datadog live test', { run: Date.now() });
    logger.error('winston-datadog live test error', { error: new Error('expected') });
    await transport.flush();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ ok: true, statusCode: 202, count: 2 });
  });

  it('accepts an event', async () => {
    const transport = new DatadogEventTransport({
      defaults: { title: 'winston-datadog live test', tags: ['source:ci'] },
    });
    const results: DatadogResult[] = [];
    transport.on('result', (r: DatadogResult) => results.push(r));
    winston.createLogger({ transports: [transport] }).info('event body');
    await transport.flush();
    expect(results[0]).toMatchObject({ ok: true, statusCode: 202, body: { data: { type: 'event' } } });
  });
});
