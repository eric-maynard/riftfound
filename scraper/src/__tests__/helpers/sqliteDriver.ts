/**
 * A SQLite driver for storage tests.
 *
 * better-sqlite3 needs a native binding built for the running Node version.
 * Where that binding is missing, Node's built-in SQLite (node:sqlite, Node 22.5+)
 * stands in behind the handful of better-sqlite3 methods database.ts uses, so
 * the scraper's real SQL still runs against a real SQLite engine.
 */

interface Statement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface TestDatabase {
  pragma(source: string): unknown;
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
  close(): void;
}

export type TestDatabaseConstructor = new (path: string) => TestDatabase;

function nodeSqliteDatabase(): TestDatabaseConstructor | null {
  let builtin: { DatabaseSync?: new (path: string) => Omit<TestDatabase, 'pragma'> } | undefined;
  try {
    builtin = process.getBuiltinModule?.('node:sqlite') as typeof builtin;
  } catch {
    return null;
  }
  if (!builtin?.DatabaseSync) return null;
  const DatabaseSync: new (path: string) => Omit<TestDatabase, 'pragma'> = builtin.DatabaseSync;

  return class NodeSqliteDatabase implements TestDatabase {
    private readonly db: Omit<TestDatabase, 'pragma'>;
    constructor(path: string) {
      this.db = new DatabaseSync(path);
    }
    pragma(): unknown {
      return undefined; // journal mode does not matter for a test database
    }
    exec(sql: string): unknown {
      return this.db.exec(sql);
    }
    prepare(sql: string): Statement {
      return this.db.prepare(sql);
    }
    close(): void {
      this.db.close();
    }
  };
}

/**
 * The module to hand to `vi.mock('better-sqlite3', ...)`: the real driver when
 * it loads, otherwise the node:sqlite stand-in.
 */
export async function sqliteDriverModule(
  importActual: () => Promise<unknown>
): Promise<{ default: TestDatabaseConstructor }> {
  try {
    const actual = (await importActual()) as { default: TestDatabaseConstructor };
    new actual.default(':memory:').close(); // throws when the native binding is missing
    return { default: actual.default };
  } catch {
    const fallback = nodeSqliteDatabase();
    if (!fallback) {
      throw new Error('No SQLite driver available: better-sqlite3 has no native binding and node:sqlite is missing');
    }
    return { default: fallback };
  }
}
