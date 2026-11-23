import { ReactNode, useEffect, useRef, useState } from 'react';
import { Badge } from 'react-bootstrap';

/** Micro-dollars (API storage unit) → "$1.2345". */
export function usd(micros: number | string | null | undefined, digits = 4): string {
  return `$${(Number(micros ?? 0) / 1_000_000).toFixed(digits)}`;
}

const STATUS_VARIANT: Record<string, string> = {
  completed: 'success', approved: 'success', settled: 'success', healthy: 'success', active: 'success', succeeded: 'success', allowed: 'success',
  running: 'primary', planning: 'primary', started: 'primary',
  pending: 'secondary', idle: 'secondary', inactive: 'secondary', released: 'secondary',
  awaiting_approval: 'warning', completed_with_errors: 'warning', degraded: 'warning', expired: 'warning', skipped: 'light',
  failed: 'danger', rejected: 'danger', denied: 'danger', timed_out: 'danger', interrupted: 'danger', cancelled: 'dark',
};

export function StatusBadge({ status }: { status: string }) {
  const v = STATUS_VARIANT[status] ?? 'secondary';
  return (
    <Badge bg={v} text={v === 'light' || v === 'warning' ? 'dark' : undefined}>
      {status.replace(/_/g, ' ')}
    </Badge>
  );
}

/** Read-only JSON viewer. Agent output is untrusted: React renders it as text, never as HTML. */
export function JsonView({ value, maxHeight = 400 }: { value: unknown; maxHeight?: number }) {
  return (
    <pre className="bg-body-tertiary border rounded p-2 small mb-0" style={{ maxHeight, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

export function when(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

export const TERMINAL_RUN = new Set(['completed', 'completed_with_errors', 'failed', 'cancelled']);

/**
 * Loads data and, while `active`, re-polls every `ms` (used for live run views).
 * Stops on unmount; `reload()` forces an immediate refresh.
 */
export function usePolling<T>(
  load: () => Promise<T>,
  ms: number,
  active: (data: T | null) => boolean,
  deps: unknown[],
): { data: T | null; error: unknown; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      let latest: T | null = null;
      try {
        latest = await loadRef.current();
        if (!cancelled) {
          setData(latest);
          setError(null);
        }
      } catch (e) {
        if (!cancelled) setError(e);
      }
      if (!cancelled && activeRef.current(latest)) timer = setTimeout(run, ms);
    };
    void run();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, ms, tick]);

  return { data, error, reload: () => setTick((t) => t + 1) };
}

export function Section({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="mb-4">
      <div className="d-flex justify-content-between align-items-center mb-2">
        <h2 className="h5 mb-0">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}
