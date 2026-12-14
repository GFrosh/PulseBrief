import { afterEach, describe, expect, it, vi } from 'vitest';
import { saveSessionLocally } from './sessionStore';
import type { PostCallBrief } from '../types/session';

describe('saveSessionLocally', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('persists the sanitized brief without its raw transcript', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    vi.stubGlobal('localStorage', storage);

    const brief: PostCallBrief = {
      title: 'Call summary',
      createdAt: new Date(0).toISOString(),
      sanitizedTranscript: 'Guest: Email [REDACTED_EMAIL]',
      rawTranscript: 'Guest: private@example.com',
      redactionCount: 1,
      executiveSummary: ['Discussed the project'],
      goalOutcomes: [],
      crmFields: {
        painPoint: '',
        currentStack: '',
        budgetAuthority: '',
        timeline: '',
        nextStep: '',
      },
      followUpEmailDraft: '',
      telemetry: {
        localNanoCalls: 0,
        cloudGeminiCalls: 0,
        piiEntitiesRedactedLocally: 1,
        localLatenciesMs: [],
        cloudLatencyMs: null,
        estimatedTokensSavedLocally: 0,
        localNanoDegraded: false,
      },
      syncStatus: 'SAVING',
      engine: 'DEMO_ENGINE',
      cloudLatencyMs: 0,
    };

    expect(saveSessionLocally(brief, 'guest')).toBe('LOCAL_ONLY');
    const persisted = values.get('pulsebrief.sessions.v1');
    expect(persisted).toBeDefined();
    if (!persisted) throw new Error('Expected the local session to be persisted.');
    expect(persisted).not.toContain('private@example.com');
    expect(JSON.parse(persisted)[0].brief).toMatchObject({
      sanitizedTranscript: 'Guest: Email [REDACTED_EMAIL]',
      rawTranscript: '',
    });
  });
});
