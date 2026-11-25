-- =============================================================================
-- 018_outbox — transactional outbox + in-app notifications (Module 04, Step 0).
--
-- Why: a state change (for example "release authorization invalidated") and the
-- notification about it must commit or roll back TOGETHER, and a crashed or
-- unavailable consumer must never lose the notification. Producers INSERT an event
-- in the same transaction as the change; a worker delivers it later, at least once.
-- Consumers must therefore be idempotent: notifications are unique per event.
--
-- Security: tenant rows under forced RLS. The worker has no tenant context, so
-- claim/complete/fail are narrow SECURITY DEFINER functions (fixed search_path,
-- REVOKE FROM PUBLIC). Events carry identifiers and short reasons only, never
-- rights evidence content.
-- =============================================================================
CREATE TABLE outbox_events (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_type     TEXT NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9_.]{2,99}$'),
  aggregate_type TEXT NOT NULL CHECK (char_length(aggregate_type) BETWEEN 1 AND 60),
  aggregate_id   UUID,
  payload        JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Producers pick a deterministic key, so a retried producer cannot enqueue twice.
  dedupe_key     TEXT NOT NULL CHECK (char_length(dedupe_key) BETWEEN 1 AND 300),
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'dead')),
  attempts       INT NOT NULL DEFAULT 0,
  available_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until   TIMESTAMPTZ,
  last_error     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at   TIMESTAMPTZ,
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, dedupe_key)
);
CREATE INDEX idx_outbox_due ON outbox_events (available_at) WHERE status = 'pending';

-- Apps may enqueue and read their own tenant's events; only the definer functions below change them.
GRANT SELECT, INSERT ON outbox_events TO sonic_app;
ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_events FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_events_tenant ON outbox_events FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

-- Claims due events with a lease. SKIP LOCKED lets several workers run without blocking
-- or double-claiming; an expired lease (crashed worker) makes the event claimable again.
CREATE FUNCTION outbox_claim(p_limit INT, p_lease_seconds INT) RETURNS SETOF outbox_events
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH due AS (
    SELECT id FROM outbox_events
     WHERE status = 'pending' AND available_at <= now() AND (locked_until IS NULL OR locked_until < now())
     ORDER BY created_at, id LIMIT LEAST(GREATEST(p_limit, 1), 200)
       FOR UPDATE SKIP LOCKED)
  UPDATE outbox_events e
     SET locked_until = now() + make_interval(secs => LEAST(GREATEST(p_lease_seconds, 5), 3600)), attempts = e.attempts + 1
    FROM due WHERE e.id = due.id
  RETURNING e.*
$$;

CREATE FUNCTION outbox_complete(p_id UUID) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  UPDATE outbox_events SET status = 'delivered', delivered_at = now(), locked_until = NULL, last_error = NULL WHERE id = p_id AND status = 'pending'
$$;

-- Failure: back off quadratically (30s, 2m, 4.5m …, capped at 1h); after p_max_attempts the
-- event is 'dead' and stays visible for an operator instead of retrying forever.
CREATE FUNCTION outbox_fail(p_id UUID, p_error TEXT, p_max_attempts INT) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  UPDATE outbox_events
     SET locked_until = NULL, last_error = left(p_error, 1000),
         status = CASE WHEN attempts >= p_max_attempts THEN 'dead' ELSE 'pending' END,
         available_at = now() + make_interval(secs => LEAST(3600, 30 * attempts * attempts))
   WHERE id = p_id AND status = 'pending'
$$;
REVOKE ALL ON FUNCTION outbox_claim(INT, INT), outbox_complete(UUID), outbox_fail(UUID, TEXT, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION outbox_claim(INT, INT), outbox_complete(UUID), outbox_fail(UUID, TEXT, INT) TO sonic_app;

-- In-app notifications. One per outbox event, so redelivery cannot duplicate them.
CREATE TABLE notifications (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  outbox_event_id UUID NOT NULL,
  kind            TEXT NOT NULL CHECK (char_length(kind) BETWEEN 1 AND 100),
  severity        TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  title           TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  body            TEXT NOT NULL CHECK (char_length(body) <= 2000),
  link            TEXT CHECK (link IS NULL OR link ~ '^/[A-Za-z0-9/_.-]*$'),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at         TIMESTAMPTZ,
  read_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (tenant_id, outbox_event_id),
  FOREIGN KEY (outbox_event_id, tenant_id) REFERENCES outbox_events(id, tenant_id)
);
CREATE INDEX idx_notifications_unread ON notifications (tenant_id, created_at DESC) WHERE read_at IS NULL;
GRANT SELECT, INSERT ON notifications TO sonic_app;
GRANT UPDATE (read_at, read_by) ON notifications TO sonic_app;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY notifications_tenant ON notifications FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
