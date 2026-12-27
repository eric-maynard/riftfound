/**
 * An in-memory SQLite database for tests.
 *
 * better-sqlite3 needs a native binding built for the running Node version.
 * Where that binding is missing, Node's built-in SQLite (node:sqlite, Node 22.5+)
 * is used instead; it has the same prepare / all / get / run / exec methods the
 * event service calls, so the service's real SQL still runs on a real engine.
 */

interface Statement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface TestDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
  close(): void;
}

export async function openMemoryDatabase(): Promise<TestDatabase> {
  try {
    const { default: Database } = await import('better-sqlite3');
    return new Database(':memory:'); // throws when the native binding is missing
  } catch {
    const builtin = process.getBuiltinModule?.('node:sqlite') as
      | { DatabaseSync?: new (path: string) => TestDatabase }
      | undefined;
    if (!builtin?.DatabaseSync) {
      throw new Error('No SQLite driver available: better-sqlite3 has no native binding and node:sqlite is missing');
    }
    return new builtin.DatabaseSync(':memory:');
  }
}
