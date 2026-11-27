import { randomUUID } from 'node:crypto';
import { SAMPLE_AUDIO_PRODUCER_PLAN, SAMPLE_QUALITY_OPINION, SAMPLE_COMPOSITION, SAMPLE_LYRICS, SAMPLE_VOCAL_DIRECTION, withProductionBrief } from './creative-samples';
import {
  AgentRuntime, RuntimeCapabilities, RuntimeError, RuntimeRunRequest, RuntimeRunState, RuntimeRunStatus, TokenUsage,
} from './agent-runtime';

/**
 * Deterministic in-memory runtime for tests and offline development.
 *
 * Behaviour is scripted per request (default: realistic, schema-valid
 * outputs for the operational agents). It honours idempotency keys exactly
 * like Hermes, so activity retries and worker restarts re-attach to the same
 * run instead of creating a new one — which is what tests assert.
 */
export interface FakeBehaviour {
  /** Final text output (objects are JSON-serialised). */
  output?: string | object;
  /** Milliseconds before the run completes. */
  delayMs?: number;
  /** Terminal failure instead of output. */
  fail?: string;
  /** Never completes until stopped. */
  hang?: boolean;
  usage?: Partial<TokenUsage>;
  /** Throw from startRun (e.g. simulate runtime outage). */
  startError?: RuntimeError;
}

export type FakeScript = (req: RuntimeRunRequest, callIndex: number) => FakeBehaviour;

interface FakeRun {
  id: string;
  request: RuntimeRunRequest;
  behaviour: FakeBehaviour;
  startedAt: number;
  stopped: boolean;
}

export class FakeAgentRuntime implements AgentRuntime {
  readonly name = 'fake';
  private readonly runs = new Map<string, FakeRun>();
  private readonly byKey = new Map<string, string>();
  readonly calls: RuntimeRunRequest[] = [];
  readonly stopCalls: string[] = [];
  private script: FakeScript;

  constructor(script: FakeScript = defaultFakeScript) {
    this.script = script;
  }

  setScript(script: FakeScript): void {
    this.script = script;
  }

  reset(): void {
    this.runs.clear();
    this.byKey.clear();
    this.calls.length = 0;
    this.stopCalls.length = 0;
    this.script = defaultFakeScript;
  }

  async capabilities(): Promise<RuntimeCapabilities> {
    return { runSubmission: true, runStatus: true, runStop: true, idempotentSubmission: true };
  }

  async startRun(request: RuntimeRunRequest, idempotencyKey: string) {
    const existing = this.byKey.get(idempotencyKey);
    if (existing) return { runtimeRunId: existing, replayed: true };
    const behaviour = this.script(request, this.calls.length);
    this.calls.push(request);
    if (behaviour.startError) throw behaviour.startError;
    const id = `fake_run_${randomUUID()}`;
    this.runs.set(id, { id, request, behaviour, startedAt: Date.now(), stopped: false });
    this.byKey.set(idempotencyKey, id);
    return { runtimeRunId: id, replayed: false };
  }

  async getRun(runtimeRunId: string): Promise<RuntimeRunStatus> {
    const run = this.runs.get(runtimeRunId);
    if (!run) throw new RuntimeError(`Unknown run ${runtimeRunId}`, 'not_found', false);
    const b = run.behaviour;
    const usage: TokenUsage = {
      inputTokens: b.usage?.inputTokens ?? Math.ceil(run.request.instructions.length / 4 + run.request.input.length / 4),
      outputTokens: b.usage?.outputTokens ?? 400,
      cacheReadTokens: b.usage?.cacheReadTokens ?? 0,
      cacheWriteTokens: b.usage?.cacheWriteTokens ?? 0,
    };
    const served = { provider: 'fake', model: 'fake-model' };
    if (run.stopped) return { runtimeRunId, state: 'cancelled', usage, served };
    let state: RuntimeRunState = 'running';
    if (!b.hang && Date.now() - run.startedAt >= (b.delayMs ?? 0)) state = b.fail ? 'failed' : 'completed';
    if (state === 'running') return { runtimeRunId, state };
    if (state === 'failed') return { runtimeRunId, state, error: b.fail, usage, served };
    const output = typeof b.output === 'string' ? b.output : JSON.stringify(b.output ?? { status: 'final', result: {} });
    return { runtimeRunId, state, output, usage, served };
  }

  async stopRun(runtimeRunId: string): Promise<void> {
    this.stopCalls.push(runtimeRunId);
    const run = this.runs.get(runtimeRunId);
    if (run) run.stopped = true;
  }

  async health() {
    return { ok: true, detail: 'fake runtime' };
  }
}

// ------------------------------------------------------- default script ---
const final = (result: object) => ({ output: { status: 'final', result } });

export const SAMPLE_MARKET_RESEARCH = {
  summary: 'Afro-fusion blending Amapiano log-drum grooves with Highlife guitar and alt-R&B toplines shows strong cross-market momentum.',
  trends: [
    { name: 'Amapiano crossover', description: 'Log-drum rhythms entering pop and R&B.', evidence: 'Model knowledge of genre trajectory to training cut-off.', confidence: 0.7 },
    { name: 'Highlife revival textures', description: 'Palm-wine guitar lines in contemporary production.', evidence: 'Model knowledge.', confidence: 0.55 },
  ],
  audienceSegments: [{ name: 'Global diaspora 18–34', description: 'Streaming-first listeners in diaspora hubs.', territories: ['NG', 'GH', 'ZA', 'GB', 'US', 'FR'] }],
  opportunities: [{ title: 'Warm, guitar-led Afro-fusion', rationale: 'Underserved middle ground between club Amapiano and acoustic Afro-soul.' }],
  risks: ['Fast-moving trends; validate with live streaming data before committing budget.'],
  dataProvenance: { source: 'model_knowledge', limitations: 'No live streaming or chart data; trends reflect model training data.' },
};

