/**
 * Shared Clinical Report Section & Polarity Utilities
 *
 * Parses pre-consultation report markdown (or raw single-line strings) into
 * polarity-aware sections so downstream differential synthesis, pathway
 * profiling, red-flag gates, and triage suggestions never mistake negated
 * screening answers ("No chest pain", "No fever", "No red flag identified")
 * for positive clinical evidence.
 */

export interface ParsedClinicalSections {
  chiefComplaint: string[];
  positiveHpi: string[];
  pertinentNegatives: string[];
  history: string[];
  redFlags: string[];
  /** Non-negated lines from Chief Complaint, positive HPI, and History. */
  allPositiveLines: string[];
  /** Affirmative clinical text with Pertinent Negatives and negated clauses removed. */
  positiveCorpus: string;
}

export const REPORT_PLACEHOLDER_LINE =
  /^(not yet (?:discussed|reviewed|explored|assessed|stated)|\[?to be determined[^\]]*\]?|awaiting symptom details\.?|screening in progress|safety screen in progress|interview initiated|interview in progress\.?|none reported|no additional findings|pending)\.?$/i;

const NEGATION_CLAUSE_OPENER =
  /^(?:(?:patient|she|he|they|i)\s+)?(?:(?:(?:has|have|had|reports?|experienc(?:es?|ing))\s+)?no\b(?!\s+(?:relief|help|improvement|change|longer|more))|none\b|neither\b|never\b|denies\b|denied\b|without\b|negative\s+for\b|screened\s+negative(?:\s+for)?\b|absent\b|ruled\s+out\b|(?:do\s+not|don'?t|have\s+not|haven'?t|am\s+not|'m\s+not|is\s+not|isn'?t)\s+(?:have|had|feel|feeling|experience|experiencing|notice|noticed|get|getting|taken|take|showing)\b)/i;

const INLINE_NEGATION_MODIFIER =
  /\b(?:without|with\s+no|and\s+no|(?:has|have|had)\s+no|free\s+of|denies|denied|negative\s+for)\s+(?!relief\b|help\b|improvement\b)[^,.;!?]+/gi;

const CONTEXT_NEGATION_PREFIX =
  /\b(?:no|not|non|never|neither|without|denies|denied|absent|negative\s+for|screened\s+negative\s+for|absence\s+of|unlikely\s+to\s+be|rules?\s+out|ruled\s+out|not\s+an?|no\s+evidence\s+of|no\s+signs?\s+of|no\s+features?\s+of|free\s+of)\s+(?:any?\s+|current\s+|immediate\s+|obvious\s+|acute\s+|positive\s+)?$/i;

const CONTEXT_NEGATION_SUFFIX =
  /^\s*(?:[:\-–]\s*(?:none|no|negative|absent)\b|not\s+(?:identified|detected|present|found|reported))/i;

