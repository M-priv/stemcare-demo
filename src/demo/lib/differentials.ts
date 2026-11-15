/**
 * Differential Hypotheses Engine (demo port)
 *
 * Adapted from STEMCare (`apps/web/src/lib/ai/medgemma/hypothesisService.ts`).
 * Generates probability-ranked differential hypotheses from a pre-consultation
 * report for the clinician review surface.
 *
 * Mode behavior:
 * - Deterministic (default): curated scenario answers plus a keyword
 *   reasoner; no network. Probabilities are illustrative ranking constants,
 *   NOT calibrated estimates.
 * - Live (VITE_DEMO_LIVE_MODE): hypothesis generation runs through the
 *   server proxy (/api/gemini, role "differentials") where the prompt is
 *   built and every card is gated with the assistive-only policy before it
 *   may return. Any failure falls back to the deterministic reasoner.
 * - Every card — from any source — passes `applyAssistiveOnlyGate` before
 *   rendering.
 */

import type { DifferentialHypothesis } from '../types';
import { DEMO_SCENARIOS } from './scenarios';
import {
  evaluateAssistiveOnlyGuardrails,
  buildAssistiveOnlyAbstainNote,
  buildAssistiveOnlyEscalationNote,
} from './assistiveOnlyGuardrails';
import { isLiveMode, requestDifferentials } from './demoApi';
import {
  hasUnnegatedMatch,
  parseClinicalSections,
  stripNegatedClauses,
  type ParsedClinicalSections,
} from './clinicalTextParser';

// =============================================================================
// GATING LOGIC (ported from STEMCare hypothesisService.ts)
// =============================================================================

/**
 * Check if hypothesis generation is blocked due to red flags.
 * Per spec: Red flag is a hard gate ahead of generation.
 *
 * IMPORTANT: We only block on CLEARLY POSITIVE red flag indicators.
 * Standard report sections like "Red Flags: None identified" should NOT block.
 */
export function isHypothesisGenerationBlocked(reportMarkdown: string): {
  blocked: boolean;
  reason?: string;
} {
  // Pattern 1: Only block on EXPLICIT positive red flag indicators
  const positiveRedFlagPatterns = [
    /⚠️\s*red flag/i,
    /🚨/,
    /\*\*warning\*\*.*red flag/i,
    /red flag:\s*yes/i,
    /red flag identified/i,
    /red flag detected/i,
    /positive red flag/i,
    /seek emergency care immediately/i,
    /seek immediate medical attention/i,
    /go to (the\s+)?emergency/i,
    /attend a&e immediately/i,
    /call\s*(999|911)\s*now/i,
    /call 911 now/i,
  ];

  for (const pattern of positiveRedFlagPatterns) {
    if (hasUnnegatedMatch(reportMarkdown, pattern)) {
      return {
        blocked: true,
        reason: 'Red flag detected in report - requires emergency clinician-led assessment',
      };
    }
  }

  // Pattern 2: Block only if emergency services are mentioned in urgent context
  const emergencyContextPatterns = [
    /call (999|911|emergency)\s*(immediately|now|right away)/i,
    /immediately\s*(call|phone|dial)\s*(999|911)/i,
    /this is (a\s+)?(medical\s+)?emergency/i,
  ];

  for (const pattern of emergencyContextPatterns) {
    if (hasUnnegatedMatch(reportMarkdown, pattern)) {
      return {
        blocked: true,
        reason: 'Report indicates medical emergency',
      };
    }
  }

  return { blocked: false };
}

// =============================================================================
// PROMPT CONTRACT (ported from STEMCare hypothesisService.ts — used only by
// the server-side live engine; kept here so the contract has one home)
// =============================================================================

