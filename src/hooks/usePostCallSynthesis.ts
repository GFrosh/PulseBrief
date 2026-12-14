import { useCallback, useRef, useState, type MutableRefObject } from 'react';
import type {
  InferenceTelemetry,
  NanoAvailability,
  PostCallBrief,
  RoutingMode,
  Scenario,
  SessionGoal,
  SyncStatus,
  TranscriptSegment,
} from '../types/session';
import {
  applyDeterministicRedaction,
  createLocalPostCallBrief,
  createEmptyTelemetry,
  mergeTelemetry,
  redactPiiLocally,
  synthesizePostCallBrief,
} from '../services/hybridAI';
import { listSessions, saveSession, saveSessionLocally } from '../services/sessionStore';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));

interface UsePostCallSynthesisOptions {
  goalsRef: MutableRefObject<SessionGoal[]>;
  segmentsRef: MutableRefObject<TranscriptSegment[]>;
  routingRef: MutableRefObject<RoutingMode>;
  nanoRef: MutableRefObject<NanoAvailability>;
  telemetryRef: MutableRefObject<InferenceTelemetry>;
  analysisBusyRef: MutableRefObject<boolean>;
  analysisPendingRef: MutableRefObject<boolean>;
  stopAll: () => void;
  applyTelemetry: (updater: (previous: InferenceTelemetry) => InferenceTelemetry) => void;
  pushActivity: (source: PostCallBrief['engine'], operation: string, detail: string, latencyMs: number) => void;
  recordCall: (source: PostCallBrief['engine'], latencyMs: number, inputText: string) => void;
  authUid: string;
  scenarioId: string;
  scenario: Scenario;
  setSavedCount: (count: number) => void;
  setError: (message: string | null) => void;
  resetWorkspaceState: () => void;
}

