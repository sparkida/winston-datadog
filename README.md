[![CI](https://github.com/sparkida/winston-datadog/actions/workflows/ci.yml/badge.svg)](https://github.com/sparkida/winston-datadog/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/winston-datadog.svg)](https://www.npmjs.com/package/winston-datadog)

# winston-datadog

[Winston 3](https://github.com/winstonjs/winston) transports for Datadog. No runtime dependencies besides `winston-transport`.

- **`DatadogTransport`**: sends logs to the [Datadog Logs HTTP intake](https://docs.datadoghq.com/api/latest/logs/#send-logs), batched and gzipped. Use this one for application logging.
- **`DatadogEventTransport`**: posts each log as a [Datadog event](https://docs.datadoghq.com/api/latest/events/#post-an-event). This is what 1.x did. Use it for low-volume, notable things like deploys, alerts and job results.

## When to use it

- **No Datadog Agent next to your app** (serverless functions, PaaS like Heroku/Render/Fly, containers without a sidecar, local scripts). Your process sends logs straight to Datadog over HTTPS.
- **You want structured logs without writing a pipeline.** Meta fields become searchable attributes, errors become `error.stack`, and levels become Datadog statuses.
- **You use dd-trace.** Logs are linked to traces automatically (see [Linking logs to traces](#linking-logs-to-traces-dd-trace)).

If a Datadog Agent already runs on the host, Datadog's own recommendation also works well: log JSON to stdout or a file and let the Agent collect it. Use this transport when there is no Agent, or when you want logs sent from the process itself.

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

| Option                                                              | Default                                       |                                                                                                                                                          |
| ------------------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`                                                            | `DD_API_KEY`                                  | Required (throws if neither is set).                                                                                                                     |
| `site`                                                              | `DD_SITE` or `datadoghq.com`                  | `datadoghq.eu`, `us3.datadoghq.com`, `us5.datadoghq.com`, `ap1.datadoghq.com`, `ap2.datadoghq.com`, `ddog-gov.com`, …                                    |
| `service`                                                           | `DD_SERVICE`                                  |                                                                                                                                                          |
| `ddsource`                                                          | `nodejs`                                      | Picks the log pipeline.                                                                                                                                  |
| `hostname`                                                          | `os.hostname()`                               |                                                                                                                                                          |
| `tags`                                                              | from `DD_TAGS`, `DD_ENV`, `DD_VERSION`        | Array or comma-separated string.                                                                                                                         |
| `statusMap`                                                         | `DEFAULT_STATUS_MAP`                          | Merged over the defaults.                                                                                                                                |
| `batchSize`                                                         | `100`                                         | Send as soon as this many records are queued (max 1000).                                                                                                 |
| `flushIntervalMs`                                                   | `1000`                                        | Send a partial batch after this long.                                                                                                                    |
| `compress`                                                          | `true`                                        | Gzip request bodies.                                                                                                                                     |
| `timeoutMs`                                                         | `10000`                                       | Per request.                                                                                                                                             |
| `maxRetries`                                                        | `3`                                           | Retries network errors, 408, 429 and 5xx with backoff (honours `Retry-After`).                                                                           |
| `maxConcurrentRequests`                                             | `4`                                           | Requests in flight at once; further batches wait in a queue.                                                                                             |
| `maxQueuedRecords`                                                  | `10000`                                       | Queue limit. When Datadog is slow or down and the queue is full, the oldest queued records are dropped (reported via `'warn'`), so memory stays bounded. |
| `intakeUrl`                                                         | `https://http-intake.logs.<site>/api/v2/logs` | For proxies and tests.                                                                                                                                   |
| `level`, `format`, `silent`, `handleExceptions`, `handleRejections` |                                               | Standard winston transport options.                                                                                                                      |

### Flushing before exit

Logs are buffered for up to `flushIntervalMs`. The timer does not keep the process alive, so flush before you exit:

```ts
await datadog.flush(); // resolves when every queued record has been sent (never rejects)
// or end the logger; the transport flushes before emitting 'finish'
logger.end();
datadog.on('finish', () => process.exit(0));
```

### Linking logs to traces (dd-trace)

With [`dd-trace`](https://github.com/DataDog/dd-trace-js) started with `logInjection: true` (or `DD_LOGS_INJECTION=true`), every winston log written inside a span carries `dd: { trace_id, span_id, service, env, version }`. The transport sends that object unchanged, so Datadog shows the log on the trace and the trace on the log. It also fills in `service`, `env:` and `version:` from it when you haven't configured them on the transport.

Load dd-trace before your app so it can hook winston:

```bash
DD_LOGS_INJECTION=true node --import dd-trace/initialize.mjs app.js   # ESM
DD_LOGS_INJECTION=true node -r dd-trace/init app.js                   # CommonJS
```

```ts
import winston from 'winston';
import { DatadogTransport } from 'winston-datadog';

const logger = winston.createLogger({ transports: [new DatadogTransport()] });
// inside a traced request handler:
logger.info('charging card'); // -> record includes dd.trace_id and dd.span_id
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
// -> event { title: 'Deploys', message: 'checkout-api v2.3.0 rolled out | {"region":"us-east-1"}', status: 'ok', ... }
```

- Uses the [Events API v2](https://docs.datadoghq.com/api/latest/events/#post-an-event) (`https://event-management-intake.<site>/api/v2/events`), which every org accepts. Each log becomes an `alert` event whose status comes from `levelMap`: `error` → `error`, `warning` → `warn`, everything else → `ok`.
- `apiVersion: 'v1'` switches to the old v1 endpoint and payload (`alert_type`, `date_happened`, …) that 1.x used. Datadog only accepts v1 from orgs that used it before; new orgs get a 403.
- One HTTP request per log call. Datadog rate-limits events, so don't attach this to a high-volume logger.
- The event text is `message | <stack>` for errors, `message | <JSON meta>` otherwise, truncated to 4000 characters. `title` is truncated to 500 characters (100 with `apiVersion: 'v1'`).
- `service` (default `DD_SERVICE`) is sent as a `service:<name>` tag, which is how Datadog assigns an event to a service. It's skipped if your tags already include `service:`.
- `defaults.priority`: `'1'` (highest) to `'5'`. The 1.x values still work: `low` is sent as `'5'`, `normal` uses Datadog's default.
- `transport.defaults` (`title`, `priority`, `host`, `tags`, `aggregationKey`, `sourceTypeName`) and `transport.levelMap` can be changed at runtime; `transport.resetDefaults()` restores the constructor values.
- Default `tags` is `['env:' + (NODE_ENV || 'local')]`; default `alert_type` mapping is in `DEFAULT_ALERT_TYPE_MAP`.
- Takes the same `apiKey`, `site`, `timeoutMs`, `maxRetries`, `maxConcurrentRequests`, `maxQueuedRecords` options as `DatadogTransport`, plus `appKey` (optional; sent as `DD-APPLICATION-KEY`), `compress` (default `false`) and `apiUrl` (default `https://event-management-intake.<site>/api/v2/events`).

## Responses and failures

Both transports emit, on the transport itself:

- **`'result'`** after every request: `{ ok, statusCode, body, count }`.
- **`'warn'`** with an `Error` when Datadog rejects a request or it fails after all retries. Winston forwards transport `'warn'` events to the logger. The transport never emits `'error'`, so a Datadog outage cannot crash your process.
- During a long outage, at most `maxConcurrentRequests` requests are in flight and at most `maxQueuedRecords` records wait behind them. Past that the oldest are dropped and a `'warn'` reports how many (`err.dropped`), so a Datadog outage can't run your process out of memory.

```ts
datadog.on('result', (r) => {
  if (!r.ok) console.error('Datadog said', r.statusCode, r.body);
});
datadog.on('warn', (err) => console.error(err.message));
```

## Coming from `datadog-winston`

`DatadogTransport` accepts the same options as `datadog-winston` (`apiKey`, `hostname`, `service`, `ddsource`, `ddtags`, `intakeRegion`), so switching only changes the import:

```diff
- const DatadogWinston = require('datadog-winston');
- logger.add(new DatadogWinston({ apiKey, service: 'api', ddsource: 'nodejs', ddtags: 'team:core', intakeRegion: 'eu' }));
+ const { DatadogTransport } = require('winston-datadog');
+ logger.add(new DatadogTransport({ apiKey, service: 'api', ddsource: 'nodejs', ddtags: 'team:core', intakeRegion: 'eu' }));
```

What changes when you switch (compared with `datadog-winston` 1.6.0):

|                                  | `datadog-winston` 1.6.0              | `winston-datadog` 2.x                                                                       |
| -------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------- |
| Intake                           | v1 (`/v1/input/<apiKey>`)            | v2 (`/api/v2/logs`)                                                                         |
| API key                          | in the URL path                      | `DD-API-KEY` header                                                                         |
| Requests                         | one per log line                     | batched, up to 1000 records per request                                                     |
| Compression                      | none                                 | gzip                                                                                        |
| Failed requests                  | silently dropped                     | retried (network errors, 408, 429, 5xx), then reported via `'warn'` / `'result'`            |
| Waiting for delivery before exit | not available                        | `await transport.flush()`, or `logger.end()`                                                |
| Trace correlation                | `trace_id` / `span_id` added as tags | `dd.trace_id` / `dd.span_id` attributes, which is what Datadog uses to link logs and traces |
| Sites                            | US1, US3, US5, EU                    | all, including AP1, AP2 and GovCloud (`site`)                                               |
| Types / module formats           | CommonJS, no bundled types           | ESM + CommonJS, bundled TypeScript types                                                    |
| Env config                       | none                                 | `DD_API_KEY`, `DD_SITE`, `DD_SERVICE`, `DD_ENV`, `DD_VERSION`, `DD_TAGS`                    |
| Datadog events                   | no                                   | `DatadogEventTransport`                                                                     |

One difference to check: records are sent in batches, so a short-lived process (a script, a Lambda handler, a test) should `await transport.flush()` before it exits.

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
