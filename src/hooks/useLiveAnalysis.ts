import { useCallback, useEffect, useRef } from 'react';
import type {
  ActivityEntry,
  CoPilotNudge,
  InferenceSource,
  InferenceTelemetry,
  NanoAvailability,
  RoutingMode,
  SessionGoal,
  Speaker,
  TranscriptSegment,
} from '../types/session';
import {
  applyDeterministicRedaction,
  createEmptyTelemetry,
  evaluateLiveGoals,
  generateLiveFollowUpNudge,
  mergeTelemetry,
  nudgeFromDraft,
} from '../services/hybridAI';
import { buildRoutingAuditEntry } from '../services/ai/telemetry';

const makeId = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

interface LiveAnalysisOptions {
  goals: SessionGoal[];
  segments: TranscriptSegment[];
  routingMode: RoutingMode;
  nanoStatus: NanoAvailability;
  telemetry: InferenceTelemetry;
  setGoals: React.Dispatch<React.SetStateAction<SessionGoal[]>>;
  setSegments: React.Dispatch<React.SetStateAction<TranscriptSegment[]>>;
  setNudges: React.Dispatch<React.SetStateAction<CoPilotNudge[]>>;
  setActivity: React.Dispatch<React.SetStateAction<ActivityEntry[]>>;
  setTelemetry: React.Dispatch<React.SetStateAction<InferenceTelemetry>>;
}

