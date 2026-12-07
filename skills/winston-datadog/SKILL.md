---

name: winston-datadog
description: Send winston 3 logs to Datadog Logs (DatadogTransport) or post them as Datadog events (DatadogEventTransport) with the winston-datadog package, and upgrade code from winston-datadog 1.x to 2.x with its codemod. Use when adding Datadog logging to a Node.js app that uses winston, linking winston logs to dd-trace traces, replacing the datadog-winston package, configuring or debugging winston-datadog, or migrating code that calls `require('winston-datadog')` with `api_key` / `receiveResults` / `DatadogResult`.
---

# winston-datadog

Winston 3 transports for Datadog. Node.js 22+, ESM + CJS + TypeScript types. Two named exports, no default export:

| Export                  | Sends to                                                                                  | Use for                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `DatadogTransport`      | Logs intake `https://http-intake.logs.<site>/api/v2/logs`, batched + gzipped              | Normal application logging. **Default choice.**                                             |
| `DatadogEventTransport` | Events API v2 `https://event-management-intake.<site>/api/v2/events`, one request per log | Rare, notable occurrences (deploys, alerts). Rate-limited by Datadog. This is what 1.x did. |

## Adding Datadog logging

```ts
import winston from 'winston';
import { DatadogTransport } from 'winston-datadog';

const datadog = new DatadogTransport({ service: 'my-api', tags: ['team:core'] });
export const logger = winston.createLogger({
  format: winston.format.errors({ stack: true }), // so errors carry stacks -> error.stack in Datadog
  transports: [new winston.transports.Console(), datadog],
});
```

- `apiKey` falls back to `DD_API_KEY`; the constructor **throws** if neither is set. Never hard-code keys; read them from env/secrets.
- `site` falls back to `DD_SITE`, then `datadoghq.com`. EU accounts need `datadoghq.eu` (others: `us3.datadoghq.com`, `us5.datadoghq.com`, `ap1.datadoghq.com`, `ap2.datadoghq.com`, `ddog-gov.com`).
- `service` defaults to `DD_SERVICE`. `tags` defaults to `DD_TAGS` + `env:$DD_ENV` + `version:$DD_VERSION`.
- Meta becomes log attributes: `logger.info('paid', { orderId })` → record `{ message: 'paid', status: 'info', orderId, service, hostname, ddsource: 'nodejs', ddtags, date }`.
- Per-record tags: `logger.info('x', { ddtags: ['feature:y'] })` (merged with the transport's tags). Per-record `service` / `hostname` in meta override the defaults.
- Levels map through `statusMap` (defaults: `warn`→`warning`, `verbose`/`silly`→`debug`, `http`→`info`, syslog `emerg`/`crit`→`emergency`/`critical`). Unknown levels pass through unchanged.
- Batching: `batchSize` (100, max 1000) and `flushIntervalMs` (1000). The timer is `unref`'d, so **short-lived scripts, CLIs, serverless handlers and tests must `await datadog.flush()`** before exiting or the last batch is lost. `logger.end()` also flushes (the transport's `'finish'` fires after the send).

### Trace correlation (dd-trace)

Start the app with `DD_LOGS_INJECTION=true node -r dd-trace/init app.js` (CJS) or `node --import dd-trace/initialize.mjs app.js` (ESM). Don't call `tracer.init()` after ESM imports: they are hoisted and winston loads first. Logs written inside a span then carry `dd.trace_id` / `dd.span_id`, and the transport sends them unchanged so Datadog links logs to traces. It also takes `service`, `env:`, `version:` from them when the transport doesn't set them. Nothing to configure on the transport.

### Replacing datadog-winston

`DatadogTransport` accepts `datadog-winston`'s options (`apiKey`, `hostname`, `service`, `ddsource`, `ddtags`, `intakeRegion`), so swap `const DatadogWinston = require('datadog-winston')` for `const { DatadogTransport } = require('winston-datadog')` and keep the options. Then add `await transport.flush()` in short-lived processes, because records are batched.

## Events

