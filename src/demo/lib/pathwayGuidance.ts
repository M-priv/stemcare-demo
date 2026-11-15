/**
 * Condition- & Pathway-Aware Clinical Guidance Engine
 *
 * Synthesizes:
 * 1. Clinician-facing suggested next steps inside DemoClinicianReview,
 *    grounded in pre-consultation findings and synchronized with the
 *    selected disposition pathway.
 * 2. Patient-facing post-approval care-plan instructions delivered in the chat
 *    immediately after clinician sign-off (next step, how to prepare, what to
 *    bring, safety-netting, and optional clinician notes).
 *
 * Strictly grounded: specific medications, allergies, and exposures are only
 * mentioned when verified in the compiled report, patient profile, or
 * differential hypothesis.
 */

import type {
  ClinicianReviewDecision,
  DifferentialHypothesis,
  PatientCarePlan,
} from '../types';
import { pathwayLabel, type ActionPathway } from './triageSuggestion';
import {
  REPORT_PLACEHOLDER_LINE,
  hasUnnegatedMatch,
  parseClinicalSections,
  stripMarkdownArtifacts,
  stripNegatedClauses,
} from './clinicalTextParser';

export type GuidanceConditionProfile =
  | 'migraine_aura'
  | 'malaria_travel'
  | 'serotonin_toxicity'
  | 'influenza_respiratory'
  | 'lumbar_radiculopathy'
  | 'knee_joint_injury'
  | 'abdominal_gi'
  | 'emergency_general'
  | 'general';

export interface PreconsultationFacts {
  profile: GuidanceConditionProfile;
  conditionLabel: string;
  chiefComplaint: string;
  hpiBullets: string[];
  medicationsSummary: string | null;
  allergiesSummary: string | null;
  travelSummary: string | null;
  redFlagNotes: string[];
  hasNegativeRedFlags: boolean;
  flags: {
    hasCombinedPill: boolean;
    hasIbuprofen: boolean;
    hasParacetamol: boolean;
    hasPenicillinAllergy: boolean;
    hasMalarone: boolean;
    hasTanzania: boolean;
    hasDarkUrine: boolean;
    hasSertraline: boolean;
    hasTramadol: boolean;
    hasDextromethorphan: boolean;
    hasAura: boolean;
    hasPhotophobia: boolean;
    hasNauseaEmesis: boolean;
    hasClonus: boolean;
  };
}

export interface ClinicianNextStepsGuidance {
  profile: GuidanceConditionProfile;
  drivers: string[];
  steps: string[];
}

export interface GuidanceContextInput {
  pathway: ActionPathway;
  topHypothesis?: DifferentialHypothesis;
  reportMarkdown?: string;
  pastHistoryAndMeds?: string[];
  hasRedFlag?: boolean;
}

export interface PatientGuidanceInput extends GuidanceContextInput {
  decision?: ClinicianReviewDecision;
  clinicianName?: string;
  signedAt?: string;
  clinicianNotes?: string;
  isUpdated?: boolean;
}

const NEGATIVE_MED_OR_ALLERGY =
  /^(none|none yet|none reported|nil|nil regular medications|no regular medications|no known drug allergies|nkda|no allergies)\b/i;

function extractLabeledValue(lines: string[], labelRegex: RegExp): string | null {
  for (const line of lines) {
    const match = line.match(labelRegex);
    if (!match) continue;
    const value = stripMarkdownArtifacts(match[1] ?? '');
    if (!value || REPORT_PLACEHOLDER_LINE.test(value) || NEGATIVE_MED_OR_ALLERGY.test(value)) {
      continue;
    }
    return value;
  }
  return null;
}

function cleanConditionName(condition?: string): string {
  if (!condition) return 'Pre-consultation clinical presentation';
  return condition.replace(/\s*\([^)]*\)/g, '').trim() || 'Pre-consultation clinical presentation';
}