export function usePostCallSynthesis({
  goalsRef,
  segmentsRef,
  routingRef,
  nanoRef,
  telemetryRef,
  analysisBusyRef,
  analysisPendingRef,
  stopAll,
  applyTelemetry,
  pushActivity,
  recordCall,
  authUid,
  scenarioId,
  scenario,
  setSavedCount,
  setError,
  resetWorkspaceState,
}: UsePostCallSynthesisOptions) {
  const [modalOpen, setModalOpen] = useState(false);
  const [phase, setPhase] = useState<'ready' | 'redacting' | 'review' | 'cloud' | 'saving'>('ready');
  const [brief, setBrief] = useState<PostCallBrief | null>(null);
  const [redactionCount, setRedactionCount] = useState(0);
  const [reviewTranscript, setReviewTranscript] = useState('');
  const [rawTranscript, setRawTranscript] = useState('');
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('SAVING');
  const [sessionCompleted, setSessionCompleted] = useState(false);
  const synthBusyRef = useRef(false);

  const createReviewContext = useCallback((transcript: string, count: number) => ({
    company: scenarioId === 'OPEN_FREEFORM' ? 'Open Call' : scenario.company,
    contact: scenarioId === 'OPEN_FREEFORM' ? 'Guest' : scenario.contact,
    role: scenarioId === 'OPEN_FREEFORM' ? 'Freeform conversation' : scenario.role,
    rawTranscript: transcript,
    redactionCount: count,
  }), [scenario, scenarioId]);

  const handleEndCall = useCallback(async () => {
    if (synthBusyRef.current) return;
    if (segmentsRef.current.length === 0) {
      setError('Nothing to synthesize yet — start the mic or run the simulated call first.');
      return;
    }

    synthBusyRef.current = true;
    stopAll();
    if (analysisBusyRef.current) {
      analysisPendingRef.current = true;
      while (analysisBusyRef.current) await sleep(20);
    }
    setModalOpen(true);
    setPhase('redacting');
    setSessionCompleted(false);
    setBrief(null);
    setRedactionCount(0);
    setSyncStatus('SAVING');
    setError(null);

    try {
      const fullTranscript = segmentsRef.current
        .map((segment) => `${segment.speaker}: ${segment.text}`)
        .join('\n');
      const redaction = await redactPiiLocally(fullTranscript, routingRef.current, nanoRef.current);
      const redactionLocal = redaction.meta.source !== 'CLOUD_GEMINI' && redaction.meta.source !== 'CLOUD_FALLBACK';
      applyTelemetry((previous) => {
        const merged = mergeTelemetry(
          previous,
          { data: null, meta: redaction.meta },
          redactionLocal ? 'local' : 'cloud',
          fullTranscript,
        );
        return {
          ...merged,
          piiEntitiesRedactedLocally: previous.piiEntitiesRedactedLocally + redaction.data.redactionCount,
        };
      });
      setRedactionCount(redaction.data.redactionCount);
      setRawTranscript(fullTranscript);
      setReviewTranscript(redaction.data.sanitizedTranscript);
      pushActivity(
        redaction.meta.source,
        'PII_GATE',
        `PII masked · ${redaction.data.redactionCount} entities`,
        redaction.meta.latencyMs,
      );
      if (new URLSearchParams(window.location.search).get('capture') !== '1') await sleep(650);
      setPhase('review');
      pushActivity(
        redaction.meta.source,
        'PRIVACY_REVIEW',
        'On-device redaction complete · waiting for transcript approval',
        redaction.meta.latencyMs,
      );
    } catch (redactionError) {
      console.error('[PulseBrief] Post-call pipeline failed', redactionError);
      setError('The local privacy gate failed. Check the console, then try again.');
      setModalOpen(false);
      setPhase('ready');
    } finally {
      synthBusyRef.current = false;
    }
  }, [
    analysisBusyRef,
    analysisPendingRef,
    applyTelemetry,
    nanoRef,
    pushActivity,
    routingRef,
    segmentsRef,
    setError,
    stopAll,
  ]);
  const endCallRef = useRef(handleEndCall);
  endCallRef.current = handleEndCall;

  const handleApproveAndSynthesize = useCallback(async () => {
    if (synthBusyRef.current || phase !== 'review') return;
    synthBusyRef.current = true;
    setError(null);
    const safetyPass = applyDeterministicRedaction(reviewTranscript);
    const approvedTranscript = safetyPass.sanitizedTranscript;
    const finalRedactionCount = redactionCount + safetyPass.redactionCount;
    setReviewTranscript(approvedTranscript);
    setRedactionCount(finalRedactionCount);
    setPhase('cloud');
    try {
      if (safetyPass.redactionCount > 0) {
        applyTelemetry((previous) => ({
          ...previous,
          piiEntitiesRedactedLocally: previous.piiEntitiesRedactedLocally + safetyPass.redactionCount,
        }));
      }
      const synthesis = await synthesizePostCallBrief(
        approvedTranscript,
        goalsRef.current,
        telemetryRef.current,
        createReviewContext(rawTranscript, finalRedactionCount),
      );
      recordCall(synthesis.meta.source, synthesis.meta.latencyMs, approvedTranscript);
      pushActivity(
        synthesis.meta.source,
        'SYNTHESIS',
        `Brief synthesized · ${Math.round(approvedTranscript.length / 4)} tokens in`,
        synthesis.meta.latencyMs,
      );
      const draft: PostCallBrief = {
        ...synthesis.data,
        sanitizedTranscript: approvedTranscript,
        rawTranscript,
        redactionCount: finalRedactionCount,
        telemetry: telemetryRef.current,
        syncStatus: 'SAVING',
      };
      setBrief(draft);
      const persisted = await saveSession(draft, authUid);
      setSyncStatus(persisted);
      setBrief((previous) => previous ? { ...previous, syncStatus: persisted } : previous);
      setSavedCount((await listSessions(authUid)).length);
      setPhase('ready');
      setSessionCompleted(true);
    } catch (synthesisError) {
      console.error('[PulseBrief] Cloud synthesis failed', synthesisError);
      setError('Cloud synthesis failed. Your sanitized transcript is still available to review and retry.');
      setPhase('review');
    } finally {
      synthBusyRef.current = false;
    }
  }, [
    applyTelemetry,
    authUid,
    createReviewContext,
    goalsRef,
    phase,
    pushActivity,
    rawTranscript,
    recordCall,
    redactionCount,
    reviewTranscript,
    setError,
    setSavedCount,
    telemetryRef,
  ]);

  const handleSkipCloud = useCallback(async () => {
    if (synthBusyRef.current || phase !== 'review') return;
    synthBusyRef.current = true;
    setError(null);
    const safetyPass = applyDeterministicRedaction(reviewTranscript);
    const approvedTranscript = safetyPass.sanitizedTranscript;
    const finalRedactionCount = redactionCount + safetyPass.redactionCount;
    setReviewTranscript(approvedTranscript);
    setRedactionCount(finalRedactionCount);
    setPhase('saving');
    try {
      if (safetyPass.redactionCount > 0) {
        applyTelemetry((previous) => ({
          ...previous,
          piiEntitiesRedactedLocally: previous.piiEntitiesRedactedLocally + safetyPass.redactionCount,
        }));
      }
      const draft = createLocalPostCallBrief(
        approvedTranscript,
        goalsRef.current,
        telemetryRef.current,
        createReviewContext(rawTranscript, finalRedactionCount),
      );
      const persisted = saveSessionLocally(draft, authUid);
      setBrief({ ...draft, syncStatus: persisted });
      setSyncStatus(persisted);
      setSavedCount((await listSessions(authUid)).length);
      setPhase('ready');
      setSessionCompleted(true);
      pushActivity('DEMO_ENGINE', 'LOCAL_SAVE', 'Sanitized transcript and goal outcomes saved locally · no cloud AI call', 0);
    } catch (saveError) {
      console.error('[PulseBrief] Local-only save failed', saveError);
      setError('Local save failed. Your sanitized transcript is still available to review and retry.');
      setPhase('review');
    } finally {
      synthBusyRef.current = false;
    }
  }, [
    applyTelemetry,
    authUid,
    createReviewContext,
    goalsRef,
    phase,
    pushActivity,
    rawTranscript,
    redactionCount,
    reviewTranscript,
    setError,
    setSavedCount,
    telemetryRef,
  ]);

  const resetPostCall = useCallback(() => {
    setBrief(null);
    setReviewTranscript('');
    setRawTranscript('');
    setModalOpen(false);
    setRedactionCount(0);
    setSyncStatus('SAVING');
    setPhase('ready');
    setSessionCompleted(false);
  }, []);

  const resetSessionState = useCallback(() => {
    resetWorkspaceState();
    resetPostCall();
  }, [resetPostCall, resetWorkspaceState]);

  const handleClose = useCallback(() => {
    if (phase === 'cloud' || phase === 'saving') return;
    if (sessionCompleted) {
      resetSessionState();
      return;
    }
    setModalOpen(false);
  }, [phase, resetSessionState, sessionCompleted]);

  const openSavedBrief = useCallback((selectedBrief: PostCallBrief) => {
    setBrief(selectedBrief);
    setRedactionCount(selectedBrief.redactionCount);
    setSyncStatus(selectedBrief.syncStatus);
    setPhase('ready');
    setSessionCompleted(false);
    setModalOpen(true);
  }, []);

  return {
    modalOpen,
    setModalOpen,
    phase,
    brief,
    setBrief,
    redactionCount,
    setRedactionCount,
    reviewTranscript,
    setReviewTranscript,
    rawTranscript,
    syncStatus,
    setSyncStatus,
    endCallRef,
    handleEndCall,
    handleApproveAndSynthesize,
    handleSkipCloud,
    resetPostCall,
    resetSessionState,
    handleClose,
    sessionCompleted,
    openSavedBrief,
  };
}
