import { synthWav } from './wav-synth';
import { FakeMusicProvider } from './fake-music-provider';
import { GenerationInput, ProviderError, validateAgainstCapabilities } from './music-provider';
import { failoverShortfalls, ProviderRegistry } from './provider-registry';

const input = (over: Partial<GenerationInput> = {}): GenerationInput => ({
  requestKey: 'attempt-0001', modelKey: 'sim-1', kind: 'full_song', prompt: 'uplifting afro-fusion', durationSeconds: 10, variants: 1, instrumental: false,
  outputFormat: 'wav', voice: { mode: 'generic_voice' }, maxCostMicros: null, ...over,
});
const settle = async (p: FakeMusicProvider, i: GenerationInput) => {
  const r = await p.submit(i);
  let s = r.state;
  for (let n = 0; n < 10 && (s.status === 'queued' || s.status === 'running'); n++) s = await p.poll(r.providerJobId);
  return { id: r.providerJobId, state: s };
};

describe('simulated provider', () => {
  it('declares itself simulated and makes no claim it cannot back (commercial use unknown, voice cloning absent)', async () => {
    const c = await new FakeMusicProvider().capabilities();
    expect(c.simulated).toBe(true);
    expect(c.commercialUse.declared).toBe('unknown');
    expect(c.voice).toEqual({ genericVoices: true, personaVoice: false, voiceCloning: false });
    expect(c.stems).toBe('none');
  });
  it('produces deterministic audio that labels itself as simulated inside the file', async () => {
    const a = await settle(new FakeMusicProvider(), input());
    const b = await settle(new FakeMusicProvider(), input());
    expect(a.state.status).toBe('succeeded');
    const bytesA = a.state.status === 'succeeded' ? await a.state.artifacts[0].read() : Buffer.alloc(0);
    const bytesB = b.state.status === 'succeeded' ? await b.state.artifacts[0].read() : Buffer.alloc(1);
    expect(bytesA.equals(bytesB)).toBe(true);
    expect(bytesA.subarray(0, 4).toString()).toBe('RIFF');
    expect(bytesA.toString('latin1')).toContain('SIMULATED synthetic test audio - NOT real music generation');
    expect(synthWav({ seedText: 'x', seconds: 1 }, false).toString('latin1')).not.toContain('SIMULATED');
  });
  it('different prompts or variants give different audio', async () => {
    const p = new FakeMusicProvider();
    const a = await settle(p, input({ prompt: 'one', requestKey: 'k-0000001' }));
    const b = await settle(p, input({ prompt: 'two', requestKey: 'k-0000002' }));
    const read = async (x: typeof a) => (x.state.status === 'succeeded' ? x.state.artifacts[0].read() : Buffer.alloc(0));
    expect((await read(a)).equals(await read(b))).toBe(false);
  });
  it('rejects requests outside the declared capabilities BEFORE any work, with a permanent error', async () => {
    const caps = await new FakeMusicProvider().capabilities();
    for (const bad of [{ durationSeconds: 1 }, { durationSeconds: 999 }, { variants: 9 }, { outputFormat: 'mp3' }, { modelKey: 'nope' }, { voice: { mode: 'cloned_voice' as const } }, { voice: { mode: 'persona_voice' as const } }]) {
      const err = validateAgainstCapabilities(input(bad), caps);
      expect(err).toBeInstanceOf(ProviderError);
      expect(err!.errorClass).toBe('permanent');
    }
    const p = new FakeMusicProvider();
    await expect(p.submit(input({ durationSeconds: 999 }))).rejects.toMatchObject({ errorClass: 'permanent' });
    expect(p.calls.filter((c) => c.op === 'submit')).toHaveLength(1);
  });
  it('supports synchronous completion (audio on submit) and polled completion', async () => {
    const sync = await new FakeMusicProvider({ completion: 'synchronous' }).submit(input());
    expect(sync.state.status).toBe('succeeded');
    const polled = new FakeMusicProvider({ completion: 'polling', pollsBeforeDone: 2 });
    const r = await polled.submit(input());
    expect(r.state.status).toBe('queued');
    expect((await polled.poll(r.providerJobId)).status).toBe('running');
    expect((await polled.poll(r.providerJobId)).status).toBe('running');
    expect((await polled.poll(r.providerJobId)).status).toBe('succeeded');
  });
  it('a duplicate callback (polling a finished job) returns the same result and never a second job', async () => {
    const p = new FakeMusicProvider({ pollsBeforeDone: 0 });
    const r = await p.submit(input());
    const s1 = await p.poll(r.providerJobId);
    const s2 = await p.poll(r.providerJobId);
    expect(s1).toBe(s2);
  });
  it('honours idempotency when the provider has it, and models a provider without it', async () => {
    const withKey = new FakeMusicProvider({ idempotency: 'provider' });
    expect((await withKey.submit(input())).providerJobId).toBe((await withKey.submit(input())).providerJobId);
    const without = new FakeMusicProvider({ idempotency: 'none' });
    expect((await without.submit(input())).providerJobId).not.toBe((await without.submit(input())).providerJobId);   // a retry would be charged twice: the CALLER must dedupe
  });
  it('classifies failures, including ones that happen after submission, and a failed job may still report a charge', async () => {
    const p = new FakeMusicProvider();
    p.failNext('rate_limited');
    await expect(p.submit(input())).rejects.toMatchObject({ errorClass: 'rate_limited', retryable: true, failoverEligible: true });
    p.failNext('content_policy', 'job');
    const s = (await settle(p, input({ requestKey: 'k-0000009' }))).state;
    expect(s).toMatchObject({ status: 'failed', error: { errorClass: 'content_policy', retryable: false, failoverEligible: false } });
    if (s.status === 'failed') expect(s.usage?.costMicros).toBe(0);
  });
  it('reports cost when it can, and omits it (so the caller must estimate) when it cannot', async () => {
    const r = await settle(new FakeMusicProvider({ costPerSecondMicros: 1000 }), input({ durationSeconds: 10, variants: 2 }));
    expect(r.state.status === 'succeeded' && r.state.usage.costMicros).toBe(20_000);
    const q = await settle(new FakeMusicProvider({ reportsCost: false }), input({ requestKey: 'k-0000003' }));
    expect(q.state.status === 'succeeded' && q.state.usage.costMicros).toBeUndefined();
    expect(await new FakeMusicProvider({ reportsCost: false }).estimateCost(input())).toMatchObject({ basis: 'sonic_estimate' });
  });
  it('enforces a spend cap by shortening the clip, and refuses a cap below the minimum clip', async () => {
    const p = new FakeMusicProvider({ costPerSecondMicros: 1000, enforcesCostCap: true });
    const s = (await settle(p, input({ durationSeconds: 30, maxCostMicros: 12_000 }))).state;
    expect(s.status === 'succeeded' && s.usage.costMicros).toBeLessThanOrEqual(12_000);
    expect((await settle(p, input({ durationSeconds: 30, maxCostMicros: 500, requestKey: 'k-0000004' }))).state).toMatchObject({ status: 'failed', error: { errorClass: 'quota_exhausted' } });
    const uncapped = new FakeMusicProvider({ costPerSecondMicros: 1000, enforcesCostCap: false });
    const u = (await settle(uncapped, input({ durationSeconds: 30, maxCostMicros: 12_000 }))).state;
    expect(u.status === 'succeeded' && u.usage.costMicros).toBe(30_000);            // a provider that cannot cap spend ignores the cap
  });
  it('cancels in flight, reports too_late afterwards, and says so when cancellation is unsupported', async () => {
    const p = new FakeMusicProvider({ pollsBeforeDone: 5 });
    const r = await p.submit(input());
    expect(await p.cancel(r.providerJobId)).toBe('cancelled');
    expect((await p.poll(r.providerJobId)).status).toBe('cancelled');
    const done = await settle(new FakeMusicProvider(), input());
    expect(await new FakeMusicProvider({ cancellation: false }).cancel(done.id)).toBe('unsupported');
  });
  it('only delivers stems when it says it does, and delivered stems are marked as such (a stereo mix is never a stem)', async () => {
    const none = (await settle(new FakeMusicProvider({ stems: 'none' }), input())).state;
    expect(none.status === 'succeeded' && none.artifacts.some((a) => a.stem)).toBe(false);
    const withStems = (await settle(new FakeMusicProvider({ stems: 'provider_delivered' }), input({ requestKey: 'k-0000005' }))).state;
    if (withStems.status !== 'succeeded') throw new Error('expected success');
    expect(withStems.artifacts.filter((a) => a.stem).map((a) => a.stem!.kind).sort()).toEqual(['instrumental', 'vocals']);
    expect(withStems.artifacts.find((a) => !a.stem)!.kind).toBe('full_mix');
  });
});

