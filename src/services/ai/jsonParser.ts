import type { FoundItem, GoalUpdatePayload, NudgeDraft } from './types';
import type { SessionGoal } from '../../types/session';

/** Parse complete, fenced, adjacent-object, or partially truncated model JSON. */
export function safeParseModelJson<T>(rawText: string, fallback: T): T {
  const cleaned = rawText.replace(/```\s*(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const candidate = cleaned.slice(start, end + 1).replace(/"\s*}\s*\{"/g, '", "');
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && fallback && typeof fallback === 'object') {
        return { ...(fallback as object), ...(parsed as object) } as T;
      }
      return parsed as T;
    } catch { /* Recover useful fields from a truncated response below. */ }
  }
  const recovered: Record<string, unknown> = {};
  const pairPattern = /["']?([\w]+)["']?\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|true|false|null|-?\d+(?:\.\d+)?|\[[^\]]*\])/gs;
  for (const match of cleaned.matchAll(pairPattern)) {
    try {
      recovered[match[1]] = match[2].startsWith("'") ? match[2].slice(1, -1) : JSON.parse(match[2]);
    } catch { /* Ignore a truncated individual value. */ }
  }
  if (Object.keys(recovered).length && fallback && typeof fallback === 'object') {
    return { ...(fallback as object), ...recovered } as T;
  }
  return Object.keys(recovered).length ? recovered as T : fallback;
}

export function parseGoalUpdates(raw: string): GoalUpdatePayload | null {
  const parsed = safeParseModelJson<GoalUpdatePayload>(raw, { updates: [] });
  if (!parsed || !Array.isArray(parsed.updates)) return null;
  return {
    updates: parsed.updates
      .filter((update) => typeof update?.id === 'string')
      .map((update) => ({
        id: update.id,
        status: (['pending', 'partial', 'covered'] as const).includes(update.status) ? update.status : 'partial',
        evidenceSnippet: typeof update.evidenceSnippet === 'string' ? update.evidenceSnippet : undefined,
      })),
  };
}

export function parseNudge(raw: string): NudgeDraft | null {
  const parsed = safeParseModelJson<NudgeDraft>(raw, { shouldNudge: false });
  if (!parsed || typeof parsed.shouldNudge !== 'boolean') return null;
  const allowed = ['VAGUE_ANSWER', 'UNANSWERED_QUESTION', 'FOLLOW_UP_OPPORTUNITY'] as const;
  return {
    shouldNudge: parsed.shouldNudge,
    triggerType: allowed.includes(parsed.triggerType as (typeof allowed)[number])
      ? parsed.triggerType
      : 'FOLLOW_UP_OPPORTUNITY',
    detectedContext: typeof parsed.detectedContext === 'string' ? parsed.detectedContext : '',
    suggestedQuestion: typeof parsed.suggestedQuestion === 'string' ? parsed.suggestedQuestion : '',
  };
}

export function parseFoundItems(raw: string): FoundItem[] | null {
  const parsed = safeParseModelJson<{ items?: unknown }>(raw, {});
  if (!parsed || !Array.isArray(parsed.items)) return null;
  return parsed.items
    .filter((item): item is { text: string; type?: string } => !!item && typeof (item as FoundItem).text === 'string')
    .map((item) => ({ text: item.text, type: item.type ?? 'ID' }));
}

export function isBriefResponse(value: unknown): value is {
  title?: string;
  executiveSummary: string[];
  crmFields?: Partial<import('../../types/session').CrmFields>;
  followUpEmailDraft?: string;
} {
  const parsed = value as { executiveSummary?: unknown } | null;
  return Boolean(parsed && Array.isArray(parsed.executiveSummary) && parsed.executiveSummary.length >= 3);
}

export type GoalUpdate = Pick<SessionGoal, 'id' | 'status' | 'evidenceSnippet'>;
