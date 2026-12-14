export {
  engineDetail,
  engineLabel,
  getModelInitError,
  isCloudReady,
  isDemoEngine,
  LOCAL_NANO_SLOW_THRESHOLD_MS,
  MODEL_CLOUD,
  MODEL_EDGE,
} from './ai/config';
export {
  checkOnDeviceNanoStatus,
  isLocalNanoDegraded,
  nanoBadgeText,
  resetAdaptiveLatencyState,
  resetAdaptiveRouter,
  resolveRoute,
  subscribeLocalNanoDegraded,
  markLocalNanoSlow,
} from './ai/capabilityRouter';
export type { NanoStatus, RouteDecision } from './ai/capabilityRouter';
export {
  averageLocalLatency,
  buildRoutingAuditEntry,
  createEmptyTelemetry,
  estimateTokens,
  measureInference,
  mergeTelemetry,
  sourceLabel,
  sourceTone,
} from './ai/telemetry';
export {
  applyDeterministicRedaction,
  maskModelFoundItems,
  maskRecentTurns,
  redactPiiLocally,
} from './ai/piiRedactor';
export type { RedactionOutcome, FoundItem } from './ai/types';
export {
  evaluateLiveGoals,
  generateLiveFollowUpNudge,
  nudgeFromDraft,
  synthesizePostCallBrief,
} from './ai/operations';
export { createLocalPostCallBrief } from './ai/backupEngine';
export type { GoalUpdatePayload, BriefContext, NudgeDraft, CallOutcome, CallTier } from './ai/types';
export { safeParseModelJson } from './ai/jsonParser';