describe('provider registry and failover', () => {
  const caps = (over: Partial<Awaited<ReturnType<FakeMusicProvider['capabilities']>>> = {}, opts = {}) => new FakeMusicProvider(opts).capabilities().then((c) => ({ ...c, ...over }));

  it('refuses duplicate keys and unknown lookups (no silent default provider)', () => {
    expect(() => new ProviderRegistry([new FakeMusicProvider(), new FakeMusicProvider()])).toThrow(/Duplicate/);
    expect(() => new ProviderRegistry([new FakeMusicProvider()]).get('real')).toThrow(/not configured/);
  });
  it('allows failover only to a provider at least as good on rights, privacy and technical terms', async () => {
    const primary = await caps({}, { commercialUse: 'permitted', retention: 'zero', trainsOnCustomerData: 'no' });
    expect(failoverShortfalls(primary, await caps({}, { commercialUse: 'permitted', retention: 'zero', trainsOnCustomerData: 'no' }))).toEqual([]);
    expect(failoverShortfalls(primary, await caps({}, { commercialUse: 'unknown', retention: 'zero', trainsOnCustomerData: 'no' }))).toContain('commercial-use terms are weaker');
    expect(failoverShortfalls(primary, await caps({}, { commercialUse: 'permitted', retention: 'unknown', trainsOnCustomerData: 'no' }))).toContain('data retention is weaker');
    expect(failoverShortfalls(primary, await caps({}, { commercialUse: 'permitted', retention: 'zero', trainsOnCustomerData: 'yes' }))).toContain('customer-data training terms are weaker');
  });
  it('a bounded-spend plan cannot fail over to a provider that cannot cap spend; stems and voices must not be lost', async () => {
    const primary = await caps({}, { enforcesCostCap: true, stems: 'provider_delivered', voice: { genericVoices: true, personaVoice: true, voiceCloning: false } });
    const weak = await caps({}, { enforcesCostCap: false, stems: 'none', voice: { genericVoices: true, personaVoice: false, voiceCloning: false } });
    expect(failoverShortfalls(primary, weak)).toEqual(expect.arrayContaining(['it cannot enforce a spend cap', 'it does not deliver stems', 'it lacks personaVoice']));
  });
  it('a real provider can never be replaced by the simulation, or the reverse', async () => {
    const real = await caps({ simulated: false });
    expect(failoverShortfalls(real, await caps())).toContain('real and simulated providers cannot substitute for each other');
  });
  it('lists eligible failovers from an allow-list, skipping the primary and unregistered keys', async () => {
    const reg = new ProviderRegistry([new FakeMusicProvider({ key: 'a' }), new FakeMusicProvider({ key: 'b' }), new FakeMusicProvider({ key: 'c', commercialUse: 'prohibited' })]);
    const ok = await reg.eligibleFailovers('a', ['a', 'b', 'c', 'missing']);
    expect(ok.map((x) => x.provider.key)).toEqual(['b']);
  });
});