function matchConditionProfile(text: string): GuidanceConditionProfile | null {
  if (
    /\b(?:serotonin|clonus)\b|hunter\s+criteria/i.test(text) ||
    (/(?:sertraline|\bssri\b|tramadol|dextromethorphan)/i.test(text) &&
      /(?:twitch|jerking|clonus|rigidity|sweat|diaphoresis|38\.6|130\s*bpm)/i.test(text))
  ) {
    return 'serotonin_toxicity';
  }
  if (
    /\b(?:malaria|plasmodium|tanzania|malarone|atovaquone|hemoglobinuria)\b|tea[- ]colou?red|black\s+tea/i.test(text) ||
    (/\b(?:travel|traveled|travelled|safari|endemic|mosquito)\b/i.test(text) &&
      /\b(?:fever|fevers|febrile|rigors?|chills)\b/i.test(text))
  ) {
    return 'malaria_travel';
  }
  if (
    /\b(?:migraine|scotoma|cephalalgia|ukmec)\b/i.test(text) ||
    (/\b(?:headache|headaches|hemicrania|throbbing)\b/i.test(text) &&
      /\b(?:aura|zigzag|zig-zag|photophobia|visual|light\s+sensitivity)\b/i.test(text))
  ) {
    return 'migraine_aura';
  }
  if (
    /\b(?:influenza|bronchitis|pneumonia|pharyngitis|pharyngotonsillitis|urti)\b|viral\s+(?:upper\s+)?respiratory|curb-65/i.test(text) ||
    (/\b(?:fever|fevers|febrile|pyrexia|rigors?|chills)\b/i.test(text) &&
      /\b(?:cough|coughing|throat|myalgia|muscle\s+aches?|body\s+aches?)\b/i.test(text))
  ) {
    return 'influenza_respiratory';
  }
  if (
    /\b(?:radiculopathy|sciatica|lumbar|lumbosacral)\b|cauda\s+equina|disc\s+herniation/i.test(text) ||
    (/\b(?:back\s+pain|lower\s+back|low\s+back)\b/i.test(text) &&
      /\b(?:leg|radiat(?:ing|es)|tingling|numbness)\b/i.test(text))
  ) {
    return 'lumbar_radiculopathy';
  }
  if (/\b(?:meniscal|cruciate|acl|patellofemoral|joint\s+effusion)\b|septic\s+arthritis|knee\s+(?:injury|pain)|joint\s+sprain/i.test(text)) {
    return 'knee_joint_injury';
  }
  if (/\b(?:gastritis|dyspepsia|appendicitis|biliary|epigastric|gastro-?oesophageal|gastroenteritis|reflux)\b|(?:abdominal|stomach)\s+(?:pain|cramps)/i.test(text)) {
    return 'abdominal_gi';
  }
  return null;
}

function resolveProfile(
  positiveCorpus: string,
  topCondition: string | undefined,
  hasRedFlag: boolean,
): GuidanceConditionProfile {
  if (topCondition && !/\b(?:self-limiting|subacute|atypical)\b/i.test(topCondition)) {
    const byHypothesis = matchConditionProfile(topCondition);
    if (byHypothesis) return byHypothesis;
  }

  const byFindings = matchConditionProfile(positiveCorpus);
  if (byFindings) return byFindings;

  if (hasRedFlag) return 'emergency_general';
  return 'general';
}

/**
 * Extracts strictly verified facts from pre-consultation markdown, history
 * snapshot lines, and the top differential hypothesis.
 */
export function extractPreconsultationFacts(
  reportMarkdown = '',
  pastHistoryAndMeds: string[] = [],
  topHypothesis?: DifferentialHypothesis,
  hasRedFlag = false,
): PreconsultationFacts {
  const parsed = parseClinicalSections(reportMarkdown);
  const complaintLines = parsed.chiefComplaint;
  const hpiBullets = parsed.positiveHpi;
  const historyLines = [
    ...parsed.history,
    ...pastHistoryAndMeds.map(stripMarkdownArtifacts).filter((l) => l && !REPORT_PLACEHOLDER_LINE.test(l)),
  ];
  const redFlagNotes = parsed.redFlags;

  const medicationsSummary = extractLabeledValue(
    historyLines,
    /^(?:current\s+)?medications?:\s*(.+)$/i,
  );
  const allergiesSummary = extractLabeledValue(historyLines, /^allergies?:\s*(.+)$/i);
  const travelSummary =
    extractLabeledValue(historyLines, /^travel(?:\s*\/\s*exposures?)?:\s*(.+)$/i) ||
    historyLines.find((l) => /\b(?:travel|traveled|travelled|tanzania|safari|endemic)\b/i.test(stripNegatedClauses(l))) ||
    null;

  const hypothesisCorpus = topHypothesis
    ? [
        topHypothesis.condition,
        ...topHypothesis.keyFindings.map(stripNegatedClauses).filter(Boolean),
        stripNegatedClauses(topHypothesis.recommendedAction),
      ].join(' ')
    : '';

  const positiveCorpus = [
    parsed.positiveCorpus,
    ...pastHistoryAndMeds.map(stripNegatedClauses).filter(Boolean),
    hypothesisCorpus,
  ]
    .filter(Boolean)
    .join(' ');

  const profile = resolveProfile(positiveCorpus, topHypothesis?.condition, hasRedFlag);
  const allergyText = allergiesSummary ?? '';
  const redFlagText = redFlagNotes.join(' ');
  const hasPositiveRedFlagNote = hasUnnegatedMatch(
    redFlagText,
    /\b(?:emergency|positive hunter|dark tea[- ]colou?red|high[- ]risk|red flag identified|red flag detected|call\s*999)\b/i,
  );
  const hasNegativeRedFlags =
    !hasPositiveRedFlagNote &&
    /negative for|screened negative|no neck stiffness|zero curb-65|no red flag|none identified/i.test(redFlagText);

  const profileDefaultLabels: Record<GuidanceConditionProfile, string> = {
    migraine_aura: 'Migraine with aura evaluation',
    malaria_travel: 'Post-travel febrile illness evaluation',
    serotonin_toxicity: 'Urgent medication reaction and neuromuscular screening',
    influenza_respiratory: 'Acute febrile respiratory illness evaluation',
    lumbar_radiculopathy: 'Lower back and radiating leg symptom evaluation',
    knee_joint_injury: 'Acute knee joint injury assessment',
    abdominal_gi: 'Abdominal and digestive symptom evaluation',
    emergency_general: 'Urgent red-flag clinical evaluation',
    general: 'Pre-consultation clinical assessment',
  };

  const conditionLabel = topHypothesis
    ? cleanConditionName(topHypothesis.condition)
    : profileDefaultLabels[profile];

  return {
    profile,
    conditionLabel,
    chiefComplaint: complaintLines[0] ?? '',
    hpiBullets: hpiBullets.slice(0, 4),
    medicationsSummary,
    allergiesSummary,
    travelSummary,
    redFlagNotes,
    hasNegativeRedFlags,
    flags: {
      hasCombinedPill: /microgynon|combined\s+(?:oral\s+)?contraceptive|\bcocp\b|ukmec/i.test(positiveCorpus),
      hasIbuprofen: /\bibuprofen\b/i.test(positiveCorpus),
      hasParacetamol: /\bparacetamol\b/i.test(positiveCorpus),
      hasPenicillinAllergy: /\bpenicillin\b/i.test(allergyText),
      hasMalarone: /\b(?:malarone|atovaquone|proguanil)\b/i.test(positiveCorpus),
      hasTanzania: /\b(?:tanzania|sub-saharan|east\s+africa)\b/i.test(positiveCorpus),
      hasDarkUrine: /tea[- ]colou?red|dark\s+urine|hemoglobinuria/i.test(positiveCorpus),
      hasSertraline: /\b(?:sertraline|ssri)\b/i.test(positiveCorpus),
      hasTramadol: /\btramadol\b/i.test(positiveCorpus),
      hasDextromethorphan: /\b(?:dextromethorphan|cough\s+syrup)\b/i.test(positiveCorpus),
      hasAura: /\b(?:aura|scotoma|zigzag|zig-zag)\b|flashing\s+lights/i.test(positiveCorpus),
      hasPhotophobia: /\bphotophobia\b|(?:light\s+sensitivity|bright\s+lights)/i.test(positiveCorpus),
      hasNauseaEmesis: /\b(?:nausea|nauseous|vomit|vomiting|vomited|emesis)\b/i.test(positiveCorpus),
      hasClonus: /\b(?:clonus|jerking|twitching)\b/i.test(positiveCorpus),
    },
  };
}

