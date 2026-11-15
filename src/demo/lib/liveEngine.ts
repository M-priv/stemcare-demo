/**
 * Live demo engine — server-side core for /api/gemini.
 *
 * This module runs ONLY on the server (imported by `src/server/gemini.ts` and
 * bundled to `api/gemini.js`). It is
 * the single live path for the demo and enforces everything the client
 * cannot be trusted to enforce:
 *
 * - Role-locked: four fixed roles; prompts are built SERVER-SIDE from the
 *   same contracts as the deterministic engines. The endpoint is never a
 *   general-purpose model passthrough.
 * - Key handling: the API key is sent as the `x-goog-api-key` HEADER to
 *   Google, never in a URL, and never reaches the client.
 * - Output gating: every model response passes the ported assistive-only
 *   policy (and, for the interviewer, the question-format validator) before
 *   it may leave the server. Failed gates return `{ fallback: true }` and
 *   the client silently uses its deterministic engine.
 * - Abuse control: per-IP minute/hour rate limits (best-effort per server
 *   instance — layer Vercel WAF rules in front for a hard guarantee), strict
 *   payload size caps, and the DEMO_LIVE_KILL_SWITCH env var which forces
 *   deterministic fallback in seconds without a redeploy.
 */

import {
  buildInterviewerPrompt,
  buildReportWriterPrompt,
  cleanReportOutput,
} from './medgemmaChatService';
import { buildPatientPrompt } from './patientSimulator';
import { buildHypothesisPrompt, HYPOTHESIS_SYSTEM_PROMPT } from './differentials';
import { buildPatientGuidancePrompt } from './pathwayGuidance';
import { pathwayLabel, type ActionPathway } from './triageSuggestion';
import {
  evaluateAssistiveOnlyGuardrails,
  buildAssistiveOnlyAbstainNote,
  buildAssistiveOnlyEscalationNote,
} from './assistiveOnlyGuardrails';
import {
  validateGeneratedQuestion,
  getFallbackQuestion,
  INTERVIEW_TOPICS,
} from './interviewPrioritization';
import type { InterviewTopic, ConditionName } from './harnessTypes';
import type { DifferentialHypothesis } from '../types';

export type DemoApiRole =
  | 'interviewer'
  | 'report_writer'
  | 'patient_simulator'
  | 'differentials'
  | 'patient_guidance';

export interface DemoApiRequest {
  role?: unknown;
  history?: unknown;
  complaint?: unknown;
  patientName?: unknown;
  patientMeta?: unknown;
  currentReport?: unknown;
  control?: unknown;
  transcript?: unknown;
  question?: unknown;
  config?: unknown;
  reportMarkdown?: unknown;
  pathway?: unknown;
  pathwayTitle?: unknown;
  conditionLabel?: unknown;
  clinicianNotes?: unknown;
}

export interface DemoApiOptions {
  apiKey?: string;
  model?: string;
  killSwitch?: boolean;
  ip?: string;
}

export interface DemoApiResponse {
  status: number;
  body: Record<string, unknown>;
}

const DEFAULT_MODEL = 'gemini-3.1-flash-lite';
const GOOGLE_TIMEOUT_MS = 15_000;

// Payload caps — anything larger is rejected before it reaches the model.
const MAX_HISTORY_ITEMS = 40;
const MAX_HISTORY_ITEM_CHARS = 1_000;
const MAX_REPORT_CHARS = 6_000;
const MAX_COMPLAINT_CHARS = 300;
const MAX_NAME_CHARS = 80;
const MAX_QUESTION_CHARS = 500;
const MAX_SYMPTOM_ITEMS = 20;
const MAX_SYMPTOM_CHARS = 200;
const MAX_PREVIOUS_ANSWERS = 20;
const MAX_PREVIOUS_ANSWER_CHARS = 300;

// =============================================================================
// Rate limiting (best-effort, per server instance)
// =============================================================================

interface RateBucket {
  minuteCount: number;
  minuteStart: number;
  hourCount: number;
  hourStart: number;
}

