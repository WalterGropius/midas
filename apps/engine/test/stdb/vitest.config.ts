// Reducer tests need a SpacetimeDB server, so they are not part of `npm test`.
//   npx vitest run --config test/stdb/vitest.config.ts     (from apps/engine)
import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { root: import.meta.dirname, include: ['*.stdb.ts'], hookTimeout: 60_000, testTimeout: 20_000 } });