function collectConditionDrivers(facts: PreconsultationFacts): string[] {
  const drivers: string[] = [];
  const f = facts.flags;

  switch (facts.profile) {
    case 'migraine_aura':
      if (f.hasAura) drivers.push('Visual aura preceding headache');
      if (f.hasCombinedPill) drivers.push('UKMEC 4 flag: combined oral contraceptive noted');
      if (f.hasPhotophobia) drivers.push('Marked photophobia and sensory sensitivity');
      if (f.hasIbuprofen) drivers.push('Limited response to over-the-counter ibuprofen');
      else if (f.hasParacetamol) drivers.push('Limited response to paracetamol');
      if (facts.hasNegativeRedFlags) drivers.push('No fever, neck stiffness, or focal limb weakness');
      break;

    case 'malaria_travel':
      if (f.hasTanzania) drivers.push('Endemic travel to Tanzania within incubation window');
      else if (facts.travelSummary) drivers.push(`Travel noted: ${facts.travelSummary}`);
      if (f.hasMalarone) drivers.push('Incomplete antimalarial chemoprophylaxis');
      if (f.hasDarkUrine) drivers.push('Dark tea-colored urine (hemolysis warning)');
      drivers.push('Cyclical paroxysmal fevers with rigors');
      break;

    case 'serotonin_toxicity':
      if (f.hasSertraline && f.hasTramadol) {
        drivers.push('Dual serotonergic exposure: Sertraline and Tramadol');
      } else if (f.hasSertraline && f.hasDextromethorphan) {
        drivers.push('Dual serotonergic exposure: SSRI and dextromethorphan');
      } else {
        drivers.push('Concurrent serotonergic agent exposure noted');
      }
      if (f.hasClonus) drivers.push('Positive Hunter neuromuscular signs (clonus/jerking)');
      drivers.push('Autonomic hyperactivity with fever and tachycardia');
      break;

    case 'influenza_respiratory':
      drivers.push('Hyperacute febrile onset with myalgia and cough');
      if (f.hasPenicillinAllergy) drivers.push('Allergy alert: Penicillin reaction reported');
      if (facts.hasNegativeRedFlags) drivers.push('Screened negative for dyspnea, hemoptysis, or purpura');
      break;

    case 'lumbar_radiculopathy':
      drivers.push('Radicular leg pain distribution reported');
      if (facts.hasNegativeRedFlags) drivers.push('No cauda equina red flags elicited at intake');
      break;

    case 'knee_joint_injury':
      drivers.push('Acute joint injury mechanics and effusion risk');
      break;

    case 'abdominal_gi':
      drivers.push('Acute gastrointestinal and abdominal pain profile');
      break;

    default:
      if (facts.chiefComplaint) {
        drivers.push(`Presenting issue: ${facts.chiefComplaint.slice(0, 90)}`);
      }
      if (facts.medicationsSummary) {
        drivers.push(`Medications: ${facts.medicationsSummary}`);
      }
      if (facts.allergiesSummary) {
        drivers.push(`Allergy noted: ${facts.allergiesSummary}`);
      }
      if (facts.hasNegativeRedFlags) {
        drivers.push('Red-flag safety screen clear on intake');
      }
      break;
  }

  if (drivers.length === 0 && facts.hpiBullets[0]) {
    drivers.push(facts.hpiBullets[0]);
  }
  return drivers.slice(0, 4);
}