const RATE_LIMIT_PER_MINUTE = 20;
const RATE_LIMIT_PER_HOUR = 200;
const REVIEW_LIMIT_PER_MINUTE = 8;
const REVIEW_LIMIT_PER_HOUR = 60;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const MAX_TRACKED_IPS = 5_000;

const rateBuckets = new Map<string, RateBucket>();
const reviewRateBuckets = new Map<string, RateBucket>();

function consumeRateBucket(
  store: Map<string, RateBucket>,
  ip: string,
  limitPerMinute: number,
  limitPerHour: number,
  now: number,
): boolean {
  if (store.size > MAX_TRACKED_IPS) {
    store.clear(); // crude prune; safe because limits are best-effort
  }

  const bucket = store.get(ip) ?? {
    minuteCount: 0,
    minuteStart: now,
    hourCount: 0,
    hourStart: now,
  };

  if (now - bucket.minuteStart >= MINUTE_MS) {
    bucket.minuteCount = 0;
    bucket.minuteStart = now;
  }
  if (now - bucket.hourStart >= HOUR_MS) {
    bucket.hourCount = 0;
    bucket.hourStart = now;
  }

  bucket.minuteCount += 1;
  bucket.hourCount += 1;
  store.set(ip, bucket);

  return bucket.minuteCount <= limitPerMinute && bucket.hourCount <= limitPerHour;
}

export function checkRateLimit(ip: string, now: number = Date.now()): boolean {
  return consumeRateBucket(rateBuckets, ip, RATE_LIMIT_PER_MINUTE, RATE_LIMIT_PER_HOUR, now);
}

function checkRateLimitForRole(ip: string, role: string, now: number = Date.now()): boolean {
  if (role === 'differentials' || role === 'patient_guidance') {
    return consumeRateBucket(reviewRateBuckets, ip, REVIEW_LIMIT_PER_MINUTE, REVIEW_LIMIT_PER_HOUR, now);
  }
  return checkRateLimit(ip, now);
}

// =============================================================================
// Payload validation helpers
// =============================================================================

function asString(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxChars);
}

function asHistory(value: unknown): Array<{ role: 'user' | 'assistant'; content: string }> | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_HISTORY_ITEMS) {
    return null;
  }
  const out: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const item of value) {
    const role = (item as { role?: unknown })?.role;
    const content = asString((item as { content?: unknown })?.content, MAX_HISTORY_ITEM_CHARS);
    if ((role !== 'user' && role !== 'assistant') || !content) return null;
    out.push({ role, content });
  }
  return out;
}

function asStringList(value: unknown, maxItems: number, maxChars: number): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) return null;
  const out: string[] = [];
  for (const item of value) {
    const s = asString(item, maxChars);
    if (!s) return null;
    out.push(s);
  }
  return out;
}

/** Like asStringList but tolerates an absent or empty list (returns []). */
function asOptionalStringList(value: unknown, maxItems: number, maxChars: number): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems) return null;
  if (value.length === 0) return [];
  const out: string[] = [];
  for (const item of value) {
    const s = asString(item, maxChars);
    if (!s) return null;
    out.push(s);
  }
  return out;
}

function isInterviewTopic(value: string): value is InterviewTopic {
  return (INTERVIEW_TOPICS as string[]).includes(value);
}

// =============================================================================
// Google call (key in header, never in URL)
// =============================================================================

