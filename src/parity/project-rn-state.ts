// Projects the RN parity probe's state.json (route + MST store snapshots) to the semantic state
// in state-schema.json (rn2native-parity-state/1). Native probes emit that state directly, so this
// mapping is what makes RN and native comparable. It's reviewed like a test: changing it needs
// owner approval (docs/PARITY_EVALUATION.md §3.3).
//
//   node src/parity/project-rn-state.ts <state.json>   prints the projection

import { readFileSync } from "node:fs";

type Json = Record<string, any>;

export type ParityState = {
  schema: "rn2native-parity-state/1";
  route: string | null;
  session: { signedIn: boolean; userId: number; accessLevel: string; isTestUser: boolean };
  access: { manuals: Record<string, boolean>; protocols: Record<string, boolean> };
  settings: {
    measurementSystem: string;
    anatomicModel: string;
    videoMode: string;
    shownAppGuide: boolean;
    shownExerciseGuide: boolean;
    shownAssessmentGuide: boolean;
    usePicturesForMarketing: boolean;
    receiveMarketingEmails: boolean;
    reminders: { time: string; days: string[] };
  };
  progress: {
    manual: string[];
    protocol: string[];
    assessments: AssessmentResult[];
    latestAssessment: AssessmentResult | null;
    awards: string[];
    streaks: Record<string, { count: number; record: number; lastAttempt: string | null }>;
  };
  selection: {
    manualId: number;
    manualDayId: number;
    protocolId: number;
    protocolDayId: number;
    exerciseId: number | null;
    currentSet: number;
    flowId: number;
    assessmentId: number;
    assessmentResult: AssessmentResult | null;
  };
  playback: { videoPaused: boolean; timerRunning: boolean; timerCountdown: number | null; autoPlay: boolean; showCaption: boolean };
  assessmentInProgress: null | {
    isInitialAppLoad: boolean;
    exerciseIndex: number;
    exerciseCount: number;
    step: number;
    totalSteps: number;
    side: string;
    totalScore: number;
    rawResult: string;
  };
  /** Flows Craft returned, and bundled tables that failed their manifest check. */
  content: { flows: number; unloadedTables: number };
};

type AssessmentResult = { assessmentId: number; score: number; date: string | null };

// Craft's flag names → the manual or protocol they unlock.
const MANUAL_FLAGS: Record<string, string> = {
  liftersManualAccess: "weightlifting",
  romStrongAccess: "romStrong",
  everydayAthleteAccess: "everydayAthlete",
  runnersAccess: "runners",
};
const PROTOCOL_FLAGS: Record<string, string> = {
  protocolAnkleAccess: "ankle",
  protocolHipAccess: "hip",
  protocolShoulderAccess: "shoulder",
  protocolSnatchAccess: "snatch",
  protocolTrunkAccess: "trunk",
};
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
// Content arrays the probe records as { count }, by the store that owns them.
// Content (owner decision, 2026-11-14): only what Craft returns is compared. RN's stores fill the
// bundled tables lazily as screens open and keep them in `root`, so those counts record which
// screens earlier runs opened on the device (the same step reads 4 on one platform and 640 on the
// other), not behaviour. `unloadedTables` is native's manifest check; RN's tables are compiled in.

const num = (value: unknown, fallback = 0): number => (typeof value === "number" ? value : fallback);
const bool = (value: unknown): boolean => value === true;

const finished = (rows: unknown): string[] =>
  ((rows as Json[]) ?? [])
    .filter((row) => num(row.finished) > 0)
    .map((row) => `${row.entity_model}:${row.entity_id}`)
    .sort();

const result = (row: Json): AssessmentResult => ({
  assessmentId: num(row.assessment_id),
  score: num(row.score),
  date: row.date ?? null,
});

const selectedResult = (assessment: Json): AssessmentResult | null => {
  const id = num(assessment.selectedResultId);
  if (id <= 0) return null;
  const rows = [...((assessment.results as Json[]) ?? []), assessment.latestResult ?? {}];
  const row = rows.find((candidate) => num(candidate?.id) === id);
  return row ? result(row) : null;
};

