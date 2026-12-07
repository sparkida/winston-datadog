import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/live.test.ts'],
    // Keep unit tests independent of the developer's Datadog env vars (the live suite has its own config).
    env: { DD_API_KEY: '', DD_APP_KEY: '', DD_SITE: '', DD_SERVICE: '', DD_ENV: '', DD_VERSION: '', DD_TAGS: '' },
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text', 'lcov'],
    },
  },
});