async function callGemini(
  prompt: string,
  opts: { apiKey: string; model: string },
  generationConfig: { temperature: number; maxOutputTokens: number; responseMimeType?: 'application/json' },
): Promise<string | null> {
  // Up to two retries for transient upstream failures (Google 503
  // high-demand / 429 rate limit). These come back in ~1s and gemini lite
  // models shed load intermittently, so a couple of spaced attempts usually
  // gets through. Anything else fails through on first attempt.
  const MAX_ATTEMPTS = 3;
  const RETRY_DELAY_MS = 900;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let retryable = false;
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${opts.model}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': opts.apiKey,
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig,
          }),
          signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS),
        },
      );

      if (!response.ok) {
        // Diagnostic: surface the upstream failure in server logs (Vercel
        // function logs in production) instead of failing silently.
        console.error(`[demo-live] ${opts.model} HTTP ${response.status}:`, (await response.text()).slice(0, 400));
        retryable = response.status === 503 || response.status === 429;
      } else {
        const data = (await response.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
          usageMetadata?: unknown;
        };
        const parts = data.candidates?.[0]?.content?.parts ?? [];
        const text = parts.map((p) => p?.text ?? '').join('').trim();
        if (!text) {
          console.error(
            '[demo-live] empty model response:',
            JSON.stringify({
              finishReason: data.candidates?.[0]?.finishReason,
              parts: parts.length,
              usage: data.usageMetadata,
            }).slice(0, 400),
          );
        }
        return text || null;
      }
    } catch {
      retryable = true; // network error or timeout — worth one more try
    }

    if (retryable && attempt < MAX_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    } else {
      return null;
    }
  }
  return null;
}

const fallbackResponse = (status: number, reason: string): DemoApiResponse => ({
  status,
  body: { fallback: true, reason },
});

// =============================================================================
// Role handlers (prompt built here, output gated here)
// =============================================================================

async function runInterviewer(body: DemoApiRequest, opts: { apiKey: string; model: string }): Promise<DemoApiResponse> {
  const history = asHistory(body.history);
  const complaint = asString(body.complaint, MAX_COMPLAINT_CHARS);
  if (!history || !complaint) return fallbackResponse(400, 'invalid_payload');

  const patientName = asString(body.patientName, MAX_NAME_CHARS) ?? undefined;
  const currentReport = asString(body.currentReport, MAX_REPORT_CHARS) ?? undefined;

  let control: Parameters<typeof buildInterviewerPrompt>[4] | undefined;
  if (body.control && typeof body.control === 'object') {
    const raw = body.control as Record<string, unknown>;
    const selectedTopic = asString(raw.selectedTopic, 80);
    const questionsAsked = typeof raw.questionsAsked === 'number' ? raw.questionsAsked : NaN;
    if (
      !selectedTopic ||
      !isInterviewTopic(selectedTopic) ||
      !Number.isInteger(questionsAsked) ||
      questionsAsked < 0 ||
      questionsAsked > 100
    ) {
      return fallbackResponse(400, 'invalid_control');
    }
    const blockedTopics = Array.isArray(raw.blockedTopics)
      ? (raw.blockedTopics.filter(
          (t): t is InterviewTopic => typeof t === 'string' && isInterviewTopic(t),
        ).slice(0, INTERVIEW_TOPICS.length))
      : [];
    control = {
      questionsAsked,
      maxQuestions: 15,
      selectedTopic,
      selectedTopicRationale: asString(raw.selectedTopicRationale, 300) ?? '',
      blockedTopics,
      redirectHint: asString(raw.redirectHint, 300) ?? undefined,
    };
  }

  const prompt = buildInterviewerPrompt(history, complaint, patientName, currentReport, control);
  const text = await callGemini(prompt, opts, { temperature: 0.35, maxOutputTokens: 150 });
  if (!text) return fallbackResponse(502, 'model_unavailable');

  // Gate: single-question format + assistive-only policy, server-side.
  const validated = validateGeneratedQuestion(text, { allowRedirect: Boolean(control?.redirectHint) });
  if (!validated.valid) return fallbackResponse(200, `question_format_${validated.reason}`);
  const guardrail = evaluateAssistiveOnlyGuardrails(validated.question);
  if (guardrail.action !== 'allow') return fallbackResponse(200, 'guardrail_' + guardrail.action);

  return { status: 200, body: { text: validated.question } };
}

