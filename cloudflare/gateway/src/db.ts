// The gateway's SQLite (the Durable Object's own database: ctx.storage.sql), behind a small interface so the tests run
// the same code on Node's node:sqlite. Every table the gateway keeps is made here; a migration only ever adds.

/** The part of SqlStorage the gateway uses. */
export interface Sql {
  /** Rows of a query, as plain objects. */
  all<T = Record<string, unknown>>(query: string, ...params: unknown[]): T[];
  /** Runs a statement. */
  run(query: string, ...params: unknown[]): void;
}

/** ctx.storage.sql of a Durable Object. */
export function durableSql(sql: SqlStorage): Sql {
  return {
    all: <T>(q: string, ...p: unknown[]) => sql.exec(q, ...(p as SqlStorageValue[])).toArray() as T[],
    run: (q: string, ...p: unknown[]) => { sql.exec(q, ...(p as SqlStorageValue[])); },
  };
}

export function one<T>(db: Sql, query: string, ...params: unknown[]): T | undefined {
  return db.all<T>(query, ...params)[0];
}

/**
 * Migrations in order; each runs once. The tables mirror the Python server's data folder, so a data folder can be
 * imported into them (users.json, sessions.json, mcp_oauth.json, bridge.sqlite):
 * - meta: key / value settings of the server (its signing keys, the data secret, the server's own settings);
 * - users, invites, sessions: accounts.py;
 * - oauth_clients, oauth_grants, oauth_codes: mcpauth.py (codes live minutes);
 * - devices, pairings, commands, command_events: devicebridge.py's bridge.sqlite;
 * - uploads, artifacts: uploads.py and artifacts.py (the bytes are in R2).
 */
const MIGRATIONS: string[] = [
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, doc TEXT NOT NULL);
   CREATE TABLE invites (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, doc TEXT NOT NULL);
   CREATE TABLE sessions (hash TEXT PRIMARY KEY, user TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
   CREATE INDEX sessions_user ON sessions(user);`,
];

export function migrate(db: Sql): number {
  db.run('CREATE TABLE IF NOT EXISTS _migrations (n INTEGER PRIMARY KEY, at INTEGER NOT NULL)');
  const done = new Set(db.all<{ n: number }>('SELECT n FROM _migrations').map((r) => r.n));
  let ran = 0;
  MIGRATIONS.forEach((sql, i) => {
    if (done.has(i)) return;
    for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) db.run(stmt);
    db.run('INSERT INTO _migrations (n, at) VALUES (?, ?)', i, Date.now());
    ran++;
  });
  return ran;
}

export function getMeta(db: Sql, key: string): string | undefined {
  return one<{ value: string }>(db, 'SELECT value FROM meta WHERE key = ?', key)?.value;
}

export function setMeta(db: Sql, key: string, value: string): void {
  db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}
