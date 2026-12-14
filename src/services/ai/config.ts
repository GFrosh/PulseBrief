import {
  GoogleAIBackend,
  InferenceMode,
  getAI,
  getGenerativeModel,
  type AI,
  type GenerativeModel,
  type HybridParams,
  type ModelParams,
} from 'firebase/ai';
import type { FirebaseApp } from 'firebase/app';
import { app, isFirebaseConfigured, primaryAiApp } from '../../config/firebase';
import type { CallTier } from './types';
import type { InferenceSource } from '../../types/session';

export const MODEL_EDGE = 'gemini-3.5-flash-lite';
export const MODEL_CLOUD = 'gemini-3.8-flash';
export const isDemoEngine = !isFirebaseConfigured || import.meta.env.VITE_DEMO_ENGINE === 'true';
export const engineLabel = isDemoEngine ? 'Simulated Nano' : 'Firebase AI Logic';
export const engineDetail = isDemoEngine
  ? 'No Firebase project configured — deterministic local engine'
  : `Gemini Nano + ${MODEL_CLOUD} via Firebase AI Logic`;

export const envMs = (value: unknown, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const LOCAL_NANO_SLOW_THRESHOLD_MS = envMs(
  import.meta.env.VITE_AI_LOCAL_SLOW_THRESHOLD_MS,
  5000,
);

export const TIMEOUT_MS: Record<'device' | 'cloud', Record<CallTier, number>> = {
  device: {
    live: envMs(import.meta.env.VITE_AI_LOCAL_LIVE_TIMEOUT_MS, 8000),
    gate: envMs(import.meta.env.VITE_AI_LOCAL_GATE_TIMEOUT_MS, 6000),
    brief: 60000,
  },
  cloud: { live: 30000, gate: 20000, brief: 60000 },
};

export interface ModelSet {
  preferOnDevice: GenerativeModel;
  onlyOnDevice: GenerativeModel;
  onlyCloud: GenerativeModel;
}

export interface ModelSets {
  primary: ModelSet | null;
  fallback: ModelSet;
}

const hybridParams = (mode: InferenceMode, temperature: number): HybridParams => ({
  mode,
  inCloudParams: {
    model: MODEL_EDGE,
    generationConfig: { temperature, responseMimeType: 'application/json', maxOutputTokens: 450 },
  },
});

const cloudParams: ModelParams = {
  model: MODEL_CLOUD,
  generationConfig: { temperature: 0.3, responseMimeType: 'application/json' },
};

function buildModelSet(firebaseApp: FirebaseApp): ModelSet {
  const client: AI = getAI(firebaseApp, { backend: new GoogleAIBackend() });
  return {
    preferOnDevice: getGenerativeModel(client, hybridParams(InferenceMode.PREFER_ON_DEVICE, 0.2)),
    onlyOnDevice: getGenerativeModel(client, hybridParams(InferenceMode.ONLY_ON_DEVICE, 0.2)),
    onlyCloud: getGenerativeModel(client, {
      mode: InferenceMode.ONLY_IN_CLOUD,
      inCloudParams: cloudParams,
    }),
  };
}

let fallbackSet: ModelSet | null = null;
let primarySet: ModelSet | null = null;
let primaryInitFailed = false;
let modelInitError: string | null = null;

export function getModelInitError(): string | null {
  return modelInitError;
}

export function getModelSets(): ModelSets | null {
  if (isDemoEngine || !isFirebaseConfigured || !app) return null;
  try {
    fallbackSet = fallbackSet ?? buildModelSet(app);
  } catch (error) {
    modelInitError = error instanceof Error ? error.message : 'Firebase AI failed to initialise';
    console.error('[PulseBrief] Firebase AI init failed — using the demo engine.', error);
    return null;
  }
  if (primaryAiApp && !primarySet && !primaryInitFailed) {
    try {
      primarySet = buildModelSet(primaryAiApp);
    } catch (error) {
      primaryInitFailed = true;
      console.warn('[PulseBrief] Primary AI project init failed — using the main project.', error);
    }
  }
  return { primary: primarySet, fallback: fallbackSet };
}

export function isCloudReady(): boolean {
  return !isDemoEngine && isFirebaseConfigured;
}

export function getModelForPath(
  set: ModelSet,
  path: InferenceSource,
  mode: 'AUTO_HYBRID' | 'FORCE_LOCAL' | 'FORCE_CLOUD',
  tier: CallTier,
): GenerativeModel {
  switch (path) {
    case 'LOCAL_NANO':
      return mode === 'FORCE_LOCAL' || tier === 'gate' ? set.onlyOnDevice : set.preferOnDevice;
    case 'CLOUD_GEMINI':
      return set.onlyCloud;
    case 'CLOUD_FALLBACK':
      return set.onlyCloud;
    default:
      throw new Error('DEMO_ENGINE does not have a Firebase model.');
  }
}
