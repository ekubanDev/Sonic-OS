import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MIGRATIONS_DIR } from '../../config/paths';
import { PERMISSIONS } from './permissions';

describe('permission catalogue', () => {
  it('matches the seed migration exactly (no drift between code and DB)', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, '004_seed_rbac.sql'), 'utf8');
    const block = sql.slice(sql.indexOf('INSERT INTO permissions'), sql.indexOf('ON CONFLICT (key)'));
    const seeded = [...block.matchAll(/\('([a-z_]+:[a-z_]+)'/g)].map((m) => m[1]);
    expect([...seeded].sort()).toEqual([...PERMISSIONS].sort());
  });
});
