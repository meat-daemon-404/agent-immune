/**
 * Facade over the immune database.
 *
 * Each hook is a separate process, so all cross-event state lives in SQLite
 * rather than module memory. Low-level work is split into `antibodies.ts`
 * (rules) and `episodes.ts` (failure/success pairing).
 */
import { backup, type DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  Antibody,
  AntibodyStatus,
  FailureSnapshot,
  GuardEventSummary,
  NewAntibody,
  WorkspaceProfile,
} from '../types.js';
import { resolveDbPath } from './path.js';
import { openDatabase } from './open.js';
import { GlobalStore, globalDbPathFor, isPromotable } from './global.js';
import { rerank } from './rerank.js';
import { bumpMeta, readMeta, setMeta } from './meta.js';
import { deriveProjectScope, repairLibraryHygiene, type HygieneReport } from '../hygiene.js';
import {
  recordDeliveryReceipt,
  recordHeldReceiptsForSession,
  summarizeReceipts,
  type ReceiptSummary,
} from '../receipts.js';
import {
  recordGuardEvent,
  summarizeGuardEvents,
  type NewGuardEvent,
} from './guard-events.js';
import { summarizeTriage, type TriageSummary } from '../triage.js';
import { buildModelImmunityReport } from '../model-intel.js';
import type { MagpieTelemetryReport } from '../audit/magpie.js';
import { canonicalToolName } from '../tools.js';

/** meta-table key for the value metric: repeats the plugin measurably prevented. */
export const SUPPRESSED_REPEATS_KEY = 'suppressed_repeats';
/** Runtime truth for the optional model path: rules it produced / times it degraded. */
export const LLM_SUCCESS_KEY = 'llm_distilled';
export const LLM_FALLBACK_KEY = 'llm_fallbacks';
import {
  bumpTurn,
  claimPromptTurn,
  clearPromptTurn,
  clearTurnState,
  readTurnState,
  recordTurnInjection,
  shouldSuppress,
} from './turn-state.js';
import {
  bumpHits,
  bumpRulesEpoch,
  exportableAntibodies,
  findMatches,
  getAntibodyById,
  insertAntibody,
  listAntibodies,
  markPromoted,
  mutateRule,
  penalizeAntibodies,
  rebuildCjkBigrams,
  removeAntibody,
  setAntibodyStatus,
  setPrescription as setAntibodyPrescription,
  consolidateAntibodies,
  newestActiveId,
  pruneZombieAntibodies,
  retireZombieAntibodies,
  type InsertOptions,
  type PenaltyContext,
} from './antibodies.js';
import { installSeedPack, removeSeedPack, seededPackCounts } from './seeds.js';
import type { SeedInstallReport, SeedRemoveReport, SeedRule } from './seeds.js';
import {
  crossModelRuleCount,
  modelBreakdown,
  recordModelFails,
  recordModelHits,
  resolveModel,
  type ModelRow,
} from './models.js';
import {
  claimFailure,
  hasPendingFailure,
  injectedIds,
  injectedPrescriptions,
  probeStreakCount,
  pruneStale,
  recordFailure,
  recordInjection,
  recordProbeOutcome,
  recordRepairAction,
  topProbeStreak,
  attachHumanHint,
} from './episodes.js';
import {
  clearStuck,
  markHypothesized,
  recordStuckFailure,
  stuckStreak,
  topStuckRow,
  wasHypothesized,
} from './stuck.js';
import { applyEnvMetabolism } from '../env-fingerprint.js';
import {
  DETOUR_MIN_PROBES,
  detourCount,
  recentDetours,
  recordDetour,
} from './detours.js';
import {
  claimJob,
  claimJobs,
  countCompletedJobWeeks,
  enqueueJob,
  finishJob,
  listRecentJobs,
  pendingJobCount,
  requeueStuckJobs,
  type DistillJob,
} from './jobs.js';

