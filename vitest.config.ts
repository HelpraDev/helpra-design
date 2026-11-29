import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: ['tests/e2e/**'],
    setupFiles: ['tests/fixtures/canonical-temp.ts'],
    maxWorkers: 3,
    hookTimeout: 30000,
    testTimeout: 60000,
  },
});