const flags = (user: Json, names: Record<string, string>): Record<string, boolean> =>
  Object.fromEntries(Object.entries(names).map(([flag, name]) => [name, bool(user[flag])]));

type ProgressSummary = Omit<ParityState["progress"], "latestAssessment">;

/** Progress as rows say it, without their timestamp ids: the same for the stores and the progress file. */
const progressSummary = (rows: { manual: unknown; protocol: unknown; results: unknown; awards: unknown; streaks: unknown }): ProgressSummary => ({
  manual: finished(rows.manual),
  protocol: finished(rows.protocol),
  assessments: ((rows.results as Json[]) ?? [])
    .filter((row) => num(row.id) > 0)
    .map(result)
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.assessmentId - b.assessmentId || a.score - b.score),
  awards: ((rows.awards as Json[]) ?? [])
    .filter((award) => num(award.award_success) > 0 && award.award_identifier)
    .map((award) => award.award_identifier as string)
    .sort(),
  streaks: Object.fromEntries(
    ((rows.streaks as Json[]) ?? [])
      .filter((streak) => streak.streak_identifier)
      .map((streak) => [
        streak.streak_identifier,
        { count: num(streak.streak_count), record: num(streak.streak_record), lastAttempt: streak.last_attempt ?? null },
      ])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  ),
});

/** Routes that show the exercise timer (reference/rn ExerciseTimer). */
const TIMER_ROUTES = new Set<string | undefined>(["exerciseSingle", "exerciseMultiple"]);
/** Routes that read the selected exercise. */
const EXERCISE_ROUTES = new Set<string | undefined>(["exerciseSingle", "exerciseMultiple", "exerciseGuide"]);

export const projectRnState = (probe: Json): ParityState => {
  const stores: Json = probe.stores ?? {};
  const user: Json = stores.user ?? {};
  const manual: Json = stores.manualStore ?? {};
  const protocol: Json = stores.protocolStore ?? {};
  const exercise: Json = stores.exerciseStore ?? {};
  const flow: Json = stores.flowStore ?? {};
  const assessment: Json = stores.assessmentStore ?? {};
  const ephemeral: Json = stores.ephermalStore ?? {};
  const taking: Json = ephemeral.assessment ?? {};
  const latest: Json | null = assessment.latestResult ?? null;

  return {
    schema: "rn2native-parity-state/1",
    route: probe.route?.current ?? null,
    session: {
      signedIn: num(user.id) > 0,
      userId: num(user.id),
      accessLevel: user.accessLevel ?? "noPurchase",
      isTestUser: bool(user.isTestUser),
    },
    access: { manuals: flags(user, MANUAL_FLAGS), protocols: flags(user, PROTOCOL_FLAGS) },
    settings: {
      measurementSystem: user.measurementSystem ?? "",
      anatomicModel: user.anatomicModel ?? "",
      videoMode: user.videoMode ?? "",
      shownAppGuide: bool(user.shownAppGuide),
      shownExerciseGuide: bool(user.shownExerciseGuide),
      shownAssessmentGuide: bool(user.shownAssessmentGuide),
      usePicturesForMarketing: bool(user.usePicturesForMarketing),
      receiveMarketingEmails: bool(user.receiveMarketingEmails),
      reminders: {
        time: user.reminders?.time ?? "18:00",
        days: DAYS.filter((day) => bool(user.reminders?.[day])),
      },
    },
    progress: {
      ...progressSummary({
        manual: manual.manualUserProgress,
        protocol: protocol.protocolUserProgress,
        results: assessment.results,
        awards: user.awards,
        streaks: user.streaks,
      }),
      // RN keeps a default row (id 0) when there's no result.
      latestAssessment: latest && num(latest.id) > 0 ? result(latest) : null,
    },
    selection: {
      manualId: num(manual.selectedManualId),
      manualDayId: num(manual.selectedManualDayId),
      protocolId: num(protocol.selectedProtocolId),
      protocolDayId: num(protocol.selectedProtocolDayId),
      // Read only on the exercise screens. Elsewhere it's what the last of them left: after a
      // day's last swipe, a swipe landing during the change to the celebration moves it on.
      exerciseId: EXERCISE_ROUTES.has(probe.route?.current) ? num(exercise.selectedExerciseId) : null,
      currentSet: num(exercise.currentSet),
      flowId: num(flow.selectedFlowId),
      assessmentId: num(assessment.selectedAssessmentId),
      // Result ids are creation timestamps; name the open result by what it says.
      assessmentResult: selectedResult(assessment),
    },
    playback: {
      videoPaused: bool(ephemeral.videoPaused),
      timerRunning: bool(ephemeral.timerRunning),
      // Only the exercise screens' timer updates it; elsewhere it holds whatever second the
      // timer was left on, which depends on how fast the flow tapped through.
      timerCountdown: TIMER_ROUTES.has(probe.route?.current) ? num(ephemeral.timerCountdown) : null,
      autoPlay: ephemeral.autoPlay !== false,
      showCaption: bool(ephemeral.showCaption),
    },
    assessmentInProgress:
      Array.isArray(taking.progress) && taking.progress.length > 0
        ? {
            isInitialAppLoad: bool(ephemeral.isInitialAppLoad),
            exerciseIndex: num(taking.currentExerciseIndex),
            exerciseCount: num(taking.exerciseCount),
            step: num(taking.currentStep),
            totalSteps: num(taking.totalSteps),
            side: taking.exerciseSide ?? "",
            totalScore: num(taking.totalScore),
            rawResult: taking.rawResult ?? "",
          }
        : null,
    content: { flows: num(stores.flowStore?.flows?.count), unloadedTables: 0 },
  };
};

