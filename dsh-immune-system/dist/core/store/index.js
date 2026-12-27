/**
 * Facade over the immune database.
 *
 * Each hook is a separate process, so all cross-event state lives in SQLite
 * rather than module memory. Low-level work is split into `antibodies.ts`
 * (rules) and `episodes.ts` (failure/success pairing).
 */
import { backup } from 'node:sqlite';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveDbPath } from './path.js';
import { openDatabase } from './open.js';
import { GlobalStore, globalDbPathFor, isPromotable } from './global.js';
import { rerank } from './rerank.js';
import { bumpMeta, readMeta, setMeta } from './meta.js';
import { deriveProjectScope, repairLibraryHygiene } from '../hygiene.js';
import { recordDeliveryReceipt, recordHeldReceiptsForSession, summarizeReceipts, } from '../receipts.js';
import { recordGuardEvent, summarizeGuardEvents, } from './guard-events.js';
import { summarizeTriage } from '../triage.js';
import { buildModelImmunityReport } from '../model-intel.js';
import { canonicalToolName } from '../tools.js';
/** meta-table key for the value metric: repeats the plugin measurably prevented. */
export const SUPPRESSED_REPEATS_KEY = 'suppressed_repeats';
/** Runtime truth for the optional model path: rules it produced / times it degraded. */
export const LLM_SUCCESS_KEY = 'llm_distilled';
export const LLM_FALLBACK_KEY = 'llm_fallbacks';
import { bumpTurn, claimPromptTurn, clearPromptTurn, clearTurnState, readTurnState, recordTurnInjection, shouldSuppress, } from './turn-state.js';
import { bumpHits, bumpRulesEpoch, exportableAntibodies, findMatches, getAntibodyById, insertAntibody, listAntibodies, markPromoted, mutateRule, penalizeAntibodies, rebuildCjkBigrams, removeAntibody, setAntibodyStatus, setPrescription as setAntibodyPrescription, consolidateAntibodies, newestActiveId, pruneZombieAntibodies, retireZombieAntibodies, } from './antibodies.js';
import { installSeedPack, removeSeedPack, seededPackCounts } from './seeds.js';
import { crossModelRuleCount, modelBreakdown, recordModelFails, recordModelHits, resolveModel, } from './models.js';
import { claimFailure, hasPendingFailure, injectedIds, injectedPrescriptions, probeStreakCount, pruneStale, recordFailure, recordInjection, recordProbeOutcome, recordRepairAction, topProbeStreak, attachHumanHint, } from './episodes.js';
import { clearStuck, markHypothesized, recordStuckFailure, stuckStreak, topStuckRow, wasHypothesized, } from './stuck.js';
import { applyEnvMetabolism } from '../env-fingerprint.js';
import { DETOUR_MIN_PROBES, detourCount, recentDetours, recordDetour, } from './detours.js';
import { claimJob, claimJobs, countCompletedJobWeeks, enqueueJob, finishJob, listRecentJobs, pendingJobCount, requeueStuckJobs, } from './jobs.js';
export { RETIRE_AFTER_FAILURES } from './antibodies.js';
export { resolveDbPath } from './path.js';
export { tokenize, buildFtsQuery } from './tokenize.js';
export { GlobalStore, globalDbPathFor, isPromotable, GLOBAL_DB_FILE } from './global.js';
export class ImmuneStore {
    db;
    dbPath;
    /** Shared library, opened on first need; undefined = not decided yet. */
    globalStore;
    constructor(opts = {}) {
        this.dbPath =
            opts.dbPath ??
                (opts.dataDir
                    ? resolve(opts.dataDir, 'immune.sqlite')
                    : resolveDbPath(process.env, opts.cwd));
        this.db = openDatabase(this.dbPath);
    }
    insert(ab, opts = {}) {
        return insertAntibody(this.db, ab, opts);
    }
    /**
     * Insert and, when the rule is provably generic, also publish it to the
     * shared library so the next project starts already knowing it.
     */
    insertShared(ab, opts = {}) {
        const id = insertAntibody(this.db, ab, {
            humanHint: opts.humanHint === true,
            fromLlm: opts.fromLlm === true,
        });
        if (id === null)
            return null;
        const global = this.global();
        if (!global)
            return id;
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
        }
        catch {
            // Sharing is an optimisation; never let it cost the caller an insert.
        }
        return id;
    }
    /** Lazily open the shared library; null when sharing is disabled. */
    global() {
        if (this.globalStore !== undefined)
            return this.globalStore;
        if (process.env.IMMUNE_GLOBAL_LIBRARY === '0' || this.dbPath === ':memory:') {
            this.globalStore = null;
            return null;
        }
        try {
            this.globalStore = new GlobalStore(globalDbPathFor(this.dbPath));
        }
        catch {
            this.globalStore = null;
        }
        return this.globalStore;
    }
    match(queryText, opts = {}) {
        const limit = opts.limit ?? 3;
        // Retrieve wide, then rerank: BM25 answers "is the text related", not "is
        // this about the file I am touching right now", and wide >= 12 keeps enough
        // headroom for bilingual FTS5 + CJK bigram union candidates.
        const wide = Math.max(limit * 4, 12);
        const sent = opts.excludeInjected && opts.sessionId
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
        const shared = [];
        const sharedSet = new Set();
        const delivered = new Set(own.map((r) => r.prescription));
        if (own.length < wide) {
            const global = this.global();
            if (global) {
                try {
                    const want = wide - own.length + (sent?.size ?? 0);
                    for (const candidate of global.match(queryText, want)) {
                        if (delivered.has(candidate.prescription))
                            continue;
                        if (sent?.has(candidate.prescription))
                            continue;
                        shared.push(candidate);
                        sharedSet.add(candidate);
                        delivered.add(candidate.prescription);
                        if (own.length + shared.length >= wide)
                            break;
                    }
                }
                catch {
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
        const aff = (r) => targetTool && r.tool_name && canonicalToolName(r.tool_name).toLowerCase() === targetTool ? 0 : 1;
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
            const crossed = rankedOwn.filter((r) => (r.promoted_at ?? 0) === 0 &&
                r.hit_count + 1 >= 5 &&
                isPromotable({ ...r, hit_count: r.hit_count + 1 }, false));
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
                    }
                    catch {
                        // Sharing is best-effort.
                    }
                }
            }
        }
        if (rankedShared.length > 0) {
            try {
                this.global()?.countInjection(rankedShared.map((r) => r.id));
            }
            catch {
                // Counting is best-effort.
            }
        }
        if (opts.sessionId && (rankedOwn.length > 0 || rankedShared.length > 0)) {
            recordInjection(this.db, opts.sessionId, rankedOwn.map((r) => r.id), ranked.map((r) => r.prescription));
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
    hasPendingFailure(sessionId, toolName) {
        return hasPendingFailure(this.db, sessionId, toolName);
    }
    /** Record one repair action for the session's open episodes (action diff). */
    recordRepairAction(sessionId, entry) {
        recordRepairAction(this.db, sessionId, entry);
    }
    /** Consecutive same-target probe count for this session. */
    probeStreakCount(sessionId, signature) {
        return probeStreakCount(this.db, sessionId, signature);
    }
    /** Strongest still-standing probe streak (DSH turn-start advisory). */
    topProbeStreak(sessionId, min = 3) {
        return topProbeStreak(this.db, sessionId, min);
    }
    /** Record a completed call as a probe (+1) or a streak reset (null). */
    recordProbeOutcome(sessionId, signature) {
        recordProbeOutcome(this.db, sessionId, signature);
    }
    // ------------------------------------------------ ROADMAP 1.5 stuck state
    /** Consecutive same-target failures for this session (0 when none). */
    stuckStreak(sessionId, signature) {
        return stuckStreak(this.db, sessionId, signature);
    }
    /** Whether the diagnostic hypothesis already fired for this streak. */
    wasHypothesized(sessionId, signature) {
        return wasHypothesized(this.db, sessionId, signature);
    }
    recordStuckFailure(sessionId, signature) {
        return recordStuckFailure(this.db, sessionId, signature);
    }
    /** The strongest unresolved stuck row (streak >= min, hypothesis undelivered), or null. */
    topStuck(sessionId, minStreak = 2) {
        return topStuckRow(this.db, sessionId, minStreak);
    }
    markHypothesized(sessionId, signature) {
        markHypothesized(this.db, sessionId, signature);
    }
    clearStuck(sessionId, signature) {
        clearStuck(this.db, sessionId, signature);
    }
    // ------------------------------------------- ROADMAP 3.1 env metabolism
    /** SessionStart pass: probation on fingerprint mismatch, re-validation on match. */
    runEnvMetabolism(cwd) {
        return applyEnvMetabolism(this.db, cwd);
    }
    // ------------------------------------------------- ROADMAP 2.3b detours
    /** Record a convergent-detour telemetry row (review candidate). */
    recordDetour(sessionId, signature, probes) {
        recordDetour(this.db, sessionId, signature, probes);
    }
    /** Newest detour rows (telemetry only — never auto-distilled). */
    recentDetours(limit = 20) {
        return recentDetours(this.db, limit);
    }
    detourCount() {
        return detourCount(this.db);
    }
    /** Minimum same-target probes that qualify as a detour. */
    get detourMinProbes() {
        return DETOUR_MIN_PROBES;
    }
    recordInjection(sessionId, ids, prescriptions = []) {
        if (ids.length > 0)
            recordInjection(this.db, sessionId, ids, prescriptions);
    }
    /**
     * Forget this session's repeat-suppression history.
     *
     * Called on resume / clear / compact: those are new contexts, so a rule that
     * was suppressed before must be eligible again.
     */
    resetTurnState(sessionId) {
        clearTurnState(this.db, sessionId);
    }
    /** Claim a prompt once for the active turn; returns false on duplicate mid-turn PreInvocation steps. */
    claimPromptTurn(sessionId, prompt) {
        return claimPromptTurn(this.db, sessionId, prompt);
    }
    /** Release the active-turn prompt lock at `Stop`. */
    clearPromptTurn(sessionId) {
        clearPromptTurn(this.db, sessionId);
    }
    listAll(includeRetired = true) {
        return listAntibodies(this.db, includeRetired);
    }
    /**
     * Read-only search over THIS project's rules, for tooling (the dashboard).
     *
     * Deliberately does NOT bump hit counts or record an injection: browsing in a
     * UI is not the same as delivering a rule to a model, and letting the two
     * share a counter would inflate the numbers that drive promotion and pruning.
     */
    peek(queryText, limit = 50, projectScope = '*') {
        if (!queryText.trim())
            return this.listAll(true).slice(0, limit);
        return findMatches(this.db, queryText, limit, projectScope);
    }
    /** Shared-library rows, for the dashboard's second tab. */
    sharedAntibodies(limit = 100) {
        const global = this.global();
        if (!global)
            return [];
        try {
            return global.listAll(true).slice(0, limit);
        }
        catch {
            return [];
        }
    }
    remove(id) {
        return removeAntibody(this.db, id);
    }
    /** Forget the newest active antibody. Returns its id, or null when none. */
    forgetLast() {
        const id = newestActiveId(this.db);
        if (id === null)
            return null;
        return removeAntibody(this.db, id) ? id : null;
    }
    /** Retire never-injected antibodies older than `olderThanMs` (reversible). */
    retireZombies(olderThanMs) {
        return retireZombieAntibodies(this.db, olderThanMs);
    }
    /** Delete never-injected antibodies older than `olderThanMs` (not reversible). */
    pruneZombies(olderThanMs) {
        return pruneZombieAntibodies(this.db, olderThanMs);
    }
    setStatus(id, status, retireReason) {
        const effectiveReason = retireReason ?? (status === 'retired' ? 'manual' : undefined);
        return setAntibodyStatus(this.db, id, status, effectiveReason);
    }
    /** Read the current SQLite `PRAGMA user_version` schema version. */
    schemaVersion() {
        try {
            const row = this.db.prepare('PRAGMA user_version').get();
            return Number(row?.user_version ?? 0);
        }
        catch {
            return 0;
        }
    }
    /** Write a consistent snapshot; a plain copy of a WAL db can be empty. */
    async backupTo(path) {
        await backup(this.db, path);
    }
    /** Merge proven duplicate lessons, retaining evidence and attribution. */
    consolidateInto(keepId, input) {
        consolidateAntibodies(this.db, keepId, input);
    }
    /** Install a builtin seed pack through the normal insert path. */
    seedPack(pack, rules) {
        return installSeedPack(this.db, pack, rules);
    }
    /** Remove a seed pack; rules changed since seeding are kept and reported. */
    removeSeedPack(pack) {
        return removeSeedPack(this.db, pack);
    }
    /** Per-pack counts of still-recorded seed rules, for the list view. */
    seededPackCounts() {
        return seededPackCounts(this.db);
    }
    /** Replace a prescription's wording, keeping the rule and its counters. */
    setPrescription(id, prescription, source) {
        return setAntibodyPrescription(this.db, id, prescription, source);
    }
    // ---------------------------------------------------- ROADMAP 2.2 mutation
    /** One rule by id, or null. Read-only. */
    byId(id) {
        return getAntibodyById(this.db, id);
    }
    /**
     * Mutate an injected-but-still-failed rule into a refined child (v1 -> v2).
     * Returns the child id, or null when there is no repair evidence, the parent
     * is gone/retired, or the trigger would not actually change.
     */
    mutateRule(parentId, incomingTokens, evidence = {}) {
        return mutateRule(this.db, parentId, incomingTokens, evidence);
    }
    recordFailure(sessionId, toolName, trace, targetSignature = '') {
        return recordFailure(this.db, sessionId, toolName, trace, targetSignature);
    }
    /** Annotate pending failures with what the human said in the next turn. */
    attachHumanHint(sessionId, hint) {
        return attachHumanHint(this.db, sessionId, hint);
    }
    claimFailure(sessionId, toolName, incoming) {
        return claimFailure(this.db, sessionId, toolName, incoming);
    }
    injectedIds(sessionId) {
        return injectedIds(this.db, sessionId);
    }
    penalize(ids, ctx) {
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
    modelBreakdown() {
        return modelBreakdown(this.db);
    }
    /** Rules delivered under more than one model — the cross-model proof. */
    crossModelRules() {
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
        }
        catch {
            // Aging the shared library is best-effort.
        }
        return counts;
    }
    exportable(minHits = 3, projectScope = '*') {
        return exportableAntibodies(this.db, minHits, projectScope);
    }
    /**
     * Row counts by table plus the on-disk size of the database file. Feeds
     * `immune doctor` and the UI; lets retention be observed, not assumed.
     */
    stats() {
        const count = (sql, ...params) => {
            const row = this.db.prepare(sql).get(...params);
            return Number(row.n);
        };
        let dbBytes = null;
        try {
            dbBytes = statSync(this.dbPath).size;
        }
        catch {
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
    metaValue(key) {
        return readMeta(this.db, key);
    }
    /** Write one meta value (timestamps for the sleep-consolidation cooldown). */
    setMetaValue(key, value) {
        setMeta(this.db, key, value);
    }
    enqueueJob(tool, failure, success, injected, humanHint = '', repairPath = [], origin = '', projectScope = '*', cwd = '') {
        return enqueueJob(this.db, tool, failure, success, injected, humanHint, repairPath, origin, projectScope, cwd);
    }
    // ---------------------------------------------------- v2 intelligence & hygiene
    /** Run admission hygiene audit/repair across stored antibodies. */
    repairHygiene(opts = {}) {
        const report = repairLibraryHygiene(this.db, opts);
        if (!opts.dryRun) {
            try {
                rebuildCjkBigrams(this.db);
                bumpRulesEpoch(this.db);
            }
            catch {
                // Non-fatal on legacy DBs.
            }
        }
        return report;
    }
    /** Read Red-3 Triage telemetry across failure buckets. */
    triageSummary(limit = 20) {
        return summarizeTriage(this.db, limit);
    }
    /** Verify and summarize SHA-256 chained delivery receipts. */
    receiptSummary(limit = 500) {
        return summarizeReceipts(this.db, limit);
    }
    /**
     * Settle verified `'held'` receipts at turn end for rules injected in
     * `sessionId` that survived without a related failure in this window.
     */
    recordHeldReceipts(sessionId, projectScope = '*', tokensPerHold) {
        const ids = injectedIds(this.db, sessionId);
        if (ids.length === 0)
            return 0;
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
    recordGuardEvent(entry) {
        recordGuardEvent(this.db, entry);
    }
    /** Read-only summary and recent rows from the live Pre-Flight Guard audit ledger. */
    guardEventSummary(limit = 25) {
        return summarizeGuardEvents(this.db, limit);
    }
    /** Build per-model immunity matrix + adaptive escalation targets. */
    modelImmunity(magpie) {
        return buildModelImmunityReport(this.db, magpie);
    }
    /** Register or update a discovered workspace profile. */
    upsertWorkspaceProfile(profile) {
        this.db
            .prepare(`INSERT INTO workspace_profiles
           (scope_id, name, root_path, stack, baseline, rules_count, source, last_scanned_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_id) DO UPDATE SET
           name = excluded.name,
           root_path = excluded.root_path,
           stack = excluded.stack,
           baseline = excluded.baseline,
           rules_count = excluded.rules_count,
           source = excluded.source,
           last_scanned_at = excluded.last_scanned_at`)
            .run(profile.scope_id, profile.name, profile.root_path, profile.stack, profile.baseline, profile.rules_count, profile.source, profile.last_scanned_at);
    }
    /** List all discovered/ingested workspace profiles. */
    listWorkspaceProfiles() {
        return this.db
            .prepare('SELECT * FROM workspace_profiles ORDER BY rules_count DESC, name ASC')
            .all();
    }
    claimJob() {
        return claimJob(this.db);
    }
    /** Newest jobs for telemetry (ROADMAP 3.3); read-only. */
    listJobs(limit = 500) {
        return listRecentJobs(this.db, limit);
    }
    /** @internal Read-only counts for the fixed evolution window (ROADMAP 3.3). */
    completedJobWeeks(now) {
        return countCompletedJobWeeks(this.db, now);
    }
    /** Claim up to `count` pending jobs, for batch distillation. */
    claimJobs(count) {
        return claimJobs(this.db, count);
    }
    finishJob(id, status, note = '') {
        finishJob(this.db, id, status, note);
    }
    /** Bump a named meta counter (value metrics surfaced by stats/doctor). */
    bumpMeta(key, delta = 1) {
        return bumpMeta(this.db, key, delta);
    }
    /** Attach a note to a job without changing its status. */
    finishJobNote(id, note) {
        this.db
            .prepare('UPDATE distill_jobs SET note = ?, updated_at = ? WHERE id = ?')
            .run(note.slice(0, 400), Date.now(), id);
    }
    requeueStuckJobs() {
        return requeueStuckJobs(this.db);
    }
    pendingJobCount() {
        return pendingJobCount(this.db);
    }
    close() {
        try {
            this.globalStore?.close();
        }
        catch {
            // already closed
        }
        this.db.close();
    }
}