/** Removes `[[n]]` transcript citations, bold markers, and list bullets. */
export function stripMarkdownArtifacts(text: string): string {
  return text
    .replace(/\[\[\d+\]\]/g, '')
    .replace(/\*\*/g, '')
    .replace(/^[-*]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Splits text into clauses on sentence and contrast boundaries and removes
 * negated clinical statements while preserving affirmative findings.
 */
export function stripNegatedClauses(text: string): string {
  const cleaned = stripMarkdownArtifacts(text);
  if (!cleaned) return '';

  // Strip bullet row prefixes like "Associated Symptoms: " so polarity openers work cleanly.
  const withoutRowLabel = cleaned.replace(
    /^(?:onset(?:\s*&\s*duration)?|duration|location|character\/quality|severity|timing|modifying factors|interventions tried|associated symptoms|conditions|medications|allergies|family\/social|travel(?:\s*\/\s*exposures?)?)\s*:\s*/i,
    '',
  );

  const majorSegments = withoutRowLabel
    .split(/(?:[\n.;!?]+|\s+\b(?:but|however|although|yet|except)\b\s+)/i)
    .map((s) => s.trim())
    .filter(Boolean);

  const kept: string[] = [];
  for (const segment of majorSegments) {
    // Allow an affirmative clause introduced after a negated phrase via ", I have..." or ", with..."
    const subClauses = segment
      .split(/,\s+(?=(?:i\s+|she\s+|he\s+|they\s+|patient\s+|there\s+(?:is|are)\s+|has\s+|have\s+|reports\s+|experiencing\s+|present(?:s|ing)?\s+|with\s+(?!no\b)))/i)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const clause of subClauses) {
      if (NEGATION_CLAUSE_OPENER.test(clause)) {
        continue;
      }
      const trimmedInline = clause.replace(INLINE_NEGATION_MODIFIER, ' ').replace(/\s+/g, ' ').trim();
      if (trimmedInline && !NEGATION_CLAUSE_OPENER.test(trimmedInline)) {
        kept.push(trimmedInline);
      }
    }
  }

  return kept.join('; ');
}

/**
 * Returns true if the regex match at `[matchIndex, matchIndex + matchLength]`
 * occurs inside an explicit negation scope in the same local clause.
 */
export function isNegatedMatchInContext(
  text: string,
  matchIndex: number,
  matchLength: number,
): boolean {
  const beforeSlice = text.slice(Math.max(0, matchIndex - 80), matchIndex);
  // Reset clause boundary at sentence separators, contrast conjunctions, or newlines
  const lastBoundary = Math.max(
    beforeSlice.lastIndexOf('\n'),
    beforeSlice.lastIndexOf('.'),
    beforeSlice.lastIndexOf(';'),
    beforeSlice.lastIndexOf('!'),
    beforeSlice.lastIndexOf('?'),
  );
  const localBefore = beforeSlice
    .slice(lastBoundary + 1)
    .replace(/^[-*#\s\d.]+/, '')
    .trimStart();

  const commaParts = localBefore.split(',');
  const currentCommaSegment = (commaParts[commaParts.length - 1] ?? localBefore).trimStart();
  const prevCommaSegment = commaParts.length >= 2 ? commaParts[commaParts.length - 2].trim() : '';

  if (
    CONTEXT_NEGATION_PREFIX.test(currentCommaSegment) ||
    NEGATION_CLAUSE_OPENER.test(currentCommaSegment) ||
    (/^or\s+/i.test(currentCommaSegment) && NEGATION_CLAUSE_OPENER.test(prevCommaSegment))
  ) {
    return true;
  }

  const afterSlice = text.slice(matchIndex + matchLength, matchIndex + matchLength + 48);
  if (CONTEXT_NEGATION_SUFFIX.test(afterSlice)) {
    return true;
  }

  return false;
}

/**
 * Evaluates a regex against `text` and returns true only if at least one match
 * is NOT negated in its local context.
 */
export function hasUnnegatedMatch(text: string, pattern: RegExp): boolean {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const globalRegex = new RegExp(pattern.source, flags);
  let match: RegExpExecArray | null;
  while ((match = globalRegex.exec(text)) !== null) {
    if (!isNegatedMatchInContext(text, match.index, match[0].length)) {
      return true;
    }
    if (match[0].length === 0) globalRegex.lastIndex += 1;
  }
  return false;
}

/**
 * Parses a pre-consultation markdown report (or headerless free-text string)
 * into polarity-separated sections.
 */
export function parseClinicalSections(markdown: string): ParsedClinicalSections {
  const chiefComplaint: string[] = [];
  const positiveHpi: string[] = [];
  const pertinentNegatives: string[] = [];
  const history: string[] = [];
  const redFlags: string[] = [];

  const lines = markdown.split(/\r?\n/);
  const hasHeadings = lines.some((l) => /^#{2,4}\s+/.test(l.trim()));

  if (!hasHeadings) {
    for (const raw of lines) {
      const cleaned = stripMarkdownArtifacts(raw);
      if (!cleaned || REPORT_PLACEHOLDER_LINE.test(cleaned)) continue;
      if (/^patient:\s*/i.test(cleaned)) continue;
      if (/^(?:red\s*flags?\s*:|none identified)/i.test(cleaned)) {
        redFlags.push(cleaned);
        continue;
      }
      chiefComplaint.push(cleaned);
    }
  } else {
    let section: 'none' | 'complaint' | 'hpi' | 'history' | 'red_flags' | 'summary' = 'none';

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      const headingMatch = trimmed.match(/^#{2,4}\s*(?:\d+\.\s*)?(.+)$/);
      if (headingMatch) {
        const h = headingMatch[1].toLowerCase().trim();
        if (h.includes('chief complaint')) section = 'complaint';
        else if (h.includes('history of present illness') || h.includes('associated symptoms') || h === 'hpi') {
          section = 'hpi';
        } else if (h.includes('relevant medical history') || h.includes('past history')) {
          section = 'history';
        } else if (h.includes('red flag')) {
          section = 'red_flags';
        } else if (h.includes('summary')) {
          section = 'summary';
        } else {
          section = 'none';
        }
        continue;
      }

      if (section === 'none' || section === 'summary') continue;
      const cleaned = stripMarkdownArtifacts(trimmed);
      if (!cleaned || REPORT_PLACEHOLDER_LINE.test(cleaned)) continue;

      switch (section) {
        case 'complaint':
          chiefComplaint.push(cleaned);
          break;
        case 'hpi': {
          const negMatch = cleaned.match(/^pertinent negatives?\s*:\s*(.*)$/i);
          if (negMatch) {
            const val = negMatch[1].trim();
            if (val && !REPORT_PLACEHOLDER_LINE.test(val)) pertinentNegatives.push(val);
          } else {
            positiveHpi.push(cleaned);
          }
          break;
        }
        case 'history':
          history.push(cleaned);
          break;
        case 'red_flags':
          redFlags.push(cleaned);
          break;
      }
    }
  }

  const positiveSegments = [
    ...chiefComplaint.map(stripNegatedClauses).filter(Boolean),
    ...positiveHpi.map(stripNegatedClauses).filter(Boolean),
    ...history.map(stripNegatedClauses).filter(Boolean),
    ...redFlags.map(stripNegatedClauses).filter(Boolean),
  ];

  const allPositiveLines = [
    ...chiefComplaint.map(stripNegatedClauses).filter(Boolean),
    ...positiveHpi.map(stripNegatedClauses).filter(Boolean),
    ...history.map((l) => l.trim()).filter((l) => Boolean(stripNegatedClauses(l))),
  ];

  return {
    chiefComplaint,
    positiveHpi,
    pertinentNegatives,
    history,
    redFlags,
    allPositiveLines,
    positiveCorpus: positiveSegments.join(' '),
  };
}
