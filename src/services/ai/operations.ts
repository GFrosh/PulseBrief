import type { CoPilotNudge, InferenceResult, InferenceTelemetry, PostCallBrief, RoutingMode, SessionGoal, NanoAvailability, CrmFields } from '../../types/session';
import { isDemoEngine } from './config';
import { runModel } from './modelRunner';
import { localEvaluateGoals, localNudge, buildLocalBrief } from './backupEngine';
import { maskRecentTurns } from './piiRedactor';
import { buildGoalPrompt, buildNudgePrompt, buildSynthesisPrompt } from './prompts';
import { parseGoalUpdates, parseNudge, safeParseModelJson } from './jsonParser';
import { estimateTokens } from './telemetry';
import { isLocalNanoDegraded } from './capabilityRouter';
import type { BriefContext, GoalUpdatePayload, NudgeDraft } from './types';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));
const jitter = (min: number, max: number): number => Math.round(min + Math.random() * (max - min));
const clip = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
const CAPTURE_MODE = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('capture') === '1';


export async function evaluateLiveGoals(
  recentTranscript: string,
  goals: SessionGoal[],
  routingMode: RoutingMode,
  nanoStatus: NanoAvailability = 'AVAILABLE',
): Promise<InferenceResult<GoalUpdatePayload>> {
  if (goals.length === 0) {
    return { data: { updates: [] }, meta: { source: 'LOCAL_NANO', latencyMs: 0, tokens: 0 } };
  }
  const pending = goals.filter((goal) => goal.status !== 'covered');
  if (!pending.length || !recentTranscript.trim()) {
    return {
      data: { updates: [] },
      meta: { source: 'LOCAL_NANO', latencyMs: 0, tokens: 0 },
    };
  }

  const prompt = buildGoalPrompt(
    maskRecentTurns(recentTranscript, isLocalNanoDegraded() && routingMode === 'AUTO_HYBRID' ? 4 : 12, 6000),
    goals,
  );

  const remote = await runModel(routingMode, nanoStatus, prompt, parseGoalUpdates);

  if (remote) {
    return {
      data: remote.data,
      meta: {
        source: remote.source,
        latencyMs: remote.latencyMs,
        tokens: remote.promptTokens,
        fallbackReason: remote.routingReason ?? (remote.source === 'CLOUD_FALLBACK' ? 'On-device model unavailable' : undefined),
        routingReason: remote.routingReason,
      },
    };
  }

  const simulatedLatency = jitter(160, 340);
  await sleep(simulatedLatency);
  return localEvaluateGoals(
    maskRecentTurns(recentTranscript, 12, 6000),
    goals,
    simulatedLatency,
  );
}

/* --------------------------------------------------------------------------
   Op 2 — live follow-up nudge
   -------------------------------------------------------------------------- */

export async function generateLiveFollowUpNudge(
  recentTranscript: string,
  goals: SessionGoal[],
  routingMode: RoutingMode,
  nanoStatus: NanoAvailability = 'AVAILABLE',
  turnCount = 1,
): Promise<InferenceResult<NudgeDraft>> {
  if (!recentTranscript.trim()) {
    return {
      data: { shouldNudge: false },
      meta: { source: 'LOCAL_NANO', latencyMs: 0, tokens: 0 },
    };
  }

  const prompt = buildNudgePrompt(
    maskRecentTurns(recentTranscript, isLocalNanoDegraded() && routingMode === 'AUTO_HYBRID' ? 4 : 8, 2500),
    goals,
  );

  const remote = await runModel(routingMode, nanoStatus, prompt, parseNudge);

  if (remote && (!remote.data.shouldNudge || remote.data.suggestedQuestion)) {
    return {
      data: remote.data,
      meta: {
        source: remote.source,
        latencyMs: remote.latencyMs,
        tokens: remote.promptTokens,
        fallbackReason: remote.routingReason ?? (remote.source === 'CLOUD_FALLBACK' ? 'On-device model unavailable' : undefined),
        routingReason: remote.routingReason,
      },
    };
  }

  const simulatedLatency = jitter(180, 420);
  await sleep(simulatedLatency);
  return localNudge(maskRecentTurns(recentTranscript, 8, 2500), goals, simulatedLatency, turnCount);
}

