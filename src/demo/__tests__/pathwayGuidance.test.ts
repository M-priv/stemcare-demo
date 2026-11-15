// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  buildClinicianNextSteps,
  buildPatientPathwayGuidance,
  extractPreconsultationFacts,
  formatCarePlanAsMarkdown,
} from '../lib/pathwayGuidance';
import { DEMO_SCENARIOS } from '../lib/scenarios';
import { evaluateAssistiveOnlyGuardrails } from '../lib/assistiveOnlyGuardrails';
import { suggestTriage, type ActionPathway } from '../lib/triageSuggestion';
import { DemoClinicianReview } from '../components/DemoClinicianReview';
import { DemoChatMessage } from '../components/DemoChatMessage';
import type { ClinicianReviewDecision, DifferentialHypothesis } from '../types';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function scenarioReport(scenarioId: string): {
  reportMarkdown: string;
  pastHistoryAndMeds: string[];
  topHypothesis: DifferentialHypothesis;
  hasRedFlag: boolean;
} {
  const s = DEMO_SCENARIOS.find((item) => item.id === scenarioId)!;
  const reportMarkdown = [
    '## Chief Complaint',
    s.initialComplaint,
    '',
    '## History of Present Illness',
    ...s.turns.map((t, i) => `- ${t.reportAddition.bullet} [[${i + 1}]]`),
    '',
    '## Relevant Medical History',
    `- **Medications**: ${s.patientProfile.regularMeds}`,
    `- **Allergies**: ${s.patientProfile.allergies}`,
    `- **Conditions**: ${s.patientProfile.pastHistory}`,
    '',
    '## Red Flags',
    s.turns.find((t) => t.reportAddition.section === 'Red Flags')?.reportAddition.bullet ?? 'Screening completed.',
  ].join('\n');

  const pastHistoryAndMeds = [
    `Known conditions: ${s.patientProfile.pastHistory}`,
    `Current medications: ${s.patientProfile.regularMeds}`,
    `Allergies: ${s.patientProfile.allergies}`,
  ];

  return {
    reportMarkdown,
    pastHistoryAndMeds,
    topHypothesis: s.expectedDifferentials[0],
    hasRedFlag: Boolean(s.triggersRedFlag),
  };
}

let mountedContainers: HTMLDivElement[] = [];

afterEach(() => {
  for (const c of mountedContainers) {
    c.remove();
  }
  mountedContainers = [];
});

