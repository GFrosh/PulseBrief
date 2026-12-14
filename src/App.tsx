import { useCallback, useEffect, useRef, useState } from 'react';
import TopBar from './components/TopBar/TopBar';
import GoalSidebar from './components/GoalSidebar/GoalSidebar';
import LiveTranscript from './components/LiveTranscript/LiveTranscript';
import CoPilotFeed from './components/CoPilotFeed/CoPilotFeed';
import PostCallBriefModal from './components/PostCallBriefModal/PostCallBriefModal';
import RuntimeStatusBanner from './components/RuntimeStatusBanner/RuntimeStatusBanner';
import AccountAndHistoryModal from './components/AccountAndHistoryModal/AccountAndHistoryModal';
import type {
  ActivityEntry,
  CoPilotNudge,
  InferenceTelemetry,
  NanoAvailability,
  RoutingMode,
  Scenario,
  SessionGoal,
  TranscriptSegment,
} from './types/session';
import { getScenario, INITIAL_SCENARIO_ID } from './data/demoScenario';
import {
  checkOnDeviceNanoStatus,
  createEmptyTelemetry,
  isLocalNanoDegraded,
  isCloudReady,
  isDemoEngine,
  resetAdaptiveLatencyState,
  subscribeLocalNanoDegraded,
} from './services/hybridAI';
import { listLocalSessions, listSessions } from './services/sessionStore';
import { getGuestId, isExtensionOrigin, watchAuthSession, type AuthSession } from './config/firebase';
import { useLiveAnalysis } from './hooks/useLiveAnalysis';
import { useAudioCapture } from './hooks/useAudioCapture';
import { usePostCallSynthesis } from './hooks/usePostCallSynthesis';
import styles from './App.module.css';

type MobilePane = 'transcript' | 'goals' | 'copilot';
const OPEN_CALL_ID = 'OPEN_FREEFORM';

const makeId = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

const seedGoals = (scenario: Scenario): SessionGoal[] =>
  scenario.goals.map((goal) => ({
    id: goal.id,
    text: goal.text,
    status: 'pending',
    keywords: [...goal.keywords],
  }));