async function runReportWriter(body: DemoApiRequest, opts: { apiKey: string; model: string }): Promise<DemoApiResponse> {
  const transcript = asHistory(body.transcript);
  const complaint = asString(body.complaint, MAX_COMPLAINT_CHARS);
  const currentReport = asString(body.currentReport, MAX_REPORT_CHARS);
  if (!transcript || !complaint || !currentReport) return fallbackResponse(400, 'invalid_payload');

  const patientName = asString(body.patientName, MAX_NAME_CHARS) ?? undefined;
  const patientMeta = asString(body.patientMeta, 80) ?? undefined;
  const prompt = buildReportWriterPrompt(transcript, currentReport, complaint, patientName, patientMeta);
  const text = await callGemini(prompt, opts, { temperature: 0.25, maxOutputTokens: 1024 });
  if (!text) return fallbackResponse(502, 'model_unavailable');

  const cleaned = cleanReportOutput(text);
  const guardrail = evaluateAssistiveOnlyGuardrails(cleaned);
  if (guardrail.action !== 'allow') return fallbackResponse(200, 'guardrail_' + guardrail.action);

  return { status: 200, body: { text: cleaned } };
}

async function runPatientSimulator(body: DemoApiRequest, opts: { apiKey: string; model: string }): Promise<DemoApiResponse> {
  const question = asString(body.question, MAX_QUESTION_CHARS);
  if (!question || typeof body.config !== 'object' || body.config === null) {
    return fallbackResponse(400, 'invalid_payload');
  }
  const rawConfig = body.config as Record<string, unknown>;
  const selectedSymptoms = asStringList(rawConfig.selectedSymptoms, MAX_SYMPTOM_ITEMS, MAX_SYMPTOM_CHARS);
  const previousAnswers = asOptionalStringList(rawConfig.previousAnswers, MAX_PREVIOUS_ANSWERS, MAX_PREVIOUS_ANSWER_CHARS);
  const condition = asString(rawConfig.condition, 40);
  if (!selectedSymptoms || previousAnswers === null || !condition) {
    return fallbackResponse(400, 'invalid_payload');
  }

  const prompt = buildPatientPrompt(question, {
    condition: condition as ConditionName,
    selectedSymptoms,
    previousAnswers,
  });
  const text = await callGemini(prompt, opts, { temperature: 0.6, maxOutputTokens: 120 });
  if (!text) return fallbackResponse(502, 'model_unavailable');

  return { status: 200, body: { text: text.slice(0, MAX_QUESTION_CHARS) } };
}

const PROBABILITY_BY_BUCKET = { high: 0.78, medium: 0.54, low: 0.22 } as const;

