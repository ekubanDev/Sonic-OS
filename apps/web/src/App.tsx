import { Route, Routes } from 'react-router';
import { GuestOnlyRoute, ProtectedRoute } from './auth/guards';
import { AppLayout } from './components/AppLayout';
import { AcceptInvitePage } from './pages/AcceptInvitePage';
import { DashboardPage, NotFoundPage } from './pages/DashboardPage';
import { ForgotPasswordPage, ResetPasswordPage, VerifyEmailPage } from './pages/EmailFlows';
import { LoginPage } from './pages/LoginPage';
import { RegisterPage } from './pages/RegisterPage';
import { AuditPage } from './pages/admin/AuditPage';
import { MembersPage } from './pages/admin/MembersPage';
import { RolesPage } from './pages/admin/RolesPage';
import { AgentRegistryPage } from './pages/agents/AgentRegistryPage';
import { ApprovalsPage } from './pages/agents/ApprovalsPage';
import { BudgetPage } from './pages/agents/BudgetPage';
import { LogsPage } from './pages/agents/LogsPage';
import { RunDetailPage } from './pages/agents/RunDetailPage';
import { RunsPage } from './pages/agents/RunsPage';
import { TaskDetailPage } from './pages/agents/TaskDetailPage';
import { WorkflowsPage } from './pages/agents/WorkflowsPage';
import { ArtistProfilePage, ArtistRegistryPage } from './pages/catalogue/ArtistPages';
import { MediaLibraryPage, MusicCataloguePage, RecordingDetailPage } from './pages/catalogue/CataloguePages';
import { ClearanceQueuePage, DisputesPage, OriginalityPage, ProvenanceExplorerPage, RightsRegistryPage } from './pages/rights/RightsPages';
import { SubjectRightsPage } from './pages/rights/SubjectRightsPage';

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<GuestOnlyRoute />}>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      </Route>
      {/* Token-link pages work whether or not the user is signed in. */}
      <Route path="/verify-email" element={<VerifyEmailPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route path="/accept-invite" element={<AcceptInvitePage />} />

      <Route element={<ProtectedRoute />}>
        <Route element={<AppLayout />}>
          <Route index element={<DashboardPage />} />
          <Route element={<ProtectedRoute permissions={['members:read']} />}>
            <Route path="/admin/members" element={<MembersPage />} />
          </Route>
          <Route element={<ProtectedRoute permissions={['roles:read']} />}>
            <Route path="/admin/roles" element={<RolesPage />} />
          </Route>
          <Route element={<ProtectedRoute permissions={['audit:read']} />}>
            <Route path="/admin/audit" element={<AuditPage />} />
          </Route>
          {/* Module 02 — Agent Control Center */}
          <Route element={<ProtectedRoute permissions={['agents:read']} />}>
            <Route path="/agents" element={<AgentRegistryPage />} />
            <Route path="/agents/runs" element={<RunsPage />} />
            <Route path="/agents/runs/:id" element={<RunDetailPage />} />
            <Route path="/agents/tasks/:id" element={<TaskDetailPage />} />
            <Route path="/agents/workflows" element={<WorkflowsPage />} />
            <Route path="/agents/approvals" element={<ApprovalsPage />} />
          </Route>
          <Route element={<ProtectedRoute permissions={['budgets:read']} />}>
            <Route path="/agents/budget" element={<BudgetPage />} />
          </Route>
          <Route element={<ProtectedRoute permissions={['agent_logs:read']} />}>
            <Route path="/agents/logs" element={<LogsPage />} />
          </Route>
          {/* Module 03 — Catalogue, Rights & Originality */}
          <Route element={<ProtectedRoute permissions={['catalogue:read']} />}>
            <Route path="/catalogue" element={<MusicCataloguePage />} />
            <Route path="/catalogue/artists" element={<ArtistRegistryPage />} />
            <Route path="/catalogue/artists/:id" element={<ArtistProfilePage />} />
            <Route path="/catalogue/recordings/:id" element={<RecordingDetailPage />} />
            <Route path="/catalogue/assets" element={<MediaLibraryPage />} />
          </Route>
          <Route element={<ProtectedRoute permissions={['rights:read']} />}>
            <Route path="/rights" element={<RightsRegistryPage />} />
            <Route path="/rights/subjects/:id" element={<SubjectRightsPage />} />
            <Route path="/rights/clearances" element={<ClearanceQueuePage />} />
            <Route path="/rights/disputes" element={<DisputesPage />} />
            <Route path="/rights/provenance" element={<ProvenanceExplorerPage />} />
            <Route path="/rights/provenance/:subjectId" element={<ProvenanceExplorerPage />} />
          </Route>
          <Route element={<ProtectedRoute permissions={['originality:read']} />}>
            <Route path="/rights/originality" element={<OriginalityPage />} />
          </Route>
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Route>
    </Routes>
  );
}
