import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient, QueryResultRow } from 'pg';
import { AppConfigService } from '../config/app-config.service';

/**
 * RLS context applied to a transaction. Both values come from server-verified
 * sources (a validated JWT plus a membership lookup, or a SECURITY DEFINER
 * token resolver), never directly from client input.
 */
export interface DbContext {
  userId?: string | null;
  tenantId?: string | null;
}

/** Thin typed facade over a transaction-bound client. */
export class Tx {
  constructor(readonly client: PoolClient) {}

  async many<R extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<R[]> {
    return (await this.client.query<R>(sql, params)).rows;
  }

  async maybeOne<R extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<R | null> {
    return (await this.client.query<R>(sql, params)).rows[0] ?? null;
  }

  async one<R extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<R> {
    const row = await this.maybeOne<R>(sql, params);
    if (!row) throw new Error('Expected exactly one row, got none');
    return row;
  }

  async exec(sql: string, params: unknown[] = []): Promise<number> {
    return (await this.client.query(sql, params)).rowCount ?? 0;
  }

  /**
   * Re-binds the RLS context mid-transaction. Only for flows where identity is
   * established *inside* the transaction (e.g. registration creates the user,
   * then acts as them) so that the whole flow commits atomically. Values must
   * come from the database, never from request input.
   */
  async setContext(ctx: DbContext): Promise<void> {
    for (const v of [ctx.userId, ctx.tenantId]) {
      if (v != null && !UUID_RE.test(v)) throw new Error('Invalid RLS context identifier');
    }
    await this.client.query("SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)", [
      ctx.userId ?? '',
      ctx.tenantId ?? '',
    ]);
  }

  /** Runs fn inside a SAVEPOINT so an expected error (e.g. unique violation) does not abort the outer transaction. */
  async savepoint<T>(fn: () => Promise<T>): Promise<T> {
    await this.client.query('SAVEPOINT sp');
    try {
      const r = await fn();
      await this.client.query('RELEASE SAVEPOINT sp');
      return r;
    } catch (e) {
      await this.client.query('ROLLBACK TO SAVEPOINT sp');
      throw e;
    }
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly pool: Pool;

  constructor(config: AppConfigService) {
    this.pool = new Pool({
      connectionString: config.get('DATABASE_URL'),
      max: 10,
      application_name: 'sonic-api',
      // Bound runaway queries; auth paths should be millisecond-scale.
      statement_timeout: 15_000,
      idle_in_transaction_session_timeout: 30_000,
    });
    this.pool.on('error', (err) => this.logger.error(`Idle PostgreSQL client error: ${err.message}`));
  }

  /**
   * THE way application code touches tenant data. Opens a transaction, binds
   * the RLS context with transaction-local settings (`set_config(..., true)` ≡
   * SET LOCAL), runs `fn`, and commits. Because the settings are local to the
   * transaction they are discarded on COMMIT/ROLLBACK and can never leak to
   * the next request that reuses the pooled connection.
   */
  async withContext<T>(ctx: DbContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx = new Tx(client);
      await tx.setContext(ctx);
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Pre-authentication work: no identity bound, so only SECURITY DEFINER functions are useful. */
  anonymous<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.withContext({}, fn);
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}

/** PostgreSQL SQLSTATE helpers. */
export const PgError = {
  isUniqueViolation: (e: unknown): boolean => (e as { code?: string })?.code === '23505',
  isForeignKeyViolation: (e: unknown): boolean => (e as { code?: string })?.code === '23503',
  isCheckViolation: (e: unknown): boolean => (e as { code?: string })?.code === '23514',
  constraint: (e: unknown): string | undefined => (e as { constraint?: string })?.constraint,
};