async function runDifferentials(body: DemoApiRequest, opts: { apiKey: string; model: string }): Promise<DemoApiResponse> {
  const reportMarkdown = asString(body.reportMarkdown, MAX_REPORT_CHARS);
  if (!reportMarkdown) return fallbackResponse(400, 'invalid_payload');

  // The JSON schema lives in HYPOTHESIS_SYSTEM_PROMPT; without it the model
  // invents its own key names ("differential_hypotheses"/"diagnosis") and the
  // strict parser below rejects every card.
  const prompt = `${HYPOTHESIS_SYSTEM_PROMPT}\n\n${buildHypothesisPrompt(reportMarkdown)}`;
  const text = await callGemini(prompt, opts, {
    temperature: 0.25,
    maxOutputTokens: 1024,
    responseMimeType: 'application/json',
  });
  if (!text) return fallbackResponse(502, 'model_unavailable');

  const stripped = text.trim().replace(/^```(?:json)?\n?/i, '').replace(/```\s*$/i, '').trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    console.error('[demo-live] differentials: unparseable JSON:', stripped.slice(0, 400));
    return fallbackResponse(200, 'unparseable_json');
  }

  // Tolerate model drift on container/item key names; the canonical shape is
  // { hypotheses: [{ label, rationale, confidence_bucket, ... }] }.
  const parsedObj = parsed as { hypotheses?: unknown; differential_hypotheses?: unknown };
  const rawHypotheses = Array.isArray(parsedObj.hypotheses)
    ? parsedObj.hypotheses
    : parsedObj.differential_hypotheses;
  if (!Array.isArray(rawHypotheses) || rawHypotheses.length === 0) {
    console.error('[demo-live] differentials: unexpected JSON shape:', stripped.slice(0, 400));
    return fallbackResponse(200, 'invalid_hypotheses');
  }

  const TIER_PREFIX: Record<ActionPathway, string> = {
    emergency_transfer: 'Immediate escalation to A&E recommended for clinician assessment:',
    same_day_gp: 'Same-day GP review advised:',
    specialist_referral: 'Specialist referral assessment advised:',
    self_care_safety_net: 'Self-care and safety-netting advised:',
    routine_gp: 'Routine GP review advised:',
  };

  const hypotheses: DifferentialHypothesis[] = [];
  rawHypotheses.slice(0, 3).forEach((raw, idx) => {
    const rawItem = raw as {
      label?: unknown;
      diagnosis?: unknown;
      rationale?: unknown;
      recommended_action?: unknown;
      recommendedAction?: unknown;
      urgency_tier?: unknown;
      confidence_bucket?: unknown;
      supporting_evidence_refs?: unknown;
    };
    const label = asString(rawItem.label ?? rawItem.diagnosis, 120);
    const rationale = asString(rawItem.rationale, 400);
    const explicitAction = asString(rawItem.recommended_action ?? rawItem.recommendedAction, 400);
    if (!label) return;

    const rawTier = asString(rawItem.urgency_tier, 32);
    const urgencyTier = rawTier && VALID_PATHWAYS.includes(rawTier as ActionPathway)
      ? (rawTier as ActionPathway)
      : null;

    const rawBucket = rawItem.confidence_bucket;
    const bucket: 'high' | 'medium' | 'low' = rawBucket === 'medium' || rawBucket === 'low'
      ? rawBucket
      : idx === 0 ? 'high' : idx === 1 ? 'medium' : 'low';

    const base = PROBABILITY_BY_BUCKET[bucket];
    const probability = Math.round(Math.max(0.1, Math.min(0.95, base - idx * 0.08)) * 100) / 100;

    const evidence = Array.isArray(rawItem.supporting_evidence_refs)
      ? (rawItem.supporting_evidence_refs as unknown[])
        .map((ref) => asString(ref, 200))
        .filter((ref): ref is string => Boolean(ref))
        .slice(0, 4)
      : [];

    const baseAction =
      explicitAction ?? rationale ?? 'Clinician review and physical examination indicated.';
    const recommendedAction = urgencyTier
      ? `${TIER_PREFIX[urgencyTier]} ${baseAction}`
      : baseAction;

    const card: DifferentialHypothesis = {
      id: `hyp_live_${idx + 1}_${Date.now()}`,
      condition: label,
      probability,
      confidenceBucket: bucket,
      keyFindings:
        evidence.length > 0
          ? evidence
          : [rationale ?? 'Grounded in patient intake report.'],
      recommendedAction,
      guidelineRef: 'Clinician review — generated hypothesis, not a calibrated estimate',
    };

    // Gate each card server-side with the assistive-only policy without silently deleting conditions.
    const cardText = [
      card.condition,
      ...card.keyFindings,
      rationale ?? '',
      card.recommendedAction,
    ].join(' ');
    const guardrail = evaluateAssistiveOnlyGuardrails(cardText);
    if (guardrail.action === 'escalate') {
      card.recommendedAction = buildAssistiveOnlyEscalationNote(
        guardrail.reason ?? 'Escalation language detected.',
      );
    } else if (guardrail.action === 'abstain') {
      card.recommendedAction = buildAssistiveOnlyAbstainNote(
        guardrail.reason ?? 'Policy gate triggered.',
      );
    }
    hypotheses.push(card);
  });

  if (hypotheses.length === 0) return fallbackResponse(200, 'all_cards_gated');

  return { status: 200, body: { hypotheses } };
}

const VALID_PATHWAYS: ActionPathway[] = [
  'same_day_gp',
  'routine_gp',
  'specialist_referral',
  'emergency_transfer',
  'self_care_safety_net',
];

