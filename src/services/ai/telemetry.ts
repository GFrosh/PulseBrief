import type { ActivityEntry, InferenceResult, InferenceSource, InferenceTelemetry } from '../../types/session';
import { isDemoEngine } from './config';

export async function measureInference<T>(fn: () => Promise<T>): Promise<{ value: T; durationMs: number }> {
  const startMs = performance.now();
  const value = await fn();
  const durationMs = Math.max(0, Math.round(performance.now() - startMs));
  return { value, durationMs };
}

export const estimateTokens = (text: string): number => Math.ceil(text.trim().length / 4);

export function averageLocalLatency(latencies: number[]): number {
  if (latencies.length === 0) return 0;
  return Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length);
}

export const sourceLabel = (source: InferenceSource): string => source;
export const sourceTone = (source: InferenceSource): 'local' | 'cloud' | 'redacted' =>
  source === 'LOCAL_NANO' || source === 'DEMO_ENGINE' ? 'local' : 'cloud';

export function createEmptyTelemetry(): InferenceTelemetry {
  return {
    localNanoCalls: 0,
    cloudGeminiCalls: 0,
    piiEntitiesRedactedLocally: 0,
    localLatenciesMs: [],
    cloudLatencyMs: null,
    estimatedTokensSavedLocally: 0,
    localNanoDegraded: false,
  };
}

export function mergeTelemetry(
  telemetry: InferenceTelemetry,
  result: InferenceResult<unknown>,
  operation: 'local' | 'cloud',
  inputText: string,
): InferenceTelemetry {
  if (result.meta.latencyMs === 0) return telemetry;
  if (result.meta.source === 'DEMO_ENGINE' && !isDemoEngine) return telemetry;
  if (operation === 'local') {
    return {
      ...telemetry,
      localNanoCalls: telemetry.localNanoCalls + 1,
      localLatenciesMs: [...telemetry.localLatenciesMs, result.meta.latencyMs],
      estimatedTokensSavedLocally: telemetry.estimatedTokensSavedLocally + estimateTokens(inputText),
    };
  }
  return {
    ...telemetry,
    cloudGeminiCalls: telemetry.cloudGeminiCalls + 1,
    cloudLatencyMs: result.meta.latencyMs,
  };
}

const MAX_LIVE_DEVICE_CALLS = 2;
let liveDeviceCalls = 0;

export function acquireLiveDeviceCall(): (() => void) | null {
  if (liveDeviceCalls >= MAX_LIVE_DEVICE_CALLS) return null;
  liveDeviceCalls += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    liveDeviceCalls = Math.max(0, liveDeviceCalls - 1);
  };
}

export function buildRoutingAuditEntry(
  source: InferenceSource,
  operation: string,
  detail: string,
  latencyMs: number,
): ActivityEntry {
  return {
    id: `log_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
    source,
    operation,
    detail,
    latencyMs,
  };
}