// --- Persisted state ----------------------------------------------------------------------

export type ParityPersisted = {
  schema: "rn2native-parity-persisted/1";
  /** One entry per stored progress file (RN: MMKV `user_progress_<id>`), by user id. */
  users: Record<string, ProgressSummary & { shownAppGuide: boolean; shownExerciseGuide: boolean }>;
};

/**
 * Projects storage after a journey (an rn2native-storage/1 dump, or an older single-store
 * rn2native-legacy-state/1 one) to what the
 * persisted-state comparator checks: the progress the app wrote, not what it holds in memory.
 * Native probes emit rn2native-parity-persisted/1 directly from their own storage.
 */
export const projectRnPersisted = (dump: Json): ParityPersisted => {
  const users: ParityPersisted["users"] = {};
  const entries = (dump.mmkv ?? Object.assign({}, ...Object.values((dump.stores ?? {}) as Record<string, Json>))) as Record<string, Json>;
  for (const [key, entry] of Object.entries(entries)) {
    const id = key.match(/^user_progress_(\d+)$/)?.[1];
    if (!id || entry?.type !== "string" || !entry.value) continue;
    let file: Json;
    try {
      file = JSON.parse(entry.value);
    } catch {
      continue; // RN replaces unreadable progress with the empty template on load.
    }
    users[id] = {
      ...progressSummary({
        manual: file.manualProgress,
        protocol: file.protocolProgress,
        results: file.assementResults,
        awards: file.awards,
        streaks: file.streaks,
      }),
      shownAppGuide: bool(file.user?.shownAppGuide),
      shownExerciseGuide: bool(file.user?.shownExerciseGuide),
    };
  }
  return { schema: "rn2native-parity-persisted/1", users };
};

if (import.meta.main) {
  const [path] = process.argv.slice(2);
  if (!path) {
    console.error("Usage: node src/parity/project-rn-state.ts <state.json>");
    process.exit(64);
  }
  console.log(JSON.stringify(projectRnState(JSON.parse(readFileSync(path, "utf8"))), null, 2));
}