export function useLiveAnalysis({
  goals,
  segments,
  routingMode,
  nanoStatus,
  telemetry,
  setGoals,
  setSegments,
  setNudges,
  setActivity,
  setTelemetry,
}: LiveAnalysisOptions) {
  const goalsRef = useRef(goals);
  const segmentsRef = useRef(segments);
  const routingRef = useRef(routingMode);
  const nanoRef = useRef(nanoStatus);
  const telemetryRef = useRef(telemetry);
  const turnCountRef = useRef(0);
  const analysisBusyRef = useRef(false);
  const analysisPendingRef = useRef(false);
  const analysisGenerationRef = useRef(0);

  useEffect(() => { goalsRef.current = goals; }, [goals]);
  useEffect(() => { segmentsRef.current = segments; }, [segments]);
  useEffect(() => { routingRef.current = routingMode; }, [routingMode]);
  useEffect(() => { nanoRef.current = nanoStatus; }, [nanoStatus]);
  useEffect(() => { telemetryRef.current = telemetry; }, [telemetry]);

  const applyTelemetry = useCallback((updater: (previous: InferenceTelemetry) => InferenceTelemetry) => {
    telemetryRef.current = updater(telemetryRef.current);
    setTelemetry(telemetryRef.current);
  }, [setTelemetry]);

  const pushActivity = useCallback(
    (source: InferenceSource, operation: string, detail: string, latencyMs: number) => {
      const entry = buildRoutingAuditEntry(source, operation, detail, latencyMs);
      setActivity((previous) => [...previous.slice(-59), entry]);
    },
    [setActivity],
  );

  const recordCall = useCallback(
    (source: InferenceSource, latencyMs: number, inputText: string) => {
      if (latencyMs <= 0) return;
      const isCloud = source === 'CLOUD_GEMINI' || source === 'CLOUD_FALLBACK';
      applyTelemetry((previous) =>
        mergeTelemetry(previous, { data: null, meta: { source, latencyMs, tokens: 0 } }, isCloud ? 'cloud' : 'local', inputText),
      );
    },
    [applyTelemetry],
  );

  const analyzeTranscript = useCallback(async () => {
    if (analysisBusyRef.current) {
      analysisPendingRef.current = true;
      return;
    }
    analysisBusyRef.current = true;
    const generation = analysisGenerationRef.current;
    try {
      do {
        analysisPendingRef.current = false;
        const transcript = segmentsRef.current.map((segment) => `${segment.speaker}: ${segment.text}`).join('\n');
        if (!transcript.trim()) break;
        const safeTranscript = applyDeterministicRedaction(transcript).sanitizedTranscript;
        const [goalResult, nudgeResult] = await Promise.all([
          evaluateLiveGoals(safeTranscript.slice(-6000), goalsRef.current, routingRef.current, nanoRef.current),
          generateLiveFollowUpNudge(
            safeTranscript.slice(-2500),
            goalsRef.current,
            routingRef.current,
            nanoRef.current,
            turnCountRef.current,
          ),
        ]);
        if (generation !== analysisGenerationRef.current) break;

        recordCall(goalResult.meta.source, goalResult.meta.latencyMs, transcript);
        recordCall(nudgeResult.meta.source, nudgeResult.meta.latencyMs, transcript);

        if (goalResult.data.updates.length > 0) {
          setGoals((previous) => {
            const next = previous.map((goal) => {
              const update = goalResult.data.updates.find((entry) => entry.id === goal.id);
              const rank = { pending: 0, partial: 1, covered: 2 };
              if (!update || rank[update.status] <= rank[goal.status]) return goal;
              return {
                ...goal,
                status: update.status,
                evidenceSnippet: update.evidenceSnippet ?? goal.evidenceSnippet,
                updatedBy: goalResult.meta.source === 'CLOUD_GEMINI' || goalResult.meta.source === 'CLOUD_FALLBACK'
                  ? 'CLOUD_GEMINI' as const
                  : 'LOCAL_NANO' as const,
                latencyMs: goalResult.meta.latencyMs,
              };
            });
            goalsRef.current = next;
            return next;
          });
          const snippets = goalResult.data.updates
            .map((update) => update.evidenceSnippet ?? '')
            .filter((snippet) => snippet.length > 12);
          if (snippets.length > 0) {
            setSegments((previous) => {
              const next = previous.map((segment) => {
                const matches = snippets.some(
                  (snippet) => segment.text.includes(snippet.slice(0, 28)) || snippet.includes(segment.text.slice(0, 28)),
                );
                return matches
                  ? { ...segment, matchedGoalIds: Array.from(new Set([...(segment.matchedGoalIds ?? []), 'evidence'])) }
                  : segment;
              });
              segmentsRef.current = next;
              return next;
            });
          }
          goalResult.data.updates.forEach((update) => {
            const index = goalsRef.current.findIndex((goal) => goal.id === update.id);
            pushActivity(
              goalResult.meta.source,
              'GOAL_CHECK',
              `${goalResult.meta.routingReason ? `${goalResult.meta.routingReason} · ` : ''}Goal #${index + 1} ${update.status === 'covered' ? 'covered' : update.status}`,
              goalResult.meta.latencyMs,
            );
          });
        } else {
          pushActivity(
            goalResult.meta.source,
            'GOAL_CHECK',
            `${goalResult.meta.routingReason ? `${goalResult.meta.routingReason} · ` : ''}Goal sweep · no change`,
            goalResult.meta.latencyMs,
          );
        }

        const nudge = nudgeFromDraft(nudgeResult.data, nudgeResult.meta);
        if (nudge) {
          setNudges((previous) =>
            previous.some((entry) => entry.suggestedQuestion === nudge.suggestedQuestion)
              ? previous
              : [nudge, ...previous],
          );
        }
        pushActivity(
          nudgeResult.meta.source,
          'NUDGE',
          `${nudgeResult.meta.routingReason ? `${nudgeResult.meta.routingReason} · ` : ''}${nudge
            ? `Follow-up · ${nudge.triggerType.replace(/_/g, ' ').toLowerCase()}`
            : 'Nudge sweep · quiet'}`,
          nudgeResult.meta.latencyMs,
        );
      } while (analysisPendingRef.current);
    } catch (analysisError) {
      console.error('[PulseBrief] Analysis loop failed', analysisError);
    } finally {
      analysisBusyRef.current = false;
      if (analysisPendingRef.current) void analyzeTranscript();
    }
  }, [pushActivity, recordCall, setGoals, setNudges, setSegments]);

  const appendFinalSegment = useCallback((speaker: Speaker, text: string) => {
    const segment: TranscriptSegment = {
      id: makeId('seg'),
      speaker,
      text: text.trim(),
      timestamp: new Date().toISOString(),
      isFinal: true,
      containsPii: applyDeterministicRedaction(text).redactionCount > 0,
    };
    segmentsRef.current = [...segmentsRef.current, segment];
    setSegments(segmentsRef.current);
    turnCountRef.current += 1;
    void analyzeTranscript();
  }, [analyzeTranscript, setSegments]);

  const resetAnalysis = useCallback(() => {
    analysisGenerationRef.current += 1;
    analysisPendingRef.current = false;
    turnCountRef.current = 0;
    segmentsRef.current = [];
    setSegments([]);
    telemetryRef.current = createEmptyTelemetry();
    setTelemetry(telemetryRef.current);
  }, [setSegments, setTelemetry]);

  const flipSegmentSpeaker = useCallback((id: string) => {
    const next = segmentsRef.current.map((segment) => segment.id === id ? {
      ...segment,
      speaker: segment.speaker === 'You (Interviewer)' ? 'Guest (Prospect)' as const : 'You (Interviewer)' as const,
    } : segment);
    segmentsRef.current = next;
    setSegments(next);
  }, [setSegments]);

  return {
    goalsRef,
    segmentsRef,
    routingRef,
    nanoRef,
    telemetryRef,
    turnCountRef,
    analysisBusyRef,
    analysisPendingRef,
    analysisGenerationRef,
    analyzeTranscript,
    appendFinalSegment,
    applyTelemetry,
    pushActivity,
    recordCall,
    resetAnalysis,
    flipSegmentSpeaker,
  };
}
