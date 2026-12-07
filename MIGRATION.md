# Migrating from winston-datadog 1.x to 2.x

2.0 is a rewrite in TypeScript for winston 3. The biggest change: the main export, `DatadogTransport`, now sends **logs** to the Datadog Logs intake. What 1.x did, posting every log as a Datadog **event**, now lives in `DatadogEventTransport`.

## 1. Upgrade dependencies

```bash
npm install winston@3 winston-datadog@2
```

2.x requires Node.js 22+ and winston 3. If you are still on winston 2, also read [winston's own upgrade guide](https://github.com/winstonjs/winston/blob/master/UPGRADE-3.0.md).

## 2. Run the codemod

```bash
npx jscodeshift@17 --extensions=js,cjs,mjs,ts,tsx -t node_modules/winston-datadog/dist/codemods/v1-to-v2.cjs src/
```

It parses JavaScript and TypeScript (including JSX); `--extensions` picks which files to visit. Add `--dry --print` to preview without writing.

| Option                      | Effect                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------ |
| `--target=events` (default) | Keep 1.x behaviour: move to `DatadogEventTransport`.                                       |
| `--target=logs`             | Move to `DatadogTransport` (Datadog Logs). Event-only settings get TODO comments.          |
| `--winston=false`           | Leave `new winston.Logger(...)` alone (by default it becomes `winston.createLogger(...)`). |

Anything it can't migrate safely gets a `// TODO(winston-datadog v2): ...` comment. Find them with:

```bash
grep -rn "TODO(winston-datadog v2)" src/
```

The codemod is idempotent: running it again on migrated code changes nothing.

## 3. What changed

| 1.x                                                                          | 2.x (`DatadogEventTransport`)                                                                            | Codemod                                                         |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `const DatadogTransport = require('winston-datadog')`                        | `const { DatadogEventTransport } = require('winston-datadog')`                                           | ✅                                                              |
| `import DatadogTransport from 'winston-datadog'`                             | `import { DatadogEventTransport } from 'winston-datadog'`                                                | ✅                                                              |
| `new DatadogTransport({ api_key, app_key })`                                 | `new DatadogEventTransport({ apiKey, appKey })` (both optional; `apiKey` falls back to `DD_API_KEY`)     | ✅                                                              |
| `transport.receiveResults(logger)` + `logger.on('DatadogResult', fn)`        | `transport.on('result', fn)`, always emitted, no opt-in                                                  | ✅ when the logger/transport pair can be found in the same file |
| `transport.stopResults()`                                                    | `transport.removeAllListeners('result')`                                                                 | ✅                                                              |
| `res` passed to the result listener (an `http.IncomingMessage` with `.body`) | `{ ok, statusCode, body, count }`. `res.body` and `res.statusCode` still work; `res.headers` etc. do not | manual                                                          |
| `transport.options.title` / `.priority` / `.host` / `.tags`                  | `transport.defaults.title` / …                                                                           | ✅                                                              |
| `transport.options.aggregation_key` / `.source_type_name`                    | `transport.defaults.aggregationKey` / `.sourceTypeName`                                                  | ✅                                                              |
| `transport.options.date_happened`                                            | set automatically to the time of the log call                                                            | TODO                                                            |
| `transport.options.alert_type`                                               | derived from the level through `levelMap`                                                                | TODO                                                            |
| `transport.resetOptions()`                                                   | `transport.resetDefaults()`                                                                              | ✅                                                              |
| `transport.useTextAsTitle = true`                                            | unchanged (also a constructor option)                                                                    | ✅                                                              |
| `transport.loglevels` (shared by **all** instances)                          | `transport.levelMap` (per instance; also a constructor option)                                           | ✅                                                              |
| `DatadogTransport.prototype.Options.prototype.x = …` (global overrides)      | pass `defaults: { … }` to each constructor                                                               | TODO                                                            |
| `DatadogTransport.API_ENDPOINT` / `API_VERSION`                              | `site: 'datadoghq.eu'` or `apiUrl`                                                                       | TODO                                                            |
| `new winston.Logger({ transports })`                                         | `winston.createLogger({ transports })`                                                                   | ✅ (`--winston=false` to skip)                                  |

Other behaviour changes:

- **Transport `name`** changed from `'Datadog'` to `'datadog-events'` (`DatadogEventTransport`) / `'datadog'` (`DatadogTransport`). Update code that finds the transport by name, e.g. `logger.transports.find((t) => t.name === 'Datadog')`.
- **Events go through the Events API v2.** Datadog now only accepts the v1 Events API from orgs that already used it, so `DatadogEventTransport` posts to `https://event-management-intake.<site>/api/v2/events`. Your `levelMap` keeps working: `error` → status `error`, `warning` → `warn`, `info`/`success`/others → `ok`. Pass `apiVersion: 'v1'` to keep the exact 1.x endpoint and payload if your org still has v1 access and you depend on `alert_type`/`source_type_name` as v1 fields.
- **Credentials go in headers.** 1.x put `api_key`/`app_key` in the query string; 2.x sends `DD-API-KEY` / `DD-APPLICATION-KEY` headers.
- **Datadog sites.** Use the `site` option (or `DD_SITE`) for EU, US3, US5, AP1, AP2 and GovCloud. 1.x only supported `app.datadoghq.com`.
- **Missing API key throws.** The constructor throws a `TypeError` if neither `apiKey` nor `DD_API_KEY` is set. 1.x sent unauthenticated requests.
- **Failures don't crash.** Rejected or failed requests emit `'warn'` (forwarded by winston to the logger) and a `'result'` with `ok: false`. In 1.x a non-JSON response threw when results were enabled.
- **Retries.** Network errors, 408, 429 and 5xx are retried up to 3 times (`maxRetries`).
- **Event text.** Still `message | <JSON meta>` or `message | <stack>`. With winston 3, errors need `format.errors({ stack: true })` for the stack to be included.
- **`date_happened`** is now sent, so events show the time of the log call rather than the time Datadog received them.

## 4. Consider moving to logs

Datadog events are for occasional, notable occurrences and are rate-limited. If you used 1.x as a general-purpose logger, `DatadogTransport` is a better fit: batched, compressed, structured, searchable in Log Explorer, and priced as logs.

```ts
import { DatadogTransport } from 'winston-datadog';

const logger = winston.createLogger({
  format: winston.format.errors({ stack: true }),
  transports: [new DatadogTransport({ service: 'my-app', tags: ['team:core'] })],
});
```

Run the codemod with `--target=logs`, or keep both: a `DatadogTransport` on your main logger and a `DatadogEventTransport` on a separate logger for deploys and alerts.
