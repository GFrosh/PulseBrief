import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { NanoAvailability, RoutingMode, Scenario, SessionGoal, Speaker, TranscriptSegment } from '../types/session';
import {
  LiveMicRecorder,
  SimulatedCallStreamer,
  isLiveMicSupported,
  scenarioDurationSeconds,
  TabAudioCapture,
} from '../services/speechService';
import { getScenario, INITIAL_SCENARIO_ID } from '../data/demoScenario';
import { isExtensionOrigin } from '../config/firebase';
import { applyDeterministicRedaction, generateLiveFollowUpNudge, nudgeFromDraft } from '../services/hybridAI';
import type { InferenceSource } from '../types/session';

const OPEN_CALL_ID = 'OPEN_FREEFORM';
const makeId = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
const CAPTURE_MODE =
  typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('capture') === '1';

const seedGoals = (scenario: Scenario): SessionGoal[] =>
  scenario.goals.map((goal) => ({
    id: goal.id,
    text: goal.text,
    status: 'pending',
    keywords: [...goal.keywords],
  }));
interface UseAudioCaptureOptions {
  scenarioId: string;
  onScenarioIdChange: (id: string) => void;
  setGoals: Dispatch<SetStateAction<SessionGoal[]>>;
  goalsRef: MutableRefObject<SessionGoal[]>;
  segmentsRef: MutableRefObject<TranscriptSegment[]>;
  turnCountRef: MutableRefObject<number>;
  routingRef: MutableRefObject<RoutingMode>;
  nanoRef: MutableRefObject<NanoAvailability>;
  setSegments: Dispatch<SetStateAction<TranscriptSegment[]>>;
  resetSession: () => void;
  onFinalSegment: (speaker: Speaker, text: string) => void;
  analyzeTranscript: () => Promise<void>;
  pushActivity: (source: InferenceSource, operation: string, detail: string, latencyMs: number) => void;
  recordCall: (source: InferenceSource, latencyMs: number, inputText: string) => void;
  seedEndCallRef: MutableRefObject<() => void>;
  setError: (message: string | null) => void;
  setEnableMicPrompt: (enabled: boolean) => void;
}

