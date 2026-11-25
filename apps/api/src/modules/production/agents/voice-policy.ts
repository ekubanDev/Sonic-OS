/**
 * Voice and likeness policy for the Vocal Director's output (and, later, for generation requests).
 *
 * The agent proposes; SONIC decides. Rules (see AGENTS.md, Module 04):
 *  - `cloned_voice` (reproducing a real person's voice) is NOT available: no cloning provider is integrated and none
 *    may be added without an ADR and explicit sign-off. Always refused here.
 *  - `persona_voice` (a consistent voice identity for a virtual artist, tied to a person's voice) needs a consent record id.
 *    The id the agent names is only a CLAIM: the database checks the consent is active, of kind `voice`, permits AI
 *    synthesis and is within its dates before a generation request can be stored (migration 022).
 *  - `generic_voice` and `none` need no identity consent.
 */
export type VoiceMode = 'none' | 'generic_voice' | 'persona_voice' | 'cloned_voice';

export interface VoiceProposal {
  mode: VoiceMode;
  consentRecordId?: string | null;
}

export function voicePolicyViolations(v: VoiceProposal): string[] {
  if (v.mode === 'cloned_voice') {
    return ['Voice cloning is not available in SONIC OS. Choose generic_voice, or persona_voice with a verified voice consent record, or none.'];
  }
  if (v.mode === 'persona_voice' && !v.consentRecordId) {
    return ['persona_voice requires voiceIdentity.consentRecordId from rights.list_voice_consents; none was given. If no suitable consent exists, choose generic_voice and list the missing consent under requiresHumanDecisions.'];
  }
  return [];
}