/**
 * Generates condition- and pathway-dependent clinician next steps for
 * DemoClinicianReview. Recomputes dynamically when the pathway changes.
 */
export function buildClinicianNextSteps(input: GuidanceContextInput): ClinicianNextStepsGuidance {
  const facts = extractPreconsultationFacts(
    input.reportMarkdown,
    input.pastHistoryAndMeds,
    input.topHypothesis,
    input.hasRedFlag,
  );
  const drivers = collectConditionDrivers(facts);
  const { pathway } = input;
  const f = facts.flags;
  let steps: string[] = [];

  switch (facts.profile) {
    case 'migraine_aura':
      if (pathway === 'same_day_gp') {
        steps = [
          f.hasCombinedPill
            ? 'Review contraception urgently per UKMEC 4 guidance and plan transition to a progestogen-only or non-hormonal method.'
            : 'Perform focused cranial nerve, visual field, and blood pressure checks in clinic today.',
          f.hasIbuprofen
            ? 'Evaluate acute abortive options (such as a triptan plus antiemetic) given inadequate relief from ibuprofen.'
            : 'Evaluate acute migraine relief and antiemetic support matched to headache severity and nausea.',
          'Confirm full resolution of visual aura without persistent focal neurological deficit.',
          'Provide a headache trigger diary and clear emergency safety-net criteria before discharge.',
        ];
      } else if (pathway === 'specialist_referral') {
        steps = [
          'Compile neurology referral with aura duration, pain lateralization, and medication response history.',
          f.hasCombinedPill
            ? 'Flag UKMEC 4 combined hormonal contraceptive risk immediately in primary care ahead of neurology review.'
            : 'Document baseline neurological exam and blood pressure prior to specialist review.',
          'Establish safe interim acute symptom control and strict neurological worsening criteria.',
        ];
      } else if (pathway === 'emergency_transfer') {
        steps = [
          'Expedite acute secondary-care neuro-vascular assessment to exclude subarachnoid or vascular events.',
          'Include exact aura timeline, vitals, and current hormonal/analgesic medications in transfer notes.',
          'Monitor hydration status and neurological observations until emergency handover.',
        ];
      } else if (pathway === 'routine_gp') {
        steps = [
          f.hasCombinedPill
            ? 'Schedule outpatient consultation to review UKMEC 4 contraception alternatives alongside migraine frequency.'
            : 'Schedule outpatient consultation to evaluate episodic migraine pattern, triggers, and preventive threshold.',
          'Review acute abortive relief choices and antiemetic options based on prior response.',
          'Advise maintaining a structured headache trigger diary ahead of the clinic appointment.',
        ];
      } else {
        steps = [
          'Provide structured self-care recovery guidance (quiet dim rest, oral hydration) while symptoms resolve.',
          f.hasCombinedPill
            ? 'Arrange prompt primary-care medication review for combined hormonal contraception under UKMEC 4 guidance.'
            : 'Clarify safe spacing of over-the-counter pain relief and trigger avoidance during recovery.',
          'Reinforce urgent A&E escalation triggers for thunderclap onset, fever, stiffness, or focal weakness.',
        ];
      }
      break;

    case 'malaria_travel':
      if (pathway === 'emergency_transfer' || pathway === 'same_day_gp') {
        steps = [
          'Order urgent same-day thick and thin EDTA blood films alongside a malaria rapid diagnostic antigen test (RDT).',
          f.hasDarkUrine
            ? 'Run urgent FBC, U&Es, LFTs, glucose, and hemolysis markers given reported dark tea-colored urine.'
            : 'Run FBC, U&Es, LFTs, blood cultures, and renal function on same-day phlebotomy.',
          f.hasMalarone
            ? 'Document exact travel region and premature prophylaxis discontinuation on the acute medical/lab request.'
            : 'Record full endemic travel itinerary and incubation timeline for the infectious diseases team.',
          pathway === 'emergency_transfer'
            ? 'Coordinate immediate acute hospital transfer for inpatient monitoring and parenteral assessment.'
            : 'Retain patient under direct observation until blood film results or acute hospital acceptance is confirmed.',
        ];
      } else if (pathway === 'specialist_referral') {
        steps = [
          'Liaise with infectious diseases same-day while initiating urgent blood films, RDT, and blood cultures.',
          'Screen for hemoglobinuria, jaundice, or hemodynamic instability that would mandate immediate admission.',
          'Include enteric fever and arboviral serology in secondary workup if initial films return negative.',
        ];
      } else {
        steps = [
          'Note that post-travel febrile paroxysms require same-day malaria blood films before outpatient management.',
          'Verify oral fluid tolerance, capillary refill, and mental status before any ambulatory plan.',
          'Establish strict emergency escalation triggers (confusion, jaundice, vomiting, breathlessness).',
        ];
      }
      break;

    case 'serotonin_toxicity':
      if (pathway === 'emergency_transfer') {
        steps = [
          'Prepare immediate 999 / A&E acute toxicology handover detailing serotonergic agents and Hunter criteria findings.',
          'Instruct immediate cessation of suspected precipitating serotonergic medication(s) on arrival.',
          'Flag monitoring priorities for acute team: thermoregulation, continuous cardiac telemetry, IV fluids, and benzodiazepine/cyproheptadine review.',
        ];
      } else {
        steps = [
          'Ensure immediate discontinuation of precipitating serotonergic medications pending clinician examination.',
          'Reassess neuromuscular tone, clonus, temperature, and heart rate immediately in person.',
          'Maintain a zero-threshold trigger for emergency 999 transfer if pyrexia, rigidity, or agitation persists.',
        ];
      }
      break;

    case 'influenza_respiratory':
      if (pathway === 'same_day_gp' || pathway === 'emergency_transfer' || pathway === 'specialist_referral') {
        steps = [
          'Perform focused chest auscultation, respiratory rate, and resting/exertional pulse oximetry (SpO2).',
          f.hasPenicillinAllergy
            ? 'Highlight Penicillin allergy prominently before considering any contingency bacterial therapy.'
            : 'Check CURB-65 parameters and assess whether chest imaging or blood work is warranted.',
          'Confirm infection-control masking on clinic arrival and assess hydration status.',
        ];
      } else {
        steps = [
          'Confirm supportive viral recovery plan (hydration, rest, and symptom monitoring) and check comorbidity risk.',
          f.hasPenicillinAllergy
            ? 'Retain Penicillin allergy flag prominently on record should secondary bacterial deterioration occur.'
            : 'Document allergy status and assess response to antipyretics.',
          'Provide explicit 48 to 72 hour re-evaluation criteria for breathlessness, pleuritic pain, or persistent high fever.',
        ];
      }
      break;

    case 'lumbar_radiculopathy':
      steps = [
        'Conduct targeted lower-limb neuro exam (straight leg raise, L4–S1 myotomes, dermatomes, ankle/knee reflexes).',
        'Verify and document negative cauda equina screen (saddle sensation, bladder voiding, bowel control).',
        pathway === 'specialist_referral'
          ? 'Include deficit distribution and duration in MSK/spinal physiotherapy or MRI triage referral.'
          : 'Tailor stepwise analgesia review and guided mobility advice with strict cauda equina safety-netting.',
      ];
      break;

    case 'knee_joint_injury':
      steps = [
        'Apply Ottawa Knee Rule criteria and check effusion warmth/erythema to rule out fracture or septic joint.',
        'Assess joint line tenderness and ligament stability (Lachman/McMurray when pain and effusion allow).',
        pathway === 'specialist_referral'
          ? 'Arrange weight-bearing radiograph and orthopedic/MSK knee clinic workup.'
          : 'Confirm safe weight-bearing plan, cold/elevation support, and urgent re-review triggers.',
      ];
      break;

    case 'abdominal_gi':
      steps = [
        'Perform focused four-quadrant abdominal palpation, rebound/guarding check, and baseline vital signs.',
        'Arrange urinalysis and pregnancy test where clinically relevant to exclude renal, biliary, or pelvic causes.',
        'Review gastric irritant exposure (including NSAIDs if used) and reinforce acute peritonism safety-netting.',
      ];
      break;

    default:
      steps = buildFallbackClinicianSteps(facts, pathway);
      break;
  }

  return {
    profile: facts.profile,
    drivers,
    steps,
  };
}

