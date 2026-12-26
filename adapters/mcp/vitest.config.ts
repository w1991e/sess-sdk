import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// tests/answer-sdk-real.test.ts runs the repository root's SDK source (its link-answer check) and
// the SDK's own test fixtures. Their bare imports resolve to this package's copies (the same
// versions the SDK pins), so that test needs no install at the root.
const own = (name: string) => fileURLToPath(new URL(`./node_modules/${name}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      jose: own('jose'),
      canonicalize: own('canonicalize'),
      standardwebhooks: own('standardwebhooks'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    // Holds every result an official client receives in any test to its tool's exact schema.
    setupFiles: ['tests/exact-results.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
    restoreMocks: true,
  },
});
