import type { CrmFields, InferenceResult, InferenceTelemetry, PostCallBrief, SessionGoal } from '../../types/session';
import { isDemoEngine } from './config';
import type { BriefContext, NudgeDraft } from './types';

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'their', 'about', 'what',
  'when', 'where', 'which', 'while', 'have', 'has', 'are', 'was', 'were', 'will', 'would', 'could',
  'should', 'how', 'who', 'why', 'our', 'its', 'it', 'a', 'an', 'of', 'to', 'in', 'on', 'at', 'by',
  'or', 'as', 'is', 'be', 'we', 'they', 'you', 'i',
]);

const sentencesOf = (transcript: string): string[] =>
  transcript
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 12);

/** Full speaker turns — richer evidence than one sentence cut out of a long turn. */
const turnsOf = (transcript: string): string[] =>
  transcript
    .split(/\n+/)
    .map((turn) => turn.trim())
    .filter((turn) => turn.length > 12);

const stripSpeaker = (text: string): string =>
  text.replace(/^(You \(Interviewer\)|Guest \(Prospect\)|Interviewer|Guest):\s*/i, '');

const wordsOf = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

function goalKeywords(goalText: string): string[] {
  const words = wordsOf(goalText).filter((word) => word.length > 3 && !STOPWORDS.has(word));
  const phrases: string[] = [];
  for (let i = 0; i < words.length - 1; i += 1) phrases.push(`${words[i]} ${words[i + 1]}`);
  return [...new Set([...words, ...phrases])];
}

function scoreSentence(sentence: string, keywords: string[]): number {
  const lower = sentence.toLowerCase();
  return keywords.reduce((score, keyword) => (lower.includes(keyword) ? score + 1 : score), 0);
}

function bestEvidence(transcript: string, keywords: string[]): { sentence: string; hits: number } {
  let best = { sentence: '', hits: 0, rank: -1 };
  for (const turn of turnsOf(transcript)) {
    const hits = scoreSentence(turn, keywords);
    if (hits === 0) continue;
    // Tie-break toward the guest's turns and lines with hard numbers: the best
    // evidence for a goal is almost never the interviewer's question.
    const rank = hits * 10 + (/\d/.test(turn) ? 2 : 0) + (/^Guest/i.test(turn) ? 1 : 0);
    if (rank > best.rank) best = { sentence: turn, hits, rank };
  }
  return { sentence: best.sentence, hits: best.hits };
}

function clip(text: string, max = 180): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

const HEDGE_PATTERNS = [
  'kind of', 'sort of', 'probably', 'maybe', 'i think', 'not sure', 'around', 'roughly',
  'weird', 'honestly', 'it depends', 'mostly', 'somewhat', 'i guess', 'or so', 'we try',
  'pretty much', 'a bit',
];


export function localEvaluateGoals(
  transcript: string,
  goals: SessionGoal[],
  latencyMs: number,
): InferenceResult<{ updates: Array<Pick<SessionGoal, 'id' | 'status' | 'evidenceSnippet'>> }> {
  const updates: Array<Pick<SessionGoal, 'id' | 'status' | 'evidenceSnippet'>> = [];

  for (const goal of goals) {
    if (goal.status === 'covered') continue;
    const keywords = goal.keywords?.length ? goal.keywords : goalKeywords(goal.text);
    const evidence = bestEvidence(transcript, keywords);
    if (evidence.hits === 0) continue;

    const hasNumbers = /\d/.test(evidence.sentence);
    let status: SessionGoal['status'] = 'pending';
    if (evidence.hits >= 3 || (evidence.hits >= 2 && hasNumbers)) status = 'covered';
    else if (evidence.hits >= 2 || hasNumbers) status = 'partial';

    if (status === 'pending') continue;
    if (status === goal.status) continue;

    updates.push({ id: goal.id, status, evidenceSnippet: clip(stripSpeaker(evidence.sentence), 180) });
  }

  return {
    data: { updates },
    meta: { source: 'DEMO_ENGINE', latencyMs, tokens: 0 },
  };
}

