import type { InferenceResult, NanoAvailability, RoutingMode } from '../../types/session';
import { safeParseModelJson } from './jsonParser';
import { buildPiiPrompt } from './prompts';
import { runModel } from './modelRunner';
import type { FoundItem, RedactionOutcome } from './types';

const PII_RULES: Array<{
  label: string;
  pattern: RegExp;
  replacement: string;
  validate?: (match: string) => boolean;
}> = [
  { label: 'EMAIL', pattern: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, replacement: '[REDACTED_EMAIL]' },
  { label: 'SSN', pattern: /\b\d{3}-\d{2}-\d{4}\b/g, replacement: '[REDACTED_ID]' },
  { label: 'ACCOUNT_ID', pattern: /\b(?:ACCT|ACC|PO|INV|SAP|CUST|EMP)[-_ ]?\d{4,}\b/gi, replacement: '[REDACTED_ID]' },
  {
    label: 'ADDRESS',
    pattern: /\b\d{2,5}\s+(?:[A-Z][A-Za-z'-]+\s){1,3}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Parkway|Pkwy|Lane|Ln|Way|Court|Ct|Place|Pl)\b\.?/g,
    replacement: '[REDACTED_ADDRESS]',
  },
  {
    label: 'PHONE',
    pattern: /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\d{2,4}[\s.-])\d{3}[\s.-]\d{4}\b/g,
    replacement: '[REDACTED_PHONE]',
    validate: (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 9 && digits.length <= 15;
    },
  },
  {
    label: 'PHONE',
    pattern: /\+\d{1,3}\s?\d{2,4}\s?\d{3}\s?\d{3,4}\b/g,
    replacement: '[REDACTED_PHONE]',
    validate: (match) => match.replace(/\D/g, '').length >= 9,
  },
];

export function applyDeterministicRedaction(transcript: string): RedactionOutcome {
  let output = transcript;
  const entities: string[] = [];
  for (const rule of PII_RULES) {
    output = output.replace(rule.pattern, (match) => {
      if (rule.validate && !rule.validate(match)) return match;
      entities.push(rule.label);
      return rule.replacement;
    });
  }
  return { sanitizedTranscript: output, redactionCount: entities.length, entities };
}

export function maskRecentTurns(transcript: string, maxTurns: number, maxCharacters: number): string {
  const masked = applyDeterministicRedaction(transcript).sanitizedTranscript;
  return masked.split('\n').slice(-maxTurns).join('\n').slice(-maxCharacters);
}

const FOUND_PLACEHOLDERS: Record<string, string> = {
  EMAIL: '[REDACTED_EMAIL]',
  PHONE: '[REDACTED_PHONE]',
  ADDRESS: '[REDACTED_ADDRESS]',
  ID: '[REDACTED_ID]',
};
const SPOKEN_DIGIT = /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/gi;

function looksLikeIdentifier(text: string): boolean {
  if (/\d/.test(text) || text.includes('@')) return true;
  if (/\bat\b.*\bdot\b/i.test(text)) return true;
  return (text.match(SPOKEN_DIGIT) ?? []).length >= 4;
}

export function maskModelFoundItems(
  transcript: string,
  found: FoundItem[],
): { text: string; count: number; entities: string[] } {
  const speakerLabel = /^(?:interviewer|candidate|guest|you|me|speaker\s*\d*)\s*:?$/i;
  const wanted = found
    .filter((item) => item && typeof item.text === 'string')
    .map((item) => ({ text: item.text.trim(), type: String(item.type ?? '').toUpperCase() }))
    .filter((item) =>
      item.text.length >= 4
      && item.text.length <= 60
      && !item.text.includes('\n')
      && !item.text.includes('[REDACTED_')
      && !speakerLabel.test(item.text)
      && looksLikeIdentifier(item.text))
    .slice(0, 12)
    .sort((a, b) => b.text.length - a.text.length);

  let output = transcript;
  let count = 0;
  const entities: string[] = [];
  for (const item of wanted) {
    if (!output.includes(item.text)) continue;
    const label = FOUND_PLACEHOLDERS[item.type] ? item.type : 'ID';
    output = output.split(item.text).join(FOUND_PLACEHOLDERS[label]);
    count += 1;
    entities.push(label);
  }
  if (output.length < transcript.length * 0.6) return { text: transcript, count: 0, entities: [] };
  return { text: output, count, entities };
}

export async function redactPiiLocally(
  fullTranscript: string,
  _routingMode: RoutingMode,
  nanoStatus: NanoAvailability = 'AVAILABLE',
): Promise<InferenceResult<RedactionOutcome>> {
  const firstPass = applyDeterministicRedaction(fullTranscript);
  const remote = await runModel<FoundItem[]>(
    'FORCE_LOCAL',
    nanoStatus,
    buildPiiPrompt(firstPass.sanitizedTranscript),
    (raw) => {
      const parsed = safeParseModelJson<{ items?: unknown }>(raw, {});
      if (!parsed || !Array.isArray(parsed.items)) return null;
      return parsed.items
        .filter((item): item is { text: string; type?: string } =>
          !!item && typeof (item as FoundItem).text === 'string')
        .map((item) => ({ text: item.text, type: item.type ?? 'ID' }));
    },
    'gate',
  );

  const simulatedLatency = remote || nanoStatus === 'AVAILABLE' ? 0 : Math.round(200 + Math.random() * 260);
  if (simulatedLatency > 0) await new Promise<void>((resolve) => window.setTimeout(resolve, simulatedLatency));
  const found = remote ? maskModelFoundItems(firstPass.sanitizedTranscript, remote.data) : null;
  const safetyPass = applyDeterministicRedaction(found?.text ?? firstPass.sanitizedTranscript);
  return {
    data: {
      sanitizedTranscript: safetyPass.sanitizedTranscript,
      redactionCount: firstPass.redactionCount + (found?.count ?? 0) + safetyPass.redactionCount,
      entities: [...firstPass.entities, ...(found?.entities ?? []), ...safetyPass.entities],
    },
    meta: {
      source: remote?.source ?? 'DEMO_ENGINE',
      latencyMs: remote?.latencyMs ?? simulatedLatency,
      tokens: remote?.promptTokens ?? 0,
    },
  };
}
