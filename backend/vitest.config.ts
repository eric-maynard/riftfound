import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    // eventService.test.ts runs the service's SQL on a real better-sqlite3
    // database. This vitest (1.x) runs test files in worker threads by default,
    // and the native addon loaded in two threads at once (tournamentApi.test.ts
    // opens it too) intermittently crashes the run at teardown, so that one
    // file gets its own process.
    poolMatchGlobs: [['**/eventService.test.ts', 'forks']],
  },
});