describe('pathwayGuidance — condition & pre-consultation grounding', () => {
  it('generates condition-specific clinician next steps and patient guidance across all 4 curated scenarios', () => {
    const migraine = scenarioReport('migraine_aura');
    const migraineSteps = buildClinicianNextSteps({
      pathway: suggestTriage(migraine.topHypothesis, migraine.hasRedFlag).pathway,
      ...migraine,
    });
    expect(migraineSteps.drivers.join(' ')).toContain('UKMEC 4');
    expect(migraineSteps.steps.join(' ')).toMatch(/contraception|UKMEC 4/i);

    const migrainePatient = buildPatientPathwayGuidance({
      pathway: 'same_day_gp',
      ...migraine,
    });
    expect(migrainePatient.howToPrepare.join(' ')).toMatch(/dim|quiet room|hydrated/i);
    expect(migrainePatient.whatToBring.join(' ')).toMatch(/contraceptive/i);
    expect(migrainePatient.whatToBring.join(' ')).toMatch(/ibuprofen/i);

    const malaria = scenarioReport('malaria_travel');
    const malariaSteps = buildClinicianNextSteps({
      pathway: 'same_day_gp',
      ...malaria,
    });
    expect(malariaSteps.drivers.join(' ')).toContain('Tanzania');
    expect(malariaSteps.steps.join(' ')).toMatch(/thick and thin.*blood films/i);
    expect(malariaSteps.steps.join(' ')).toMatch(/tea-colored urine/i);

    const malariaPatient = buildPatientPathwayGuidance({
      pathway: 'same_day_gp',
      ...malaria,
    });
    expect(malariaPatient.howToPrepare.join(' ')).toMatch(/Avoid taking leftover/i);
    expect(malariaPatient.whatToBring.join(' ')).toMatch(/Tanzania/i);
    expect(malariaPatient.whatToBring.join(' ')).toMatch(/Malarone/i);

    const flu = scenarioReport('influenza');
    const fluSteps = buildClinicianNextSteps({
      pathway: 'self_care_safety_net',
      ...flu,
    });
    expect(fluSteps.drivers.join(' ')).toContain('Penicillin');
    expect(fluSteps.steps.join(' ')).toMatch(/Penicillin allergy/i);

    const fluPatient = buildPatientPathwayGuidance({
      pathway: 'same_day_gp',
      ...flu,
    });
    expect(fluPatient.howToPrepare.join(' ')).toMatch(/face mask/i);
    expect(fluPatient.whatToBring.join(' ')).toMatch(/Penicillin allergy/i);

    const serotonin = scenarioReport('serotonin_syndrome');
    const serotoninSteps = buildClinicianNextSteps({
      pathway: 'emergency_transfer',
      ...serotonin,
    });
    expect(serotoninSteps.drivers.join(' ')).toContain('Sertraline');
    expect(serotoninSteps.steps.join(' ')).toMatch(/999|A&E|toxicology/i);

    const serotoninPatient = buildPatientPathwayGuidance({
      pathway: 'emergency_transfer',
      ...serotonin,
    });
    expect(serotoninPatient.howToPrepare.join(' ')).toMatch(/Do not take any further doses/i);
    expect(serotoninPatient.whatToBring.join(' ')).toMatch(/original medication bottles/i);
  });

  it('strictly grounds references and never invents unmentioned medications or allergies', () => {
    const customReport = [
      '## Chief Complaint',
      'Throbbing headache on one side with flashing zigzag lights [[1]]',
      '',
      '## History of Present Illness',
      '- **Onset**: Started 3 hours ago [[2]]',
      '- **Severity**: Not yet discussed',
      '',
      '## Relevant Medical History',
      '- **Medications**: None [[3]]',
      '- **Allergies**: NKDA [[4]]',
      '',
      '## Red Flags',
      'Negative for neck stiffness or weakness [[5]]',
    ].join('\n');

    const facts = extractPreconsultationFacts(customReport, []);
    expect(facts.flags.hasCombinedPill).toBe(false);
    expect(facts.flags.hasIbuprofen).toBe(false);
    expect(facts.flags.hasPenicillinAllergy).toBe(false);
    expect(facts.medicationsSummary).toBeNull();
    expect(facts.allergiesSummary).toBeNull();

    const steps = buildClinicianNextSteps({
      pathway: 'same_day_gp',
      reportMarkdown: customReport,
    });
    expect(steps.drivers.join(' ')).not.toContain('UKMEC');
    expect(steps.drivers.join(' ')).not.toContain('[[1]]');
    expect(steps.steps.join(' ')).not.toMatch(/Microgynon|UKMEC|ibuprofen/i);

    const patient = buildPatientPathwayGuidance({
      pathway: 'same_day_gp',
      reportMarkdown: customReport,
    });
    expect(patient.whatToBring.join(' ')).not.toMatch(/Microgynon|contraceptive|ibuprofen|Penicillin/i);
    expect(patient.whatToBring.join(' ')).not.toContain('Not yet discussed');
  });

  it('dynamically changes clinician next steps and patient guidance when the pathway changes', () => {
    const migraine = scenarioReport('migraine_aura');
    const pathways: ActionPathway[] = [
      'same_day_gp',
      'specialist_referral',
      'routine_gp',
      'self_care_safety_net',
      'emergency_transfer',
    ];

    const stepSets = pathways.map((pathway) =>
      buildClinicianNextSteps({ pathway, ...migraine }).steps.join(' '),
    );
    expect(new Set(stepSets).size).toBe(5);

    const specialistPatient = buildPatientPathwayGuidance({
      pathway: 'specialist_referral',
      ...migraine,
    });
    expect(specialistPatient.headline).toContain('Direct Specialist Referral');
    expect(specialistPatient.nextStep).toMatch(/specialist service/i);

    const selfCarePatient = buildPatientPathwayGuidance({
      pathway: 'self_care_safety_net',
      ...migraine,
    });
    expect(selfCarePatient.headline).toContain('Supported Self-Care');
    expect(selfCarePatient.nextStep).toMatch(/supportive recovery at home/i);
  });

  it('handles custom red-flag early terminations when hypotheses are empty and custom clinical conditions', () => {
    const emergencyCustomReport = [
      '## Chief Complaint',
      'Sudden crushing central chest pain radiating to jaw [[1]]',
      '## Relevant Medical History',
      '- **Medications**: Aspirin 75mg',
      '- **Allergies**: Latex',
      '## Red Flags',
      'EMERGENCY: Acute coronary symptoms requiring immediate hospital transfer.',
    ].join('\n');

    const redFlagSteps = buildClinicianNextSteps({
      pathway: 'emergency_transfer',
      topHypothesis: undefined,
      reportMarkdown: emergencyCustomReport,
      hasRedFlag: true,
    });
    expect(redFlagSteps.profile).toBe('emergency_general');
    expect(redFlagSteps.steps.join(' ')).toMatch(/handover|Latex|transport/i);

    const sciaticaReport = [
      '## Chief Complaint',
      'Lower back pain shooting down the left leg with tingling [[1]]',
      '## Red Flags',
      'Screened negative for bladder or bowel changes [[3]]',
    ].join('\n');
    const sciaticaPlan = buildPatientPathwayGuidance({
      pathway: 'routine_gp',
      reportMarkdown: sciaticaReport,
      clinicianNotes: 'Bring MRI disc from 2024 if available.',
      isUpdated: true,
    });
    expect(sciaticaPlan.isUpdated).toBe(true);
    expect(sciaticaPlan.clinicianNote).toBe('Bring MRI disc from 2024 if available.');
    expect(sciaticaPlan.howToPrepare.join(' ')).toMatch(/loose trousers|shorts/i);
    expect(sciaticaPlan.safetyNetting.join(' ')).toMatch(/bladder|bowel|groin/i);
  });

  it('complies with assistive-only guardrails across all scenarios and pathways', () => {
    const standardPathways: ActionPathway[] = [
      'same_day_gp',
      'routine_gp',
      'specialist_referral',
      'self_care_safety_net',
    ];

    for (const s of DEMO_SCENARIOS) {
      const ctx = scenarioReport(s.id);
      for (const pathway of standardPathways) {
        const plan = buildPatientPathwayGuidance({ pathway, ...ctx });
        const md = formatCarePlanAsMarkdown(plan);
        const decision = evaluateAssistiveOnlyGuardrails(md);
        expect(decision.action).toBe('allow');
      }
      const emergencyPlan = buildPatientPathwayGuidance({ pathway: 'emergency_transfer', ...ctx });
      const emergencyDecision = evaluateAssistiveOnlyGuardrails(
        formatCarePlanAsMarkdown(emergencyPlan),
      );
      expect(emergencyDecision.action).not.toBe('abstain');
    }
  });
});

