# Changelog

## 2.0.0 (2026-12-07)

Rewritten in TypeScript for winston 3. **Breaking.** See [MIGRATION.md](./MIGRATION.md); there is a codemod.

### Added

- `DatadogTransport` now ships logs to the Datadog Logs HTTP intake (v2): structured records, batching, gzip, retries with backoff, `flush()`.
- `DatadogEventTransport` is the 1.x events behaviour behind a new name, with camelCase options, `defaults` / `resetDefaults()`, `levelMap`. It posts to the Events API v2 by default, because Datadog no longer accepts v1 events from new orgs; `apiVersion: 'v1'` keeps the old endpoint. A `service` option (default `DD_SERVICE`) tags events with their service.
- `site` option / `DD_SITE` for every Datadog region. `DD_API_KEY`, `DD_SERVICE`, `DD_ENV`, `DD_VERSION`, `DD_TAGS` are read from the environment.
- `'result'` and `'warn'` events on the transport.
- dd-trace log/trace correlation: the injected `dd` context is sent as `dd.trace_id` / `dd.span_id`, and fills in `service`, `env:` and `version:` when unset.
- Bounded memory during Datadog outages: `maxConcurrentRequests` (default 4) and `maxQueuedRecords` (default 10000), dropping the oldest queued records with a `'warn'`.
- `ddtags` and `intakeRegion` options, so `datadog-winston` configurations work unchanged.
- ESM + CommonJS builds with TypeScript declarations.
- jscodeshift codemod `dist/codemods/v1-to-v2.cjs`.
- Agent skill at `skills/winston-datadog/SKILL.md`.
- CI and npm publishing (trusted publishing with provenance) on GitHub Actions.

### Changed

- Requires Node.js 22+ and winston 3 (`winston-transport` 4).
- The default export is gone. Use the named exports `DatadogTransport` / `DatadogEventTransport`.
- Credentials are sent as `DD-API-KEY` / `DD-APPLICATION-KEY` headers instead of query parameters.
- The constructor throws when no API key is available.

### Removed

- `receiveResults()`, `stopResults()` and the logger-level `DatadogResult` event (use `transport.on('result', …)`).
- `transport.options`, `resetOptions()`, `loglevels`, `prototype.Options`, `API_ENDPOINT`, `API_VERSION`.
- Travis CI and Coveralls configuration.

## 1.1.0 (2017-11-27)

- Added `useTextAsTitle`; tested on Node.js 9.

## 1.0.2 (2016-02-28)

- Added `name` to the transport.

## 1.0.1 (2016-02-27)

- Stable release.