export const SAMPLE_ARTIST_CONCEPT = {
  artistConcept: {
    workingName: 'Sóla Ember',
    persona: 'A warm, optimistic storyteller bridging city nights and coastal roots.',
    genreFusion: ['Afro-fusion', 'Amapiano', 'Highlife', 'Alt-R&B'],
    sonicSignature: 'Log-drum pulse under palm-wine guitar riffs with airy, layered vocals.',
    lyricalThemes: ['Belonging', 'Joyful resilience', 'Homecoming'],
    visualDirection: 'Golden-hour palettes, textile patterns reimagined as light.',
  },
  positioning: 'An original, feel-good Afro-fusion voice for global late-night and sunset playlists.',
  targetAudience: 'Diaspora and global Afrobeats listeners aged 18–34.',
  differentiation: ['Guitar-forward production in an Amapiano-heavy market'],
  developmentRecommendations: ['Develop three demo concepts before committing production budget'],
  risks: ['Concept must stay clearly original and avoid sound-alike references'],
  proposedProjects: [{ title: 'Sóla Ember — debut EP concept', description: 'Three-track concept EP.' }],
};

export const SAMPLE_RIGHTS_ASSESSMENT = {
  recommendedOutcome: 'NEEDS_REVIEW', riskLevel: 'medium', confidence: 0.6,
  summary: 'Recorded evidence is partial; a human should confirm ownership before reliance.',
  missingEvidence: [{ item: 'Signed assignment for the master recording', why: 'No contract is attached to the recording claim.', rightType: 'recording' }],
  conflicts: [], risks: [{ title: 'Unverified ownership', severity: 'medium', detail: 'Claims are recorded but evidence is thin.' }],
  escalate: false, escalationReason: '', reasoningSummary: 'Compared recorded claims, grants and evidence against the required rights for this item.',
  evidenceRefs: [], limitations: 'Advisory only; based solely on records in this workspace. Not legal advice.',
};

export function defaultFakeScript(req: RuntimeRunRequest): FakeBehaviour {
  const { agentKey, purpose } = req.metadata;
  if (agentKey === 'overseer' && purpose === 'plan') {
    return final({
      kind: 'plan',
      summary: 'Research the market, then develop an original artist concept from it.',
      steps: [
        { key: 'market_research', agent: 'market_scout', objective: 'Research commercially promising Afro-fusion directions.', dependsOn: [] },
        { key: 'artist_concept', agent: 'ar_director', objective: 'Develop an original virtual-artist concept from the research.', dependsOn: ['market_research'] },
      ],
      risks: ['Research is based on model knowledge, not live data.'],
    });
  }
  if (agentKey === 'overseer') {
    return final({
      kind: 'report',
      title: 'Afro-fusion virtual artist: research brief and production plan',
      executiveSummary: 'A guitar-led Afro-fusion concept, "Sóla Ember", targets an underserved space between club Amapiano and acoustic Afro-soul.',
      researchBrief: {
        concept: {
          workingName: 'Sóla Ember',
          genreFusion: ['Afro-fusion', 'Amapiano', 'Highlife', 'Alt-R&B'],
          sonicPalette: ['Log drum', 'Palm-wine guitar', 'Layered airy vocals'],
          lyricalThemes: ['Belonging', 'Joyful resilience'],
          visualIdentity: 'Golden-hour palettes and textile-inspired light.',
        },
        marketRationale: ['Amapiano crossover momentum', 'Highlife textures resurging'],
        targetAudiences: ['Global diaspora 18–34'],
      },
      productionPlan: {
        phases: [
          { name: 'Composition', objective: 'Write three original demo songs.', agents: ['composer', 'lyricist'], deliverables: ['3 demo compositions'], requiresApproval: true },
          { name: 'Rights check', objective: 'Verify originality.', agents: ['rights_verifier'], deliverables: ['Originality report'], requiresApproval: true },
        ],
      },
      risks: ['Validate with live market data before production spend.'],
      nextSteps: ['Approve composition phase once the composition service is available.'],
      dataProvenance: { source: 'model_knowledge', limitations: 'No live market data was used.' },
    });
  }
  if (agentKey === 'rights_verifier') return final(SAMPLE_RIGHTS_ASSESSMENT);
  if (agentKey === 'market_scout') return final(SAMPLE_MARKET_RESEARCH);
  if (agentKey === 'ar_director') {
    // Production-brief mode is signalled in the task input's context (see the A&R Director 1.1.0 instructions).
    // req.input is the assembled prompt text, so detect the mode by the (escaped) task input it embeds.
    return final(/"mode"\s*:\s*"production_brief"/.test(req.input) ? withProductionBrief(SAMPLE_ARTIST_CONCEPT) : SAMPLE_ARTIST_CONCEPT);
  }
  if (agentKey === 'lyricist') return final(SAMPLE_LYRICS);
  if (agentKey === 'composer') return final(SAMPLE_COMPOSITION);
  if (agentKey === 'vocal_director') return final(SAMPLE_VOCAL_DIRECTION);
  if (agentKey === 'audio_producer') return final(SAMPLE_AUDIO_PRODUCER_PLAN);
  if (agentKey === 'quality_reviewer') return final(SAMPLE_QUALITY_OPINION);
  return final({ summary: 'ok' });
}