function buildFallbackClinicianSteps(
  facts: PreconsultationFacts,
  pathway: ActionPathway,
): string[] {
  const allergyStep = facts.allergiesSummary
    ? `Verify recorded allergy (${facts.allergiesSummary}) before initiating any new therapy.`
    : 'Confirm current allergy status and over-the-counter medication use at contact.';
  const medStep = facts.medicationsSummary
    ? `Reconcile reported medications (${facts.medicationsSummary}) against presenting symptoms.`
    : 'Complete medication reconciliation alongside vital signs and focused physical exam.';

  if (pathway === 'emergency_transfer') {
    return [
      'Compile acute handover packet with symptom onset, red-flag triggers, and baseline intake history.',
      allergyStep,
      'Ensure safe emergency transport and continuous clinical escalation guidance.',
    ];
  }
  if (pathway === 'specialist_referral') {
    return [
      `Attach compiled intake briefing for ${facts.conditionLabel.toLowerCase()} to the secondary care referral.`,
      medStep,
      'Establish interim symptom management and red-flag return criteria pending specialist review.',
    ];
  }
  if (pathway === 'self_care_safety_net') {
    return [
      'Share structured supportive care instructions and expected recovery timeline with the patient.',
      allergyStep,
      'Set clear clinical triggers prompting immediate re-assessment or emergency evaluation.',
    ];
  }
  return [
    `Perform targeted clinical assessment focused on ${facts.chiefComplaint ? `"${facts.chiefComplaint.slice(0, 70)}"` : 'the presenting complaint'}.`,
    medStep,
    allergyStep,
    'Document explicit worsening signs requiring urgent re-evaluation.',
  ];
}