export function localNudge(
  transcript: string,
  goals: SessionGoal[],
  latencyMs: number,
  turnCount: number,
): InferenceResult<NudgeDraft> {
  const sentences = sentencesOf(transcript);
  const lastGuest = [...sentences].reverse().find((sentence) => !sentence.endsWith('?')) ?? '';
  const lower = lastGuest.toLowerCase();
  const hedge = HEDGE_PATTERNS.find((pattern) => lower.includes(pattern));
  const hasNumber = /\d/.test(lastGuest);

  const empty: NudgeDraft = { shouldNudge: false };
  const meta = {
    source: 'DEMO_ENGINE' as const,
    latencyMs,
    tokens: 0,
  };

  // Only surface a nudge every other turn — a co-pilot that interrupts
  // constantly is worse than one that stays quiet.
  if (turnCount % 2 === 0) {
    return { data: empty, meta };
  }

  if (hedge && !hasNumber) {
    const topic = lower.includes('budget') || lower.includes('cost')
      ? 'budget'
      : lower.includes('spreadsheet') || lower.includes('manual') || lower.includes('hand')
        ? 'process'
        : lower.includes('netsuite') || lower.includes('it') || lower.includes('system')
          ? 'systems'
          : 'general';

    const questions: Record<string, string> = {
      budget:
        'You mentioned budget pressure — what number would have to be true for this to get funded this quarter, and who signs it off?',
      process:
        'Walk me through the last one that slipped through by hand — who touched it, and where exactly did it stall?',
      systems:
        'If IT has to be involved, who owns the technical sign-off, and what is their biggest objection likely to be?',
      general:
        'Can you put a number on that? What does it cost you in hours or dollars in a typical month?',
    };

    return {
      data: {
        shouldNudge: true,
        triggerType: 'VAGUE_ANSWER',
        detectedContext: clip(lastGuest, 150),
        suggestedQuestion: questions[topic],
      },
      meta,
    };
  }

  const shallowGoal = goals.find(
    (goal) => goal.status !== 'covered' && scoreSentence(lastGuest, goalKeywords(goal.text)) >= 2,
  );

  if (shallowGoal) {
    return {
      data: {
        shouldNudge: true,
        triggerType: 'FOLLOW_UP_OPPORTUNITY',
        detectedContext: clip(lastGuest, 150),
        suggestedQuestion: `You're close on “${clip(shallowGoal.text, 62)}” — ask for the specific example: what happened last time, and what did it cost?`,
      },
      meta,
    };
  }

  return { data: empty, meta };
}