```ts
import { DatadogEventTransport } from 'winston-datadog';
const events = new DatadogEventTransport({
  defaults: { title: 'Deploys', tags: ['service:api'], aggregationKey: 'deploy', priority: 'normal' },
  useTextAsTitle: false, // true => message becomes the title (max 100 chars)
  levelMap: { info: 'success' }, // winston level -> alert type; sent as v2 status: error->error, warning->warn, else ok
});
winston.createLogger({ transports: [events] }).info('api v1.4 deployed', { sha });
```

Event `text` = `message | <stack>` or `message | <JSON meta>`, truncated to 4000 chars. `events.defaults` and `events.levelMap` are mutable at runtime; `events.resetDefaults()` restores constructor values. `service` (default `DD_SERVICE`) becomes a `service:` tag. Events use the v2 API by default; `apiVersion: 'v1'` exists only for old orgs that still have v1 access (new orgs get 403 on v1). Keep event transports on a **separate, low-volume logger**, never on the main app logger.

## Results, failures, debugging

- Both transports emit `'result'` → `{ ok, statusCode, body, count }` after every HTTP request, and `'warn'` (an `Error`) when a request is rejected or fails after retries. They never emit `'error'`.
- Retries: network errors, 408, 429, 5xx; `maxRetries` (3), honours `Retry-After`. `timeoutMs` (10000).
- Backpressure: at most `maxConcurrentRequests` (4) requests in flight and `maxQueuedRecords` (10000) records queued behind them; past that the oldest are dropped with a `'warn'` whose `err.dropped` is the count. Memory stays bounded during outages; raise the limits rather than removing them.
- Nothing shows up in Datadog? Check in this order: (1) `datadog.on('result', console.log)`. A `403` means a bad API key, or the right key on the wrong `site`. (2) The process exited before `flush()`. (3) The winston `level` filters the records out. (4) Logs Explorer is filtered by `service`/`env`.
- Tests: point `intakeUrl` (logs) or `apiUrl` (events) at a local HTTP server; set `compress: false` to read bodies without gunzip, or gunzip them. `transport.toRecord(info)` / `transport.toEvent(info)` return the payload without sending anything.

## Upgrading 1.x → 2.x

Signs of 1.x code: `require('winston-datadog')` used as a constructor, `{ api_key, app_key }`, `receiveResults`, `'DatadogResult'`, `transport.options.*`, `resetOptions`, `loglevels`, `prototype.Options`, `new winston.Logger`.

1. `npm install winston@3 winston-datadog@2`
2. Preview, then apply (default `--target=events` keeps 1.x behaviour; `--target=logs` switches to Datadog Logs):

   ```bash
   npx jscodeshift@17 --extensions=js,cjs,mjs,ts,tsx -t node_modules/winston-datadog/dist/codemods/v1-to-v2.cjs --dry --print src/
   npx jscodeshift@17 --extensions=js,cjs,mjs,ts,tsx -t node_modules/winston-datadog/dist/codemods/v1-to-v2.cjs src/
   ```
3. Resolve every `// TODO(winston-datadog v2):` comment (`grep -rn "TODO(winston-datadog v2)" src/`). Typical ones: global `prototype.Options` overrides → per-constructor `defaults`; a `'DatadogResult'` listener whose transport could not be found in that file → `transport.on('result', fn)`; credentials passed as an opaque expression → `{ apiKey, appKey }`.
4. Result listeners now receive `{ ok, statusCode, body, count }` instead of an `http.IncomingMessage`; `res.body` / `res.statusCode` still work, other fields don't.
5. If the app used 1.x as its general logger, recommend moving to `DatadogTransport` (rerun with `--target=logs`, or replace by hand) and keeping `DatadogEventTransport` only for real events.

Full mapping table: `MIGRATION.md` in the package root.

## Working on this repository

`src/logs-transport.ts` (DatadogTransport), `src/events-transport.ts` (DatadogEventTransport), `src/base.ts` (shared send/retry/flush/`'result'`/`'warn'`), `src/shared.ts` (HTTP, serialization, env resolution), `src/codemods/v1-to-v2.ts` (jscodeshift transform, built to `dist/codemods/v1-to-v2.cjs`). Tests in `test/` use a local fake Datadog server; `test/live.test.ts` hits the real API only when `DD_API_KEY` is set. Check with `npm run lint && npm run typecheck && npm test && npm run build && npm run check:package`.