const formatElapsed = (seconds: number): string =>
  `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;

export default function App() {
  const [mobilePane, setMobilePane] = useState<MobilePane>('transcript');
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = window.localStorage.getItem('pulsebrief-theme');
    if (saved === 'dark' || saved === 'light') return saved;
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  });
  const [scenarioId, setScenarioId] = useState<string>(OPEN_CALL_ID);
  const [goals, setGoals] = useState<SessionGoal[]>([]);
  const [segments, setSegments] = useState<TranscriptSegment[]>([]);
  const [nudges, setNudges] = useState<CoPilotNudge[]>([]);
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [telemetry, setTelemetry] = useState<InferenceTelemetry>(() => createEmptyTelemetry());
  const [routingMode, setRoutingMode] = useState<RoutingMode>('AUTO_HYBRID');
  const [localNanoDegraded, setLocalNanoDegraded] = useState(isLocalNanoDegraded);
  const [nano, setNano] = useState<NanoAvailability>('CHECKING');
  const [nanoDetail, setNanoDetail] = useState<string>('');
  const [online, setOnline] = useState<boolean>(() => navigator.onLine);
  const [dismissedBanner, setDismissedBanner] = useState<string | null>(null);
  const [authSession, setAuthSession] = useState<AuthSession>(() => ({
    uid: getGuestId(),
    email: null,
    displayName: 'Local Guest',
    isAnonymous: true,
    isGuest: true,
  }));
  const [savedCount, setSavedCount] = useState<number>(() => listLocalSessions(getGuestId()).length);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [accountModalTab, setAccountModalTab] = useState<'account' | 'history'>('history');
  const [error, setError] = useState<string | null>(null);
  const [enableMicPrompt, setEnableMicPrompt] = useState(false);
  const [micGrantNotice, setMicGrantNotice] = useState('');

  const scenario = getScenario(scenarioId === OPEN_CALL_ID ? INITIAL_SCENARIO_ID : scenarioId);
  const bootedAtRef = useRef(Date.now());
  const stopCaptureRef = useRef<() => void>(() => undefined);
  const resetPostCallRef = useRef<() => void>(() => undefined);
  const seedEndCallRef = useRef<() => void>(() => undefined);

  const live = useLiveAnalysis({
    goals,
    segments,
    routingMode,
    nanoStatus: nano,
    telemetry,
    setGoals,
    setSegments,
    setNudges,
    setActivity,
    setTelemetry,
  });

  const resetSessionState = useCallback(() => {
    stopCaptureRef.current();
    live.resetAnalysis();
    resetAdaptiveLatencyState();
    setNudges([]);
    setActivity([]);
    setError(null);
    setGoals((previous) => {
      const next = previous.map((goal) => ({
        ...goal,
        status: 'pending' as const,
        evidenceSnippet: undefined,
        updatedBy: undefined,
        latencyMs: undefined,
      }));
      live.goalsRef.current = next;
      return next;
    });
  }, [live.goalsRef, live.resetAnalysis]);

  const resetSession = useCallback(() => {
    resetSessionState();
    resetPostCallRef.current();
  }, [resetSessionState]);

  const audio = useAudioCapture({
    scenarioId,
    onScenarioIdChange: setScenarioId,
    setGoals,
    goalsRef: live.goalsRef,
    segmentsRef: live.segmentsRef,
    turnCountRef: live.turnCountRef,
    routingRef: live.routingRef,
    nanoRef: live.nanoRef,
    setSegments,
    resetSession,
    onFinalSegment: live.appendFinalSegment,
    analyzeTranscript: live.analyzeTranscript,
    pushActivity: live.pushActivity,
    recordCall: live.recordCall,
    seedEndCallRef,
    setError,
    setEnableMicPrompt,
  });
  stopCaptureRef.current = audio.resetCapture;

  const postCall = usePostCallSynthesis({
    goalsRef: live.goalsRef,
    segmentsRef: live.segmentsRef,
    routingRef: live.routingRef,
    nanoRef: live.nanoRef,
    telemetryRef: live.telemetryRef,
    analysisBusyRef: live.analysisBusyRef,
    analysisPendingRef: live.analysisPendingRef,
    stopAll: audio.stopAll,
    applyTelemetry: live.applyTelemetry,
    pushActivity: live.pushActivity,
    recordCall: live.recordCall,
    authUid: authSession.uid,
    scenarioId,
    scenario,
    setSavedCount,
    setError,
    resetWorkspaceState: resetSessionState,
  });
  resetPostCallRef.current = postCall.resetPostCall;
  seedEndCallRef.current = () => { void postCall.handleEndCall(); };

  useEffect(
    () => subscribeLocalNanoDegraded((degraded) => {
      setLocalNanoDegraded(degraded);
      live.telemetryRef.current = { ...live.telemetryRef.current, localNanoDegraded: degraded };
      setTelemetry(live.telemetryRef.current);
    }),
    [live.telemetryRef],
  );

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem('pulsebrief-theme', theme);
  }, [theme]);

  /* --- Environment probes ------------------------------------------------ */

  const refreshNanoStatus = useCallback(() => {
    checkOnDeviceNanoStatus().then((result) => {
      setNano(result.status);
      setNanoDetail(result.detail);
      setDismissedBanner(null);
    });
  }, []);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('grantMic') !== '1') return;
    navigator.mediaDevices.getUserMedia({ audio: true }).then((granted) => {
      granted.getTracks().forEach((track) => track.stop());
      setMicGrantNotice('Microphone enabled. Close this tab and return to the PulseBrief Side Panel.');
    }).catch(() => setMicGrantNotice('Microphone permission was not granted. Try again from this tab.'));
  }, []);

  const openMicGrant = useCallback(() => {
    const target = `${window.location.origin}${window.location.pathname}?grantMic=1`;
    const chromeApi = (window as Window & { chrome?: { tabs?: { create(options: { url: string }): void }; runtime?: { getURL(path: string): string } } }).chrome;
    const url = chromeApi?.runtime?.getURL('index.html?grantMic=1') ?? target;
    if (chromeApi?.tabs?.create) chromeApi.tabs.create({ url });
    else window.open(url, '_blank', 'noopener');
  }, []);

  useEffect(() => {
    let cancelled = false;
    checkOnDeviceNanoStatus().then((result) => {
      if (!cancelled) {
        setNano(result.status);
        setNanoDetail(result.detail);
      }
    });
    const handleOnline = () => {
      setOnline(true);
      setDismissedBanner(null);
    };
    const handleOffline = () => {
      setOnline(false);
      setDismissedBanner(null);
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    const unsubAuth = watchAuthSession((nextSession) => {
      if (!cancelled) {
        setAuthSession(nextSession);
        listSessions(nextSession.uid).then((items) => {
          if (!cancelled) setSavedCount(items.length);
        });
      }
    });
    return () => {
      cancelled = true;
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      unsubAuth();
    };
  }, []);

  const { applyTelemetry, pushActivity, recordCall, analyzeTranscript } = live;
  const {
    interim, listening, tabMode, audioLevels, manualSpeaker, simulating, speed, elapsed,
    startMic, stopMic, startTabAudio, stopTabAudio, startSimulation, stopSimulation,
    handleSpeedChange, cycleSpeakerMode, micSupported, scriptedSeconds,
  } = audio;
  const {
    modalOpen, phase, brief, redactionCount, reviewTranscript, setReviewTranscript,
    rawTranscript, syncStatus,
    handleEndCall, handleApproveAndSynthesize, handleSkipCloud,
  } = postCall;
  const flipSegmentSpeaker = live.flipSegmentSpeaker;

  /* --- Goal editing ------------------------------------------------------ */

  const handleUpdateGoal = useCallback((goalId: string, text: string) => {
    setGoals((previous) => {
      const next = previous.map((goal) =>
        goal.id === goalId
          ? { ...goal, text, status: 'pending' as const, evidenceSnippet: undefined, updatedBy: undefined, latencyMs: undefined }
          : goal,
      );
      live.goalsRef.current = next;
      return next;
    });
  }, [live.goalsRef]);

  const handleAddGoal = useCallback(() => {
    if (live.goalsRef.current.length >= 5) return;
    const goal: SessionGoal = {
      id: makeId('goal'),
      text: 'New goal — click the edit icon',
      status: 'pending',
    };
    setGoals((previous) => {
      const next = [...previous, goal];
      live.goalsRef.current = next;
      return next;
    });
  }, [live.goalsRef]);

  const handleDeleteGoal = useCallback((goalId: string) => {
    setGoals((previous) => {
      const next = previous.filter((goal) => goal.id !== goalId);
      live.goalsRef.current = next;
      return next;
    });
  }, [live.goalsRef]);

  const handleToggleGoal = useCallback((goalId: string) => {
    setGoals((previous) => {
      const next = previous.map((goal) =>
        goal.id === goalId
          ? {
              ...goal,
              status: goal.status === 'covered' ? ('pending' as const) : ('covered' as const),
              evidenceSnippet: goal.status === 'covered' ? undefined : 'Manually marked covered by the interviewer.',
              updatedBy: goal.status === 'covered' ? undefined : ('LOCAL_NANO' as const),
            }
          : goal,
      );
      live.goalsRef.current = next;
      return next;
    });
  }, [live.goalsRef]);

  const handleResetGoals = useCallback(() => {
    const next = scenarioId === OPEN_CALL_ID ? [] : seedGoals(getScenario(scenarioId));
    live.goalsRef.current = next;
    setGoals(next);
  }, [live.goalsRef, scenarioId]);

  const handleScenarioChange = useCallback(
    (nextScenarioId: string) => {
      resetSession();
      setScenarioId(nextScenarioId);
      const next = nextScenarioId === OPEN_CALL_ID ? [] : seedGoals(getScenario(nextScenarioId));
      live.goalsRef.current = next;
      setGoals(next);
    },
    [live.goalsRef, resetSession],
  );

  const handleRoutingMode = useCallback((mode: RoutingMode) => {
    setRoutingMode(mode);
    live.routingRef.current = mode;
  }, [live.routingRef]);

  const handleNudgeDismiss = useCallback((nudgeId: string) => {
    setNudges((previous) => previous.map((nudge) => (nudge.id === nudgeId ? { ...nudge, dismissed: true } : nudge)));
  }, []);

  const handleNudgeAsked = useCallback((nudgeId: string) => {
    setNudges((previous) => previous.map((nudge) => (nudge.id === nudgeId ? { ...nudge, asked: true } : nudge)));
  }, []);

  const handleBriefModalClose = postCall.handleClose;
  const handleAccountModalClose = useCallback(() => {
    setAccountModalOpen(false);
    void listSessions(authSession.uid).then((items) => setSavedCount(items.length));
  }, [authSession.uid]);
  const handleAccountSessionChange = useCallback((nextSession: AuthSession) => {
    setAuthSession(nextSession);
    void listSessions(nextSession.uid).then((items) => setSavedCount(items.length));
  }, []);
  const coveredCount = goals.filter((goal) => goal.status === 'covered').length;
  const activeNudgeCount = nudges.filter((nudge) => !nudge.dismissed).length;
  const demoMode = isDemoEngine;
  const localActive = demoMode || routingMode === 'FORCE_LOCAL' || !online
    || (routingMode === 'AUTO_HYBRID' && nano === 'AVAILABLE' && !localNanoDegraded);

  return (
    <div className={styles.shell}>
      <TopBar
        routingMode={routingMode}
        onRoutingModeChange={handleRoutingMode}
        telemetry={telemetry}
        nanoStatus={nano}
        localNanoDegraded={localNanoDegraded}
        online={online}
        simulated={demoMode}
        cloudReady={isCloudReady()}
        theme={theme}
        onToggleTheme={() => setTheme((value) => (value === 'dark' ? 'light' : 'dark'))}
        authSession={authSession}
        savedCount={savedCount}
        onOpenHistory={() => {
          setAccountModalTab('history');
          setAccountModalOpen(true);
        }}
        onOpenAccount={() => {
          setAccountModalTab('account');
          setAccountModalOpen(true);
        }}
      />

      <RuntimeStatusBanner
        online={online}
        nanoStatus={nano}
        nanoDetail={nanoDetail}
        routingMode={routingMode}
        simulated={demoMode}
        onRetryCheck={refreshNanoStatus}
        onSwitchToCloud={() => handleRoutingMode('AUTO_HYBRID')}
        dismissedKey={dismissedBanner}
        onDismiss={(key) => setDismissedBanner(key)}
      />

      <nav className={styles.mobileNav} aria-label="Workspace views">
        <button
          type="button"
          className={`${styles.mobileTab} ${mobilePane === 'transcript' ? styles.mobileTabActive : ''}`}
          aria-pressed={mobilePane === 'transcript'}
          onClick={() => setMobilePane('transcript')}
        >
          <span>Transcript</span>
          {segments.length > 0 && <span className={styles.mobileBadge}>{segments.length}</span>}
        </button>
        <button
          type="button"
          className={`${styles.mobileTab} ${mobilePane === 'goals' ? styles.mobileTabActive : ''}`}
          aria-pressed={mobilePane === 'goals'}
          onClick={() => setMobilePane('goals')}
        >
          <span>Goals</span>
          <span className={styles.mobileBadge}>
            {coveredCount}/{goals.length}
          </span>
        </button>
        <button
          type="button"
          className={`${styles.mobileTab} ${mobilePane === 'copilot' ? styles.mobileTabActive : ''}`}
          aria-pressed={mobilePane === 'copilot'}
          onClick={() => setMobilePane('copilot')}
        >
          <span>Co-pilot</span>
          {activeNudgeCount > 0 && <span className={styles.mobileBadge}>{activeNudgeCount}</span>}
        </button>
      </nav>

      <main className={`${styles.workspace} ${mobilePane === 'copilot' ? styles.compactCombined : ''}`}>
        <div className={`${styles.panelSlot} ${mobilePane !== 'goals' ? styles.panelHiddenMobile : ''}`}>
          <GoalSidebar
            goals={goals}
            scenarioId={scenarioId}
            onScenarioChange={handleScenarioChange}
            onUpdateGoal={handleUpdateGoal}
            onAddGoal={handleAddGoal}
            onDeleteGoal={handleDeleteGoal}
            onReset={handleResetGoals}
            onToggleGoal={handleToggleGoal}
          />
        </div>

        <div className={`${styles.panelSlot} ${mobilePane !== 'transcript' ? styles.panelHiddenMobile : ''}`}>
          <LiveTranscript
            segments={segments}
            interim={interim}
            onStartMic={startMic}
            onStopMic={stopMic}
            onStartTabAudio={startTabAudio}
            onStopTabAudio={stopTabAudio}
            tabMode={tabMode}
            audioLevels={audioLevels}
            speakerMode={manualSpeaker}
            onCycleSpeakerMode={cycleSpeakerMode}
            onFlipSpeaker={flipSegmentSpeaker}
            onSimulate={startSimulation}
            onStopSimulation={stopSimulation}
            onEndCall={handleEndCall}
            onSpeedChange={handleSpeedChange}
            speed={speed}
            listening={listening}
            simulating={simulating}
            micSupported={micSupported}
            canSynthesize={segments.length > 0}
            synthesizing={phase !== 'ready'}
            elapsedLabel={formatElapsed(elapsed)}
            sessionTitle={scenarioId === OPEN_CALL_ID ? 'Open / Freeform Call' : scenario.company}
            sessionMeta={scenarioId === OPEN_CALL_ID ? 'No preset goals' : `${scenario.contact} · ${scenario.role}`}
            scriptedSeconds={scriptedSeconds}
            error={error}
            onDismissError={() => setError(null)}
            extensionOrigin={isExtensionOrigin}
            enableMicPrompt={enableMicPrompt}
            onEnableMic={openMicGrant}
            micGrantNotice={micGrantNotice}
          />
        </div>

        <div className={`${styles.panelSlot} ${mobilePane !== 'copilot' ? styles.panelHiddenMobile : ''}`}>
          <CoPilotFeed
            nudges={nudges}
            activity={activity}
            onDismiss={handleNudgeDismiss}
            onMarkAsked={handleNudgeAsked}
            active={listening || simulating}
            localActive={localActive}
            goals={goals}
            onDock={() => setMobilePane('copilot')}
          />
        </div>
      </main>

      <PostCallBriefModal
        open={modalOpen}
        phase={phase}
        brief={brief}
        redactionCount={redactionCount}
        syncStatus={syncStatus}
        sanitizedTranscript={reviewTranscript}
        rawTranscript={rawTranscript}
        error={error}
        onSanitizedTranscriptChange={setReviewTranscript}
        onApproveAndSynthesize={handleApproveAndSynthesize}
        onSkipCloud={handleSkipCloud}
        onStartFresh={postCall.resetSessionState}
        showStartFresh={postCall.sessionCompleted}
        onClose={handleBriefModalClose}
      />

      <AccountAndHistoryModal
        open={accountModalOpen}
        initialTab={accountModalTab}
        session={authSession}
        onSessionChange={handleAccountSessionChange}
        onOpenBrief={postCall.openSavedBrief}
        onClose={handleAccountModalClose}
      />

      <p className={styles.bootNote} aria-hidden="true">
        booted {new Date(bootedAtRef.current).toLocaleDateString('en-US')} · engine {demoMode ? 'local-sim' : 'firebase-ai'}
      </p>
    </div>
  );
}