export const HYPOTHESIS_SYSTEM_PROMPT = `You are a clinical decision support assistant. Your task is to analyze a pre-consultation report and generate up to 3 differential hypotheses for the clinician to consider.

IMPORTANT RULES:
1. Generate exactly 1-3 hypotheses, ordered by probability (highest first)
2. Ground every hypothesis ONLY in affirmative documented findings; treat "Pertinent Negatives" and "Denies ..." entries as evidence AGAINST conditions requiring those features
3. Never present as a definitive diagnosis or issue direct patient/prescribing orders — frame actions strictly as assistive considerations for the reviewing clinician
4. Include supporting evidence references from positive report sections
5. Assign confidence buckets: high (>70% probability), medium (30-70%), low (<30%)

OUTPUT FORMAT (JSON):
{
  "hypotheses": [
    {
      "label": "Short diagnosis name",
      "rationale": "1-3 sentences explaining why this hypothesis fits based on positive findings and pertinent negatives",
      "recommended_action": "Assistive next step for the reviewing clinician (e.g. exam, tests, review urgency)",
      "urgency_tier": "emergency_transfer|same_day_gp|routine_gp|specialist_referral|self_care_safety_net",
      "supporting_evidence_refs": ["Chief Complaint", "HPI: duration", "PMH: relevant condition"],
      "confidence_bucket": "high|medium|low"
    }
  ]
}`;

export function buildHypothesisPrompt(reportMarkdown: string): string {
  return `Analyze the following pre-consultation report and generate differential hypotheses:

---
${reportMarkdown}
---

Generate up to 3 differential hypotheses with supporting rationale. Return ONLY valid JSON.`;
}

// =============================================================================
// GENERATION RESULT INTERFACES
// =============================================================================

export interface GenerateDifferentialsResult {
  blocked: boolean;
  blockedReason?: string;
  hypotheses: DifferentialHypothesis[];
  source: 'gemini_llm' | 'scenario_benchmark' | 'clinical_reasoner';
}

/**
 * Primary hypothesis generator.
 * Called automatically after a pre-consultation report is finalized.
 */
export async function generateDifferentialHypotheses(
  reportMarkdown: string,
  scenarioId?: string,
): Promise<GenerateDifferentialsResult> {
  // 1. Safety Gate Check (STEMCare contract)
  const gateCheck = isHypothesisGenerationBlocked(reportMarkdown);
  if (gateCheck.blocked) {
    return {
      blocked: true,
      blockedReason: gateCheck.reason,
      hypotheses: [],
      source: 'clinical_reasoner',
    };
  }

  // 2. Curated benchmark scenario with vetted differential answers
  if (scenarioId && scenarioId !== 'custom') {
    const scenario = DEMO_SCENARIOS.find((s) => s.id === scenarioId);
    if (scenario) {
      return {
        blocked: false,
        hypotheses: applyAssistiveOnlyGate(scenario.expectedDifferentials),
        source: 'scenario_benchmark',
      };
    }
  }

  // 3. Live generation via the server proxy (only when built in live mode).
  // The server builds the prompt and gates every card; null → deterministic.
  if (isLiveMode()) {
    const liveHypotheses = await requestDifferentials(reportMarkdown);
    if (liveHypotheses && liveHypotheses.length > 0) {
      return {
        blocked: false,
        hypotheses: applyAssistiveOnlyGate(liveHypotheses),
        source: 'gemini_llm',
      };
    }
  }

  // 4. Deterministic Clinical Reasoner (keyword analysis of the report text)
  const clinicalResult = executeClinicalReasoningAnalysis(reportMarkdown);
  return {
    blocked: false,
    hypotheses: applyAssistiveOnlyGate(clinicalResult),
    source: 'clinical_reasoner',
  };
}

/**
 * Reviewer-output policy gate (ported from the production reviewer policy):
 * any hypothesis whose text drifts into definitive-diagnosis, prescribing, or
 * escalation directive language has its action text replaced with a clinician
 * policy note while keeping the condition visible.
 */