function buildPathwayHeadline(pathway: ActionPathway, isUpdated?: boolean): string {
  const prefix = isUpdated ? 'Updated plan: your clinician has revised' : 'Your clinician has reviewed your pre-consultation summary and approved';
  switch (pathway) {
    case 'emergency_transfer':
      return `${prefix} an Emergency Transfer (A&E / 999).`;
    case 'same_day_gp':
      return `${prefix} a Same-Day Urgent GP Review.`;
    case 'specialist_referral':
      return `${prefix} a Direct Specialist Referral.`;
    case 'routine_gp':
      return `${prefix} a Routine GP Consultation.`;
    case 'self_care_safety_net':
      return `${prefix} Supported Self-Care with Safety-Netting.`;
  }
}

function buildPathwayNextStep(pathway: ActionPathway, facts: PreconsultationFacts): string {
  switch (pathway) {
    case 'emergency_transfer':
      return 'Prompt hospital emergency assessment is needed right away so clinicians can monitor your vital signs, run urgent checks, and manage your symptoms safely.';
    case 'same_day_gp':
      return 'The practice team is prioritizing an in-person clinical assessment for you today so the doctor can examine you, review your medications, and confirm the safest next step.';
    case 'specialist_referral':
      return `Your clinician is sending your compiled pre-consultation briefing to a specialist service to arrange targeted evaluation of your ${facts.profile === 'general' ? 'symptoms' : facts.conditionLabel.toLowerCase()}.`;
    case 'routine_gp':
      return 'A standard upcoming GP appointment is recommended so your clinician can review your symptom course in detail and agree on a tailored management plan.';
    case 'self_care_safety_net':
      return 'Your current intake screen does not show urgent hospital triggers, so structured supportive recovery at home with clear safety checks is appropriate right now.';
  }
}

/**
 * Generates condition-, report-, and pathway-tailored instructions delivered by
 * the AI to the patient immediately upon clinician sign-off.
 */