export function useAudioCapture({
  scenarioId,
  onScenarioIdChange,
  setGoals,
  goalsRef,
  segmentsRef,
  turnCountRef,
  routingRef,
  nanoRef,
  setSegments,
  resetSession,
  onFinalSegment,
  analyzeTranscript,
  pushActivity,
  recordCall,
  seedEndCallRef,
  setError,
  setEnableMicPrompt,
}: UseAudioCaptureOptions) {
  const [interim, setInterim] = useState<{ speaker: Speaker; text: string } | null>(null);
  const [listening, setListening] = useState(false);
  const [tabMode, setTabMode] = useState(false);
  const [audioLevels, setAudioLevels] = useState({ mic: 0, tab: 0 });
  const [manualSpeaker, setManualSpeaker] = useState<Speaker | null>(null);
  const [simulating, setSimulating] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [elapsed, setElapsed] = useState(0);
  const speedRef = useRef(1);
  const manualSpeakerRef = useRef<Speaker | null>(null);
  const interimBySpeakerRef = useRef<Partial<Record<Speaker, string>>>({});
  const displayedInterimSpeakerRef = useRef<Speaker | null>(null);
  const audioMeterFrameRef = useRef<number | null>(null);
  const recorderRef = useRef<LiveMicRecorder | null>(null);
  const micRecorderRef = useRef<LiveMicRecorder | null>(null);
  const tabRecognitionActiveRef = useRef(false);
  const micRecognitionActiveRef = useRef(false);
  const tabCaptureRef = useRef<TabAudioCapture | null>(null);
  const streamerRef = useRef<SimulatedCallStreamer | null>(null);
  const seededRef = useRef(false);

  useEffect(() => {
    if (!listening && !simulating) return;
    const timer = window.setInterval(() => setElapsed((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [listening, simulating]);

  const handleInterim = useCallback((speaker: Speaker, text: string) => {
    const trimmed = text.trim();
    if (trimmed) interimBySpeakerRef.current[speaker] = trimmed;
    else delete interimBySpeakerRef.current[speaker];
    if (trimmed) {
      displayedInterimSpeakerRef.current = speaker;
      setInterim({ speaker: manualSpeakerRef.current ?? speaker, text: trimmed });
    } else {
      setInterim((current) => {
        if (displayedInterimSpeakerRef.current !== speaker) return current;
        const remaining = Object.entries(interimBySpeakerRef.current).find(([, value]) => value);
        displayedInterimSpeakerRef.current = remaining ? remaining[0] as Speaker : null;
        return remaining
          ? { speaker: manualSpeakerRef.current ?? remaining[0] as Speaker, text: remaining[1] as string }
          : null;
      });
    }
  }, []);

  const handleFinal = useCallback((speaker: Speaker, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    delete interimBySpeakerRef.current[speaker];
    setInterim((current) => {
      if (displayedInterimSpeakerRef.current !== speaker) return current;
      const remaining = Object.entries(interimBySpeakerRef.current).find(([, value]) => value);
      displayedInterimSpeakerRef.current = remaining ? remaining[0] as Speaker : null;
      return remaining
        ? { speaker: manualSpeakerRef.current ?? remaining[0] as Speaker, text: remaining[1] as string }
        : null;
    });
    onFinalSegment(manualSpeakerRef.current ?? speaker, trimmed);
  }, [onFinalSegment]);

  const stopAll = useCallback(() => {
    if (audioMeterFrameRef.current !== null) cancelAnimationFrame(audioMeterFrameRef.current);
    audioMeterFrameRef.current = null;
    recorderRef.current?.stop();
    recorderRef.current = null;
    micRecorderRef.current?.stop();
    micRecorderRef.current = null;
    tabRecognitionActiveRef.current = false;
    micRecognitionActiveRef.current = false;
    tabCaptureRef.current?.stop();
    tabCaptureRef.current = null;
    setTabMode(false);
    setAudioLevels({ mic: 0, tab: 0 });
    streamerRef.current?.stop();
    streamerRef.current = null;
    setListening(false);
    setSimulating(false);
    setInterim(null);
    interimBySpeakerRef.current = {};
    displayedInterimSpeakerRef.current = null;
  }, []);

  const resetCapture = useCallback(() => {
    stopAll();
    manualSpeakerRef.current = null;
    setManualSpeaker(null);
    setElapsed(0);
  }, [stopAll]);

  const startMic = useCallback(() => {
    resetSession();
    if (!isLiveMicSupported()) {
      setError('This browser has no Web Speech API. Use Chrome or Edge, or run the simulated call.');
      return;
    }
    const recorder = new LiveMicRecorder({
      onInterim: handleInterim,
      onFinal: handleFinal,
      onError: (message) => {
        setError(message);
        if (/microphone|mic|not allowed/i.test(message)) setEnableMicPrompt(true);
      },
      onListeningChange: (value) => {
        micRecognitionActiveRef.current = value;
        setListening(value || tabRecognitionActiveRef.current);
      },
    });
    recorderRef.current = recorder;
    recorder.start();
  }, [handleFinal, handleInterim, resetSession, setEnableMicPrompt, setError]);

  const stopMic = useCallback(() => {
    recorderRef.current?.stop();
    recorderRef.current = null;
    micRecorderRef.current?.stop();
    micRecorderRef.current = null;
    tabCaptureRef.current?.stop();
    tabCaptureRef.current = null;
    tabRecognitionActiveRef.current = false;
    micRecognitionActiveRef.current = false;
    setTabMode(false);
    setListening(false);
    setAudioLevels({ mic: 0, tab: 0 });
  }, []);

  const startTabAudio = useCallback(async () => {
    resetSession();
    if (!isLiveMicSupported()) { setError('Speech recognition is unavailable. Use Chrome or Edge.'); return; }
    const capture = new TabAudioCapture();
    tabCaptureRef.current = capture;
    capture.onLevels = (mic, tab) => {
      if (audioMeterFrameRef.current !== null) cancelAnimationFrame(audioMeterFrameRef.current);
      audioMeterFrameRef.current = requestAnimationFrame(() => {
        audioMeterFrameRef.current = null;
        setAudioLevels({ mic, tab });
      });
    };
    capture.onEnded = () => {
      recorderRef.current?.stop(); recorderRef.current = null;
      micRecorderRef.current?.stop(); micRecorderRef.current = null;
      tabRecognitionActiveRef.current = false;
      micRecognitionActiveRef.current = false;
      capture.stop(); tabCaptureRef.current = null; setTabMode(false); setListening(false);
      setError('Meeting tab sharing ended. You can start a new capture at any time.');
    };
    try {
      await capture.start();
      if (capture.micDenied) {
        if (isExtensionOrigin) setEnableMicPrompt(true);
        setError('Microphone access is unavailable; the shared tab will transcribe, but your speech will not.');
      }
      setTabMode(true);
      const tabTrack = capture.tabSpeechTrack;
      if (!tabTrack) throw new Error('No live tab audio track was available for speech recognition.');
      const makeCallbacks = (speaker: Speaker, source: 'tab' | 'mic') => ({
        onInterim: (_recognizedSpeaker: Speaker, text: string) => handleInterim(speaker, text),
        onFinal: (_recognizedSpeaker: Speaker, text: string) => handleFinal(speaker, text),
        onError: (message: string) => {
          setError(message);
          if (/microphone|mic|not allowed/i.test(message)) setEnableMicPrompt(true);
        },
        onListeningChange: (value: boolean) => {
          if (source === 'tab') tabRecognitionActiveRef.current = value;
          else micRecognitionActiveRef.current = value;
          setListening(tabRecognitionActiveRef.current || micRecognitionActiveRef.current);
        },
      });
      const tabRecorder = new LiveMicRecorder(makeCallbacks('Guest (Prospect)', 'tab'), tabTrack);
      recorderRef.current = tabRecorder;
      const tabStarted = tabRecorder.start();
      const micTrack = capture.microphoneSpeechTrack;
      const micRecorder = micTrack
        ? new LiveMicRecorder(makeCallbacks('You (Interviewer)', 'mic'), micTrack)
        : null;
      micRecorderRef.current = micRecorder;
      const micStarted = micRecorder?.start() ?? false;
      if (!tabStarted && !micStarted) {
        recorderRef.current = null;
        micRecorderRef.current = null;
        capture.stop(); tabCaptureRef.current = null; setTabMode(false);
        setError('Could not start speech recognition from the shared audio. Update Chrome or Edge and try again.');
      }
    } catch (cause) {
      capture.stop(); tabCaptureRef.current = null; setTabMode(false);
      const cancelled = cause instanceof DOMException && cause.name === 'NotAllowedError';
      setError(cancelled ? 'Tab audio selection was cancelled.' : cause instanceof Error ? cause.message : 'Could not capture tab audio. Check Chrome tab audio sharing permissions.');
    }
  }, [handleFinal, handleInterim, resetSession, setEnableMicPrompt, setError]);

  const stopTabAudio = useCallback(() => {
    recorderRef.current?.stop(); recorderRef.current = null;
    micRecorderRef.current?.stop(); micRecorderRef.current = null;
    tabCaptureRef.current?.stop(); tabCaptureRef.current = null;
    tabRecognitionActiveRef.current = false;
    micRecognitionActiveRef.current = false;
    setTabMode(false); setListening(false); setAudioLevels({ mic: 0, tab: 0 });
  }, []);

  const startSimulation = useCallback(() => {
    resetSession();
    const selectedId = scenarioId === OPEN_CALL_ID ? INITIAL_SCENARIO_ID : scenarioId;
    const selected = getScenario(selectedId);
    if (selectedId !== scenarioId) {
      onScenarioIdChange(selectedId);
      const nextGoals = seedGoals(selected);
      goalsRef.current = nextGoals;
      setGoals(nextGoals);
    }
    const streamer = new SimulatedCallStreamer({
      scenario: selected,
      speed: speedRef.current,
      onInterim: handleInterim,
      onFinal: handleFinal,
      onError: setError,
      onListeningChange: setSimulating,
      onComplete: () => { setSimulating(false); setInterim(null); },
    });
    streamerRef.current = streamer;
    streamer.start();
    setSimulating(true);
  }, [goalsRef, handleFinal, handleInterim, onScenarioIdChange, resetSession, scenarioId, setError, setGoals]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const wantsSeed = params.get('seed') === '1' || params.get('demo') === '1';
    if (!wantsSeed || seededRef.current) return;
    seededRef.current = true;

    const demoScenario = getScenario(INITIAL_SCENARIO_ID);
    const demoGoals = seedGoals(demoScenario);
    goalsRef.current = demoGoals;
    setGoals(demoGoals);
    const now = Date.now();
    const seededSegments: TranscriptSegment[] = demoScenario.lines.map((line, index) => ({
      id: `seed_${index}`,
      speaker: line.speaker,
      text: line.text,
      timestamp: new Date(now - (demoScenario.lines.length - index) * 11000).toISOString(),
      isFinal: true,
      containsPii: applyDeterministicRedaction(line.text).redactionCount > 0,
    }));
    segmentsRef.current = seededSegments;
    setSegments(seededSegments);
    turnCountRef.current = Math.max(1, seededSegments.length - 1);
    setElapsed(seededSegments.length * 11);

    if (CAPTURE_MODE && params.get('brief') === '1') {
      window.setTimeout(() => seedEndCallRef.current(), 1400);
    }

    void (async () => {
      await analyzeTranscript();
      const hedgeWindow = demoScenario.lines
        .slice(0, 10)
        .map((line) => `${line.speaker}: ${line.text}`)
        .join('\n');
      const nudgeResult = await generateLiveFollowUpNudge(
        hedgeWindow,
        goalsRef.current,
        routingRef.current,
        nanoRef.current,
        9,
      );
      const nudge = nudgeFromDraft(nudgeResult.data, nudgeResult.meta);
      if (nudge) {
        pushActivity(
          nudgeResult.meta.source,
          'NUDGE',
          `Follow-up · ${nudge.triggerType.replace(/_/g, ' ').toLowerCase()}`,
          nudgeResult.meta.latencyMs,
        );
        recordCall(nudgeResult.meta.source, nudgeResult.meta.latencyMs, hedgeWindow);
      }
      if (!CAPTURE_MODE && params.get('brief') === '1') {
        window.setTimeout(() => seedEndCallRef.current(), 500);
      }
    })();
  }, [
    analyzeTranscript,
    goalsRef,
    pushActivity,
    recordCall,
    seedEndCallRef,
    segmentsRef,
    setGoals,
    setSegments,
    turnCountRef,
  ]);

  const stopSimulation = useCallback(() => {
    streamerRef.current?.stop();
    streamerRef.current = null;
    setSimulating(false);
    setInterim(null);
  }, []);

  const handleSpeedChange = useCallback((value: number) => {
    setSpeed(value);
    speedRef.current = value;
    streamerRef.current?.setSpeed(value);
  }, []);

  const cycleSpeakerMode = useCallback(() => {
    setManualSpeaker((current) => {
      const next = current === null ? 'You (Interviewer)' : current === 'You (Interviewer)' ? 'Guest (Prospect)' : null;
      manualSpeakerRef.current = next;
      return next;
    });
  }, []);

  useEffect(() => () => stopAll(), [stopAll]);

  return {
    interim,
    setInterim,
    listening,
    tabMode,
    audioLevels,
    manualSpeaker,
    simulating,
    speed,
    elapsed,
    setElapsed,
    stopAll,
    resetCapture,
    startMic,
    stopMic,
    startTabAudio,
    stopTabAudio,
    startSimulation,
    stopSimulation,
    handleSpeedChange,
    cycleSpeakerMode,
    micSupported: isLiveMicSupported(),
    scriptedSeconds: scenarioDurationSeconds(getScenario(scenarioId === OPEN_CALL_ID ? INITIAL_SCENARIO_ID : scenarioId), speed),
  };
}
