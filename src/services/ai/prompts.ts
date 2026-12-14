import type { SessionGoal } from '../../types/session';
import type { BriefContext } from './types';

export function buildGoalPrompt(transcript: string, goals: SessionGoal[]): string {
  const pending = goals.filter((goal) => goal.status !== 'covered');
  return [
    'You are PulseBrief, an on-device meeting co-pilot running Gemini Nano.',
    'You receive a rolling transcript window and a list of session goals.',
    'For every goal that the transcript now evidences, return an updated status.',
    'Rules:',
    '- "covered" only when the transcript contains concrete evidence (a number, named owner, or explicit commitment).',
    '- "partial" when the topic was addressed but details are missing.',
    '- Never downgrade a goal that is already covered.',
    '- evidenceSnippet must be a verbatim quote, <= 25 words.',
    'Respond with ONE raw JSON object only. Do NOT use markdown code blocks. Keep values under 18 words.',
    'Return exactly this shape:',
    '{"updates":[{"id":"goal-1","status":"covered","evidenceSnippet":"..."}]}',
    '',
    `GOALS:\n${pending.map((goal) => `- ${goal.id}: ${goal.text} (current: ${goal.status})`).join('\n')}`,
    '',
    `TRANSCRIPT:\n${transcript}`,
  ].join('\n');
}

export function buildNudgePrompt(transcript: string, goals: SessionGoal[]): string {
  return [
    'You are PulseBrief, an on-device real-time sales/interview co-pilot.',
    'Read the last few transcript turns and decide whether the interviewer should ask ONE sharper follow-up right now.',
    'Nudge when: (a) the guest gave a hedged or vague answer without numbers, (b) an important question was left shallow, or (c) a session goal was touched but not evidenced.',
    'Do NOT nudge when the answer was concrete, or when the last turn was the interviewer speaking.',
    'The suggested question must be specific, under 30 words, and reference what the guest just said.',
    'Respond with ONE raw JSON object only. Do NOT use markdown code blocks. Keep values under 18 words.',
    '{"shouldNudge":true,"triggerType":"VAGUE_ANSWER|UNANSWERED_QUESTION|FOLLOW_UP_OPPORTUNITY","detectedContext":"<=25 word quote of the vague answer","suggestedQuestion":"..."}',
    '',
    `OPEN GOALS:\n${goals.filter((goal) => goal.status !== 'covered').map((goal) => `- ${goal.text}`).join('\n') || '- none'}`,
    '',
    `TRANSCRIPT:\n${transcript}`,
  ].join('\n');
}

export function buildPiiPrompt(transcript: string): string {
  return [
    'You are the privacy gate inside PulseBrief, running entirely on-device with Gemini Nano.',
    'The transcript below already had obvious emails, phone numbers and IDs masked.',
    'List anything personal that is STILL readable: email addresses (also spoken, like "sam at mail dot com"),',
    'phone numbers (also spoken digit by digit), street addresses, account, customer, policy or employee numbers.',
    'Copy each item exactly as it is written in the transcript. Do not rewrite or summarise the transcript.',
    'Respond with JSON only: {"items":[{"text":"exact words","type":"EMAIL|PHONE|ADDRESS|ID"}]}',
    'If nothing is left, respond with {"items":[]}',
    '',
    `TRANSCRIPT:\n${transcript}`,
  ].join('\n');
}

export function buildSynthesisPrompt(
  transcript: string,
  goals: SessionGoal[],
  context: BriefContext,
): string {
  const company = context.company ?? 'This account';
  return [
    `You are a senior revenue analyst writing a post-call brief for ${company}.`,
    'The transcript has already been sanitized on-device: [REDACTED_*] placeholders are privacy markers, not missing data.',
    'Write for a busy account executive. Be specific, quote numbers from the transcript, never invent facts.',
    'Respond with JSON only:',
    '{',
    '  "title": "<=90 chars",',
    '  "executiveSummary": ["5 bullets, each <=28 words, specific and non-overlapping"],',
    '  "crmFields": {',
    '    "painPoint": "...", "currentStack": "...", "budgetAuthority": "...", "timeline": "...", "nextStep": "..."',
    '  },',
    '  "followUpEmailDraft": "full email with Subject line, greeting, 3 short paragraphs or bullets, and a clear ask"',
    '}',
    '',
    `GOAL OUTCOMES:\n${goals.length
      ? goals.map((goal) => `- ${goal.text} => ${goal.status}${goal.evidenceSnippet ? ` ("${goal.evidenceSnippet}")` : ''}`).join('\n')
      : '- Open call with no preset goals. Derive the brief, CRM fields, and email solely from transcript evidence.'}`,
    '',
    `SANITIZED TRANSCRIPT:\n${transcript}`,
  ].join('\n');
}
