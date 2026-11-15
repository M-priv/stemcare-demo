import { describe, it, expect } from 'vitest';
import { generateDifferentialHypotheses } from '../lib/differentials';
import { DEMO_SCENARIOS } from '../lib/scenarios';

const ABSTAIN_MARKER = 'Assistive-only guardrail abstained';

describe('differentials — scenario benchmark path', () => {
  it.each(DEMO_SCENARIOS.map((s) => [s.id, s.name] as const))(
    '%s (%s) returns clean ranked hypotheses',
    async (scenarioId) => {
      const result = await generateDifferentialHypotheses('any report', scenarioId);
      expect(result.blocked).toBe(false);
      expect(result.source).toBe('scenario_benchmark');
      expect(result.hypotheses.length).toBeGreaterThanOrEqual(3);

      for (const h of result.hypotheses) {
        expect(h.probability).toBeGreaterThan(0);
        expect(h.probability).toBeLessThanOrEqual(1);
        expect(['high', 'medium', 'low']).toContain(h.confidenceBucket);
        expect(h.keyFindings.length).toBeGreaterThan(0);
        expect(h.recommendedAction).not.toContain(ABSTAIN_MARKER);
        expect(h.recommendedAction).not.toMatch(/\bprescribe\b[^.]*\d+\s?mg/i);
        expect(h.guidelineRef).toBeTruthy();
      }

      // Ranked descending by probability
      const probs = result.hypotheses.map((h) => h.probability);
      expect([...probs].sort((a, b) => b - a)).toEqual(probs);
    },
  );
});

describe('differentials — deterministic clinical reasoner (custom path)', () => {
  it.each([
    ['knee swelling after football, twisting injury', /meniscal|knee|joint/i],
    ['lower back pain shooting down my leg', /radiculopathy|sciatica|lumbosacral/i],
    ['throbbing headache with light sensitivity', /migraine|headache/i],
    ['dry cough and fever for three days', /respiratory|bronchitis|pharyngitis|upper respiratory/i],
    ['stomach cramps and nausea after meals', /dyspepsia|gastro|reflux/i],
    ['unexplained fatigue and weight changes', /self-limiting|subacute|atypical/i],
  ])('routes %j to the right hypothesis family', async (reportText, family) => {
    const result = await generateDifferentialHypotheses(reportText, 'custom');
    expect(result.blocked).toBe(false);
    expect(result.source).toBe('clinical_reasoner');
    expect(result.hypotheses.length).toBeGreaterThanOrEqual(3);
    expect(result.hypotheses.map((h) => h.condition).join(' ')).toMatch(family);
    for (const h of result.hypotheses) {
      expect(h.recommendedAction).not.toContain(ABSTAIN_MARKER);
    }
  });
});

describe('differentials — red-flag hard gate', () => {
  it('blocks on explicit positive red-flag report text', async () => {
    const report =
      '## Red Flags\n⚠️ **EMERGENCY RED FLAG DETECTED**: Mental health crisis\nGuidance: call 999 now';
    const result = await generateDifferentialHypotheses(report, 'custom');
    expect(result.blocked).toBe(true);
    expect(result.hypotheses).toHaveLength(0);
    expect(result.blockedReason).toMatch(/red flag|emergency/i);
  });

  it('does NOT block on a negative red-flag screen', async () => {
    const result = await generateDifferentialHypotheses(
      '## Red Flags\nScreened negative for emergency red flags.',
      'custom',
    );
    expect(result.blocked).toBe(false);
  });

  it('does NOT block on benign sections mentioning red flags in negation', async () => {
    const result = await generateDifferentialHypotheses(
      '## HPI\n- screened negative for emergency red flags\n## Red Flags\nNone identified',
      'custom',
    );
    expect(result.blocked).toBe(false);
  });
});

describe('differentials — negation awareness, rule specificity, and confidence calibration', () => {
  it('does NOT block on negative red-flag phrasings such as "No red flag identified"', async () => {
    const result = await generateDifferentialHypotheses(
      '## Chief Complaint\nMild tension headache\n## Red Flags\nNo red flag identified. No emergency red flags detected.',
      'custom',
    );
    expect(result.blocked).toBe(false);
    expect(result.hypotheses.length).toBeGreaterThan(0);
  });

  it('diagnoses gastrointestinal pathology instead of URTI when report has GI symptoms and negative "no chest pain" / "no fever"', async () => {
    const report = [
      '## Chief Complaint',
      'Abdominal cramps with nausea, vomiting, and loose stools for 24 hours',
      '',
      '## History of Present Illness',
      '- **Associated Symptoms**: Nausea, vomiting three times, watery diarrhoea [[4]]',
      '- **Pertinent Negatives**: No chest pain, no cough, no sore throat, no fever [[6]]',
      '',
      '## Red Flags',
      'Screened negative for emergency red flags.',
    ].join('\n');

    const result = await generateDifferentialHypotheses(report, 'custom');
    expect(result.blocked).toBe(false);
    expect(result.hypotheses[0]?.condition).toMatch(/dyspepsia|gastro|reflux/i);
    expect(result.hypotheses[0]?.condition).not.toMatch(/upper respiratory|influenza/i);
  });

  it('does NOT false-trigger lumbar radiculopathy on "pain came back" or "back of throat"', async () => {
    const report = [
      '## Chief Complaint',
      'Sore throat at the back of throat with runny nose',
      '',
      '## History of Present Illness',
      '- **Onset & Duration**: It came back two days ago after resolving briefly [[4]]',
      '- **Pertinent Negatives**: No lower back pain, no leg numbness [[6]]',
      '',
      '## Red Flags',
      'Screened negative for emergency red flags.',
    ].join('\n');

    const result = await generateDifferentialHypotheses(report, 'custom');
    expect(result.blocked).toBe(false);
    for (const h of result.hypotheses) {
      expect(h.condition).not.toMatch(/lumbar|radiculopathy|sciatica/i);
    }
  });

  it('ignores Pertinent Negatives when scoring knee, migraine, malaria, and UTI rules', async () => {
    const report = [
      '## Chief Complaint',
      'Burning urination and urinary frequency since yesterday',
      '',
      '## History of Present Illness',
      '- **Associated Symptoms**: Dysuria and urinary frequency [[4]]',
      '- **Pertinent Negatives**: No knee pain, no headache, no cough, no recent travel [[6]]',
      '',
      '## Red Flags',
      'Screened negative for emergency red flags.',
    ].join('\n');

    const result = await generateDifferentialHypotheses(report, 'custom');
    expect(result.blocked).toBe(false);
    expect(result.hypotheses[0]?.condition).toMatch(/urinary|uti/i);
    for (const h of result.hypotheses) {
      expect(h.condition).not.toMatch(/meniscal|ligament|malaria/i);
    }
  });

  it('uses calibrated medium confidence and routine framing for unmatched general complaints', async () => {
    const report = [
      '## Chief Complaint',
      'Mild itchy rash on left forearm for two days',
      '',
      '## History of Present Illness',
      '- **Pertinent Negatives**: No fever, no breathing difficulties [[4]]',
      '',
      '## Red Flags',
      'Screened negative for emergency red flags.',
    ].join('\n');

    const result = await generateDifferentialHypotheses(report, 'custom');
    expect(result.blocked).toBe(false);
    expect(result.hypotheses[0]?.confidenceBucket).not.toBe('high');
    expect(result.hypotheses[0]?.probability).toBeLessThanOrEqual(0.65);
    expect(result.hypotheses[0]?.recommendedAction).not.toMatch(/within 48 hours/i);
  });
});
