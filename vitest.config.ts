import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [{
      find: '@helpra/ui/fonts',
      replacement: fileURLToPath(new URL('fonts', import.meta.resolve('@helpra/ui/tokens.css'))),
    }],
  },
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: ['tests/e2e/**'],
    setupFiles: ['tests/fixtures/canonical-temp.ts'],
    maxWorkers: 3,
    hookTimeout: 30000,
    testTimeout: 60000,
  },
});