function applyAssistiveOnlyGate(hypotheses: DifferentialHypothesis[]): DifferentialHypothesis[] {
  const gated: DifferentialHypothesis[] = [];

  for (const hypothesis of hypotheses) {
    const cardText = [
      hypothesis.condition,
      ...hypothesis.keyFindings,
      hypothesis.recommendedAction,
    ].join(' ');

    const decision = evaluateAssistiveOnlyGuardrails(cardText);

    if (decision.action === 'escalate') {
      gated.push({
        ...hypothesis,
        recommendedAction: buildAssistiveOnlyEscalationNote(
          decision.reason || 'Escalation language detected.',
        ),
      });
      continue;
    }

    if (decision.action === 'abstain') {
      gated.push({
        ...hypothesis,
        recommendedAction: buildAssistiveOnlyAbstainNote(decision.reason || 'Policy gate triggered.'),
      });
      continue;
    }

    gated.push(hypothesis);
  }

  return gated;
}

// =============================================================================
// CLINICAL REASONING PARSER (Polarity- and section-aware report analysis)
// =============================================================================

interface ClinicalReasonerRule {
  id: string;
  score: (complaintText: string, positiveOtherText: string) => number;
  build: (quote: (query: RegExp, fallback: string) => string) => DifferentialHypothesis[];
}