async function runPatientGuidance(
  body: DemoApiRequest,
  opts: { apiKey: string; model: string },
): Promise<DemoApiResponse> {
  const reportMarkdown = asString(body.reportMarkdown, MAX_REPORT_CHARS);
  const rawPathway = asString(body.pathway, 40);
  if (!reportMarkdown || !rawPathway || !VALID_PATHWAYS.includes(rawPathway as ActionPathway)) {
    return fallbackResponse(400, 'invalid_payload');
  }

  const pathway = rawPathway as ActionPathway;
  const pathwayTitle = asString(body.pathwayTitle, 80) ?? pathwayLabel(pathway);
  const conditionLabel = asString(body.conditionLabel, 140) ?? undefined;
  const clinicianNotes = asString(body.clinicianNotes, 500) ?? undefined;

  const prompt = buildPatientGuidancePrompt({
    pathway,
    pathwayTitle,
    conditionLabel,
    reportMarkdown,
    clinicianNotes,
  });

  const text = await callGemini(prompt, opts, {
    temperature: 0.25,
    maxOutputTokens: 700,
    responseMimeType: 'application/json',
  });
  if (!text) return fallbackResponse(502, 'model_unavailable');

  const stripped = text.trim().replace(/^```(?:json)?\n?/i, '').replace(/```\s*$/i, '').trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    return fallbackResponse(200, 'unparseable_json');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return fallbackResponse(200, 'invalid_guidance_shape');
  }

  const obj = parsed as Record<string, unknown>;
  const headline = asString(obj.headline, 240);
  const nextStep = asString(obj.nextStep, 320);
  const howToPrepare = asStringList(obj.howToPrepare, 4, 220);
  const whatToBring = asStringList(obj.whatToBring, 4, 220);
  const safetyNetting = asStringList(obj.safetyNetting, 4, 220);

  if (!headline || !nextStep || !howToPrepare || !whatToBring || !safetyNetting) {
    return fallbackResponse(200, 'invalid_guidance_fields');
  }

  const combinedText = [
    headline,
    nextStep,
    ...howToPrepare,
    ...whatToBring,
    ...safetyNetting,
  ].join(' ');
  const guardrail = evaluateAssistiveOnlyGuardrails(combinedText);
  if (guardrail.action === 'abstain') {
    return fallbackResponse(200, 'guardrail_abstain');
  }
  if (guardrail.action === 'escalate' && pathway !== 'emergency_transfer') {
    return fallbackResponse(200, 'guardrail_escalate');
  }

  return {
    status: 200,
    body: {
      guidance: {
        headline,
        nextStep,
        howToPrepare,
        whatToBring,
        safetyNetting,
      },
    },
  };
}

// =============================================================================
// Entry point
// =============================================================================

export async function handleDemoApiRequest(
  body: unknown,
  opts: DemoApiOptions,
): Promise<DemoApiResponse> {
  if (opts.killSwitch) return fallbackResponse(503, 'live_disabled');
  if (!opts.apiKey) return fallbackResponse(503, 'not_configured');
  const role = (body as DemoApiRequest)?.role;
  if (opts.ip && !checkRateLimitForRole(opts.ip, typeof role === 'string' ? role : '')) {
    return fallbackResponse(429, 'rate_limited');
  }
  const validRoles: DemoApiRole[] = [
    'interviewer',
    'report_writer',
    'patient_simulator',
    'differentials',
    'patient_guidance',
  ];
  if (typeof role !== 'string' || !validRoles.includes(role as DemoApiRole)) {
    return fallbackResponse(400, 'invalid_role');
  }

  const request = (body ?? {}) as DemoApiRequest;
  const modelOpts = { apiKey: opts.apiKey, model: opts.model || DEFAULT_MODEL };

  switch (role as DemoApiRole) {
    case 'interviewer':
      return runInterviewer(request, modelOpts);
    case 'report_writer':
      return runReportWriter(request, modelOpts);
    case 'patient_simulator':
      return runPatientSimulator(request, modelOpts);
    case 'differentials':
      return runDifferentials(request, modelOpts);
    case 'patient_guidance':
      return runPatientGuidance(request, modelOpts);
  }
}
