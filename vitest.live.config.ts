import { defineConfig } from 'vitest/config';

// Live tests against a real Datadog account; see test/live.test.ts.
export default defineConfig({
  test: { include: ['test/live.test.ts'], testTimeout: 30_000 },
});