describe('DemoClinicianReview & DemoChatMessage UI integration', () => {
  it('renders pre-consultation suggested next steps and updates them when switching pathway in Edit mode', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mountedContainers.push(container);
    const root = createRoot(container);

    const migraine = scenarioReport('migraine_aura');
    const onReviewSubmitted = vi.fn();

    act(() => {
      root.render(
        React.createElement(DemoClinicianReview, {
          hypotheses: [migraine.topHypothesis],
          isInterviewComplete: true,
          onReviewSubmitted,
          existingReview: null,
          onResetReview: vi.fn(),
          patientName: 'Sophie Clarke',
          reportMarkdown: migraine.reportMarkdown,
          pastHistoryAndMeds: migraine.pastHistoryAndMeds,
        }),
      );
    });

    expect(container.textContent).toContain('Suggested next steps');
    expect(container.textContent).toContain('UKMEC 4');
    expect(container.textContent).toMatch(/contraception/i);

    const editButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Edit'),
    )!;
    act(() => {
      editButton.click();
    });

    const specialistOption = Array.from(container.querySelectorAll('button.demo-pathway-card')).find((b) =>
      b.textContent?.includes('Direct Specialist Referral'),
    ) as HTMLButtonElement;
    act(() => {
      specialistOption.click();
    });

    expect(container.textContent).toMatch(/Compile neurology referral/i);

    const authorizeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Authorize disposition'),
    ) as HTMLButtonElement;
    act(() => {
      authorizeBtn.click();
    });

    expect(onReviewSubmitted).toHaveBeenCalledTimes(1);
    expect(onReviewSubmitted.mock.calls[0][0].actionPathway).toBe('specialist_referral');
  });

  it('shows patient chat sync summary on signed receipt and renders structured care plan in DemoChatMessage', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mountedContainers.push(container);
    const root = createRoot(container);

    const malaria = scenarioReport('malaria_travel');
    const review: ClinicianReviewDecision = {
      decision: 'approve',
      selectedHypothesisId: malaria.topHypothesis.id,
      actionPathway: 'same_day_gp',
      clinicianNotes: 'Phlebotomy desk alerted for urgent films.',
      signedAt: '10:15:00',
      clinicianName: 'Dr. Sarah Jenkins',
      clinicianRole: 'GP',
    };
    const onViewInChat = vi.fn();

    act(() => {
      root.render(
        React.createElement(DemoClinicianReview, {
          hypotheses: [malaria.topHypothesis],
          isInterviewComplete: true,
          onReviewSubmitted: vi.fn(),
          existingReview: review,
          onResetReview: vi.fn(),
          reportMarkdown: malaria.reportMarkdown,
          pastHistoryAndMeds: malaria.pastHistoryAndMeds,
          onViewInChat,
        }),
      );
    });

    expect(container.textContent).toContain('Sent to patient chat');
    const viewBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('View in chat'),
    ) as HTMLButtonElement;
    act(() => {
      viewBtn.click();
    });
    expect(onViewInChat).toHaveBeenCalledTimes(1);

    const carePlan = buildPatientPathwayGuidance({
      pathway: 'same_day_gp',
      decision: review,
      ...malaria,
    });

    act(() => {
      root.render(
        React.createElement(DemoChatMessage, {
          transcriptIndex: 7,
          message: {
            id: 'care_plan_1',
            role: 'assistant',
            content: formatCarePlanAsMarkdown(carePlan),
            timestamp: '10:15',
            variant: 'success',
            carePlan,
          },
        }),
      );
    });

    expect(container.querySelector('.demo-msg--care-plan')).not.toBeNull();
    expect(container.textContent).toContain('Clinician Approved');
    expect(container.textContent).toContain('How to prepare');
    expect(container.textContent).toContain('What to bring');
    expect(container.textContent).toContain('When to seek urgent help');
    expect(container.textContent).toContain('Note from your clinician');
    expect(container.textContent).toContain('Phlebotomy desk alerted for urgent films.');
    expect(container.textContent).toContain('Malarone');
  });

  it('does NOT render emergency red-flag state when hypotheses are empty and hasRedFlag is false', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mountedContainers.push(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        React.createElement(DemoClinicianReview, {
          hypotheses: [],
          hasRedFlag: false,
          isInterviewComplete: true,
          onReviewSubmitted: vi.fn(),
          existingReview: null,
          onResetReview: vi.fn(),
          patientName: 'Guest Patient',
          reportMarkdown: '## Chief Complaint\nMild rash on forearm\n## Red Flags\nScreened negative.',
          pastHistoryAndMeds: ['No medical conditions', 'No regular medications'],
        }),
      );
    });

    expect(container.textContent).not.toContain('Emergency Transfer Recommended');
    expect(container.textContent).not.toContain('Emergency red flag detected');
  });
});

