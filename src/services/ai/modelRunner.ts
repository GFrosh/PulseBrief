import { callWithFallback, createProviderBreaker } from '../aiFallback';
import type { NanoAvailability, RoutingMode } from '../../types/session';
import {
  getModelForPath,
  getModelSets,
  isDemoEngine,
  LOCAL_NANO_SLOW_THRESHOLD_MS,
  TIMEOUT_MS,
  type ModelSet,
} from './config';
import { isLocalNanoDegraded, markLocalNanoSlow, resolveRoute } from './capabilityRouter';
import { acquireLiveDeviceCall, estimateTokens, measureInference } from './telemetry';
import type { CallOutcome, CallTier } from './types';

const primaryBreaker = createProviderBreaker();
const TIMED_OUT = Symbol('timed-out');

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => resolve(TIMED_OUT), ms);
    work.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function runModel<T>(
  mode: RoutingMode,
  nano: NanoAvailability,
  prompt: string,
  parse: (raw: string) => T | null,
  tier: CallTier = 'live',
): Promise<CallOutcome<T> | null> {
  const sets = getModelSets();
  if (!sets) return null;

  const online = typeof navigator === 'undefined' || navigator.onLine;
  const route = resolveRoute(mode, nano, isLocalNanoDegraded(), online, isDemoEngine);
  const onDevice = route.path === 'LOCAL_NANO';
  const releaseSlot = onDevice && tier === 'live' ? acquireLiveDeviceCall() : null;
  if (onDevice && tier === 'live' && !releaseSlot) return null;

  const limitMs = TIMEOUT_MS[onDevice ? 'device' : 'cloud'][tier];
  const deadlineMs = Date.now() + limitMs;
  const canDegrade = onDevice && tier === 'live' && mode === 'AUTO_HYBRID' && online;
  let slotReleased = false;
  const releaseSlotOnce = (): void => {
    if (slotReleased) return;
    slotReleased = true;
    releaseSlot?.();
  };

  const attempt = (set: ModelSet) => async () => {
    const model = getModelForPath(set, route.path, mode, tier);
    const inference = measureInference(() => model.generateContent(prompt)).then((measured) => {
      if (
        canDegrade
        && measured.durationMs > LOCAL_NANO_SLOW_THRESHOLD_MS
        && typeof navigator !== 'undefined'
        && navigator.onLine
      ) {
        markLocalNanoSlow();
      }
      return { result: measured.value, durationMs: measured.durationMs };
    });
    void inference.finally(releaseSlotOnce).catch(() => undefined);
    let timer: number | undefined;
    if (canDegrade) {
      timer = window.setTimeout(() => {
        if (typeof navigator !== 'undefined' && navigator.onLine) markLocalNanoSlow();
      }, LOCAL_NANO_SLOW_THRESHOLD_MS);
    }
    try {
      const result = await withTimeout(inference, Math.max(1500, deadlineMs - Date.now()));
      if (timer !== undefined) window.clearTimeout(timer);
      return result;
    } catch (error) {
      if (timer !== undefined) window.clearTimeout(timer);
      throw error;
    }
  };

  try {
    const primarySet = mode === 'FORCE_LOCAL' ? null : sets.primary;
    const { value: response } = await callWithFallback({
      primary: primarySet ? attempt(primarySet) : null,
      fallback: attempt(sets.fallback),
      breaker: primaryBreaker,
      isOffline: () => typeof navigator !== 'undefined' && navigator.onLine === false,
      onSwitch: (kind, error) =>
        console.warn(`[PulseBrief] Primary AI project failed (${kind}) — switching to the main project.`, error),
    });
    if (response === TIMED_OUT) {
      console.warn(
        `[PulseBrief] ${route.path} took longer than ${limitMs / 1000}s — using the backup engine for this step.`,
      );
      return null;
    }
    const text = response.result.response.text();
    const parsed = parse(text);
    if (parsed === null) {
      console.warn('[PulseBrief] Model response was not valid JSON — falling back locally.', text.slice(0, 240));
      return null;
    }
    return {
      data: parsed,
      source: route.path,
      latencyMs: response.durationMs,
      promptTokens: estimateTokens(prompt) + estimateTokens(text),
      routingReason: route.reason,
    };
  } catch (error) {
    console.warn('[PulseBrief] Model call failed — falling back to the local engine.', error);
    return null;
  } finally {
    if (!onDevice || tier !== 'live') releaseSlotOnce();
  }
}