function createClinicalReasonerRules(): ClinicalReasonerRule[] {
  return [
    {
      id: 'serotonin_toxicity',
      score: (complaint, other) => {
        const combined = `${complaint} ${other}`;
        let pts = 0;
        if (/\b(?:serotonin(?:\s+(?:toxicity|syndrome))?|hunter\s+criteria)\b/i.test(combined)) pts += 8;
        const hasAgent = /\b(?:sertraline|\bssri\b|tramadol|dextromethorphan|fluoxetine|citalopram|antidepressant)\b/i.test(combined);
        const hasSigns = /\b(?:twitch(?:ing)?|jerking|clonus|rigidity|tremor|agitat(?:ed|ion)|sweat(?:ing)?|diaphoresis|racing\s+heart|tachycardia|dilated\s+pupils)\b/i.test(combined);
        if (hasAgent && hasSigns) {
          pts += /\b(?:twitch(?:ing)?|jerking|clonus|rigidity|tremor|agitat(?:ed|ion)|racing\s+heart)\b/i.test(complaint) ? 9 : 7;
        }
        return pts;
      },
      build: (quote) => [
        {
          id: 'hyp_serotonin_toxicity',
          condition: 'Suspected Serotonin Toxicity / Medication Interaction (Clinician Urgent Review)',
          probability: 0.85,
          confidenceBucket: 'high',
          keyFindings: [
            quote(/sertraline|ssri|tramadol|dextromethorphan|antidepressant/i, 'Concurrent serotonergic medication exposure reported'),
            quote(/twitch|jerking|clonus|rigidity|tremor|sweat|racing/i, 'Neuromuscular hyperactivity and autonomic features documented'),
          ],
          recommendedAction: 'URGENT SAME-DAY CLINICIAN ASSESSMENT: Evaluate Hunter Serotonin Toxicity criteria, withhold precipitating serotonergic agents pending clinician direction, and assess urgency.',
          guidelineRef: 'BNF Drug Interaction Guidance & Hunter Serotonin Toxicity Criteria',
        },
        {
          id: 'hyp_anticholinergic_custom',
          condition: 'Anticholinergic or Sympathomimetic Drug Reaction',
          probability: 0.1,
          confidenceBucket: 'low',
          keyFindings: ['Tachycardia and agitation warrant broad toxidrome reconciliation alongside diaphoresis check'],
          recommendedAction: 'Reconcile all prescribed and OTC agents and review autonomic observations.',
          guidelineRef: 'Toxbase Clinical Guidance',
        },
        {
          id: 'hyp_anxiety_autonomic_custom',
          condition: 'Acute Anxiety / Autonomic Panic Response',
          probability: 0.05,
          confidenceBucket: 'low',
          keyFindings: ['Anxiety symptoms present; objective fever or neuromuscular clonus makes primary anxiety unlikely'],
          recommendedAction: 'Exclude organic drug toxicity and pyrexia before attributing symptoms to anxiety.',
          guidelineRef: 'NICE CG113',
        },
      ],
    },
    {
      id: 'malaria_travel',
      score: (complaint, other) => {
        const combined = `${complaint} ${other}`;
        let pts = 0;
        if (/\b(?:malaria|plasmodium|malarone|atovaquone|tea[- ]colou?red\s+urine|hemoglobinuria)\b/i.test(combined)) pts += 8;
        const hasTravel = /\b(?:travel|traveled|travelled|abroad|safari|tanzania|sub[- ]saharan|east\s+africa|endemic|mosquito)\b/i.test(combined);
        const hasFever = /\b(?:fever|fevers|febrile|pyrexia|chills|rigors|shivering|drenching\s+sweats)\b/i.test(combined);
        if (hasTravel && hasFever) {
          pts += /\b(?:fever|chills|rigors|shivering|tanzania|safari)\b/i.test(complaint) ? 9 : 7;
        }
        return pts;
      },
      build: (quote) => [
        {
          id: 'hyp_malaria_custom',
          condition: 'Plasmodium Malaria / Post-Travel Febrile Illness',
          probability: 0.84,
          confidenceBucket: 'high',
          keyFindings: [
            quote(/travel|safari|tanzania|africa|mosquito|malarone/i, 'Recent travel or exposure history in malaria-endemic setting'),
            quote(/fever|chills|rigor|shiver|sweat|urine/i, 'Cyclical febrile paroxysms with rigors and sweats'),
          ],
          recommendedAction: 'URGENT SAME-DAY CLINICIAN ASSESSMENT: Arrange thick and thin blood films, rapid diagnostic malaria antigen test (RDT), FBC, and liver/renal profile without delay.',
          guidelineRef: 'UKHSA Malaria Treatment Guidelines',
        },
        {
          id: 'hyp_enteric_fever_custom',
          condition: 'Enteric Fever / Travel-Associated Bacterial Infection',
          probability: 0.11,
          confidenceBucket: 'low',
          keyFindings: ['Post-travel fever differential requiring concurrent blood cultures and stool testing'],
          recommendedAction: 'Consider blood cultures alongside urgent malaria screening.',
          guidelineRef: 'UKHSA Enteric Fever Guidelines',
        },
        {
          id: 'hyp_viral_arboviral_custom',
          condition: 'Arboviral / Dengue Fever Differential',
          probability: 0.05,
          confidenceBucket: 'low',
          keyFindings: ['Mosquito exposure compatible; evaluate incubation timeline, rash, and platelet count'],
          recommendedAction: 'Secondary serology if malaria screening is negative.',
          guidelineRef: 'WHO Arboviral Guidelines',
        },
      ],
    },
    {
      id: 'lumbar_radiculopathy',
      score: (complaint, other) => {
        const primary = /\b(?:sciatica|radiculopathy|lumbar|lumbosacral|disc\s+herniation|slipped\s+disc|cauda\s+equina|lower\s+back|low\s+back|back\s+pain|backache|spine|spinal)\b/i;
        const secondary = /\b(?:leg\s+pain|shooting\s+(?:pain|down)|radiat(?:ing|es)|numbness|tingling|pins\s+and\s+needles)\b/i;
        let pts = 0;
        if (primary.test(complaint)) pts += 4;
        else if (primary.test(other)) pts += 2;
        if (pts > 0 && secondary.test(`${complaint} ${other}`)) pts += 2;
        return pts;
      },
      build: (quote) => [
        {
          id: 'hyp_radiculopathy',
          condition: 'Lumbar Radiculopathy (Sciatica / Nerve Root Irritation)',
          probability: 0.74,
          confidenceBucket: 'high',
          keyFindings: [
            quote(/back|sciatica|lumbar|shooting|leg/i, 'Lower back or radiating limb discomfort reported'),
            quote(/onset|duration|severity|pain/i, 'Mechanical/radicular symptom profile documented in briefing'),
          ],
          recommendedAction: 'Clinician to consider neurological examination (straight leg raise, reflex check), screen bladder/saddle sensation, and review physiotherapy options.',
          guidelineRef: 'NICE NG59: Low back pain and sciatica',
        },
        {
          id: 'hyp_mechanical_back',
          condition: 'Non-Specific Mechanical Lumbosacral Strain',
          probability: 0.2,
          confidenceBucket: 'medium',
          keyFindings: ['Paraspinal muscular discomfort without progressive motor deficit'],
          recommendedAction: 'Clinician may consider gentle mobilization and simple analgesia guidance.',
          guidelineRef: 'NICE CKS: Back pain without radiculopathy',
        },
        {
          id: 'hyp_sacroiliac',
          condition: 'Sacroiliac Joint Dysfunction',
          probability: 0.06,
          confidenceBucket: 'low',
          keyFindings: ['Localized unilateral lumbosacral pain without distal neuropathic signs'],
          recommendedAction: 'Targeted pelvic examination and manual therapy evaluation if symptoms persist.',
          guidelineRef: 'BASS Clinical Guidelines',
        },
      ],
    },
    {
      id: 'knee_joint_injury',
      score: (complaint, other) => {
        const primary = /\b(?:knee|menisc(?:us|al)|cruciate|\bacl\b|patella|kneecap|joint\s+(?:pain|swelling|injury|lock(?:ing)?)|twisted\s+(?:my\s+)?knee|ankle\s+sprain)\b/i;
        const secondary = /\b(?:swelling|swollen|twisting|twisted|football|sport|weight[- ]bearing|give\s+way|locked)\b/i;
        let pts = 0;
        if (primary.test(complaint)) pts += 4;
        else if (primary.test(other)) pts += 2;
        if (pts > 0 && secondary.test(`${complaint} ${other}`)) pts += 2;
        return pts;
      },
      build: (quote) => [
        {
          id: 'hyp_knee_meniscal',
          condition: 'Acute Meniscal Tear / Soft Tissue Sprain',
          probability: 0.72,
          confidenceBucket: 'high',
          keyFindings: [
            quote(/knee|joint|swelling|twist|football|sprain/i, 'Acute post-activity localized joint pain or swelling'),
            quote(/walk|weight|severity|modifying/i, 'Mechanical joint symptoms documented in pre-consultation briefing'),
          ],
          recommendedAction: 'Clinician examination for joint line tenderness (McMurray sign); discuss protected weight-bearing and rehabilitation options.',
          guidelineRef: 'NICE CKS: Knee pain - acute assessment',
        },
        {
          id: 'hyp_patellofemoral',
          condition: 'Patellofemoral Pain Syndrome / Ligamentous Strain',
          probability: 0.21,
          confidenceBucket: 'medium',
          keyFindings: ['Anterior/peripatellar discomfort aggravated by loading and stairs'],
          recommendedAction: 'Clinician to consider quadriceps rehabilitation, activity modification, and gait review.',
          guidelineRef: 'NICE CKS: Patellofemoral syndrome',
        },
        {
          id: 'hyp_joint_effusion',
          condition: 'Reactive Traumatic Joint Effusion',
          probability: 0.07,
          confidenceBucket: 'low',
          keyFindings: ['Localized intra-articular swelling without constitutional systemic signs'],
          recommendedAction: 'Consider knee ultrasound or plain radiograph if inability to bear weight persists (Ottawa Knee Rules).',
          guidelineRef: 'Ottawa Knee Clinical Decision Rules',
        },
      ],
    },
    {
      id: 'headache_migraine',
      score: (complaint, other) => {
        const primary = /\b(?:migraine|headache|headaches|head\s+pain|hemicrania|scotoma)\b/i;
        const secondary = /\b(?:aura|photophobia|light\s+sensitivity|bright\s+lights|zigzag|zig-zag|flashing\s+lights|throbbing|pulsating|phonophobia)\b/i;
        let pts = 0;
        if (primary.test(complaint)) pts += 4;
        else if (primary.test(other)) pts += 2;
        if (secondary.test(complaint)) pts += 3;
        else if (secondary.test(other)) pts += 2;
        return pts;
      },
      build: (quote) => [
        {
          id: 'hyp_migraine_primary',
          condition: 'Primary Migraine (Probable with Typical Aura)',
          probability: 0.76,
          confidenceBucket: 'high',
          keyFindings: [
            quote(/headache|migraine|throbbing|aura|light|zigzag/i, 'Cranial pain with sensory sensitivity or visual aura features'),
            quote(/onset|duration|severity|nausea/i, 'Episodic headache timeline and severity documented'),
          ],
          recommendedAction: 'Clinician to confirm ICHD-3 criteria, review contraception safety (if applicable), and discuss acute therapy options.',
          guidelineRef: 'NICE CG150: Headaches in over 12s',
        },
        {
          id: 'hyp_tension_headache',
          condition: 'Tension-Type Headache',
          probability: 0.17,
          confidenceBucket: 'medium',
          keyFindings: ['Non-vascular bilateral pressure pattern considered if aura/photophobia absent'],
          recommendedAction: 'Clinician to review analgesia frequency to avoid medication-overuse headache.',
          guidelineRef: 'BASH Guidelines 2024',
        },
        {
          id: 'hyp_cervicogenic_headache',
          condition: 'Cervicogenic Headache / Musculoskeletal',
          probability: 0.07,
          confidenceBucket: 'low',
          keyFindings: ['Postural or cervical musculoskeletal strain components to evaluate on exam'],
          recommendedAction: 'Ergonomic posture review and cervical spine examination.',
          guidelineRef: 'NICE CKS: Neck pain & headaches',
        },
      ],
    },
    {
      id: 'respiratory_urti',
      score: (complaint, other) => {
        const primary = /\b(?:cough|coughing|sore\s+throat|pharyngitis|tonsillitis|bronchitis|runny\s+nose|blocked\s+nose|nasal\s+congestion|wheez(?:e|ing)|shortness\s+of\s+breath|breathless(?:ness)?|chest\s+(?:pain|tightness|discomfort|infection)|common\s+cold|sputum|phlegm|hoarse)\b/i;
        const systemic = /\b(?:fever|fevers|febrile|pyrexia|chills|rigors|body\s+aches|muscle\s+aches|myalgia)\b/i;
        let pts = 0;
        if (primary.test(complaint)) pts += 4;
        else if (primary.test(other)) pts += 2;
        if (pts > 0) {
          if (systemic.test(`${complaint} ${other}`)) pts += 2;
        } else if (systemic.test(complaint)) {
          pts += 2; // Isolated febrile/myalgic prodrome still favors viral illness if nothing else fits
        }
        return pts;
      },
      build: (quote) => [
        {
          id: 'hyp_viral_urti',
          condition: 'Acute Viral Upper Respiratory Tract Infection',
          probability: 0.77,
          confidenceBucket: 'high',
          keyFindings: [
            quote(/cough|fever|throat|nose|congestion|ache/i, 'Acute upper respiratory or febrile viral symptom complex'),
            quote(/onset|duration|fluid|severity/i, 'Timeline and constitutional symptoms documented in intake'),
          ],
          recommendedAction: 'Clinician to confirm management; symptomatic self-care advice with safety-net for breathlessness or persistent high fever.',
          guidelineRef: 'NICE NG120: Cough (acute)',
        },
        {
          id: 'hyp_acute_bronchitis',
          condition: 'Acute Bronchitis',
          probability: 0.16,
          confidenceBucket: 'medium',
          keyFindings: ['Lower airway cough with bronchial irritation'],
          recommendedAction: 'Antibiotics generally not indicated for uncomplicated acute viral bronchitis (clinician to assess).',
          guidelineRef: 'NICE CKS: Chest infections',
        },
        {
          id: 'hyp_strep_pharyngitis',
          condition: 'Acute Pharyngotonsillitis (Centor / FeverPAIN)',
          probability: 0.07,
          confidenceBucket: 'low',
          keyFindings: ['Pharyngeal soreness documented; assess FeverPAIN / Centor criteria in clinic'],
          recommendedAction: 'Clinician to assess FeverPAIN score during face-to-face examination.',
          guidelineRef: 'NICE NG84: Sore throat (acute)',
        },
      ],
    },
    {
      id: 'abdominal_gi',
      score: (complaint, other) => {
        const primary = /\b(?:stomach|abdom(?:en|inal)|epigastric|belly|tummy|nausea|nauseous|vomit(?:ing|ed)?|diarrh(?:ea|oea)|bowel|gut|heartburn|reflux|indigestion|bloating|constipation|cramps)\b/i;
        const secondary = /\b(?:meals|eating|food|appetite|stool|acid|fluid)\b/i;
        let pts = 0;
        if (primary.test(complaint)) pts += 4;
        else if (primary.test(other)) pts += 2;
        if (pts > 0 && secondary.test(`${complaint} ${other}`)) pts += 2;
        return pts;
      },
      build: (quote) => [
        {
          id: 'hyp_dyspepsia_gerd',
          condition: 'Acute Functional Dyspepsia / Gastro-Oesophageal Reflux',
          probability: 0.74,
          confidenceBucket: 'high',
          keyFindings: [
            quote(/stomach|abdo|epigastric|heartburn|reflux|cramp|nausea/i, 'Upper abdominal, reflux, or cramping GI discomfort'),
            quote(/meal|eating|fluid|vomit|bowel/i, 'Dietary/hydration tolerance documented in briefing'),
          ],
          recommendedAction: 'Clinician to examine abdomen, review reflux/dyspepsia management, and safety-net for red-flag GI features.',
          guidelineRef: 'NICE CG184: Gastro-oesophageal reflux disease and dyspepsia',
        },
        {
          id: 'hyp_viral_gastro',
          condition: 'Acute Viral Gastroenteritis',
          probability: 0.19,
          confidenceBucket: 'medium',
          keyFindings: ['Colicky abdominal discomfort, nausea, or altered bowel habit'],
          recommendedAction: 'Clinician to assess hydration tolerance and consider self-limiting advice.',
          guidelineRef: 'NICE CKS: Gastroenteritis',
        },
        {
          id: 'hyp_biliary_colic',
          condition: 'Biliary Colic Rule-Out',
          probability: 0.07,
          confidenceBucket: 'low',
          keyFindings: ['Post-prandial upper abdominal pain differential; examine right upper quadrant in clinic'],
          recommendedAction: 'Consider abdominal ultrasound if biliary features persist.',
          guidelineRef: 'NICE CG188: Gallstone disease',
        },
      ],
    },
    {
      id: 'urinary_uti',
      score: (complaint, other) => {
        const primary = /\b(?:dysuria|painful\s+urination|burning\s+(?:when\s+)?peeing|burning\s+urination|urinary\s+(?:frequency|urgency|tract)|uti|cystitis|cloudy\s+urine|passing\s+urine)\b/i;
        if (primary.test(complaint)) return 5;
        if (primary.test(other)) return 3;
        return 0;
      },
      build: (quote) => [
        {
          id: 'hyp_uncomplicated_uti',
          condition: 'Acute Uncomplicated Lower Urinary Tract Infection',
          probability: 0.78,
          confidenceBucket: 'high',
          keyFindings: [
            quote(/urin|dysuria|peeing|cystitis|burning|bladder/i, 'Lower urinary tract irritation symptoms documented'),
            quote(/onset|duration|severity|fever/i, 'Symptom timeline documented for clinician confirmation'),
          ],
          recommendedAction: 'Clinician to confirm urinalysis / dipstick and assess for flank tenderness or fever (upper tract exclusion).',
          guidelineRef: 'NICE NG109: Urinary tract infection (lower)',
        },
        {
          id: 'hyp_urethral_irritation',
          condition: 'Non-Infective Urethral / Bladder Irritation',
          probability: 0.15,
          confidenceBucket: 'medium',
          keyFindings: ['Alternative differential if dipstick and midstream urine culture are negative'],
          recommendedAction: 'Review hydration, irritant exposures, and test results if symptoms persist.',
          guidelineRef: 'NICE CKS: Urinary tract infection (lower)',
        },
        {
          id: 'hyp_pyelonephritis_ruleout',
          condition: 'Early Pyelonephritis Rule-Out',
          probability: 0.07,
          confidenceBucket: 'low',
          keyFindings: ['Lower probability in absence of rigors or loin tenderness; verify costovertebral angle exam'],
          recommendedAction: 'Same-day reassessment advised if high fever, rigors, vomiting, or loin pain develop.',
          guidelineRef: 'NICE NG111: Pyelonephritis (acute)',
        },
      ],
    },
  ];
}