export { RETIRE_AFTER_FAILURES } from './antibodies.js';
export { resolveDbPath } from './path.js';
export { tokenize, buildFtsQuery } from './tokenize.js';
export type { DistillJob } from './jobs.js';
export type { PenaltyContext } from './antibodies.js';
export { GlobalStore, globalDbPathFor, isPromotable, GLOBAL_DB_FILE } from './global.js';

export interface StoreOptions {
  /** Full path to the database file, or ':memory:' for tests. */
  dbPath?: string;
  /** Directory the database lives in when `dbPath` is not given. */
  dataDir?: string;
  /** Workspace directory for resolving `.dsh/immune.sqlite` when `process.cwd()` is a daemon dir. */
  cwd?: string;
}

export interface MatchOptions {
  limit?: number;
  /** Record hits and remember this turn's injection set for later penalising. */
  sessionId?: string;
  /**
   * Skip rules this session already received within the injection TTL window.
   * Hosts that re-inject per turn (DSH) leave this off; hosts that prime at
   * session start and then match per prompt (ZCode) set it.
   */
  excludeInjected?: boolean;
  /**
   * Suppress an injection whose id set is identical to last turn's, for up to
   * SUPPRESS_WINDOW turns, without counting a hit. Callers that run once per
   * user turn (UserPromptSubmit, agent/pre-step) set this.
   */
  suppressRepeats?: boolean;
  /**
   * The tool the incoming call runs under, when the caller knows it (the
   * per-call PreToolUse hook does; turn-start matching does not). Adds a mild
   * same-tool affinity to the ranking.
   */
  toolName?: string;
  /** When true, only rules with no tool_name or matching `toolName` are eligible (e.g. passive Read/Glob/Grep). */
  strictToolMatch?: boolean;
  /** Workspace directory for path affinity + project_scope isolation. */
  cwd?: string;
  /** Explicit project_scope override ('*' matches universal + all when unbounded). */
  projectScope?: string;
}

export class ImmuneStore {
  private db: DatabaseSync;
  readonly dbPath: string;
  /** Shared library, opened on first need; undefined = not decided yet. */
  private globalStore: GlobalStore | null | undefined;

  constructor(opts: StoreOptions = {}) {
    this.dbPath =
      opts.dbPath ??
      (opts.dataDir
        ? resolve(opts.dataDir, 'immune.sqlite')
        : resolveDbPath(process.env, opts.cwd));
    this.db = openDatabase(this.dbPath);
  }

  insert(ab: NewAntibody, opts: InsertOptions = {}): number | null {
    return insertAntibody(this.db, ab, opts);
  }

  /**
   * Insert and, when the rule is provably generic, also publish it to the
   * shared library so the next project starts already knowing it.
   */
  insertShared(
    ab: NewAntibody,
    opts: { generic?: boolean; humanHint?: boolean; fromLlm?: boolean } = {},
  ): number | null {
    const id = insertAntibody(this.db, ab, {
      humanHint: opts.humanHint === true,
      fromLlm: opts.fromLlm === true,
    });
    if (id === null) return null;
    const global = this.global();
    if (!global) return id;
    try {
      if (isPromotable({ ...ab, hit_count: 0 }, opts.generic === true)) {
        global.insert({
          trigger_pattern: ab.trigger_pattern,
          symptom: ab.symptom,
          prescription: ab.prescription,
          tool_name: ab.tool_name ?? null,
        });
        markPromoted(this.db, id);
      }
    } catch {
      // Sharing is an optimisation; never let it cost the caller an insert.
    }
    return id;
  }

  /** Lazily open the shared library; null when sharing is disabled. */
  private global(): GlobalStore | null {
    if (this.globalStore !== undefined) return this.globalStore;
    if (process.env.IMMUNE_GLOBAL_LIBRARY === '0' || this.dbPath === ':memory:') {
      this.globalStore = null;
      return null;
    }
    try {
      this.globalStore = new GlobalStore(globalDbPathFor(this.dbPath));
    } catch {
      this.globalStore = null;
    }
    return this.globalStore;
  }

