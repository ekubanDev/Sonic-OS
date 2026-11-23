import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { tokenStore } from '../../api/client';
import type { Clearance, SubjectSummary } from '../../api/catalogue';
import { mockFetch } from '../../test/fetchMock';
import { fakeMe, renderWithAuth } from '../../test/renderWithAuth';
import { ArtistRegistryPage } from '../catalogue/ArtistPages';
import { ClearanceBadge } from '../catalogue/shared';
import { ClearanceQueuePage, DisputesPage, OriginalityPage } from './RightsPages';
import { SubjectRightsPage } from './SubjectRightsPage';

const clearance = (over: Partial<Clearance> = {}): Clearance => ({
  id: 'c1', subjectId: 's1', outcome: 'ELIGIBLE', policyVersion: 'clearance-policy/1.0.0', status: 'current', subjectRevision: '3',
  intendedUse: { uses: ['streaming'], territories: ['WORLD'], from: '2026-11-23', to: null, commercial: true }, findings: [], explanation: 'All rule checks passed.',
  evidenceFingerprint: 'ab', createdAt: '2026-11-23T10:00:00Z', latestReview: null, humanApproved: false, ...over,
});
const subject = (claimStatus = 'asserted'): SubjectSummary => ({
  id: 's1', kind: 'recording', rightsRevision: '3', title: 'Golden Hour', claims: [{ id: 'cl1', rightType: 'recording', holderId: 'h1', holderName: 'Sóla Ember Ltd', shareBp: 10000, basis: 'authorship', status: claimStatus, territories: null, effectiveFrom: null, effectiveTo: null, verifiedAt: null }],
  contributions: [], grants: [], evidence: [], disputes: [], samples: [], splits: [], provenance: [], consents: [],
});