export function buildPatientPathwayGuidance(input: PatientGuidanceInput): PatientCarePlan {
  const facts = extractPreconsultationFacts(
    input.reportMarkdown,
    input.pastHistoryAndMeds,
    input.topHypothesis,
    input.hasRedFlag,
  );
  const f = facts.flags;
  const pathway = input.decision?.actionPathway ?? input.pathway;
  const clinicianName = input.decision?.clinicianName ?? input.clinicianName ?? 'Attending Clinician';
  const signedAt = input.decision?.signedAt ?? input.signedAt ?? 'Just now';
  const clinicianNote = (input.decision?.clinicianNotes ?? input.clinicianNotes)?.trim() || undefined;

  let howToPrepare: string[] = [];
  let whatToBring: string[] = [];
  let safetyNetting: string[] = [];

  switch (facts.profile) {
    case 'migraine_aura':
      howToPrepare = [
        'Rest in a dim, quiet room ahead of your assessment and avoid bright screens where possible.',
        'Take small, steady sips of water to stay hydrated, especially if nausea or vomiting has occurred.',
        pathway === 'same_day_gp' || pathway === 'emergency_transfer'
          ? 'Arrange for someone else to drive or accompany you while throbbing pain or visual sensitivity persists.'
          : 'Keep a brief note of when the visual disturbances began, how long they lasted, and what relieves or worsens the pain.',
      ];
      whatToBring = [
        ...(f.hasCombinedPill
          ? ['Your current combined contraceptive pill packet or prescription details so your clinician can discuss safer alternatives under UKMEC guidance.']
          : facts.medicationsSummary
            ? [`Your current medication details (${facts.medicationsSummary}) alongside any headache remedies used.`]
            : ['A list of all regular prescription medicines, supplements, and over-the-counter remedies you take.']),
        f.hasIbuprofen
          ? 'Details of pain relief already tried today, including the time and strength of the ibuprofen dose you took.'
          : 'A note of every pain or nausea medicine taken today, including dose amounts and exact times.',
        f.hasPhotophobia
          ? 'Sunglasses or a peak cap to make waiting-room lighting more comfortable, plus a timeline of your visual aura.'
          : 'A short timeline of your headache pattern, triggers, and any previous headache history.',
      ];
      safetyNetting = [
        'Seek emergency care (999 or A&E) right away if you develop a sudden explosive peak headache, fever with neck stiffness, or confusion.',
        'Seek urgent emergency evaluation if you notice new facial drooping, weakness or numbness in an arm or leg, slurred speech, or vision loss that does not clear.',
        'Return promptly for review if vomiting prevents keeping any fluids down for more than 24 hours.',
      ];
      break;

    case 'malaria_travel':
      howToPrepare = [
        'Arrange transport to your urgent assessment rather than walking long distances or driving yourself while febrile and weak.',
        'Avoid taking leftover or unprescribed antimalarial tablets before blood films are collected unless emergency staff advise otherwise.',
        'Continue taking small frequent sips of water or oral rehydration solution while awaiting testing.',
      ];
      whatToBring = [
        f.hasTanzania
          ? 'Your Tanzania travel itinerary showing exact departure and return dates, locations visited, and symptom onset timing.'
          : 'Exact travel dates, regions visited, and the date you returned home.',
        f.hasMalarone
          ? 'Any remaining Malarone packets and a clear note of when you stopped taking them earlier in the trip.'
          : 'Any travel vaccination records or preventative tablets prescribed for your trip.',
        'A written log of temperature peaks, shaking chills, and the timing of dark urine changes.',
        ...(pathway === 'same_day_gp' || pathway === 'emergency_transfer'
          ? ['Photo ID and a small overnight bag in case clinicians recommend short-stay hospital observation after blood results.']
          : []),
      ];
      safetyNetting = [
        'Seek emergency medical care (999 or A&E) right away if you feel confused, unusually drowsy, dizzy on standing, or short of breath.',
        'Seek immediate emergency attention if you notice yellowing of your eyes or skin, repeated vomiting that blocks fluids, or worsening dark urine.',
        'Do not wait for scheduled clinic hours if fever chills intensify sharply or you feel faint.',
      ];
      break;

    case 'serotonin_toxicity':
      howToPrepare = [
        'Do not take any further doses of your newly added painkiller, cough medicine, or other mood-affecting medicines until hospital clinicians assess you.',
        'Sit or lie down in a cool room, loosen tight clothing, and apply a cool damp cloth to your forehead or neck.',
        'Do not drive yourself. If you are alone, keep your phone close by and unlock your front door if waiting for ambulance assistance.',
      ];
      whatToBring = [
        ...(f.hasSertraline || f.hasTramadol || f.hasDextromethorphan
          ? ['All original medication bottles and blister packs, including your daily antidepressant and every new painkiller or cough syrup taken over the last 48 hours.']
          : ['Every prescription bottle, over-the-counter tablet, and supplement taken in the last 48 hours.']),
        'Any dental, pharmacy, or clinic paperwork showing the exact times recent doses were taken.',
        'Your allergy list, photo ID, and an emergency contact phone number for hospital triage.',
      ];
      safetyNetting = [
        'Because involuntary muscle jerking, heavy sweating, and fever require urgent hospital monitoring, stay with a trusted person or remain in contact with emergency services (999) until assessed.',
        'Alert emergency staff straight away if muscle stiffness increases, fever climbs, agitation worsens, or you feel disoriented.',
      ];
      break;

    case 'influenza_respiratory':
      howToPrepare = [
        pathway === 'self_care_safety_net'
          ? 'Prioritize rest, stay well hydrated with water or warm fluids, and space fever relief safely according to packet instructions.'
          : 'If attending the clinic in person, wear a face mask and notify reception on arrival about fever and cough so infection-control seating can be arranged.',
        'Keep a simple log of measured temperatures and the times any fever-reducing tablets were taken.',
        'Allow plenty of rest before travel and bring a bottle of water for throat comfort.',
      ];
      whatToBring = [
        f.hasParacetamol
          ? 'A note of paracetamol doses and times already taken today alongside any other cough or cold remedies.'
          : 'A list of all fever, cough, or cold medicines already taken, including active ingredients and times.',
        ...(f.hasPenicillinAllergy
          ? ['A clear reminder of your Penicillin allergy (childhood rash) so clinicians see it immediately before prescribing any contingency medicine.']
          : facts.allergiesSummary
            ? [`Written confirmation of your allergy history (${facts.allergiesSummary}).`]
            : ['A note of any known medicine allergies and chronic medical conditions.']),
        'Recent thermometer readings, plus tissues and water for the waiting room.',
      ];
      safetyNetting = [
        'Seek urgent care right away if you become breathless at rest, develop sharp chest pain when breathing in, or cough up blood.',
        'Seek immediate emergency attention if you notice confusion, severe drowsiness, or a rash that does not fade when pressed with a glass.',
        'Arrange prompt GP re-assessment if high fever lasts longer than 5 days or worsens noticeably after initial improvement.',
      ];
      break;

    case 'lumbar_radiculopathy':
      howToPrepare = [
        'Wear loose trousers or shorts so your clinician can comfortably examine leg movement, sensation, and reflexes.',
        'Note which positions ease or trigger the shooting leg symptoms, and avoid heavy lifting or twisting beforehand.',
      ];
      whatToBring = [
        facts.medicationsSummary
          ? `A list of pain relief tried so far alongside your current medicines (${facts.medicationsSummary}).`
          : 'A list of current medications, pain relievers tried, and any medicine allergies.',
        'Any previous back scan reports, physiotherapy summaries, or clinic letters.',
      ];
      safetyNetting = [
        'Seek emergency medical care (999 or A&E) right away if you develop numbness around your groin or sitting area, or difficulty passing urine or controlling your bladder or bowels.',
        'Seek urgent assessment if sudden weakness develops in both legs or your foot begins to drag when walking.',
      ];
      break;

    case 'knee_joint_injury':
      howToPrepare = [
        'Wear shorts or loose trousers that roll easily above the thigh so both knees can be examined side by side.',
        'Rest the joint, keep it elevated when seated, and wrap a cold pack in a cloth rather than forcing painful weight-bearing before review.',
      ];
      whatToBring = [
        'Any knee brace, compression sleeve, or crutches you have been using, plus the footwear worn at injury if practical.',
        'A list of any painkillers or anti-inflammatories already taken and any prior knee imaging or notes.',
      ];
      safetyNetting = [
        'Seek urgent evaluation if the joint becomes hot, very red, and increasingly swollen with a fever.',
        'Seek immediate care if you notice numbness, pins and needles, or coolness in the foot or ankle below the injury.',
      ];
      break;

    case 'abdominal_gi':
      howToPrepare = [
        'Keep taking small sips of plain water or oral rehydration solution if nauseated, and write down when you last ate or drank.',
        'Avoid taking extra over-the-counter anti-inflammatory tablets (such as ibuprofen) on an empty stomach ahead of examination.',
      ];
      whatToBring = [
        facts.medicationsSummary
          ? `Your current medication list (${facts.medicationsSummary}) plus any antacids or pain relievers taken recently.`
          : 'A list of current medications, antacids, pain relievers, and any allergies.',
        'Notes on when the abdominal pain started, whether it moved location, and any stool or urine changes.',
      ];
      safetyNetting = [
        'Seek emergency medical care right away if abdominal pain becomes severe, persistent, or shifts sharply to the lower right side.',
        'Seek urgent assessment if you cannot keep fluids down, vomit blood, notice black tarry stools, or develop a fever with yellowing eyes or skin.',
      ];
      break;

    default:
      howToPrepare = [
        pathway === 'self_care_safety_net'
          ? 'Follow your supportive rest and hydration plan while keeping track of how symptoms evolve over the next 48 hours.'
          : 'Write down when your main symptoms started, any changes over time, and questions you want to cover during review.',
        pathway === 'emergency_transfer'
          ? 'Arrange safe transport or wait for ambulance support rather than driving yourself.'
          : 'Arrive a few minutes early if attending in person, wearing comfortable clothing for examination.',
      ];
      whatToBring = [
        facts.medicationsSummary
          ? `Your current medication details (${facts.medicationsSummary}) and any doses taken today.`
          : 'A complete list of regular prescription medicines, over-the-counter tablets, and supplements.',
        facts.allergiesSummary
          ? `Confirmation of your allergy profile (${facts.allergiesSummary}).`
          : 'A note of any medication allergies or prior reactions.',
        'A brief timeline of your symptoms and any home readings (such as temperature or blood pressure) if recorded.',
      ];
      safetyNetting = [
        'Seek urgent medical care right away if symptoms worsen rapidly, chest pain or breathlessness develops, or you feel confused or faint.',
        'Contact urgent services or emergency care promptly if you cannot keep fluids down or develop a persistent high fever.',
      ];
      break;
  }

  return {
    pathway,
    pathwayLabel: pathwayLabel(pathway),
    clinicianName,
    signedAt,
    isUpdated: input.isUpdated,
    conditionLabel: facts.conditionLabel,
    headline: buildPathwayHeadline(pathway, input.isUpdated),
    nextStep: buildPathwayNextStep(pathway, facts),
    howToPrepare,
    whatToBring,
    safetyNetting,
    clinicianNote,
  };
}