  match(queryText: string, opts: MatchOptions = {}): Antibody[] {
    const limit = opts.limit ?? 3;
    // Retrieve wide, then rerank: BM25 answers "is the text related", not "is
    // this about the file I am touching right now", and wide >= 12 keeps enough
    // headroom for bilingual FTS5 + CJK bigram union candidates.
    const wide = Math.max(limit * 4, 12);

    const sent =
      opts.excludeInjected && opts.sessionId
        ? new Set(injectedPrescriptions(this.db, opts.sessionId))
        : null;

    const scope = opts.projectScope ?? (opts.cwd ? deriveProjectScope(opts.cwd) : '*');

    let own = findMatches(this.db, queryText, wide, scope);
    if (opts.excludeInjected && opts.sessionId) {
      const seen = new Set(this.injectedIds(opts.sessionId));
      own = own.filter((r) => !seen.has(r.id));
    }

    // Shared-library candidates compete on the same terms, with a discount.
    // Track them by object identity (not numeric id) because project and global
    // databases have independent AUTOINCREMENT sequences (Decision #7).
    const shared: Antibody[] = [];
    const sharedSet = new Set<Antibody>();
    const delivered = new Set(own.map((r) => r.prescription));
    if (own.length < wide) {
      const global = this.global();
      if (global) {
        try {
          const want = wide - own.length + (sent?.size ?? 0);
          for (const candidate of global.match(queryText, want)) {
            if (delivered.has(candidate.prescription)) continue;
            if (sent?.has(candidate.prescription)) continue;
            shared.push(candidate);
            sharedSet.add(candidate);
            delivered.add(candidate.prescription);
            if (own.length + shared.length >= wide) break;
          }
        } catch {
          // A broken shared library must not break the caller's turn.
        }
      }
    }

    let merged = [...own, ...shared];
    const targetTool = opts.toolName ? canonicalToolName(opts.toolName).toLowerCase() : '';
    if (opts.strictToolMatch && targetTool) {
      merged = merged.filter((r) => !r.tool_name || canonicalToolName(r.tool_name).toLowerCase() === targetTool);
    }
    // Tool affinity is a TIE-BREAKER inside the retrieval order, not a
    // post-multiplier: two rules with near-identical text get near-arbitrary
    // bm25 positions, and a same-tool rule should win that tie. The stable
    // sort keeps retrieval order otherwise; the relevance spread stays the
    // dominant signal.
    const aff = (r: Antibody): number =>
      targetTool && r.tool_name && canonicalToolName(r.tool_name).toLowerCase() === targetTool ? 0 : 1;
    const ordered = merged
      .map((r, i) => ({ r, i }))
      .sort((x, y) => aff(x.r) - aff(y.r) || x.i - y.i);
    const relevanceByRule = new Map(ordered.map((e, i) => [e.r, 1 / (1 + i)]));
    const ranked = rerank(merged, { query: queryText, cwd: opts.cwd, sharedSet, relevanceByRule }).slice(0, limit);
    const rankedOwn = ranked.filter((r) => !sharedSet.has(r));
    const rankedShared = ranked.filter((r) => sharedSet.has(r));
    const sharedPrescriptions = rankedShared.map((r) => r.prescription);

    // ---- Repeat suppression (per turn) -------------------------------------
    // Same set as last turn and fewer than SUPPRESS_WINDOW turns since: say
    // nothing and do not count a hit. Re-injecting an identical block costs
    // context, and inflating hit_count corrupts promotion and anti-rot.
    if (opts.suppressRepeats && opts.sessionId) {
      const state = readTurnState(this.db, opts.sessionId);
      if (shouldSuppress(state, rankedOwn.map((r) => r.id), sharedPrescriptions)) {
        bumpTurn(this.db, opts.sessionId);
        bumpMeta(this.db, SUPPRESSED_REPEATS_KEY);
        return [];
      }
    }

    if (rankedOwn.length > 0) {
      bumpHits(this.db, rankedOwn.map((r) => r.id));

      // Promote once when a rule crosses five successful injections: `promoted_at`
      // prevents re-opening global.sqlite on every subsequent match (hit 6..500).
      const crossed = rankedOwn.filter(
        (r) =>
          (r.promoted_at ?? 0) === 0 &&
          r.hit_count + 1 >= 5 &&
          isPromotable({ ...r, hit_count: r.hit_count + 1 }, false),
      );
      if (crossed.length > 0) {
        const global = this.global();
        for (const row of crossed) {
          try {
            if (global) {
              global.insert({
                trigger_pattern: row.trigger_pattern,
                symptom: row.symptom,
                prescription: row.prescription,
                tool_name: row.tool_name,
              });
              markPromoted(this.db, row.id);
            }
          } catch {
            // Sharing is best-effort.
          }
        }
      }
    }

    if (rankedShared.length > 0) {
      try {
        this.global()?.countInjection(rankedShared.map((r) => r.id));
      } catch {
        // Counting is best-effort.
      }
    }

    if (opts.sessionId && (rankedOwn.length > 0 || rankedShared.length > 0)) {
      recordInjection(
        this.db,
        opts.sessionId,
        rankedOwn.map((r) => r.id),
        ranked.map((r) => r.prescription),
      );
      if (opts.suppressRepeats) {
        recordTurnInjection(this.db, opts.sessionId, rankedOwn.map((r) => r.id), sharedPrescriptions);
      }
      // Attribute the delivery to whichever model is driving this session.
      // Shared-library ids do not live in this database, so only own rules are
      // counted here; the shared library keeps its own totals.
      if (rankedOwn.length > 0) {
        const model = resolveModel(this.db, opts.sessionId);
        recordModelHits(this.db, model, rankedOwn.map((r) => r.id));
        for (const r of rankedOwn) {
          recordDeliveryReceipt(this.db, {
            ruleId: r.id,
            sessionId: opts.sessionId,
            model,
            projectScope: scope,
            outcome: 'delivered',
          });
        }
      }
    }

    return ranked;
  }

