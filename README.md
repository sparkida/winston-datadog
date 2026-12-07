[![CI](https://github.com/sparkida/winston-datadog/actions/workflows/ci.yml/badge.svg)](https://github.com/sparkida/winston-datadog/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/winston-datadog.svg)](https://www.npmjs.com/package/winston-datadog)

# winston-datadog

[Winston 3](https://github.com/winstonjs/winston) transports for Datadog. No runtime dependencies besides `winston-transport`.

- **`DatadogTransport`**: sends logs to the [Datadog Logs HTTP intake](https://docs.datadoghq.com/api/latest/logs/#send-logs), batched and gzipped. Use this one for application logging.
- **`DatadogEventTransport`**: posts each log as a [Datadog event](https://docs.datadoghq.com/api/latest/events/#post-an-event). This is what 1.x did. Use it for low-volume, notable things like deploys, alerts and job results.

> **Upgrading from 1.x?** There are breaking changes. See [MIGRATION.md](./MIGRATION.md); a codemod handles most of it.

## Install

```bash
npm install winston winston-datadog
```

Requires Node.js 22 or later and winston 3. Ships ESM, CommonJS and TypeScript types.

## Logs (`DatadogTransport`)

```ts
import winston from 'winston';
import { DatadogTransport } from 'winston-datadog';

const datadog = new DatadogTransport({
  apiKey: process.env.DD_API_KEY, // default: DD_API_KEY
  site: 'datadoghq.com', // default: DD_SITE, or datadoghq.com
  service: 'checkout-api', // default: DD_SERVICE
  tags: ['team:payments'], // default: DD_TAGS + env:DD_ENV + version:DD_VERSION
});

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.errors({ stack: true }),
  transports: [new winston.transports.Console(), datadog],
});

logger.info('order placed', { orderId: 'A-1001', amount: 42.5 });
logger.error(new Error('payment gateway timeout'));
```

Each winston `info` object becomes one structured Datadog log record:

| Datadog attribute                            | Comes from                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------- |
| `message`                                    | `info.message` (objects are JSON-encoded)                                             |
| `status`                                     | `info.level` through `statusMap` (`warn` → `warning`, `verbose`/`silly` → `debug`, …) |
| `service`, `hostname`, `ddsource`            | constructor options (meta fields with the same name override them per record)         |
| `ddtags`                                     | `tags` option plus `info.ddtags` (array or comma-separated string)                    |
| `error.kind`, `error.message`, `error.stack` | `info.stack` (from `format.errors`), or an `Error` passed as `meta.error`             |
| `date`                                       | time of the log call, unless the record already has `timestamp` / `date`              |
| everything else                              | the rest of `info`, as attributes                                                     |

### Options

| Option                                                              | Default                                       |                                                                                                                       |
| ------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `apiKey`                                                            | `DD_API_KEY`                                  | Required (throws if neither is set).                                                                                  |
| `site`                                                              | `DD_SITE` or `datadoghq.com`                  | `datadoghq.eu`, `us3.datadoghq.com`, `us5.datadoghq.com`, `ap1.datadoghq.com`, `ap2.datadoghq.com`, `ddog-gov.com`, … |
| `service`                                                           | `DD_SERVICE`                                  |                                                                                                                       |
| `ddsource`                                                          | `nodejs`                                      | Picks the log pipeline.                                                                                               |
| `hostname`                                                          | `os.hostname()`                               |                                                                                                                       |
| `tags`                                                              | from `DD_TAGS`, `DD_ENV`, `DD_VERSION`        | Array or comma-separated string.                                                                                      |
| `statusMap`                                                         | `DEFAULT_STATUS_MAP`                          | Merged over the defaults.                                                                                             |
| `batchSize`                                                         | `100`                                         | Send as soon as this many records are queued (max 1000).                                                              |
| `flushIntervalMs`                                                   | `1000`                                        | Send a partial batch after this long.                                                                                 |
| `compress`                                                          | `true`                                        | Gzip request bodies.                                                                                                  |
| `timeoutMs`                                                         | `10000`                                       | Per request.                                                                                                          |
| `maxRetries`                                                        | `3`                                           | Retries network errors, 408, 429 and 5xx with backoff (honours `Retry-After`).                                        |
| `intakeUrl`                                                         | `https://http-intake.logs.<site>/api/v2/logs` | For proxies and tests.                                                                                                |
| `level`, `format`, `silent`, `handleExceptions`, `handleRejections` |                                               | Standard winston transport options.                                                                                   |

### Flushing before exit

Logs are buffered for up to `flushIntervalMs`. The timer does not keep the process alive, so flush before you exit:

```ts
await datadog.flush(); // resolves when every queued record has been sent (never rejects)
// or end the logger; the transport flushes before emitting 'finish'
logger.end();
datadog.on('finish', () => process.exit(0));
```

## Events (`DatadogEventTransport`)

```ts
import winston from 'winston';
import { DatadogEventTransport } from 'winston-datadog';

const events = new DatadogEventTransport({
  apiKey: process.env.DD_API_KEY,
  defaults: { title: 'Deploys', tags: ['service:checkout'], aggregationKey: 'deploy' },
  useTextAsTitle: false,
  levelMap: { info: 'success' },
});

const deployLog = winston.createLogger({ transports: [events] });
deployLog.info('checkout-api v2.3.0 rolled out', { region: 'us-east-1' });
// -> event { title: 'Deploys', text: 'checkout-api v2.3.0 rolled out | {"region":"us-east-1"}', alert_type: 'success', ... }
```

- One HTTP request per log call. Datadog rate-limits events, so don't attach this to a high-volume logger.
- `text` is `message | <stack>` for errors, `message | <JSON meta>` otherwise, truncated to 4000 characters. `title` is truncated to 100.
- `transport.defaults` (`title`, `priority`, `host`, `tags`, `aggregationKey`, `sourceTypeName`) and `transport.levelMap` can be changed at runtime; `transport.resetDefaults()` restores the constructor values.
- Default `tags` is `['env:' + (NODE_ENV || 'local')]`; default `alert_type` mapping is in `DEFAULT_ALERT_TYPE_MAP`.
- Takes the same `apiKey`, `site`, `timeoutMs`, `maxRetries` options as `DatadogTransport`, plus `appKey` (optional; sent as `DD-APPLICATION-KEY`), `compress` (default `false`) and `apiUrl` (default `https://api.<site>/api/v1/events`).

## Responses and failures

Both transports emit, on the transport itself:

- **`'result'`** after every request: `{ ok, statusCode, body, count }`.
- **`'warn'`** with an `Error` when Datadog rejects a request or it fails after all retries. Winston forwards transport `'warn'` events to the logger. The transport never emits `'error'`, so a Datadog outage cannot crash your process.

```ts
datadog.on('result', (r) => {
  if (!r.ok) console.error('Datadog said', r.statusCode, r.body);
});
datadog.on('warn', (err) => console.error(err.message));
```

## Upgrading from 1.x

```bash
npm install winston@3 winston-datadog@2
npx jscodeshift@17 --extensions=js,cjs,mjs,ts,tsx -t node_modules/winston-datadog/dist/codemods/v1-to-v2.cjs src/
```

By default the codemod keeps 1.x behaviour by moving you to `DatadogEventTransport`. Pass `--target=logs` to move to `DatadogTransport` instead. Details and the manual steps are in [MIGRATION.md](./MIGRATION.md).

## For AI agents

[`skills/winston-datadog/SKILL.md`](./skills/winston-datadog/SKILL.md) is an agent skill describing how to use and upgrade this package. It is included in the npm tarball, at `node_modules/winston-datadog/skills/winston-datadog/SKILL.md`.

## Development

```bash
npm ci
npm run lint && npm run typecheck && npm test
npm run build && npm run check:package
DD_API_KEY=... npm run test:live   # optional: sends one log batch and one event to a real account
```

Releases are published to npm by GitHub Actions when a GitHub release is published (`.github/workflows/release.yml`).

## License

MIT