describe('Catalogue & rights UI', () => {
  afterEach(() => tokenStore.set(null));

  describe('ClearanceBadge never overstates what the engine knows', () => {
    it('an ELIGIBLE engine result is "awaiting human approval", never "approved" or "cleared"', () => {
      renderWithAuth(<ClearanceBadge clearance={clearance()} />);
      expect(screen.getByText(/awaiting human approval/)).toBeInTheDocument();
      expect(screen.queryByText(/Approved/)).not.toBeInTheDocument();
      expect(screen.queryByText(/cleared/i)).not.toBeInTheDocument();
    });
    it('shows approval only when a human approved the current clearance', () => {
      renderWithAuth(<ClearanceBadge clearance={clearance({ humanApproved: true, latestReview: { decision: 'approve', comment: null, reviewedBy: 'u2', reviewedByName: 'Riley', createdAt: '' } })} />);
      expect(screen.getByText('Approved by Riley')).toBeInTheDocument();
    });
    it('a stale clearance is flagged as out of date even if it was approved', () => {
      renderWithAuth(<ClearanceBadge clearance={clearance({ status: 'stale', humanApproved: true })} />);
      expect(screen.getByText(/Out of date/)).toBeInTheDocument();
      expect(screen.queryByText(/Approved/)).not.toBeInTheDocument();
    });
  });

  describe('SubjectRightsPage', () => {
    const render = (perms: Parameters<typeof fakeMe>[0], c: Clearance | null, claimStatus = 'asserted') => {
      const m = mockFetch({
        'GET /rights/subjects/s1': { status: 200, body: subject(claimStatus) },
        'GET /rights/subjects/s1/clearance': { status: 200, body: { current: c, latest: c } },
        'GET /rights/holders': { status: 200, body: [] },
        'GET /rights/subjects/s1/agent-reviews': { status: 200, body: [] },
        'POST /rights/clearances/c1/review': { status: 200, body: clearance({ humanApproved: true }) },
      });
      renderWithAuth(null, { me: fakeMe(perms), path: '/rights/subjects/s1', extraRoutes: <Route path="/rights/subjects/:id" element={<SubjectRightsPage />} /> });
      return m;
    };

    it('a reviewer approves through a confirmation dialog and the decision is posted', async () => {
      const m = render(['rights:read', 'rights:review'], clearance());
      await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      expect(screen.getByRole('dialog')).toHaveTextContent(/does not itself publish anything/);
      await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Approve' }));
      await waitFor(() => expect(m.count('POST /rights/clearances/c1/review')).toBe(1));
      expect(JSON.parse(String(m.calls.find((c) => c.key === 'POST /rights/clearances/c1/review')!.init.body))).toEqual({ decision: 'approve' });
    });

    it('rejecting requires a comment', async () => {
      render(['rights:read', 'rights:review'], clearance({ outcome: 'NEEDS_REVIEW' }), 'verified');
      await userEvent.click(await screen.findByRole('button', { name: 'Reject' }));
      expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reject' })).toBeDisabled();
      await userEvent.type(screen.getByLabelText(/Comment/), 'Missing contract');
      expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reject' })).toBeEnabled();
    });

    it('a BLOCKED clearance offers no approval at all', async () => {
      render(['rights:read', 'rights:review'], clearance({ outcome: 'BLOCKED', findings: [{ code: 'open_dispute', severity: 'BLOCK', message: 'An open dispute exists.' }] }));
      expect(await screen.findByText(/Blocked items cannot be approved/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    });

    it('read-only users get no decision, claim or evaluation controls', async () => {
      render(['rights:read'], clearance());
      await screen.findByText('Golden Hour');
      for (const name of ['Approve', 'Add claim', 'Verify', 'Re-evaluate']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    });

    it('verifying a claim needs reviewer permission', async () => {
      render(['rights:read', 'rights:write'], null);
      await screen.findByText('Sóla Ember Ltd');
      expect(screen.queryByRole('button', { name: 'Verify' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Add claim' })).toBeInTheDocument();
    });
  });

  it('OriginalityPage states it is not a finding of originality and labels checks that did not run', async () => {
    mockFetch({
      'GET /originality/assessments': { status: 200, body: [{ id: 'a1', subjectId: 's1', status: 'completed', stale: true, summary: {}, createdAt: '2026-11-23T10:00:00Z' }] },
      'GET /originality/assessments/a1': { status: 200, body: { id: 'a1', subjectId: 's1', status: 'completed', stale: true, summary: {}, createdAt: '', results: [{ id: 'r1', method: 'audio_fingerprint', methodVersion: '1', referenceCorpusLabel: 'none authorised', score: null, finding: 'not_run', summary: 'No authorised corpus' }] } },
    });
    renderWithAuth(<OriginalityPage />, { me: fakeMe(['originality:read']) });
    expect(await screen.findByText(/Not a finding of originality/)).toBeInTheDocument();
    expect(await screen.findByText('out of date')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /s1|a1|^[0-9a-z-]{8}$/ }));
    expect(await screen.findByText(/Not run — required reference data/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run assessment' })).not.toBeInTheDocument();
  });

  it('DisputesPage resolution requires a written resolution', async () => {
    const m = mockFetch({
      'GET /rights/disputes?status=open': { status: 200, body: [{ id: 'd1', subjectId: 's1', subjectTitle: 'Golden Hour', rightType: 'recording', reason: 'Producer disputes split', status: 'open', resolution: null, openedAt: '2026-11-23T10:00:00Z', resolvedAt: null }] },
      'POST /rights/disputes/d1/resolve': { status: 200, body: {} },
    });
    renderWithAuth(<DisputesPage />, { me: fakeMe(['rights:read', 'rights:review']) });
    await userEvent.click(await screen.findByRole('button', { name: 'Resolve' }));
    const dlg = screen.getByRole('dialog');
    expect(within(dlg).getByRole('button', { name: 'Resolve' })).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Resolution/), 'Agreement signed');
    await userEvent.click(within(dlg).getByRole('button', { name: 'Resolve' }));
    await waitFor(() => expect(m.count('POST /rights/disputes/d1/resolve')).toBe(1));
    expect(JSON.parse(String(m.calls.find((c) => c.key === 'POST /rights/disputes/d1/resolve')!.init.body))).toEqual({ status: 'resolved', resolution: 'Agreement signed' });
  });

  it('ClearanceQueuePage lists items needing a decision and links to the review', async () => {
    mockFetch({ 'GET /rights/clearances': { status: 200, body: [{ ...clearance({ findings: [{ code: 'x', severity: 'REVIEW', message: 'm' }] }), subjectTitle: 'Golden Hour', subjectKind: 'recording' }] } });
    renderWithAuth(<ClearanceQueuePage />, { me: fakeMe(['rights:read']) });
    expect(await screen.findByText('Golden Hour')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/rights/subjects/s1');
    expect(screen.getByText(/awaiting human approval/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Re-evaluate/ })).not.toBeInTheDocument();
  });

  it('ArtistRegistryPage hides creation without catalogue:write', async () => {
    mockFetch({ 'GET /artists': { status: 200, body: [{ id: 'a1', name: 'Sóla Ember', artistType: 'virtual', status: 'active', bio: null, createdAt: '', updatedAt: '' }] } });
    renderWithAuth(<ArtistRegistryPage />, { me: fakeMe(['catalogue:read']) });
    expect(await screen.findByText('Sóla Ember')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New artist' })).not.toBeInTheDocument();
  });
});