  /** Record an injection that did not come through match() (session-start priming). */
  /** Whether an episode is open for this session (optionally: for this tool). */
  hasPendingFailure(sessionId: string, toolName?: string): boolean {
    return hasPendingFailure(this.db, sessionId, toolName);
  }

  /** Record one repair action for the session's open episodes (action diff). */
  recordRepairAction(sessionId: string, entry: string): void {
    recordRepairAction(this.db, sessionId, entry);
  }

  /** Consecutive same-target probe count for this session. */
  probeStreakCount(sessionId: string, signature: string): number {
    return probeStreakCount(this.db, sessionId, signature);
  }

  /** Strongest still-standing probe streak (DSH turn-start advisory). */
  topProbeStreak(sessionId: string, min = 3): { signature: string; count: number } | null {
    return topProbeStreak(this.db, sessionId, min);
  }

  /** Record a completed call as a probe (+1) or a streak reset (null). */
  recordProbeOutcome(sessionId: string, signature: string | null): void {
    recordProbeOutcome(this.db, sessionId, signature);
  }

  // ------------------------------------------------ ROADMAP 1.5 stuck state
  /** Consecutive same-target failures for this session (0 when none). */
  stuckStreak(sessionId: string, signature: string): number {
    return stuckStreak(this.db, sessionId, signature);
  }

  /** Whether the diagnostic hypothesis already fired for this streak. */
  wasHypothesized(sessionId: string, signature: string): boolean {
    return wasHypothesized(this.db, sessionId, signature);
  }

  recordStuckFailure(sessionId: string, signature: string): number {
    return recordStuckFailure(this.db, sessionId, signature);
  }

  /** The strongest unresolved stuck row (streak >= min, hypothesis undelivered), or null. */
  topStuck(sessionId: string, minStreak = 2): { signature: string; failStreak: number } | null {
    return topStuckRow(this.db, sessionId, minStreak);
  }

