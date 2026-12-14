import type { InferenceSource, NanoAvailability, RoutingMode } from '../../types/session';
import { LOCAL_NANO_SLOW_THRESHOLD_MS } from './config';

export interface NanoStatus {
  status: NanoAvailability;
  detail: string;
  api: 'prompt-api' | 'firebase-ai' | 'none';
}

type PromptApiWindow = Window & {
  LanguageModel?: {
    availability?: () => Promise<string>;
    capabilities?: () => Promise<{ available?: string }>;
  };
  ai?: {
    languageModel?: {
      availability?: () => Promise<string>;
      capabilities?: () => Promise<{ available?: string }>;
    };
  };
};

export async function checkOnDeviceNanoStatus(): Promise<NanoStatus> {
  if (typeof window === 'undefined') {
    return { status: 'UNAVAILABLE', detail: 'No browser window', api: 'none' };
  }
  const apiWindow = window as PromptApiWindow;
  const api = apiWindow.LanguageModel ?? apiWindow.ai?.languageModel;
  if (!api) {
    return {
      status: 'UNAVAILABLE',
      detail: 'Chrome Prompt API not exposed (enable chrome://flags/#prompt-api-for-gemini-nano)',
      api: 'none',
    };
  }

  try {
    if (typeof api.availability === 'function') {
      const availability = await api.availability();
      if (availability === 'available') return { status: 'AVAILABLE', detail: 'Gemini Nano 4 loaded and ready', api: 'prompt-api' };
      if (availability === 'downloading') return { status: 'DOWNLOADING', detail: 'Gemini Nano 4 is downloading — routing to cloud until it lands', api: 'prompt-api' };
      if (availability === 'downloadable') return { status: 'DOWNLOADING', detail: 'Gemini Nano 4 not downloaded yet — cloud fallback active', api: 'prompt-api' };
      return { status: 'UNAVAILABLE', detail: 'On-device model unavailable on this hardware', api: 'prompt-api' };
    }
    if (typeof api.capabilities === 'function') {
      const capabilities = await api.capabilities();
      if (capabilities.available === 'readily') return { status: 'AVAILABLE', detail: 'Gemini Nano ready', api: 'prompt-api' };
      if (capabilities.available === 'after-download') return { status: 'DOWNLOADING', detail: 'Gemini Nano needs a one-time download — cloud fallback active', api: 'prompt-api' };
      return { status: 'UNAVAILABLE', detail: 'On-device model unsupported here', api: 'prompt-api' };
    }
    return { status: 'AVAILABLE', detail: 'Prompt API present', api: 'prompt-api' };
  } catch (error) {
    return {
      status: 'UNAVAILABLE',
      detail: error instanceof Error ? error.message : 'Capability probe failed',
      api: 'none',
    };
  }
}

export const nanoBadgeText = (status: NanoAvailability): string => {
  switch (status) {
    case 'AVAILABLE': return 'On-Device: Gemini Nano 4 Active';
    case 'DOWNLOADING': return 'Nano downloading — Cloud fallback';
    case 'CHECKING': return 'Probing on-device model…';
    default: return 'Cloud Fallback: Gemini 3.8 Flash';
  }
};

let localNanoDegraded = false;
const listeners = new Set<(degraded: boolean) => void>();

function setDegraded(value: boolean): void {
  if (localNanoDegraded === value) return;
  localNanoDegraded = value;
  listeners.forEach((listener) => listener(value));
}

export const isLocalNanoDegraded = (): boolean => localNanoDegraded;
export const markLocalNanoSlow = (): void => setDegraded(true);
export const resetAdaptiveRouter = (): void => setDegraded(false);
export const resetAdaptiveLatencyState = resetAdaptiveRouter;
export const subscribeLocalNanoDegraded = (listener: (degraded: boolean) => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export interface RouteDecision {
  path: InferenceSource;
  reason?: string;
}

export function resolveRoute(
  routingMode: RoutingMode,
  nanoStatus: NanoAvailability,
  degraded: boolean,
  isOnline: boolean,
  demoEngine = false,
): RouteDecision {
  if (demoEngine) return { path: 'DEMO_ENGINE', reason: 'Firebase AI Logic unavailable' };
  if (routingMode === 'FORCE_LOCAL') return { path: 'LOCAL_NANO' };
  if (routingMode === 'FORCE_CLOUD') return { path: 'CLOUD_GEMINI' };
  if (degraded && isOnline) {
    return {
      path: 'CLOUD_FALLBACK',
      reason: `LOCAL_NANO_SLOW (>${LOCAL_NANO_SLOW_THRESHOLD_MS}ms) -> CLOUD_FALLBACK (regex-masked)`,
    };
  }
  if (nanoStatus === 'AVAILABLE') return { path: 'LOCAL_NANO' };
  return {
    path: 'CLOUD_FALLBACK',
    reason: isOnline ? 'On-device model unavailable' : 'Offline — cloud route unavailable',
  };
}
