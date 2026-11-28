// The migrations on Node's SQLite (the same SQL the Durable Object runs).
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { getMeta, migrate, setMeta, type Sql } from '../src/db';

export function memorySql(): Sql {
  const d = new DatabaseSync(':memory:');
  return {
    all: <T>(q: string, ...p: unknown[]) => d.prepare(q).all(...(p as never[])) as T[],
    run: (q: string, ...p: unknown[]) => { d.prepare(q).run(...(p as never[])); },
  };
}

describe('db', () => {
  it('migrates once and keeps settings', () => {
    const db = memorySql();
    expect(migrate(db)).toBeGreaterThan(0);
    expect(migrate(db)).toBe(0);
    setMeta(db, 'k', 'v1');
    setMeta(db, 'k', 'v2');
    expect(getMeta(db, 'k')).toBe('v2');
    db.run('INSERT INTO users (id, email, doc) VALUES (?, ?, ?)', 'u1', 'A@Example.com', '{}');
    expect(() => db.run('INSERT INTO users (id, email, doc) VALUES (?, ?, ?)', 'u2', 'a@example.com', '{}')).toThrow();
  });
});