  markHypothesized(sessionId: string, signature: string): void {
    markHypothesized(this.db, sessionId, signature);
  }

  clearStuck(sessionId: string, signature: string): void {
    clearStuck(this.db, sessionId, signature);
  }

  // ------------------------------------------- ROADMAP 3.1 env metabolism
  /** SessionStart pass: probation on fingerprint mismatch, re-validation on match. */
  runEnvMetabolism(cwd: string): { probation: number; revalidated: number } {
    return applyEnvMetabolism(this.db, cwd);
  }

  // ------------------------------------------------- ROADMAP 2.3b detours
  /** Record a convergent-detour telemetry row (review candidate). */
  recordDetour(sessionId: string, signature: string, probes: number): void {
    recordDetour(this.db, sessionId, signature, probes);
  }

  /** Newest detour rows (telemetry only — never auto-distilled). */
  recentDetours(limit = 20) {
    return recentDetours(this.db, limit);
  }

  detourCount(): number {
    return detourCount(this.db);
  }

  /** Minimum same-target probes that qualify as a detour. */
  get detourMinProbes(): number {
    return DETOUR_MIN_PROBES;
  }

  recordInjection(sessionId: string, ids: number[], prescriptions: string[] = []): void {
    if (ids.length > 0) recordInjection(this.db, sessionId, ids, prescriptions);
  }

  /**
   * Forget this session's repeat-suppression history.
   *
   * Called on resume / clear / compact: those are new contexts, so a rule that
   * was suppressed before must be eligible again.
   */
  resetTurnState(sessionId: string): void {
    clearTurnState(this.db, sessionId);
  }

  /** Claim a prompt once for the active turn; returns false on duplicate mid-turn PreInvocation steps. */
  claimPromptTurn(sessionId: string, prompt: string): boolean {
    return claimPromptTurn(this.db, sessionId, prompt);
  }

  /** Release the active-turn prompt lock at `Stop`. */
  clearPromptTurn(sessionId: string): void {
    clearPromptTurn(this.db, sessionId);
  }

  listAll(includeRetired = true): Antibody[] {
    return listAntibodies(this.db, includeRetired);
  }

  /**
   * Read-only search over THIS project's rules, for tooling (the dashboard).
   *
   * Deliberately does NOT bump hit counts or record an injection: browsing in a
   * UI is not the same as delivering a rule to a model, and letting the two
   * share a counter would inflate the numbers that drive promotion and pruning.
   */
  peek(queryText: string, limit = 50, projectScope = '*'): Antibody[] {
    if (!queryText.trim()) return this.listAll(true).slice(0, limit);
    return findMatches(this.db, queryText, limit, projectScope);
  }

  /** Shared-library rows, for the dashboard's second tab. */
  sharedAntibodies(limit = 100): Antibody[] {
    const global = this.global();
    if (!global) return [];
    try {
      return global.listAll(true).slice(0, limit);
    } catch {
      return [];
    }
  }

  remove(id: number): boolean {
    return removeAntibody(this.db, id);
  }

  /** Forget the newest active antibody. Returns its id, or null when none. */
  forgetLast(): number | null {
    const id = newestActiveId(this.db);
    if (id === null) return null;
    return removeAntibody(this.db, id) ? id : null;
  }

  /** Retire never-injected antibodies older than `olderThanMs` (reversible). */
  retireZombies(olderThanMs: number): number[] {
    return retireZombieAntibodies(this.db, olderThanMs);
  }

  /** Delete never-injected antibodies older than `olderThanMs` (not reversible). */
  pruneZombies(olderThanMs: number): number[] {
    return pruneZombieAntibodies(this.db, olderThanMs);
  }

  setStatus(id: number, status: AntibodyStatus, retireReason?: string): boolean {
    const effectiveReason = retireReason ?? (status === 'retired' ? 'manual' : undefined);
    return setAntibodyStatus(this.db, id, status, effectiveReason);
  }

