import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import * as transform from '../src/codemods/v1-to-v2.js';

const require = createRequire(import.meta.url);
const { applyTransform } = require('jscodeshift/dist/testUtils') as {
  applyTransform: (mod: unknown, options: Record<string, unknown>, input: { source: string; path?: string }) => string;
};

const run = (source: string, options: Record<string, unknown> = {}) =>
  applyTransform(transform, options, { source, path: 'input.ts' });

const dedent = (s: string) => {
  const lines = s.replace(/^\n/, '').split('\n');
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^ */)?.[0].length ?? 0));
  return lines
    .map((l) => l.slice(indent))
    .join('\n')
    .trim();
};

describe('codemod v1-to-v2', () => {
  it('migrates the README basic setup (CommonJS) to DatadogEventTransport', () => {
    const input = dedent(`
      const winston = require('winston');
      const DatadogTransport = require('winston-datadog');
      const ddTransport = new DatadogTransport({
          api_key: process.env.DD_API_KEY,
          app_key: process.env.DD_APP_KEY
      });
      const logger = new winston.Logger({
          transports: [ddTransport]
      });
      ddTransport.receiveResults(logger);
      logger.on('DatadogResult', (res) => console.log(res.body));
      ddTransport.useTextAsTitle = true;
      ddTransport.options.title = 'My Custom Title';
      ddTransport.options.aggregation_key = 'agg';
      ddTransport.loglevels.info = 'success';
      ddTransport.resetOptions();
      ddTransport.stopResults();
    `);
    expect(run(input)).toBe(
      dedent(`
      const winston = require('winston');
      const {
          DatadogEventTransport
      } = require('winston-datadog');
      const ddTransport = new DatadogEventTransport({
          apiKey: process.env.DD_API_KEY,
          appKey: process.env.DD_APP_KEY
      });
      const logger = winston.createLogger({
          transports: [ddTransport]
      });
      ddTransport.on('result', (res) => console.log(res.body));
      ddTransport.useTextAsTitle = true;
      ddTransport.defaults.title = 'My Custom Title';
      ddTransport.defaults.aggregationKey = 'agg';
      ddTransport.levelMap.info = 'success';
      ddTransport.resetDefaults();
      ddTransport.removeAllListeners('result');
    `),
    );
  });

  it('migrates ESM default imports, class fields and TS types', () => {
    const input = dedent(`
      import Datadog from 'winston-datadog';
      import * as winston from 'winston';
      class Svc {
        transport: Datadog = new Datadog(creds);
        start(logger: winston.Logger) {
          this.transport.receiveResults(logger);
          logger.once('DatadogResult', () => {});
        }
      }
    `);
    expect(run(input)).toBe(
      dedent(`
      import { DatadogEventTransport } from 'winston-datadog';
      import * as winston from 'winston';
      class Svc {
        transport: DatadogEventTransport = new DatadogEventTransport({
          apiKey: creds.api_key,
          appKey: creds.app_key
        });
        start(logger: winston.Logger) {
          this.transport.once('result', () => {});
        }
      }
    `),
    );
  });

  it('maps a listener to the transport via receiveResults when several instances exist', () => {
    const out = run(
      dedent(`
      const DD = require('winston-datadog');
      const a = new DD({ api_key: k });
      const b = new DD({ api_key: k });
      b.receiveResults(log);
      log.on('DatadogResult', fn);
    `),
    );
    expect(out).toContain("b.on('result', fn);");
    expect(out).not.toContain('receiveResults');
  });

  it('leaves TODOs for things it cannot migrate', () => {
    const out = run(
      dedent(`
      var DatadogTransport = require('winston-datadog');
      var Options = DatadogTransport.prototype.Options;
      Options.prototype.title = 'Custom Global Title';
      const t = new DatadogTransport(getCreds());
      other.on('DatadogResult', fn);
      const u = new DatadogTransport({ api_key: k });
    `),
    );
    expect(out).toContain('// TODO(winston-datadog v2): prototype overrides');
    expect(out).toContain('// TODO(winston-datadog v2): constructor now takes');
    expect(out).toContain("// TODO(winston-datadog v2): 'DatadogResult' is no longer emitted");
    expect(out).toContain('DatadogEventTransport.prototype.Options');
  });

  it('supports --target=logs', () => {
    const out = run(
      dedent(`
      import DatadogTransport from "winston-datadog";
      const dd = new DatadogTransport({ api_key: KEY, app_key: APP });
      dd.options.tags = ["a"];
    `),
      { target: 'logs' },
    );
    expect(out).toBe(
      dedent(`
      import { DatadogTransport } from "winston-datadog";
      const dd = new DatadogTransport({
        apiKey: KEY
      });
      // TODO(winston-datadog v2): per-event options do not apply to logs; pass \`tags\`, \`hostname\`, \`service\` to the DatadogTransport constructor.
      dd.options.tags = ["a"];
    `),
    );
  });

  it('handles inline require and TS import-equals', () => {
    expect(run(`const t = new (require('winston-datadog'))({ api_key: k });`)).toContain(
      "require('winston-datadog').DatadogEventTransport)",
    );
    expect(run(`import DD = require('winston-datadog');\nnew DD({ api_key: k });`)).toContain(
      "import { DatadogEventTransport } from 'winston-datadog';",
    );
  });

  it('does not rename locals that shadow the import', () => {
    const out = run(
      dedent(`
      import Datadog from 'winston-datadog';
      const t = new Datadog({ api_key: k });
      function f(Datadog) { return Datadog.x; }
    `),
    );
    expect(out).toContain('new DatadogEventTransport({');
    expect(out).toContain('function f(Datadog) { return Datadog.x; }');
  });

  it('migrates a require() bound by assignment', () => {
    const out = run(`let DD;\nDD = require('winston-datadog');\nconst t = new DD({ api_key: k });`);
    expect(out).toContain("DatadogEventTransport = require('winston-datadog').DatadogEventTransport;");
    expect(out).toContain('new DatadogEventTransport({ apiKey: k })');
  });

  it('is idempotent and skips unrelated files', () => {
    const v2 = dedent(`
      const { DatadogEventTransport } = require('winston-datadog');
      const t = new DatadogEventTransport({ apiKey: k });
    `);
    expect(run(v2)).toBe('');
    expect(run(`const x = require('lodash');`)).toBe('');
  });

  it('can leave winston.Logger alone', () => {
    const src = `const winston = require('winston');\nconst l = new winston.Logger({});`;
    expect(run(src)).toContain('winston.createLogger({})');
    expect(run(src, { winston: false })).toBe('');
  });
});