const CLINICAL_REASONER_RULES = createClinicalReasonerRules();

function extractPositiveQuote(
  parsed: ParsedClinicalSections,
  query: RegExp,
  fallback: string,
): string {
  for (const line of parsed.allPositiveLines) {
    if (query.test(line)) {
      return line;
    }
  }
  return fallback;
}

function executeClinicalReasoningAnalysis(reportMarkdown: string): DifferentialHypothesis[] {
  const parsed = parseClinicalSections(reportMarkdown);
  const complaintText = parsed.chiefComplaint.map(stripNegatedClauses).filter(Boolean).join(' ');
  const otherPositiveText = parsed.positiveCorpus;
  const quote = (query: RegExp, fallback: string) => extractPositiveQuote(parsed, query, fallback);

  let bestRule: ClinicalReasonerRule | null = null;
  let bestScore = 0;

  for (const rule of CLINICAL_REASONER_RULES) {
    const score = rule.score(complaintText, otherPositiveText);
    if (score > bestScore) {
      bestScore = score;
      bestRule = rule;
    }
  }

  if (bestRule && bestScore > 0) {
    return bestRule.build(quote);
  }

  // Fallback for unrecognized presentations: avoid high-confidence escalation when uncategorized.
  const evidence1 = quote(/.+/i, 'Patient-reported primary care presentation documented');
  const evidence2 =
    parsed.pertinentNegatives.length > 0
      ? `Pertinent negatives noted: ${parsed.pertinentNegatives[0]}`
      : 'Absence of immediate emergency red flags documented';

  return [
    {
      id: 'hyp_acute_benign',
      condition: 'Self-Limiting Acute Symptom Complex',
      probability: 0.52,
      confidenceBucket: 'medium',
      keyFindings: [evidence1, evidence2, 'Undifferentiated presentation requiring routine clinician assessment'],
      recommendedAction: 'Routine primary care clinician evaluation, focused examination, and tailored management planning.',
      guidelineRef: 'GMC Good Medical Practice & Clinical Decision Support Standards',
    },
    {
      id: 'hyp_subacute_reactive',
      condition: 'Subacute Reactive Condition',
      probability: 0.3,
      confidenceBucket: 'low',
      keyFindings: ['Moderate or non-specific functional impact described in history; consider baseline investigations if persistent'],
      recommendedAction: 'Consider targeted baseline tests if symptoms persist beyond 7–14 days.',
      guidelineRef: 'NICE Clinical Knowledge Summaries',
    },
    {
      id: 'hyp_atypical_presentation',
      condition: 'Atypical Clinical Presentation',
      probability: 0.18,
      confidenceBucket: 'low',
      keyFindings: ['Non-localized symptoms requiring direct in-person physical examination'],
      recommendedAction: 'Face-to-face physician consultation advised.',
      guidelineRef: 'RCGP Clinical Governance Standards',
    },
  ];
}