  /** Read the current SQLite `PRAGMA user_version` schema version. */
  schemaVersion(): number {
    try {
      const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: number | bigint } | undefined;
      return Number(row?.user_version ?? 0);
    } catch {
      return 0;
    }
  }

  /** Write a consistent snapshot; a plain copy of a WAL db can be empty. */
  async backupTo(path: string): Promise<void> {
    await backup(this.db, path);
  }

  /** Merge proven duplicate lessons, retaining evidence and attribution. */
  consolidateInto(
    keepId: number,
    input: { trigger: string; hitCount: number; failCount: number; repairs: string[]; retireIds: number[] },
  ): void {
    consolidateAntibodies(this.db, keepId, input);
  }

  /** Install a builtin seed pack through the normal insert path. */
  seedPack(pack: string, rules: SeedRule[]): SeedInstallReport {
    return installSeedPack(this.db, pack, rules);
  }

  /** Remove a seed pack; rules changed since seeding are kept and reported. */
  removeSeedPack(pack: string): SeedRemoveReport {
    return removeSeedPack(this.db, pack);
  }

  /** Per-pack counts of still-recorded seed rules, for the list view. */
  seededPackCounts(): Map<string, number> {
    return seededPackCounts(this.db);
  }

  /** Replace a prescription's wording, keeping the rule and its counters. */
  setPrescription(id: number, prescription: string, source: 'rule' | 'llm' | 'human' | 'host_llm'): boolean {
    return setAntibodyPrescription(this.db, id, prescription, source);
  }

  // ---------------------------------------------------- ROADMAP 2.2 mutation
  /** One rule by id, or null. Read-only. */
  byId(id: number): Antibody | null {
    return getAntibodyById(this.db, id);
  }

  /**
   * Mutate an injected-but-still-failed rule into a refined child (v1 -> v2).
   * Returns the child id, or null when there is no repair evidence, the parent
   * is gone/retired, or the trigger would not actually change.
   */
  mutateRule(
    parentId: number,
    incomingTokens: string,
    evidence: { repairPath?: string[]; humanHint?: string } = {},
  ): number | null {
    return mutateRule(this.db, parentId, incomingTokens, evidence);
  }

  recordFailure(
    sessionId: string,
    toolName: string,
    trace: unknown,
    targetSignature = '',
  ): FailureSnapshot {
    return recordFailure(this.db, sessionId, toolName, trace, targetSignature);
  }

  /** Annotate pending failures with what the human said in the next turn. */
  attachHumanHint(sessionId: string, hint: unknown): number {
    return attachHumanHint(this.db, sessionId, hint);
  }

  claimFailure(
    sessionId: string,
    toolName: string,
    incoming?: { signature: string; probeOnly: boolean },
  ): FailureSnapshot | null {
    return claimFailure(this.db, sessionId, toolName, incoming);
  }

  injectedIds(sessionId: string): number[] {
    return injectedIds(this.db, sessionId);
  }

  penalize(ids: number[], ctx?: PenaltyContext): Antibody[] {
    const { retired, penalized } = penalizeAntibodies(this.db, ids, ctx);
    // Attribution counts what the relevance guard actually blamed, not every
    // id that happened to be in context — otherwise a model looks worse than
    // it is on turns where an unrelated failure occurred.
    if (ctx?.sessionId && penalized.length > 0) {
      const model = resolveModel(this.db, ctx.sessionId);
      recordModelFails(this.db, model, penalized);
      for (const id of penalized) {
        recordDeliveryReceipt(this.db, {
          ruleId: id,
          sessionId: ctx.sessionId,
          model,
          projectScope: ctx.projectScope ?? '*',
          outcome: 'failed',
        });
      }
    }
    return retired;
  }

  /** Deliveries per model, for the dashboard and `immune stats`. */
  modelBreakdown(): ModelRow[] {
    return modelBreakdown(this.db);
  }

  /** Rules delivered under more than one model — the cross-model proof. */
  crossModelRules(): number {
    return crossModelRuleCount(this.db);
  }

  pruneStale(now = Date.now()) {
    const counts = pruneStale(this.db, now);
    // The shared library has no other caller for its zombie aging: without
    // this, a shared rule that is never recalled lives forever, and the
    // library can only ever grow. Retiring (not deleting) keeps it
    // recoverable, and the longer window respects that shared rules are
    // recalled more rarely than project ones.
    try {
      this.global()?.retireZombies(30 * 24 * 60 * 60 * 1000);
    } catch {
      // Aging the shared library is best-effort.
    }
    return counts;
  }

  exportable(minHits = 3, projectScope = '*'): Antibody[] {
    return exportableAntibodies(this.db, minHits, projectScope);
  }

  /**
   * Row counts by table plus the on-disk size of the database file. Feeds
   * `immune doctor` and the UI; lets retention be observed, not assumed.
   */
  stats(): {
    active: number;
    retired: number;
    quarantined: number;
    pendingFailures: number;
    sessions: number;
    jobsPending: number;
    jobsTotal: number;
    suppressedRepeats: number;
    /** Rules the configured model produced, and times it degraded to the rule path. */
    llmDistilled: number;
    llmFallbacks: number;
    dbBytes: number | null;
  } {
    const count = (sql: string, ...params: (string | number)[]): number => {
      const row = this.db.prepare(sql).get(...params) as { n: number | bigint };
      return Number(row.n);
    };
    let dbBytes: number | null = null;
    try {
      dbBytes = statSync(this.dbPath).size;
    } catch {
      // :memory: or not yet created — size stays null.
    }
    return {
      active: count("SELECT COUNT(*) AS n FROM antibodies WHERE status = 'active'"),
      retired: count("SELECT COUNT(*) AS n FROM antibodies WHERE status = 'retired'"),
      quarantined: count("SELECT COUNT(*) AS n FROM antibodies WHERE status = 'quarantined'"),
      pendingFailures: count('SELECT COUNT(*) AS n FROM pending_failures'),
      sessions: count('SELECT COUNT(*) AS n FROM session_turns'),
      jobsPending: count("SELECT COUNT(*) AS n FROM distill_jobs WHERE status = 'pending'"),
      jobsTotal: count('SELECT COUNT(*) AS n FROM distill_jobs'),
      suppressedRepeats: readMeta(this.db, SUPPRESSED_REPEATS_KEY),
      llmDistilled: readMeta(this.db, LLM_SUCCESS_KEY),
      llmFallbacks: readMeta(this.db, LLM_FALLBACK_KEY),
      dbBytes,
    };
  }

  // ---------------------------------------------------- meta key accessors
  /** One meta value as a number (0 when unset). */
  metaValue(key: string): number {
    return readMeta(this.db, key);
  }

  /** Write one meta value (timestamps for the sleep-consolidation cooldown). */
  setMetaValue(key: string, value: number): void {
    setMeta(this.db, key, value);
  }

  enqueueJob(
    tool: string,
    failure: string,
    success: string,
    injected: number[],
    humanHint = '',
    repairPath: string[] = [],
    origin = '',
    projectScope = '*',
    cwd = '',
  ): number {
    return enqueueJob(
      this.db,
      tool,
      failure,
      success,
      injected,
      humanHint,
      repairPath,
      origin,
      projectScope,
      cwd,
    );
  }

  // ---------------------------------------------------- v2 intelligence & hygiene
  /** Run admission hygiene audit/repair across stored antibodies. */
  repairHygiene(opts: { dryRun?: boolean } = {}): HygieneReport {
    const report = repairLibraryHygiene(this.db, opts);
    if (!opts.dryRun) {
      try {
        rebuildCjkBigrams(this.db);
        bumpRulesEpoch(this.db);
      } catch {
        // Non-fatal on legacy DBs.
      }
    }
    return report;
  }

  /** Read Red-3 Triage telemetry across failure buckets. */
  triageSummary(limit = 20): TriageSummary {
    return summarizeTriage(this.db, limit);
  }

  /** Verify and summarize SHA-256 chained delivery receipts. */
  receiptSummary(limit = 500): ReceiptSummary {
    return summarizeReceipts(this.db, limit);
  }

  /**
   * Settle verified `'held'` receipts at turn end for rules injected in
   * `sessionId` that survived without a related failure in this window.
   */
  recordHeldReceipts(sessionId: string, projectScope = '*', tokensPerHold?: number): number {
    const ids = injectedIds(this.db, sessionId);
    if (ids.length === 0) return 0;
    const model = resolveModel(this.db, sessionId);
    return recordHeldReceiptsForSession(this.db, {
      sessionId,
      ruleIds: ids,
      model,
      projectScope,
      tokensPerHold,
    });
  }

  /** Persist a redacted live Pre-Flight Guard interception into the audit ledger. */
  recordGuardEvent(entry: NewGuardEvent): void {
    recordGuardEvent(this.db, entry);
  }

  /** Read-only summary and recent rows from the live Pre-Flight Guard audit ledger. */
  guardEventSummary(limit = 25): GuardEventSummary {
    return summarizeGuardEvents(this.db, limit);
  }

  /** Build per-model immunity matrix + adaptive escalation targets. */
  modelImmunity(magpie?: MagpieTelemetryReport | null) {
    return buildModelImmunityReport(this.db, magpie);
  }

  /** Register or update a discovered workspace profile. */
  upsertWorkspaceProfile(profile: WorkspaceProfile): void {
    this.db
      .prepare(
        `INSERT INTO workspace_profiles
           (scope_id, name, root_path, stack, baseline, rules_count, source, last_scanned_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_id) DO UPDATE SET
           name = excluded.name,
           root_path = excluded.root_path,
           stack = excluded.stack,
           baseline = excluded.baseline,
           rules_count = excluded.rules_count,
           source = excluded.source,
           last_scanned_at = excluded.last_scanned_at`,
      )
      .run(
        profile.scope_id,
        profile.name,
        profile.root_path,
        profile.stack,
        profile.baseline,
        profile.rules_count,
        profile.source,
        profile.last_scanned_at,
      );
  }

  /** List all discovered/ingested workspace profiles. */
  listWorkspaceProfiles(): WorkspaceProfile[] {
    return this.db
      .prepare('SELECT * FROM workspace_profiles ORDER BY rules_count DESC, name ASC')
      .all() as unknown as WorkspaceProfile[];
  }

  claimJob(): DistillJob | null {
    return claimJob(this.db);
  }

  /** Newest jobs for telemetry (ROADMAP 3.3); read-only. */
  listJobs(limit = 500): DistillJob[] {
    return listRecentJobs(this.db, limit);
  }

  /** @internal Read-only counts for the fixed evolution window (ROADMAP 3.3). */
  completedJobWeeks(now: number): number[] {
    return countCompletedJobWeeks(this.db, now);
  }

  /** Claim up to `count` pending jobs, for batch distillation. */
  claimJobs(count: number): DistillJob[] {
    return claimJobs(this.db, count);
  }

  finishJob(id: number, status: 'done' | 'failed' | 'skipped', note = ''): void {
    finishJob(this.db, id, status, note);
  }

  /** Bump a named meta counter (value metrics surfaced by stats/doctor). */
  bumpMeta(key: string, delta = 1): number {
    return bumpMeta(this.db, key, delta);
  }

  /** Attach a note to a job without changing its status. */
  finishJobNote(id: number, note: string): void {
    this.db
      .prepare('UPDATE distill_jobs SET note = ?, updated_at = ? WHERE id = ?')
      .run(note.slice(0, 400), Date.now(), id);
  }

  requeueStuckJobs(): number {
    return requeueStuckJobs(this.db);
  }

  pendingJobCount(): number {
    return pendingJobCount(this.db);
  }

  close(): void {
    try {
      this.globalStore?.close();
    } catch {
      // already closed
    }
    this.db.close();
  }
}