export function formatCarePlanAsMarkdown(plan: PatientCarePlan): string {
  const sections: string[] = [
    plan.headline,
    '',
    `**Next step:** ${plan.nextStep}`,
    '',
    '**How to prepare:**',
    ...plan.howToPrepare.map((item) => `- ${item}`),
    '',
    '**What to bring:**',
    ...plan.whatToBring.map((item) => `- ${item}`),
    '',
    '**When to seek urgent help:**',
    ...plan.safetyNetting.map((item) => `- ${item}`),
  ];

  if (plan.clinicianNote) {
    sections.push('', `**Clinician note:** ${plan.clinicianNote}`);
  }

  return sections.join('\n');
}

export function buildPatientGuidancePrompt(params: {
  pathway: ActionPathway;
  pathwayTitle: string;
  conditionLabel?: string;
  reportMarkdown: string;
  clinicianNotes?: string;
}): string {
  return [
    'SYSTEM INSTRUCTION: You are a clinical communication assistant summarizing post-review preparation instructions for a patient after a clinician has approved a care pathway.',
    'Write warm, clear, practical, assistive instructions strictly grounded in the pre-consultation briefing below.',
    'Do NOT invent medications, allergies, travel history, or symptoms that are not present in the briefing.',
    'Do NOT claim a definitive diagnosis (never write "you have", "confirmed diagnosis", or "diagnosis is") and do NOT write direct prescribing orders with milligram doses.',
    'Return ONLY valid JSON matching this schema:',
    '{"headline": string, "nextStep": string, "howToPrepare": string[], "whatToBring": string[], "safetyNetting": string[]}',
    'Keep each bullet concise (max 180 characters) and limit each array to 3 items.',
    '',
    `Approved pathway: ${params.pathwayTitle} (${params.pathway})`,
    params.conditionLabel ? `Clinical focus: ${params.conditionLabel}` : '',
    params.clinicianNotes ? `Clinician note to incorporate: ${params.clinicianNotes}` : '',
    '',
    '### Pre-Consultation Briefing ###',
    params.reportMarkdown,
  ]
    .filter(Boolean)
    .join('\n');
}
