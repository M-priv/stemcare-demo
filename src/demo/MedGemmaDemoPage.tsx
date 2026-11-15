import React, { useState, useEffect, useRef, useCallback } from 'react';
import type {
  DemoChatMessage as DemoChatMessageType,
  ScenarioConditionId,
  ClinicalReportSnapshot,
  DifferentialHypothesis,
  ClinicianReviewDecision,
} from './types';
import type {
  MedGemmaChatState,
  ConditionName,
  SimulationConfig,
} from './lib/harnessTypes';
import { DEMO_SCENARIOS } from './lib/scenarios';
import {
  initializeChatSession,
  processPatientMessage,
  INTERVIEW_COMPLETE_PHRASE,
  CANONICAL_OPENING_GREETING,
} from './lib/medgemmaChatService';
import {
  createSimulation,
  generatePatientResponse,
  getInitialComplaint,
} from './lib/patientSimulator';
import { generateDifferentialHypotheses } from './lib/differentials';
import { createInitialReport } from './lib/medgemmaEngine';
import { isLiveMode, requestPatientGuidance } from './lib/demoApi';
import { pathwayLabel } from './lib/triageSuggestion';
import {
  buildPatientPathwayGuidance,
  formatCarePlanAsMarkdown,
} from './lib/pathwayGuidance';
import type { ReportCitationSource } from './lib/markdown';
import {
  computeCoverageStatus,
  createInitialInterviewPolicy,
  isIntakeGateSatisfied,
} from './lib/interviewPrioritization';
import { DemoHeader } from './components/DemoHeader';
import { DemoChatArea } from './components/DemoChatArea';
import { DemoChatInput } from './components/DemoChatInput';
import { DemoPatientDetails } from './components/DemoPatientDetails';
import { DemoReportPanel } from './components/DemoReportPanel';
import { DemoTourModal } from './components/DemoTourModal';
import { DemoSurveyModal } from './components/DemoSurveyModal';
import { loadSurveyResponse } from './lib/surveyStorage';
import { shouldShowTourOnStartup } from './lib/tourStorage';

interface MedGemmaDemoPageProps {
  onBackToLanding: () => void;
  theme: 'light' | 'dark';
  onThemeToggle: () => void;
}

const SCENARIO_TO_CONDITION: Record<ScenarioConditionId, ConditionName> = {
  migraine_aura: 'Migraine',
  influenza: 'Flu',
  malaria_travel: 'Malaria',
  serotonin_syndrome: 'Serotonin Syndrome',
};

const CUSTOM_STARTER_CHIPS = [
  'Sharp knee pain after playing football',
  'Severe sore throat and fever for 3 days',
  'Lower back pain shooting down left leg',
  'Persistent dry cough with mild breathlessness',
];

const STOP_WORDS = new Set([
  'with', 'have', 'that', 'this', 'from', 'just', 'been', 'about', 'feel', 'feeling',
  'very', 'really', 'some', 'more', 'since', 'today', 'yesterday', 'when', 'what',
  'none', 'also', 'pain', 'ache', 'mild', 'severe', 'started', 'hours', 'days',
]);

function didManualInputDiverge(
  input: string,
  scenario: (typeof DEMO_SCENARIOS)[number] | undefined,
  isOpeningAnswer: boolean,
): boolean {
  if (!scenario) return false;
  const trimmed = input.trim();
  const normalized = trimmed.toLowerCase();

  const allChips = scenario.turns.flatMap((t) => (t.suggestedChips ?? []).map((c) => c.toLowerCase()));
  if (allChips.includes(normalized)) return false;

  const scenarioText = [
    scenario.initialComplaint,
    scenario.patientProfile.pastHistory,
    scenario.patientProfile.regularMeds,
    ...scenario.turns.map((t) => `${t.patientInput} ${(t.suggestedChips ?? []).join(' ')}`),
  ]
    .join(' ')
    .toLowerCase();

  const extractTokens = (s: string) =>
    (s.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !STOP_WORDS.has(w));

  const scenarioTokens = new Set(extractTokens(scenarioText));
  const inputTokens = extractTokens(trimmed);
  if (inputTokens.length === 0) return false;

  const overlapping = inputTokens.filter((t) => scenarioTokens.has(t));
  if (isOpeningAnswer) {
    return overlapping.length === 0;
  }

  const novelClinicalTerms = trimmed
    .toLowerCase()
    .match(/\b(?:knee|ankle|sciatica|lumbar|backache|rash|hives|itch|burning urination|dysuria|earache|heartburn|diarrhoea|diarrhea|bloating|constipation|cough|sore throat|stomach|abdomen)\b/g);
  return Boolean(novelClinicalTerms?.some((term) => !scenarioText.includes(term)));
}

