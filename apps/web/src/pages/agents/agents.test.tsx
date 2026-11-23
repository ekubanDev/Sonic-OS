import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { tokenStore } from '../../api/client';
import type { AgentRunDetail, ApprovalSummary, BudgetOverview } from '../../api/agents';
import { mockFetch } from '../../test/fetchMock';
import { fakeMe, renderWithAuth } from '../../test/renderWithAuth';
import { ApprovalsPage } from './ApprovalsPage';
import { BudgetPage } from './BudgetPage';
import { RunDetailPage } from './RunDetailPage';
import { RunsPage } from './RunsPage';

const approval = (over: Partial<ApprovalSummary>): ApprovalSummary => ({
  id: 'ap1', runId: 'run1', kind: 'plan', reason: 'Estimated run cost exceeds the approval threshold', status: 'pending',
  details: { estimatedMicros: 2_500_000, thresholdMicros: 1_000_000 }, requestedAt: '2026-11-23T10:00:00Z', expiresAt: '2026-11-24T10:00:00Z',
  resolvedAt: null, requestedBy: 'someone-else', requestedByName: 'Cam Creator', objective: 'Research Afro-fusion', ...over,
});

describe('Agent Control Center', () => {
  afterEach(() => tokenStore.set(null));

  describe('ApprovalsPage (separation of duties mirrored in UI)', () => {
    it('a manager can decide others\' requests and the decision is posted', async () => {
      const m = mockFetch({
        'GET /approvals?status=pending': { status: 200, body: [approval({})] },
        'POST /approvals/ap1/decision': { status: 200, body: { id: 'ap1', status: 'approved' } },
      });
      renderWithAuth(<ApprovalsPage />, { me: fakeMe(['agents:read', 'approvals:decide'], { role: { key: 'manager', name: 'Manager' } }) });
      await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      expect(screen.getByText(/\$2\.50/)).toBeInTheDocument(); // estimate shown to the approver
      await userEvent.type(screen.getByLabelText(/Comment/), 'Looks good');
      await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Approve' }));
      await waitFor(() => expect(m.count('POST /approvals/ap1/decision')).toBe(1));
      expect(JSON.parse(String(m.calls.find((c) => c.key === 'POST /approvals/ap1/decision')!.init.body))).toEqual({ decision: 'approved', comment: 'Looks good' });
    });

    it('a non-owner cannot approve a request from their own run', async () => {
      mockFetch({ 'GET /approvals?status=pending': { status: 200, body: [approval({ requestedBy: 'u1' })] } });
      renderWithAuth(<ApprovalsPage />, { me: fakeMe(['agents:read', 'approvals:decide'], { role: { key: 'manager', name: 'Manager' } }) });
      expect(await screen.findByText('Another approver must decide')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    });

    it('an owner may approve their own run (single-owner workspaces must not deadlock)', async () => {
      mockFetch({ 'GET /approvals?status=pending': { status: 200, body: [approval({ requestedBy: 'u1' })] } });
      renderWithAuth(<ApprovalsPage />, { me: fakeMe(['agents:read', 'approvals:decide'], { role: { key: 'owner', name: 'Owner' } }) });
      expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
    });

    it('users without approvals:decide see the queue read-only', async () => {
      mockFetch({ 'GET /approvals?status=pending': { status: 200, body: [approval({})] } });
      renderWithAuth(<ApprovalsPage />, { me: fakeMe(['agents:read']) });
      expect(await screen.findByText(/view approvals but not decide/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    });
  });

  describe('RunDetailPage', () => {
    const run = (result: unknown): AgentRunDetail => ({
      id: 'run1', kind: 'objective', objective: 'Research Afro-fusion', status: 'completed', estimatedCostMicros: '1600000', actualCostMicros: '412345',
      result, error: null, createdAt: '2026-11-23T10:00:00Z', startedAt: null, completedAt: null, initiatedBy: 'u1', initiatedByName: 'Me',
      agentKey: 'overseer', agentName: 'Hermes Overseer',
      tasks: [{ id: 't1', stepKey: 'plan', purpose: 'plan', dependsOn: [], status: 'completed', statusReason: null, estimatedCostMicros: '500000', actualCostMicros: '100000', agentKey: 'overseer', agentName: 'Hermes Overseer', version: '1.0.0', createdAt: '', completedAt: null }],
      approvals: [],
    });

    it('renders the research brief and production plan, treating model output as inert text', async () => {
      const xss = '<img src=x onerror="window.__pwned=1">';
      mockFetch({
        'GET /agent-runs/run1': {
          status: 200,
          body: run({
            kind: 'report', title: 'Afro-fusion brief', executiveSummary: xss,
            researchBrief: { concept: { workingName: 'Sóla Ember', genreFusion: ['Amapiano'], sonicPalette: ['Log drum'], lyricalThemes: ['Belonging'], visualIdentity: 'Golden hour' }, marketRationale: ['Crossover'], targetAudiences: ['Diaspora 18-34'] },
            productionPlan: { phases: [{ name: 'Composition', objective: 'Write demos', agents: ['composer'], deliverables: ['3 demos'], requiresApproval: true }] },
            risks: ['Validate with live data'], nextSteps: ['Approve composition'], dataProvenance: { source: 'model_knowledge', limitations: 'No live data' },
          }),
        },
      });
      renderWithAuth(null, { me: fakeMe(['agents:read']), path: '/agents/runs/run1', extraRoutes: <Route path="/agents/runs/:id" element={<RunDetailPage />} /> });
      expect(await screen.findByText('Sóla Ember')).toBeInTheDocument();
      expect(screen.getByText('Composition')).toBeInTheDocument();
      expect(screen.getByText(/Model knowledge — not verified against live or authoritative sources/)).toBeInTheDocument();
      expect(screen.getByText(/No live market data or external sources were consulted/)).toBeInTheDocument();
      expect(screen.getByText(xss)).toBeInTheDocument(); // shown literally…
      expect(document.querySelector('img[src="x"]')).toBeNull(); // …never parsed as HTML
      expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
    });

    it('offers cancellation only to the initiator (or agents:manage) while the run is active', async () => {
      mockFetch({ 'GET /agent-runs/run1': { status: 200, body: { ...run(null), status: 'running', initiatedBy: 'someone-else' } } });
      renderWithAuth(null, { me: fakeMe(['agents:read', 'agents:run']), path: '/agents/runs/run1', extraRoutes: <Route path="/agents/runs/:id" element={<RunDetailPage />} /> });
      await screen.findByText('Research Afro-fusion');
      expect(screen.queryByRole('button', { name: 'Cancel run' })).not.toBeInTheDocument();
    });
  });

  it('RunsPage starts a run with a unique Idempotency-Key and navigates to it', async () => {
    const m = mockFetch({
      'GET /agent-runs?limit=100': { status: 200, body: [] },
      'GET /agents': { status: 200, body: [{ key: 'overseer', name: 'Hermes Overseer', status: 'active' }, { key: 'composer', name: 'Composer', status: 'inactive' }] },
      'POST /agent-runs': { status: 201, body: { id: 'newrun' } },
      'GET /agent-runs/newrun': { status: 200, body: { id: 'newrun', objective: 'x', status: 'running', tasks: [], approvals: [], estimatedCostMicros: '0', actualCostMicros: '0', kind: 'objective', agentName: 'Hermes Overseer', initiatedBy: 'u1', initiatedByName: 'Me', createdAt: '' } },
    });
    renderWithAuth(null, {
      me: fakeMe(['agents:read', 'agents:run']), path: '/agents/runs',
      extraRoutes: <><Route path="/agents/runs" element={<RunsPage />} /><Route path="/agents/runs/:id" element={<p>run page newrun</p>} /></>,
    });
    const select = await screen.findByLabelText('Agent');
    await waitFor(() => expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Hermes Overseer (plans & delegates)']));
    await userEvent.click(screen.getByRole('button', { name: 'Start run' }));
    expect(await screen.findByText('run page newrun')).toBeInTheDocument();
    const post = m.calls.find((c) => c.key === 'POST /agent-runs')!;
    expect((post.init.headers as Record<string, string>)['Idempotency-Key']).toMatch(/^web-[0-9a-f-]{36}$/);
    expect(JSON.parse(String(post.init.body))).toMatchObject({ agentKey: 'overseer', objective: expect.stringContaining('Afro-fusion') });
  });

  it('BudgetPage shows spend and locks limits for non-owners', async () => {
    const overview: BudgetOverview = {
      policy: { id: 'p', monthlyLimitMicros: 25_000_000, perRunLimitMicros: 3_000_000, approvalThresholdMicros: 1_000_000, currency: 'USD', updatedAt: '' },
      periodStart: '2026-11-01', spentMicros: 412_345, reservedMicros: 300_000, availableMicros: 24_287_655, overrunMicros: 0, reservations: [], usageByModel: [],
    };
    mockFetch({ 'GET /agent-budget': { status: 200, body: overview } });
    renderWithAuth(<BudgetPage />, { me: fakeMe(['budgets:read']) });
    expect(await screen.findByText('$0.41')).toBeInTheDocument();
    expect(screen.getByLabelText('Monthly limit')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save limits' })).not.toBeInTheDocument();
  });
});
