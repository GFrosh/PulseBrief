import type {
  InferenceResult,
  InferenceSource,
  NanoAvailability,
  PostCallBrief,
  SessionGoal,
} from '../../types/session';

export type CallTier = 'live' | 'gate' | 'brief';

export interface CallOutcome<T> {
  data: T;
  source: InferenceSource;
  latencyMs: number;
  promptTokens: number;
  routingReason?: string;
}

export interface BriefContext {
  company?: string;
  contact?: string;
  role?: string;
  rawTranscript?: string;
  redactionCount?: number;
}

export interface NudgeDraft {
  shouldNudge: boolean;
  triggerType?: 'VAGUE_ANSWER' | 'UNANSWERED_QUESTION' | 'FOLLOW_UP_OPPORTUNITY';
  detectedContext?: string;
  suggestedQuestion?: string;
}

export interface FoundItem {
  text: string;
  type: string;
}

export interface RedactionOutcome {
  sanitizedTranscript: string;
  redactionCount: number;
  entities: string[];
}

export interface GoalUpdatePayload {
  updates: Array<Pick<SessionGoal, 'id' | 'status' | 'evidenceSnippet'>>;
}

export type ModelCall = (
  mode: 'AUTO_HYBRID' | 'FORCE_LOCAL' | 'FORCE_CLOUD',
  nanoStatus: NanoAvailability,
  prompt: string,
  parse: (raw: string) => unknown | null,
  tier?: CallTier,
) => Promise<CallOutcome<unknown> | null>;

export type BriefResult = InferenceResult<PostCallBrief>;
