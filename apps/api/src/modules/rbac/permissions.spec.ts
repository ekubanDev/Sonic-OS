import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MIGRATIONS_DIR } from '../../config/paths';
import { PERMISSIONS } from './permissions';

describe('permission catalogue', () => {
  it('matches the permission seeds across all migrations (no drift between code and DB)', () => {
    const seeded = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .flatMap((f) => {
        const sql = readFileSync(join(MIGRATIONS_DIR, f), 'utf8');
        const blocks = sql.split('INSERT INTO permissions').slice(1).map((b) => b.slice(0, b.indexOf('ON CONFLICT')));
        return blocks.flatMap((b) => [...b.matchAll(/\('([a-z_]+:[a-z_]+)'/g)].map((m) => m[1]));
      });
    expect([...seeded].sort()).toEqual([...PERMISSIONS].sort());
  });
});