export async function synthesizePostCallBrief(
  sanitizedTranscript: string,
  goals: SessionGoal[],
  telemetry: InferenceTelemetry,
  context: BriefContext = {},
): Promise<InferenceResult<PostCallBrief>> {
  const company = context.company ?? 'This account';
  const contact = context.contact ?? 'the team';

  const prompt = buildSynthesisPrompt(sanitizedTranscript, goals, context);

  const remote = await runModel<{
    title?: string;
    executiveSummary?: string[];
    crmFields?: Partial<CrmFields>;
    followUpEmailDraft?: string;
  }>('FORCE_CLOUD', 'AVAILABLE', prompt, (raw) => {
    const parsed = safeParseModelJson<{
      title?: string;
      executiveSummary?: string[];
      crmFields?: Partial<CrmFields>;
      followUpEmailDraft?: string;
    }>(raw, {});
    if (!parsed || !Array.isArray(parsed.executiveSummary) || parsed.executiveSummary.length < 3) return null;
    return parsed;
  }, 'brief');

  if (remote) {
    const fallback = buildLocalBrief(sanitizedTranscript, goals, telemetry, context, remote.latencyMs);
    const crmFields: CrmFields = {
      painPoint: remote.data.crmFields?.painPoint || fallback.crmFields.painPoint,
      currentStack: remote.data.crmFields?.currentStack || fallback.crmFields.currentStack,
      budgetAuthority: remote.data.crmFields?.budgetAuthority || fallback.crmFields.budgetAuthority,
      timeline: remote.data.crmFields?.timeline || fallback.crmFields.timeline,
      nextStep: remote.data.crmFields?.nextStep || fallback.crmFields.nextStep,
    };

    return {
      data: {
        ...fallback,
        title: remote.data.title || fallback.title,
        executiveSummary: (remote.data.executiveSummary ?? fallback.executiveSummary)
          .slice(0, 5)
          .map((line) => clip(line, 240)),
        crmFields,
        followUpEmailDraft: remote.data.followUpEmailDraft || fallback.followUpEmailDraft,
        engine: 'CLOUD_GEMINI',
        cloudLatencyMs: remote.latencyMs,
      },
      meta: { source: 'CLOUD_GEMINI', latencyMs: remote.latencyMs, tokens: remote.promptTokens },
    };
  }

  // Cloud unreachable (or demo mode): a cloud-shaped synthesis runs against the
  // sanitized text locally so the workflow still completes end-to-end.
  const simulatedLatency = CAPTURE_MODE ? 200 : jitter(900, 1400);
  await sleep(simulatedLatency);
  const brief = buildLocalBrief(sanitizedTranscript, goals, telemetry, context, simulatedLatency);

  return {
    data: { ...brief, engine: isDemoEngine ? 'DEMO_ENGINE' : 'CLOUD_FALLBACK' },
    meta: {
      source: isDemoEngine ? 'DEMO_ENGINE' : 'CLOUD_FALLBACK',
      latencyMs: simulatedLatency,
      tokens: estimateTokens(sanitizedTranscript),
      fallbackReason: isDemoEngine
        ? 'No Firebase project configured — local synthesis engine'
        : 'Cloud Gemini unavailable — local synthesis engine',
    },
  };
}


export function nudgeFromDraft(
  draft: NudgeDraft,
  meta: InferenceResult<NudgeDraft>['meta'],
): CoPilotNudge | null {
  if (!draft.shouldNudge || !draft.suggestedQuestion) return null;
  return {
    id: `nudge_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    triggerType: draft.triggerType ?? 'FOLLOW_UP_OPPORTUNITY',
    detectedContext: draft.detectedContext ?? '',
    suggestedQuestion: draft.suggestedQuestion,
    source: meta.source,
    latencyMs: meta.latencyMs,
  };
}
