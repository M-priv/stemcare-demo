/**
 * MedGemma Harness & Engine Type Definitions
 *
 * Adapted from STEMCare AI types (`apps/web/src/lib/ai/medgemma/types.ts`);
 * `MedGemmaChatMessage.redFlag` is demo-specific so the UI can flag the
 * escalation message without sniffing message text.
 */

import type { PatientCarePlan } from '../types';

export interface MedGemmaChatMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  /** Set on the deterministic emergency-escalation assistant message. */
  redFlag?: boolean;
  /** Set when the assistant redirects an off-topic or misaligned response back to intake. */
  offTrackRedirect?: boolean;
  /** Subtle focus pill text displayed below redirected assistant messages. */
  redirectBadge?: string;
  /** Structured care-plan payload sent to the patient after clinician sign-off. */
  carePlan?: PatientCarePlan;
}

export type InterviewTopic =
  | 'breathing_chest_red_flags'
  | 'neuro_severe_red_flags'
  | 'chief_complaint_onset_timeline'
  | 'chief_complaint_severity_impact'
  | 'associated_symptoms_core'
  | 'progression_modifiers'
  | 'branch_discriminators'
  | 'hydration_tolerance_if_gi'
  | 'self_care_and_response'
  | 'exposure_context'
  | 'pmh'
  | 'regular_meds'
  | 'allergies'
  | 'family_social'
  | 'broad_ros_optional';

export type InterviewTerminationReason =
  | 'hard_cap'
  | 'coverage_complete'
  | 'low_yield'
  | 'no_candidate'
  | 'red_flag'
  | 'message_loop';

export interface InterviewControlContext {
  questionsAsked: number;
  maxQuestions: number;
  selectedTopic: InterviewTopic;
  selectedTopicRationale: string;
  blockedTopics: InterviewTopic[];
  clarificationAllowedForTopic?: InterviewTopic;
  /** Present when the patient's latest message was off-track and needs clinical refocusing. */
  redirectHint?: string;
}

export interface InterviewPolicyState {
  questionsAsked: number;
  askedTopicCounts: Partial<Record<InterviewTopic, number>>;
  topicFindings?: Partial<Record<InterviewTopic, string>>;
  /** 1-based transcript index of the patient message each finding came from. */
  topicFindingIndexes?: Partial<Record<InterviewTopic, number>>;
  blockedTopics: InterviewTopic[];
  clarificationUsedTopics: InterviewTopic[];
  lowYieldStreak: number;
  noCandidateStreak: number;
  lastSelectedTopic?: InterviewTopic;
  recentTopics?: InterviewTopic[];
  terminationReason?: InterviewTerminationReason;
  /** Consecutive off-track turns used to vary redirect phrasing without burning question budget. */
  offTrackStreak?: number;
  /** Number of clinical refocus turns in this session (capped to avoid nagging). */
  sessionClinicalRefocusCount?: number;
  /** Per-topic count of clinical misalignment refocuses (capped at 1 per topic). */
  topicRefocusCounts?: Partial<Record<InterviewTopic, number>>;
}

export interface MedGemmaChatState {
  sessionId: string;
  patientName?: string;
  patientId?: string;
  /** Age/sex descriptor shown in the report header (e.g. "34 yo Female"). */
  patientMeta?: string;
  presentingComplaint: string;
  messages: MedGemmaChatMessage[];
  report: string;
  hasRedFlag: boolean;
  redFlagReason?: string;
  exchangeCount: number;
  interviewPolicy?: InterviewPolicyState;
}

export type ConditionName = 'Flu' | 'Migraine' | 'Malaria' | 'Serotonin Syndrome';

export interface SimulationConfig {
  condition: ConditionName;
  selectedSymptoms: string[];
  previousAnswers: string[];
}

export interface Hypothesis {
  id: string;
  label: string;
  rationale: string;
  supporting_evidence_refs: string[];
  confidence_bucket: 'low' | 'medium' | 'high';
  ambiguity_signals?: string[];
}

export interface DifferentialHypotheses {
  created_at: string;
  hypotheses: Hypothesis[];
  ambiguity_score: number;
  ambiguity_signals: string[];
  escalation_required: boolean;
  escalation_reason?: string;
}