export const MedGemmaDemoPage: React.FC<MedGemmaDemoPageProps> = ({
  onBackToLanding,
  theme,
  onThemeToggle,
}) => {
  const [currentScenarioId, setCurrentScenarioId] = useState<ScenarioConditionId | 'custom'>('migraine_aura');
  const [chatState, setChatState] = useState<MedGemmaChatState>(() =>
    initializeChatSession(DEMO_SCENARIOS[0].initialComplaint, 'Sophie Clarke')
  );
  const [simulationConfig, setSimulationConfig] = useState<SimulationConfig | null>(() =>
    createSimulation('Migraine')
  );
  const [reportSnapshot, setReportSnapshot] = useState<ClinicalReportSnapshot>(() =>
    createInitialReport('Sophie Clarke', DEMO_SCENARIOS[0].initialComplaint)
  );

  const [hypotheses, setHypotheses] = useState<DifferentialHypothesis[]>([]);
  const [isSynthesizingHypotheses, setIsSynthesizingHypotheses] = useState(false);
  const [blockedReason, setBlockedReason] = useState<string | undefined>(undefined);
  const [isStreaming, setIsStreaming] = useState(false);
  const [isAutoPlaying, setIsAutoPlaying] = useState(false);
  const [isInterviewComplete, setIsInterviewComplete] = useState(false);
  const [clinicianReview, setClinicianReview] = useState<ClinicianReviewDecision | null>(null);
  const [activeMobileTab, setActiveMobileTab] = useState<'chat' | 'report' | 'review'>('chat');
  const [isTourOpen, setIsTourOpen] = useState<boolean>(() => shouldShowTourOnStartup());
  // Custom Case waits for the patient to enter name/age/sex before the
  // interview starts, so the report no longer claims a fictional identity.
  const [awaitingPatientDetails, setAwaitingPatientDetails] = useState(false);
  // Handoff notification: fades in 5s after the consultation concludes;
  // clicking it opens the focused review.
  const [handoffVisible, setHandoffVisible] = useState(false);
  const [reviewOpenRequests, setReviewOpenRequests] = useState(0);
  const [isSurveyOpen, setIsSurveyOpen] = useState(false);
  const [hasSurveySubmitted, setHasSurveySubmitted] = useState<boolean>(() => loadSurveyResponse() !== null);

  const isAutoPlayingRef = useRef(false);
  isAutoPlayingRef.current = isAutoPlaying;

  const chatStateRef = useRef(chatState);
  chatStateRef.current = chatState;

  const simConfigRef = useRef(simulationConfig);
  simConfigRef.current = simulationConfig;

  const autoPlayTimerRef = useRef<number | null>(null);

  // Session epoch: bumped on every scenario switch/reset so async turn and
  // hypothesis continuations from a superseded session are discarded instead
  // of clobbering the fresh state.
  const epochRef = useRef(0);

  // Request counter for async live patient-guidance enrichment after review sign-off.
  const carePlanRequestIdRef = useRef(0);

  // Synchronous busy lock: React state updates batch, so two rapid sends can
  // both observe isStreaming === false; the ref closes that window.
  const isBusyRef = useRef(false);

  // Set if the visitor manually types off-script symptoms during a preset scenario
  // so final differential synthesis reflects the actual conversation rather than static answers.
  const manualDivergenceRef = useRef(false);

  const clearTimer = () => {
    if (autoPlayTimerRef.current) {
      window.clearTimeout(autoPlayTimerRef.current);
      autoPlayTimerRef.current = null;
    }
  };

  // Helper to trigger differential hypothesis generation once report is finalized
  const triggerHypothesisSynthesis = useCallback(
    async (finalReportMarkdown: string, scenarioId: ScenarioConditionId | 'custom', epoch: number) => {
      setIsSynthesizingHypotheses(true);
      setBlockedReason(undefined);

      try {
        const result = await generateDifferentialHypotheses(finalReportMarkdown, scenarioId);

        if (epochRef.current !== epoch) return; // session changed mid-synthesis

        if (result.blocked) {
          setBlockedReason(result.blockedReason || 'Emergency red flag detected.');
          setHypotheses([]);
        } else {
          setHypotheses(result.hypotheses);
        }
      } catch (err) {
        console.error('[MedGemma Harness] Failed to generate hypotheses:', err);
      } finally {
        if (epochRef.current === epoch) {
          setIsSynthesizingHypotheses(false);
        }
      }
    },
    []
  );

  // Initialize a scenario or fresh start
  const initScenario = useCallback((scenarioId: ScenarioConditionId | 'custom') => {
    epochRef.current += 1;
    carePlanRequestIdRef.current += 1;
    isBusyRef.current = false;
    manualDivergenceRef.current = false;
    clearTimer();
    setCurrentScenarioId(scenarioId);
    setIsStreaming(false);
    setIsAutoPlaying(false);
    setIsInterviewComplete(false);
    setClinicianReview(null);
    setHypotheses([]);
    setBlockedReason(undefined);
    setIsSynthesizingHypotheses(false);

    if (scenarioId === 'custom') {
      // Fresh Start: hold the session until the patient enters their details,
      // and clear any previous scenario's report from the right pane.
      setAwaitingPatientDetails(true);
      const placeholderName = 'Name not provided';
      setChatState(initializeChatSession('', placeholderName, 'Age/sex not provided'));
      const blankSnapshot = createInitialReport(placeholderName, '');
      blankSnapshot.ageGender = 'Age/sex not provided';
      setReportSnapshot(blankSnapshot);
      return;
    }
    setAwaitingPatientDetails(false);

    // Benchmark Scenario driven by STEMCare Patient Simulator
    const scenario = DEMO_SCENARIOS.find((s) => s.id === scenarioId);
    if (!scenario) return;

    const condition = SCENARIO_TO_CONDITION[scenarioId];
    const initialComplaintText = getInitialComplaint(condition) || scenario.initialComplaint;
    const simConfig = createSimulation(condition);

    const newSession = initializeChatSession(
      initialComplaintText,
      scenario.patientProfile.name,
      `${scenario.patientProfile.age} yo ${scenario.patientProfile.gender}`,
    );
    const initialSnapshot = createInitialReport(scenario.patientProfile.name, initialComplaintText);
    initialSnapshot.ageGender = `${scenario.patientProfile.age} yo ${scenario.patientProfile.gender}`;
    initialSnapshot.pastHistoryAndMeds = [
      `Known conditions: ${scenario.patientProfile.pastHistory}`,
      `Current medications: ${scenario.patientProfile.regularMeds}`,
      `Allergies: ${scenario.patientProfile.allergies}`,
    ];

    setChatState(newSession);
    setSimulationConfig(simConfig);
    setReportSnapshot(initialSnapshot);
  }, []);

  // Start the Custom Case interview with the patient's real details; blanks
  // stay honest ("not provided") instead of falling back to a fictional identity.
  const startCustomWithDetails = useCallback((name: string, age: string, sex: string) => {
    epochRef.current += 1;
    carePlanRequestIdRef.current += 1;
    isBusyRef.current = false;
    manualDivergenceRef.current = false;
    clearTimer();
    setIsStreaming(false);
    setIsAutoPlaying(false);
    setIsInterviewComplete(false);
    setClinicianReview(null);
    setHypotheses([]);
    setBlockedReason(undefined);
    setIsSynthesizingHypotheses(false);

    const patientName = name.trim() || 'Name not provided';
    const patientMeta = [age.trim() ? `${age.trim()} yo` : '', sex.trim()]
      .filter(Boolean)
      .join(' ') || 'Age/sex not provided';

    const newSession = initializeChatSession('', patientName, patientMeta);
    const blankSnapshot = createInitialReport(patientName, '');
    blankSnapshot.ageGender = patientMeta;
    setChatState(newSession);
    setSimulationConfig(null);
    setReportSnapshot(blankSnapshot);
    setAwaitingPatientDetails(false);
  }, []);

  // Run on mount
  useEffect(() => {
    initScenario('migraine_aura');
    return () => {
      clearTimer();
    };
  }, [initScenario]);

  // Execute an authentic simulation turn using STEMCare patientSimulator + medgemmaChatService
  const executeSimulationTurn = useCallback(
    async (keepAutoPlaying: boolean) => {
      if (isBusyRef.current) return;
      const epoch = epochRef.current;
      const activeState = chatStateRef.current;
      const activeSimConfig = simConfigRef.current;
      if (!activeSimConfig || isInterviewComplete) {
        setIsAutoPlaying(false);
        return;
      }

      isBusyRef.current = true;
      setIsStreaming(true);

      try {
        // 1. Get last assistant question
        const assistantMsgs = activeState.messages.filter((m) => m.role === 'assistant');
        const lastQuestion =
          assistantMsgs[assistantMsgs.length - 1]?.content || CANONICAL_OPENING_GREETING;

        // 2. Generate natural patient roleplay response using authentic condition symptoms
        const simResult = await generatePatientResponse(lastQuestion, activeSimConfig);
        if (epochRef.current !== epoch) return; // session changed mid-turn

        // 3. Process patient message through MedGemma dual-persona engine
        const processResult = await processPatientMessage(
          activeState,
          simResult.response,
        );
        if (epochRef.current !== epoch) return; // session changed mid-turn

        setSimulationConfig(simResult.updatedConfig);
        setChatState(processResult.state);
        setIsStreaming(false);

        setReportSnapshot((prev) => ({
          ...prev,
          lastUpdated: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          isFinalized: processResult.interviewComplete,
        }));

        if (processResult.interviewComplete) {
          setIsInterviewComplete(true);
          setIsAutoPlaying(false);
          // Automatically trigger hypothesis generation on finalized report
          const synthesisScenarioId = manualDivergenceRef.current ? 'custom' : currentScenarioId;
          await triggerHypothesisSynthesis(processResult.state.report, synthesisScenarioId, epoch);
        } else if (keepAutoPlaying && isAutoPlayingRef.current && epochRef.current === epoch) {
          // Schedule next simulation turn with natural thinking cadence
          autoPlayTimerRef.current = window.setTimeout(() => {
            void executeSimulationTurn(true);
          }, 1800);
        }
      } catch (err) {
        console.error('[Patient Simulator] Simulation turn error:', err);
        setIsStreaming(false);
        setIsAutoPlaying(false);
      } finally {
        if (epochRef.current === epoch) {
          isBusyRef.current = false;
        }
      }
    },
    [currentScenarioId, isInterviewComplete, triggerHypothesisSynthesis]
  );

  // Handle early conclusion requested by user
  const handleConcludeEarly = async () => {
    if (isBusyRef.current || isInterviewComplete || isStreaming) return;
    // Defense-in-depth: the buttons are gated by canConcludeEarly; re-check
    // the intake gate here so no future caller can bypass it.
    const gateCoverage = computeCoverageStatus(
      chatStateRef.current.interviewPolicy ?? createInitialInterviewPolicy(),
      chatStateRef.current.hasRedFlag,
    );
    if (!isIntakeGateSatisfied(gateCoverage)) return;
    const epoch = epochRef.current;

    clearTimer();
    setIsAutoPlaying(false);
    isBusyRef.current = true;
    setIsStreaming(true);

    try {
      const activeState = chatStateRef.current;
      const processResult = await processPatientMessage(activeState, '', true);
      if (epochRef.current !== epoch) return; // session changed mid-turn

      setChatState(processResult.state);
      setIsInterviewComplete(true);
      setIsStreaming(false);

      setReportSnapshot((prev) => ({
        ...prev,
        isFinalized: true,
        lastUpdated: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      }));

      // Automatically generate hypotheses
      const synthesisScenarioId = manualDivergenceRef.current ? 'custom' : currentScenarioId;
      await triggerHypothesisSynthesis(processResult.state.report, synthesisScenarioId, epoch);
    } catch (err) {
      console.error('[MedGemma Harness] Wrap-up error:', err);
      setIsStreaming(false);
    } finally {
      if (epochRef.current === epoch) {
        isBusyRef.current = false;
      }
    }
  };

  // Handle user typing or clicking a suggestion chip
  const handleUserSendMessage = async (text: string) => {
    if (!text.trim() || isBusyRef.current || isStreaming || isInterviewComplete) return;
    const epoch = epochRef.current;

    clearTimer();
    setIsAutoPlaying(false);
    isBusyRef.current = true;
    setIsStreaming(true);

    try {
      const activeState = chatStateRef.current;
      const trimmedText = text.trim();
      const scenarioForCheck = DEMO_SCENARIOS.find((s) => s.id === currentScenarioId);
      const isOpeningAnswer = activeState.messages.filter((m) => m.role === 'user').length === 0;
      if (
        currentScenarioId !== 'custom' &&
        !manualDivergenceRef.current &&
        didManualInputDiverge(trimmedText, scenarioForCheck, isOpeningAnswer)
      ) {
        manualDivergenceRef.current = true;
      }
      const stateForTurn =
        manualDivergenceRef.current && isOpeningAnswer
          ? { ...activeState, presentingComplaint: trimmedText }
          : activeState;

      // Show the patient's message immediately; the engine response replaces
      // this optimistic state with the reconciled transcript.
      const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      setChatState({
        ...stateForTurn,
        messages: [...stateForTurn.messages, { role: 'user', content: trimmedText, timestamp: now }],
      });
      const processResult = await processPatientMessage(stateForTurn, trimmedText);
      if (epochRef.current !== epoch) return; // session changed mid-turn

      setChatState(processResult.state);
      setIsStreaming(false);

      setReportSnapshot((prev) => ({
        ...prev,
        lastUpdated: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        isFinalized: processResult.interviewComplete,
      }));

      if (processResult.interviewComplete) {
        setIsInterviewComplete(true);
        // Automatically trigger hypothesis generation on finalized report
        const synthesisScenarioId = manualDivergenceRef.current ? 'custom' : currentScenarioId;
        await triggerHypothesisSynthesis(processResult.state.report, synthesisScenarioId, epoch);
      }
    } catch (err) {
      console.error('[MedGemma Harness] User message turn error:', err);
      setIsStreaming(false);
    } finally {
      if (epochRef.current === epoch) {
        isBusyRef.current = false;
      }
    }
  };

  // Trigger auto-play
  const handleAutoPlay = () => {
    if (currentScenarioId === 'custom' || isInterviewComplete || isStreaming) return;
    setIsAutoPlaying(true);
    void executeSimulationTurn(true);
  };

  const handleReset = () => {
    clearTimer();
    initScenario(currentScenarioId);
  };

  const handleSelectScenario = (id: ScenarioConditionId | 'custom') => {
    initScenario(id);
  };

  // Map messages to UI format with variant decorations
  const uiMessages: DemoChatMessageType[] = chatState.messages.map((m, idx) => {
    return {
      id: `msg_${idx}_${m.timestamp}`,
      role: m.role,
      content: m.content,
      timestamp: m.timestamp,
      variant: m.carePlan
        ? m.carePlan.pathway === 'emergency_transfer'
          ? 'red_flag'
          : 'success'
        : m.redFlag
          ? 'red_flag'
          : m.offTrackRedirect
            ? 'warning'
            : 'normal',
      topicTag: m.redirectBadge,
      simulated: simulationConfig ? m.role === 'user' : false,
      carePlan: m.carePlan,
    };
  });

  // Schedule the handoff popup 5s after conclusion; clear on any reset.
  useEffect(() => {
    if (!isInterviewComplete) {
      setHandoffVisible(false);
      return;
    }
    const t = window.setTimeout(() => setHandoffVisible(true), 5000);
    return () => window.clearTimeout(t);
  }, [isInterviewComplete]);

  const openReviewFromHandoff = useCallback(() => {
    setHandoffVisible(false);
    setReviewOpenRequests((n) => n + 1);
    setActiveMobileTab('report');
  }, []);

  const userMessageCount = chatState.messages.filter((m) => m.role === 'user').length;

  // Wrap-Up is only offered once the intake gate is satisfied: HPI core
  // (onset, severity, modifiers) plus the full history block. Without this
  // the GP report would ship "Not yet discussed" rows for its core sections.
  const intakeCoverage = computeCoverageStatus(
    chatState.interviewPolicy ?? createInitialInterviewPolicy(),
    chatState.hasRedFlag,
  );
  const intakeGateSatisfied = isIntakeGateSatisfied(intakeCoverage);
  const canConcludeEarly = !isInterviewComplete && userMessageCount >= 2 && intakeGateSatisfied;
  const concludeHint = intakeGateSatisfied
    ? undefined
    : !intakeCoverage.hpiCoreComplete
      ? 'The core history is still being taken (onset, severity, modifiers) before the interview can be concluded.'
      : !intakeCoverage.historyComplete
        ? 'A few intake questions remain (past conditions, medications, allergies, family/social history) before the interview can be concluded.'
        : 'A few intake questions remain before the interview can be concluded.';

  // Provenance sources for report citations: each transcript line, 1-based.
  // Memoised so the report's marked+DOMPurify render only re-runs when the
  // transcript actually changes.
  const citationSources: ReportCitationSource[] = React.useMemo(
    () =>
      chatState.messages.map((m, i) => ({
        index: i + 1,
        quote: m.content,
        isPatient: m.role === 'user',
      })),
    [chatState.messages],
  );

  // Jump directly to the patient care-plan message (especially on mobile viewports)
  const handleViewCarePlanInChat = useCallback(() => {
    setActiveMobileTab('chat');
    requestAnimationFrame(() => {
      const el = document.querySelector('.demo-msg--care-plan');
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.remove('demo-msg-flash');
      void (el as HTMLElement).offsetWidth;
      el.classList.add('demo-msg-flash');
      window.setTimeout(() => el.classList.remove('demo-msg-flash'), 2000);
    });
  }, []);

  // Deliver condition- & pathway-specific post-approval guidance to the patient chat
  const handleReviewSubmitted = useCallback(
    (decision: ClinicianReviewDecision) => {
      setClinicianReview(decision);
      setHandoffVisible(false);

      const reqId = ++carePlanRequestIdRef.current;
      const epoch = epochRef.current;
      const currentReport = chatStateRef.current.report;
      const hasRedFlagNow = Boolean(chatStateRef.current.hasRedFlag || blockedReason);
      const topHypothesis = hypotheses[0];
      const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

      const buildPlanWithUpdate = (isUpdated: boolean) =>
        buildPatientPathwayGuidance({
          pathway: decision.actionPathway,
          decision,
          topHypothesis,
          reportMarkdown: currentReport,
          pastHistoryAndMeds: reportSnapshot.pastHistoryAndMeds,
          hasRedFlag: hasRedFlagNow,
          isUpdated,
        });

      let computedPlan = buildPlanWithUpdate(false);
      setChatState((prev) => {
        const hadExistingPlan = prev.messages.some((m) => Boolean(m.carePlan));
        computedPlan = buildPlanWithUpdate(hadExistingPlan);
        const filteredMessages = prev.messages.filter((m) => !m.carePlan);
        return {
          ...prev,
          messages: [
            ...filteredMessages,
            {
              role: 'assistant',
              content: formatCarePlanAsMarkdown(computedPlan),
              timestamp,
              carePlan: computedPlan,
            },
          ],
        };
      });

      if (isLiveMode() && currentReport.trim()) {
        void (async () => {
          const liveGuidance = await requestPatientGuidance({
            pathway: decision.actionPathway,
            pathwayTitle: pathwayLabel(decision.actionPathway),
            conditionLabel: computedPlan.conditionLabel,
            reportMarkdown: currentReport,
            clinicianNotes: decision.clinicianNotes,
          });
          if (
            !liveGuidance ||
            carePlanRequestIdRef.current !== reqId ||
            epochRef.current !== epoch
          ) {
            return;
          }
          setChatState((prev) => ({
            ...prev,
            messages: prev.messages.map((m) => {
              if (!m.carePlan) return m;
              const merged = {
                ...m.carePlan,
                headline: liveGuidance.headline,
                nextStep: liveGuidance.nextStep,
                howToPrepare: liveGuidance.howToPrepare,
                whatToBring: liveGuidance.whatToBring,
                safetyNetting: liveGuidance.safetyNetting,
              };
              return {
                ...m,
                content: formatCarePlanAsMarkdown(merged),
                carePlan: merged,
              };
            }),
          }));
        })();
      }
    },
    [hypotheses, reportSnapshot.pastHistoryAndMeds, blockedReason],
  );

  const handleResetReview = useCallback(() => {
    carePlanRequestIdRef.current += 1;
    setClinicianReview(null);
  }, []);

  // A citation click jumps to the source message and flashes it.
  const handleCitationClick = useCallback((transcriptIndex: number) => {
    setActiveMobileTab('chat');
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-chat-msg-index="${transcriptIndex}"]`);
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.remove('demo-msg-flash');
      void (el as HTMLElement).offsetWidth; // restart the animation
      el.classList.add('demo-msg-flash');
      window.setTimeout(() => el.classList.remove('demo-msg-flash'), 2000);
    });
  }, []);

  // Active suggestion chips
  const activeScenario = DEMO_SCENARIOS.find((s) => s.id === currentScenarioId);
  const currentTurnChips =
    currentScenarioId === 'custom' || manualDivergenceRef.current
      ? !chatState.presentingComplaint
        ? CUSTOM_STARTER_CHIPS
        : undefined
      : activeScenario?.turns[Math.min(userMessageCount, activeScenario.turns.length - 1)]?.suggestedChips;

  const liveMode = isLiveMode();

  return (
    <div className="demo-page" data-theme={theme}>
      <div className="demo-notice-banner" role="note">
        {liveMode ? (
          <span>
            <strong>Live model demo.</strong> Not medical advice. Text you type is sent to our server
            and processed by Google's Gemini. Do not enter real personal or health information.
            In an emergency, call 999.
          </span>
        ) : (
          <span>
            <strong>Simulation demo</strong> — not medical advice, not connected to a live AI model, and not a real
            clinical service. Everything runs in your browser: nothing you type is sent anywhere. Please don't enter
            real personal or health information. In a real emergency, call 999.
          </span>
        )}
      </div>

      <DemoHeader
        currentScenarioId={currentScenarioId}
        onSelectScenario={handleSelectScenario}
        onReset={handleReset}
        onAutoPlay={handleAutoPlay}
        onOpenTour={() => setIsTourOpen(true)}
        isAutoPlaying={isAutoPlaying}
        isInterviewComplete={isInterviewComplete}
        onBackToLanding={onBackToLanding}
        theme={theme}
        onThemeToggle={onThemeToggle}
        activeTab={activeMobileTab}
        onTabChange={setActiveMobileTab}
        onOpenSurvey={() => setIsSurveyOpen(true)}
        hasSurveySubmitted={hasSurveySubmitted}
      />

      <div className="demo-workspace">
        {/* Left Pane: Interactive Consultation Chat */}
        <section
          className={`demo-pane demo-pane--chat ${
            activeMobileTab === 'chat' ? 'demo-pane--mobile-active' : ''
          }`}
          data-tour="chat-pane"
          aria-label="Patient consultation chat"
        >
          <div className="demo-pane__scroll-container">
            {awaitingPatientDetails ? (
              <DemoPatientDetails key={epochRef.current} onStart={startCustomWithDetails} />
            ) : (
              <DemoChatArea
                messages={uiMessages}
                isStreaming={isStreaming}
                onSelectScenario={handleSelectScenario}
              />
            )}
          </div>

          <div className="demo-pane__input-container">
            <DemoChatInput
              onSendMessage={handleUserSendMessage}
              disabled={isStreaming || awaitingPatientDetails}
              isInterviewComplete={isInterviewComplete}
              approvedPathwayLabel={
                clinicianReview ? pathwayLabel(clinicianReview.actionPathway) : undefined
              }
              suggestedChips={currentTurnChips}
              canConclude={canConcludeEarly}
              concludeHint={concludeHint}
              onConcludeInterview={handleConcludeEarly}
            />
          </div>
        </section>

        {/* Right Pane: Live Briefing Inspector & Clinician Gate */}
        <section
          className={`demo-pane demo-pane--report ${
            activeMobileTab === 'report' || activeMobileTab === 'review'
              ? 'demo-pane--mobile-active'
              : ''
          }`}
          data-tour="report-pane"
          aria-label="Clinical briefing and clinician decision gate"
        >
          <DemoReportPanel
            report={reportSnapshot}
            reportMarkdown={chatState.report}
            hypotheses={hypotheses}
            isInterviewComplete={isInterviewComplete}
            isSynthesizingHypotheses={isSynthesizingHypotheses}
            hasRedFlag={Boolean(chatState.hasRedFlag || blockedReason)}
            blockedReason={blockedReason}
            onReviewSubmitted={handleReviewSubmitted}
            existingReview={clinicianReview}
            onResetReview={handleResetReview}
            onConcludeEarly={canConcludeEarly ? handleConcludeEarly : undefined}
            citationSources={citationSources}
            onCitationClick={handleCitationClick}
            reviewOpenSignal={reviewOpenRequests}
            onOpenSurvey={() => setIsSurveyOpen(true)}
            hasSurveySubmitted={hasSurveySubmitted}
            onViewInChat={handleViewCarePlanInChat}
          />
        </section>
      </div>

      {/* Handoff notification: click opens the focused review */}
      {handoffVisible && isInterviewComplete && (
        <div className="demo-handoff-toast animate-handoff-in">
          <span className="demo-handoff-toast__meta">Consultation finished</span>
          <span className="demo-handoff-toast__text">
            {chatState.patientName || 'The patient'}'s briefing and suggested triage are ready for review.
          </span>
          <div className="demo-handoff-toast__actions">
            <button type="button" className="demo-handoff-toast__open" onClick={openReviewFromHandoff}>
              <span>Open review</span>
            </button>
            <button type="button" className="demo-handoff-toast__later" onClick={() => setHandoffVisible(false)}>
              <span>Later</span>
            </button>
          </div>
        </div>
      )}

      {/* Guided Tour Walkthrough Modal */}
      <DemoTourModal
        isOpen={isTourOpen}
        onClose={() => setIsTourOpen(false)}
        activeMobileTab={activeMobileTab}
        onMobileTabChange={setActiveMobileTab}
      />

      {/* Demo Experience Survey Modal */}
      <DemoSurveyModal
        isOpen={isSurveyOpen}
        onClose={() => setIsSurveyOpen(false)}
        scenarioId={currentScenarioId}
        onSubmitted={() => setHasSurveySubmitted(true)}
      />
    </div>
  );
};