function tidy(sentence: string): string {
  let cleaned = sentence.replace(/^[\s\-–—]+/, '').trim();
  // Drop conversational filler so a quote can stand alone in a brief.
  cleaned = cleaned.replace(
    /^(sure|yeah|yes|okay|ok|right|absolutely|well|so|honestly|look|i mean|kind of)[,.]\s+/i,
    '',
  );
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function findSentence(transcript: string, terms: string[], fallback: string): string {
  let best = { turn: '', rank: 0 };
  for (const turn of turnsOf(transcript)) {
    const clean = stripSpeaker(turn);
    const lower = clean.toLowerCase();
    const hits = terms.reduce((total, term) => (lower.includes(term) ? total + 1 : total), 0);
    if (hits === 0) continue;
    // Guest turns with hard numbers beat the interviewer's prompts, and a
    // question is rarely the answer we want to quote in a brief.
    const rank =
      hits * 10 +
      (/\d/.test(clean) ? 3 : 0) +
      (/^Guest/i.test(turn) ? 3 : 0) -
      (clean.endsWith('?') ? 12 : 0);
    if (rank > best.rank) best = { turn: clean, rank };
  }

  if (best.rank <= 0) return fallback;

  let chosen = best.turn;
  if (chosen.length > 200) {
    let match = { text: '', hits: 0 };
    for (const sentence of sentencesOf(chosen)) {
      const hits = terms.reduce(
        (total, term) => (sentence.toLowerCase().includes(term) ? total + 1 : total),
        0,
      );
      if (hits > match.hits) match = { text: sentence, hits };
    }
    if (match.hits >= 2) chosen = match.text;
  }

  return clip(tidy(chosen), 240);
}

export function buildLocalBrief(
  sanitizedTranscript: string,
  goals: SessionGoal[],
  telemetry: InferenceTelemetry,
  context: BriefContext,
  latencyMs: number,
): PostCallBrief {
  const company = context.company ?? 'This account';
  const contact = context.contact ?? 'the team';
  const firstName = contact.split(' ')[0] ?? contact;

  const scale = findSentence(
    sanitizedTranscript,
    ['invoices', 'volume', 'per month', 'warehouses', 'monthly'],
    'The team did not quantify volume on this call — confirm the monthly transaction count in the follow-up.',
  );
  const pain = findSentence(
    sanitizedTranscript,
    ['duplicate', 'write off', 'error', 'reconcil', 'manual', 'slipped', 'break'],
    'The core pain was not stated explicitly — probe for the single most expensive failure mode.',
  );
  const cost = findSentence(
    sanitizedTranscript,
    ['week', 'close', 'cost', 'hours', 'days', 'refund'],
    'Cost impact needs a concrete number — ask for annualized spend or hours per month.',
  );
  const decision = findSentence(
    sanitizedTranscript,
    ['budget', 'capex', 'approve', 'finance', 'marcus', 'procurement', '75k'],
    'Budget authority is unconfirmed — identify the economic buyer before proposing a pilot.',
  );
  const nextStep = findSentence(
    sanitizedTranscript,
    ['thursday', 'next step', 'questionnaire', 'scoping', 'invite', 'pilot', 'send'],
    'No next step was locked — propose a specific 30-minute working session with two dates.',
  );

  const currentStack = findSentence(
    sanitizedTranscript,
    ['netsuite', 'excel', 'docuware', 'stack', 'spreadsheet', 'sap', 'salesforce', 'hubspot', 'jira'],
    'Current stack not enumerated — map the system of record and the spreadsheet layer next call.',
  );

  const executiveSummary = [
    `Scale: ${scale}`,
    `Cost of the status quo: ${cost}`,
    `Where it breaks: ${pain}`,
    `Decision path: ${decision}`,
    `Next step: ${nextStep}`,
  ].map((line) => clip(line, 220));

  const crmFields: CrmFields = {
    painPoint: pain,
    currentStack,
    budgetAuthority: decision,
    timeline: findSentence(
      sanitizedTranscript,
      ['january', 'quarter', 'q1', 'timeline', 'thursday', 'february', 'cycle'],
      'Timeline not confirmed — anchor it to the next fiscal milestone in the follow-up.',
    ),
    nextStep,
  };

  const goalBlock = goals
    .map((goal) => `• ${goal.text} — ${goal.status.toUpperCase()}${goal.evidenceSnippet ? `: “${goal.evidenceSnippet}”` : ''}`)
    .join('\n');

  const followUpEmailDraft = [
    `Subject: Next step on duplicate invoice detection — ${company}`,
    '',
    `Hi ${firstName},`,
    '',
    `Thanks for walking me through how invoices move through ${company} today. Recapping what I heard so we are aligned:`,
    '',
    `• Volume and workflow: ${scale}`,
    `• Current cost: ${cost}`,
    `• Where it breaks: ${pain}`,
    `• Stack: ${currentStack}`,
    '',
    `You mentioned wanting proof that duplicates are caught before payment, without turning this into a long IT project — that is exactly the scope I would bring to the working session.`,
    '',
    `Proposed next step: ${nextStep}`,
    '',
    'I have also attached our security overview and SOC 2 summary so your IT lead has it ahead of time. If Thursday no longer works, send me two windows that do and I will work around them.',
    '',
    `Best,`,
    `[Your name]`,
    '',
    '— — —',
    'Session goals tracked on-device:',
    goalBlock,
  ].join('\n');

  return {
    title: `${company} — ${context.role ?? 'Discovery'} brief`,
    createdAt: new Date().toISOString(),
    sanitizedTranscript,
    rawTranscript: context.rawTranscript ?? sanitizedTranscript,
    redactionCount: context.redactionCount ?? 0,
    executiveSummary,
    goalOutcomes: goals,
    crmFields,
    followUpEmailDraft,
    telemetry,
    syncStatus: 'SAVING',
    engine: isDemoEngine ? 'DEMO_ENGINE' : 'CLOUD_GEMINI',
    company,
    contact,
    cloudLatencyMs: latencyMs,
  };
}

export function createLocalPostCallBrief(
  sanitizedTranscript: string,
  goals: SessionGoal[],
  telemetry: InferenceTelemetry,
  context: BriefContext = {},
): PostCallBrief {
  const brief = buildLocalBrief(sanitizedTranscript, goals, telemetry, context, 0);
  return { ...brief, engine: 'DEMO_ENGINE', cloudLatencyMs: 0 };
}