describe('pathwayGuidance — negation-aware profile selection & hypothesis anchoring', () => {
  it('ignores Pertinent Negatives like "No fever, no cough" when resolving lumbar/GI profiles and prioritizes topHypothesis', () => {
    const backReport = [
      '## Chief Complaint',
      'Lower back pain radiating down the right leg',
      '',
      '## History of Present Illness',
      '- **Associated Symptoms**: Shooting leg pain and calf tingling [[4]]',
      '- **Pertinent Negatives**: No fever, no cough, no sore throat [[6]]',
      '',
      '## Red Flags',
      'Screened negative for emergency red flags.',
    ].join('\n');

    const giReport = [
      '## Chief Complaint',
      'Abdominal cramps with nausea and loose stools',
      '',
      '## History of Present Illness',
      '- **Associated Symptoms**: Vomiting twice today and watery diarrhoea [[4]]',
      '- **Pertinent Negatives**: No fever, no cough, no chest pain [[6]]',
      '',
      '## Red Flags',
      'Screened negative for emergency red flags.',
    ].join('\n');

    const backSteps = buildClinicianNextSteps({
      pathway: 'routine_gp',
      topHypothesis: undefined,
      reportMarkdown: backReport,
      pastHistoryAndMeds: [],
      hasRedFlag: false,
    });
    expect(backSteps.steps.join(' ')).toMatch(/lumbar|sciatic|straight leg|neurological/i);
    expect(backSteps.steps.join(' ')).not.toMatch(/respiratory|influenza|cough/i);

    const giSteps = buildClinicianNextSteps({
      pathway: 'routine_gp',
      topHypothesis: undefined,
      reportMarkdown: giReport,
      pastHistoryAndMeds: [],
      hasRedFlag: false,
    });
    expect(giSteps.steps.join(' ')).toMatch(/hydration|abdominal|gastro/i);
    expect(giSteps.steps.join(' ')).not.toMatch(/respiratory|throat/i);

    // Explicit topHypothesis overrides competing secondary symptoms in report
    const topHypoPlan = buildPatientPathwayGuidance({
      pathway: 'routine_gp',
      topHypothesis: {
        id: 'h-knee',
        condition: 'Acute Meniscal or Collateral Ligament Strain',
        probability: 0.72,
        confidenceBucket: 'medium',
        keyFindings: ['Twisting knee injury'],
        recommendedAction: 'Routine GP musculoskeletal assessment',
        guidelineRef: 'Clinician review',
      },
      reportMarkdown: giReport,
      pastHistoryAndMeds: [],
      hasRedFlag: false,
    });
    expect(topHypoPlan.howToPrepare.join(' ')).toMatch(/knee|joint|weight-bearing|injury|footwear/i);
    expect(topHypoPlan.howToPrepare.join(' ')).not.toMatch(/rehydration|respiratory/i);
  });

  it('does not treat negated symptoms in Pertinent Negatives as positive risk flags', () => {
    const report = [
      '## Chief Complaint',
      'Mild headache',
      '',
      '## History of Present Illness',
      '- **Pertinent Negatives**: No vomiting, no nausea, no photophobia, no visual aura, no clonus, no dark urine [[4]]',
      '',
      '## Red Flags',
      'Screened negative for emergency red flags.',
    ].join('\n');

    const facts = extractPreconsultationFacts(report, []);
    expect(facts.hasNegativeRedFlags).toBe(true);
    expect(facts.flags.hasNauseaEmesis).toBe(false);
    expect(facts.flags.hasPhotophobia).toBe(false);
    expect(facts.flags.hasAura).toBe(false);
    expect(facts.flags.hasClonus).toBe(false);
    expect(facts.flags.hasDarkUrine).toBe(false);
  });
});
