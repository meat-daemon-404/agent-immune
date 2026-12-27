import type { DatabaseSync } from 'node:sqlite';
import { redact } from '../redact.js';
import { looksEchoPrescription } from '../rewrite.js';
import type { Antibody, AntibodyStatus, NewAntibody } from '../types.js';
import { buildFtsQuery, cjkBigrams, tokenize } from './tokenize.js';
import { isRelated } from '../relevance.js';
import { prescriptionSimilarity } from '../similarity.js';
import { expandConceptQuery } from '../retrieval.js';
import { classifyRuleQuality } from '../hygiene.js';
import { inferRootCause } from '../rubric.js';
import { recordTriageEvent, triagePostInjectionFailure } from '../triage.js';

/** An antibody is retired after this many injected-but-still-failed episodes. */
export const RETIRE_AFTER_FAILURES = 3;

/**
 * …and only if that many failures is a real share of its deliveries.
 */
export const RETIRE_FAILURE_RATE = 0.25;

/** True when the evidence says this rule is noise rather than occasionally unlucky. */
export function shouldRetire(hitCount: number, failCount: number): boolean {
  if (failCount < RETIRE_AFTER_FAILURES) return false;
  const deliveries = Math.max(hitCount, failCount);
  return failCount >= deliveries * RETIRE_FAILURE_RATE;
}

/**
 * Wilson score lower confidence bound for a Bernoulli failure/ignore rate.
 * Prevents low-sample flukes from looking catastrophic while still surfacing
 * high-hit rules with statistically significant systematic failure.
 */
export function wilsonLowerBound(failures: number, trials: number, z = 1.645): number {
  if (trials <= 0 || failures <= 0) return 0;
  const p = Math.min(1, failures / trials);
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const center = p + z2 / (2 * trials);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * trials)) / trials);
  return Math.max(0, (center - margin) / denom);
}

/**
 * V4.2 anti-rot reliability multiplier in [0.25, 1.0].
 * Penalizes rules whose failure or ignore rates exceed random chance so noisy
 * high-hit rules can no longer stay permanently pinned at the top of recall.
 */
export function effectiveReliabilityFactor(
  hitCount: number,
  failCount: number,
  ignoredCount = 0,
): number {
  const trials = Math.max(hitCount, failCount + ignoredCount, 0);
  if (trials < 3) return 1.0;
  const failBound = wilsonLowerBound(failCount, trials, 1.28);
  const ignBound = wilsonLowerBound(ignoredCount, trials, 1.28);
  // Ignores weigh half as much as explicit post-injection failures.
  const weightedRisk = Math.min(0.75, failBound * 2.2 + ignBound * 1.1);
  return Math.max(0.25, Number((1 - weightedRisk).toFixed(4)));
}

/** Monotonic metadata key bumped on antibody mutations for O(1) cache validation. */
export const RULES_EPOCH_META_KEY = 'rules_epoch';

export function bumpRulesEpoch(db: DatabaseSync): void {
  try {
    db.prepare(
      `INSERT INTO meta (key, value) VALUES (?, '1')
       ON CONFLICT(key) DO UPDATE SET value = CAST(COALESCE(CAST(value AS INTEGER), 0) + 1 AS TEXT)`,
    ).run(RULES_EPOCH_META_KEY);
  } catch {
    // Non-fatal on read-only DBs or minimal test tables.
  }
}

function collectRuleBigrams(
  trigger: string,
  symptom: string,
  prescription: string,
): Array<{ gram: string; inTrigger: number }> {
  const trigSet = new Set(cjkBigrams(trigger, 64));
  const bodySet = new Set(cjkBigrams(`${symptom} ${prescription}`, 96));
  const out: Array<{ gram: string; inTrigger: number }> = [];
  const all = new Set([...trigSet, ...bodySet]);
  for (const gram of all) {
    out.push({ gram, inTrigger: trigSet.has(gram) ? 1 : 0 });
  }
  return out;
}

/** Sync the additive `cjk_bigrams` inverted index for a single rule. */
export function syncCjkBigrams(
  db: DatabaseSync,
  ruleId: number,
  trigger: string,
  symptom: string,
  prescription: string,
  status: AntibodyStatus,
): void {
  try {
    db.prepare('DELETE FROM cjk_bigrams WHERE rule_id = ?').run(ruleId);
    if (status !== 'active') return;
    const grams = collectRuleBigrams(trigger, symptom, prescription);
    if (grams.length === 0) return;
    const ins = db.prepare(
      'INSERT OR REPLACE INTO cjk_bigrams (gram, rule_id, in_trigger) VALUES (?, ?, ?)',
    );
    for (const g of grams) ins.run(g.gram, ruleId, g.inTrigger);
  } catch {
    // Non-fatal on legacy DBs before additive migration.
  }
}

/** Rebuild the additive `cjk_bigrams` inverted index for all active rules. */
export function rebuildCjkBigrams(db: DatabaseSync): number {
  let count = 0;
  try {
    const rows = db
      .prepare("SELECT id, trigger_pattern, symptom, prescription FROM antibodies WHERE status = 'active'")
      .all() as Array<{ id: number; trigger_pattern: string; symptom: string; prescription: string }>;
    db.prepare('DELETE FROM cjk_bigrams').run();
    const ins = db.prepare(
      'INSERT OR REPLACE INTO cjk_bigrams (gram, rule_id, in_trigger) VALUES (?, ?, ?)',
    );
    for (const r of rows) {
      for (const g of collectRuleBigrams(r.trigger_pattern, r.symptom, r.prescription)) {
        ins.run(g.gram, r.id, g.inTrigger);
        count += 1;
      }
    }
  } catch {
    // Ignore on read-only or legacy DBs.
  }
  return count;
}

/** Prescriptions at or above this similarity are the same rule. */
export const MERGE_THRESHOLD = 0.7;

/** Where a new rule came from; decides whether it may overwrite existing text. */
export interface InsertOptions {
  /** Distilled from a human correction — the highest-authority source. */
  humanHint?: boolean;
  /** Distilled by the model (as opposed to the deterministic rule path). */
  fromLlm?: boolean;
  /**
   * Idempotent hydration mode (team-sync / vaccine lockfile import):
   * if an exact or near-duplicate rule already exists, return `null` without
   * incrementing `hit_count` or mutating existing counters (AGENTS.md #9).
   */
  skipIfExists?: boolean;
}

/** Escape a token for a bound LIKE value (the pattern part is constant). */
function escapeLike(token: string): string {
  return token.replace(/[\\%_]/g, '\\$&');
}

function findMergeCandidates(
  db: DatabaseSync,
  trigger: string,
  projectScope: string,
): Array<{ id: number; trigger_pattern: string; prescription: string; symptom: string; project_scope: string }> {
  const exactRow = db
    .prepare(
      `SELECT id, trigger_pattern, prescription, symptom, project_scope FROM antibodies
        WHERE status = 'active' AND project_scope = ? AND trigger_pattern = ?
        LIMIT 1`,
    )
    .get(projectScope, trigger) as
    | { id: number; trigger_pattern: string; prescription: string; symptom: string; project_scope: string }
    | undefined;
  const out: Array<{ id: number; trigger_pattern: string; prescription: string; symptom: string; project_scope: string }> =
    exactRow ? [exactRow] : [];
  const seen = new Set<number>(out.map((r) => r.id));

  // V4.2 O(log N) fast path: use FTS5 trigram MATCH instead of 8 full-table
  // LIKE '%token%' scans (cuts 10k-rule indexing from ~30s O(N^2) to sub-2s).
  const ftsQuery = buildFtsQuery(trigger);
  if (ftsQuery) {
    try {
      const ftsRows = db
        .prepare(
          `SELECT a.id, a.trigger_pattern, a.prescription, a.symptom, a.project_scope
             FROM antibodies_fts f
             JOIN antibodies a ON a.id = f.rowid
            WHERE antibodies_fts MATCH ?
              AND a.status = 'active'
              AND a.project_scope = ?
            ORDER BY bm25(antibodies_fts)
            LIMIT 25`,
        )
        .all(ftsQuery, projectScope) as Array<{
        id: number;
        trigger_pattern: string;
        prescription: string;
        symptom: string;
        project_scope: string;
      }>;
      for (const r of ftsRows) {
        if (!seen.has(r.id)) {
          seen.add(r.id);
          out.push(r);
          if (out.length >= 25) return out;
        }
      }
      return out;
    } catch {
      // Fall through to LIKE for malformed queries.
    }
  }

  const tokens = tokenize(trigger, 8);
  if (tokens.length === 0) return out;
  const clauses: string[] = [];
  const params: Array<string> = [];
  for (const token of tokens) {
    clauses.push("trigger_pattern LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(token)}%`);
  }
  const fallbackRows = db
    .prepare(
      `SELECT id, trigger_pattern, prescription, symptom, project_scope FROM antibodies
        WHERE status = 'active'
          AND project_scope = ?
          AND (${clauses.join(' OR ')})
        LIMIT 25`,
    )
    .all(projectScope, ...params) as Array<{
    id: number;
    trigger_pattern: string;
    prescription: string;
    symptom: string;
    project_scope: string;
  }>;
  for (const r of fallbackRows) {
    if (!seen.has(r.id)) {
      seen.add(r.id);
      out.push(r);
      if (out.length >= 25) break;
    }
  }
  return out;
}

/**
 * Union the incoming trigger into the stored one, keeping every recall path
 * the rule has earned.
 */
export function mergeTriggers(existing: string, incoming: string): string | null {
  const oldTokens = existing.split(/\s+/).filter(Boolean);
  const seen = new Set(oldTokens.map((t) => t.toLowerCase()));
  const added: string[] = [];
  for (const token of incoming.split(/\s+/).filter(Boolean)) {
    const key = token.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      added.push(token);
    }
  }
  if (added.length === 0) return null;
  const shares = incoming
    .split(/\s+/)
    .some((t) => oldTokens.some((o) => o.toLowerCase() === t.toLowerCase()));
  if (!shares) return null;
  const merged = [...oldTokens, ...added].join(' ');
  if (merged.length > 200) return null;
  return merged;
}

/** Parse the stored JSON action-diff into an array; tolerate legacy rows. */
function parseRepairPath(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function rowToAntibody(row: Record<string, unknown>): Antibody {
  return { ...(row as unknown as Antibody), repair_path: parseRepairPath(row.repair_path) };
}

/** One rule by id, or null. Read-only. */
export function getAntibodyById(db: DatabaseSync, id: number): Antibody | null {
  const row = db.prepare('SELECT * FROM antibodies WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToAntibody(row) : null;
}

/**
 * ROADMAP 2.2 — mutate an injected-but-still-failed rule into a refined child.
 */
export function mutateRule(
  db: DatabaseSync,
  parentId: number,
  incomingTokens: string,
  evidence: { repairPath?: string[]; humanHint?: string } = {},
): number | null {
  const hasEvidence =
    (evidence.repairPath ?? []).length > 0 || Boolean(evidence.humanHint?.trim());
  if (!hasEvidence) return null;
  const parent = getAntibodyById(db, parentId);
  if (!parent || parent.status !== 'active') return null;
  const refined = mergeTriggers(parent.trigger_pattern, incomingTokens);
  if (!refined || refined === parent.trigger_pattern) return null;
  const now = Date.now();
  let began = false;
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
      began = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/within a transaction/i.test(msg)) throw err;
    }
    const info = db
      .prepare(
        `INSERT INTO antibodies
           (trigger_pattern, symptom, prescription, tool_name, repair_path,
            prescription_source, origin, env_fingerprint, parent_id, mutated_at,
            project_scope, quality_grade, rubric_score, root_cause, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        refined,
        parent.symptom,
        parent.prescription,
        parent.tool_name,
        toRepairJson(evidence.repairPath),
        parent.prescription_source ?? '',
        parent.origin ?? '',
        parent.env_fingerprint ?? '',
        parentId,
        now,
        parent.project_scope ?? '*',
        parent.quality_grade ?? 'advice',
        parent.rubric_score ?? 70,
        parent.root_cause ?? '',
        now,
        now,
      );
    db.prepare(
      "UPDATE antibodies SET status = 'retired', retire_reason = 'mutated_to_child', updated_at = ? WHERE id = ?",
    ).run(now, parentId);
    if (began) db.exec('COMMIT');
    return Number(info.lastInsertRowid);
  } catch (err) {
    if (began) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
    }
    throw err;
  }
}

/** Normalise and cap an incoming action diff for storage. */
function toRepairJson(repairPath?: string[]): string {
  const actions = (repairPath ?? [])
    .filter((v): v is string => typeof v === 'string')
    .map((v) => redact(v).trim().slice(0, 120))
    .filter(Boolean)
    .slice(-3);
  return JSON.stringify(actions);
}

export function insertAntibody(
  db: DatabaseSync,
  ab: NewAntibody,
  options: InsertOptions = {},
): number | null {
  const trigger = redact(ab.trigger_pattern).trim().slice(0, 200);
  const symptom = redact(ab.symptom).trim().slice(0, 160);
  const prescription = redact(ab.prescription).trim().slice(0, 200);
  if (!trigger || !prescription) return null;

  const incomingScope = ab.project_scope?.trim() || '*';
  const verdict = classifyRuleQuality({
    trigger_pattern: trigger,
    symptom,
    prescription,
    tool_name: ab.tool_name ?? null,
    repair_path: ab.repair_path,
    prescription_source: ab.prescription_source ?? (options.fromLlm ? 'llm' : options.humanHint ? 'human' : ''),
    origin: ab.origin,
  });
  const qualityGrade = ab.quality_grade ?? verdict.grade;
  const rubricScore = ab.rubric_score ?? verdict.score;
  const rootCause = ab.root_cause || inferRootCause(symptom, prescription, ab.repair_path);
  // Universal advice upgrades scope to '*'; project tactics stay locked to incomingScope.
  const effectiveScope = verdict.universalEligible && incomingScope === '*' ? '*' : incomingScope;
  // Direct store.insert() calls preserve active status unless the caller (e.g.
  // distiller / hygiene repair) explicitly passes status = 'quarantined', so
  // rewriteEchoes / hostRewriteCandidates / share-gate tests stay observable.
  const initialStatus: AntibodyStatus = ab.status ?? 'active';
  const retireReason = initialStatus === 'quarantined' ? (verdict.quarantineReason ?? 'hygiene_quarantined') : '';

  const now = Date.now();

  // 1. Exact prescription match within compatible active scope.
  //    Inactive (retired / quarantined) rows are excluded so re-learning a
  //    previously retired lesson creates a fresh active antibody rather than
  //    silently bumping counters on a dead row.
  const exact = db
    .prepare(
      `SELECT id, trigger_pattern, project_scope FROM antibodies
        WHERE status = 'active'
          AND prescription = ?
          AND (project_scope = '*' OR project_scope = ?)
        LIMIT 1`,
    )
    .get(prescription, effectiveScope) as
    | { id: number; trigger_pattern: string; project_scope: string }
    | undefined;
  if (exact) {
    if (options.skipIfExists) return null;
    const merged = mergeTriggers(exact.trigger_pattern, trigger);
    const nextScope = exact.project_scope === '*' || effectiveScope === '*' ? '*' : exact.project_scope;
    if (merged) {
      db.prepare(
        'UPDATE antibodies SET trigger_pattern = ?, project_scope = ?, hit_count = hit_count + 1, updated_at = ? WHERE id = ?',
      ).run(merged, nextScope, now, exact.id);
      const cur = getAntibodyById(db, exact.id);
      if (cur) syncCjkBigrams(db, exact.id, cur.trigger_pattern, cur.symptom, cur.prescription, cur.status);
    } else {
      db.prepare(
        'UPDATE antibodies SET project_scope = ?, hit_count = hit_count + 1, updated_at = ? WHERE id = ?',
      ).run(nextScope, now, exact.id);
    }
    bumpRulesEpoch(db);
    return exact.id;
  }

  // 2. Near-duplicate: overlapping trigger, similar prescription.
  if (initialStatus === 'active') {
    const candidates = findMergeCandidates(db, trigger, effectiveScope);
    for (const candidate of candidates) {
      if (prescriptionSimilarity(candidate.prescription, prescription) < MERGE_THRESHOLD) continue;
      if (options.skipIfExists) return null;
      if (options.humanHint || options.fromLlm) {
        const mergedTrigger = mergeTriggers(candidate.trigger_pattern, trigger);
        db.prepare(
          `UPDATE antibodies
              SET prescription = ?, symptom = ?, trigger_pattern = ?,
                  quality_grade = ?, rubric_score = ?, root_cause = ?,
                  hit_count = hit_count + 1, updated_at = ?
            WHERE id = ?`,
        ).run(
          prescription,
          symptom || candidate.symptom,
          mergedTrigger ?? candidate.trigger_pattern,
          qualityGrade,
          rubricScore,
          rootCause,
          now,
          candidate.id,
        );
      } else {
        const mergedTrigger = mergeTriggers(candidate.trigger_pattern, trigger);
        db.prepare(
          'UPDATE antibodies SET trigger_pattern = ?, hit_count = hit_count + 1, updated_at = ? WHERE id = ?',
        ).run(mergedTrigger ?? candidate.trigger_pattern, now, candidate.id);
      }
      const cur = getAntibodyById(db, candidate.id);
      if (cur) syncCjkBigrams(db, candidate.id, cur.trigger_pattern, cur.symptom, cur.prescription, cur.status);
      bumpRulesEpoch(db);
      return candidate.id;
    }
  }

  const info = db
    .prepare(
      `INSERT INTO antibodies
         (trigger_pattern, symptom, prescription, status, tool_name, repair_path,
          prescription_source, origin, env_fingerprint, project_scope, quality_grade,
          rubric_score, root_cause, retire_reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      trigger,
      symptom,
      prescription,
      initialStatus,
      ab.tool_name ?? null,
      toRepairJson(ab.repair_path),
      ab.prescription_source ?? (options.fromLlm ? 'llm' : options.humanHint ? 'human' : ''),
      ab.origin ?? '',
      ab.env_fingerprint ?? '',
      effectiveScope,
      qualityGrade,
      rubricScore,
      rootCause,
      retireReason,
      now,
      now,
    );
  const newId = Number(info.lastInsertRowid);
  syncCjkBigrams(db, newId, trigger, symptom, prescription, initialStatus);
  bumpRulesEpoch(db);
  if (ab.env_fingerprint) {
    db.prepare(
      `UPDATE antibodies
          SET status = 'retired', retire_reason = 'superseded_by_env_upgrade', updated_at = ?
        WHERE status = 'active' AND probation_at > 0
          AND id != ?
          AND (project_scope = ? OR project_scope = '*')
          AND tool_name IS ?
          AND symptom = ?`,
    ).run(now, newId, effectiveScope, ab.tool_name ?? null, symptom);
  }
  return newId;
}

/**
 * Rank active antibodies against free text, scoped by workspace and expanded
 * via the bilingual developer concept graph.
 */
export function findMatches(
  db: DatabaseSync,
  text: string,
  limit: number,
  projectScope = '*',
): Antibody[] {
  const expanded = expandConceptQuery(text);
  const rows: Antibody[] = [];
  const seen = new Set<number>();
  const scopeFilter = "(a.project_scope = '*' OR a.project_scope = ? OR ? = '*')";

  const ftsQuery = buildFtsQuery(expanded);
  if (ftsQuery) {
    try {
      const raw = db
        .prepare(
          `SELECT a.* FROM antibodies a
             JOIN antibodies_fts f ON a.id = f.rowid
            WHERE antibodies_fts MATCH ?
              AND a.status = 'active'
              AND a.quality_grade != 'quarantined'
              AND ${scopeFilter}
            ORDER BY bm25(antibodies_fts)
            LIMIT ?`,
        )
        .all(ftsQuery, projectScope, projectScope, limit) as unknown as Array<Record<string, unknown>>;
      const hits = raw.map(rowToAntibody);
      for (const row of hits) {
        rows.push(row);
        seen.add(row.id);
      }
    } catch {
      // A malformed MATCH expression must never break the user's turn.
    }
  }

  // Hybrid bilingual union (v4.0): FTS5 trigram cannot index 2-char CJK terms
  // (AGENTS.md #5). Never short-circuit CJK bigram lookup just because FTS5
  // already filled `limit` rows with generic English tokens (e.g. "npm run dev 跨域").
  const bigrams = cjkBigrams(expanded);
  if (bigrams.length === 0) return rows.slice(0, limit);

  try {
    // V4.2 selective B-tree fast path: exclude ultra-high-DF stop-grams (>300 rows)
    // so GROUP BY / ORDER BY never materialize 10,000-row temp B-trees.
    let scored: Array<{ row: Antibody; score: number }> | null = null;
    try {
      const idxHasRows = db.prepare('SELECT 1 FROM cjk_bigrams LIMIT 1').get();
      if (idxHasRows) {
        const placeholders = bigrams.map(() => '?').join(',');
        const dfRows = db
          .prepare(
            `SELECT gram, COUNT(*) AS df FROM cjk_bigrams
              WHERE gram IN (${placeholders})
              GROUP BY gram`,
          )
          .all(...bigrams) as Array<{ gram: string; df: number }>;
        const selectiveGrams = dfRows.filter((r) => r.df <= 300).map((r) => r.gram);
        if (selectiveGrams.length === 0) {
          scored = [];
        } else {
          const selPh = selectiveGrams.map(() => '?').join(',');
          const idxRows = db
            .prepare(
              `SELECT a.*,
                      SUM(CASE WHEN b.in_trigger = 1 THEN 2 ELSE 1 END) AS bigram_score
                 FROM cjk_bigrams b
                 JOIN antibodies a ON a.id = b.rule_id
                WHERE b.gram IN (${selPh})
                  AND a.status = 'active'
                  AND a.quality_grade != 'quarantined'
                  AND ${scopeFilter}
                GROUP BY a.id
                ORDER BY bigram_score DESC, a.hit_count DESC, a.created_at DESC
                LIMIT 24`,
            )
            .all(...selectiveGrams, projectScope, projectScope) as unknown as Array<Record<string, unknown>>;
          scored = idxRows
            .map((raw) => ({
              row: rowToAntibody(raw),
              score: Number(raw.bigram_score ?? 0),
            }))
            .filter((entry) => !seen.has(entry.row.id) && entry.score >= 1);
        }
      }
    } catch {
      scored = null;
    }

    if (scored === null) {
      // Fallback for legacy DBs before `cjk_bigrams` backfill.
      const clause = '(trigger_pattern LIKE ? OR symptom LIKE ? OR prescription LIKE ?)';
      const where = bigrams.map(() => clause).join(' OR ');
      const params: string[] = [];
      for (const gram of bigrams) {
        const needle = `%${gram}%`;
        params.push(needle, needle, needle);
      }

      const rawCandidates = db
        .prepare(
          `SELECT * FROM antibodies a
            WHERE a.status = 'active'
              AND a.quality_grade != 'quarantined'
              AND ${scopeFilter}
              AND (${where})
            ORDER BY a.hit_count DESC, a.created_at DESC
            LIMIT 24`,
        )
        .all(projectScope, projectScope, ...params) as unknown as Array<Record<string, unknown>>;
      const candidates = rawCandidates.map(rowToAntibody);

      scored = candidates
        .filter((row) => !seen.has(row.id))
        .map((row) => {
          const triggerHits = bigrams.filter((gram) => row.trigger_pattern.includes(gram)).length;
          const bodyHits = bigrams.filter((gram) =>
            `${row.symptom} ${row.prescription}`.includes(gram),
          ).length;
          return { row, score: triggerHits * 2 + bodyHits };
        })
        .filter((entry) => entry.score >= 1)
        .sort((a, b) => b.score - a.score || b.row.hit_count - a.row.hit_count);
    }

    if (scored.length > 0) {
      const freeSlots = Math.max(0, limit - rows.length);
      if (freeSlots >= scored.length) {
        for (const entry of scored) {
          rows.push(entry.row);
          seen.add(entry.row.id);
        }
      } else {
        // Reserve at most half the candidate slots (min 1 when limit >= 2) for
        // CJK bigram hits so FTS5 always retains at least ceil(limit / 2) hits.
        const maxCjkSlots = limit >= 2 ? Math.max(1, Math.floor(limit / 2)) : 1;
        const cjkBudget = Math.min(scored.length, Math.max(freeSlots, maxCjkSlots));
        const ftsKeep = Math.max(0, limit - cjkBudget);
        const merged: Antibody[] = rows.slice(0, ftsKeep);
        for (const entry of scored.slice(0, cjkBudget)) {
          merged.push(entry.row);
        }
        return merged.slice(0, limit);
      }
    }
  } catch {
    // The fallback is an optimisation; never let it cost the caller a turn.
  }

  return rows.slice(0, limit);
}

/** Bump hit counters for injected antibodies. */
export function bumpHits(db: DatabaseSync, ids: number[]): void {
  const stmt = db.prepare('UPDATE antibodies SET hit_count = hit_count + 1 WHERE id = ?');
  for (const id of ids) stmt.run(id);
}

/** Record single-shot shared-library promotion timestamp so hot-path matches never re-open global.sqlite. */
export function markPromoted(db: DatabaseSync, id: number, now = Date.now()): void {
  try {
    db.prepare('UPDATE antibodies SET promoted_at = ? WHERE id = ?').run(now, id);
  } catch {
    // Non-fatal on legacy DBs before migration.
  }
}

export function listAntibodies(db: DatabaseSync, includeRetired = true): Antibody[] {
  const sql = includeRetired
    ? 'SELECT * FROM antibodies ORDER BY status ASC, hit_count DESC, created_at DESC'
    : "SELECT * FROM antibodies WHERE status = 'active' ORDER BY hit_count DESC, created_at DESC";
  return (db.prepare(sql).all() as unknown as Array<Record<string, unknown>>).map(rowToAntibody);
}

export function removeAntibody(db: DatabaseSync, id: number): boolean {
  let removed = false;
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM model_hits WHERE rule_id = ?').run(id);
    db.prepare('DELETE FROM seed_packs WHERE rule_id = ?').run(id);
    // Keep delivery_receipts append-only so deleting an old antibody never
    // invalidates middle links of the SHA-256 verification chain.
    try {
      db.prepare('DELETE FROM cjk_bigrams WHERE rule_id = ?').run(id);
    } catch {
      // ignore on legacy DBs
    }
    removed = Number(db.prepare('DELETE FROM antibodies WHERE id = ?').run(id).changes) > 0;
    if (removed) bumpRulesEpoch(db);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return removed;
}

export function setAntibodyStatus(
  db: DatabaseSync,
  id: number,
  status: AntibodyStatus,
  retireReason?: string,
): boolean {
  const now = Date.now();
  if (retireReason !== undefined) {
    const info = db
      .prepare('UPDATE antibodies SET status = ?, retire_reason = ?, updated_at = ? WHERE id = ?')
      .run(status, retireReason, now, id);
    const changed = Number(info.changes) > 0;
    if (changed) {
      const cur = getAntibodyById(db, id);
      if (cur) syncCjkBigrams(db, id, cur.trigger_pattern, cur.symptom, cur.prescription, status);
      bumpRulesEpoch(db);
    }
    return changed;
  }
  if (status === 'active') {
    const info = db
      .prepare("UPDATE antibodies SET status = 'active', retire_reason = '', updated_at = ? WHERE id = ?")
      .run(now, id);
    const changed = Number(info.changes) > 0;
    if (changed) {
      const cur = getAntibodyById(db, id);
      if (cur) syncCjkBigrams(db, id, cur.trigger_pattern, cur.symptom, cur.prescription, 'active');
      bumpRulesEpoch(db);
    }
    return changed;
  }
  const info = db
    .prepare('UPDATE antibodies SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, now, id);
  const changed = Number(info.changes) > 0;
  if (changed) {
    try {
      db.prepare('DELETE FROM cjk_bigrams WHERE rule_id = ?').run(id);
    } catch {
      // ignore on legacy DBs
    }
    bumpRulesEpoch(db);
  }
  return changed;
}

export interface PenaltyContext {
  failureText: string;
  toolName: string;
  sessionId?: string;
  projectScope?: string;
}

/**
 * Red-3 Triaged Anti-Rot: classifies post-injection failure before penalizing
 * or retiring a rule, preventing flake/scope-leak/ignored invariants from killing
 * healthy rules.
 */
export function penalizeAntibodies(
  db: DatabaseSync,
  ids: number[],
  ctx?: PenaltyContext,
): { retired: Antibody[]; penalized: number[] } {
  if (ids.length === 0) return { retired: [], penalized: [] };
  const retired: Antibody[] = [];
  const penalized: number[] = [];
  const now = Date.now();
  const bumpFail = db.prepare(
    'UPDATE antibodies SET fail_count = fail_count + 1, triage_bucket = ?, updated_at = ? WHERE id = ?',
  );
  const bumpIgnored = db.prepare(
    'UPDATE antibodies SET ignored_count = ignored_count + 1, triage_bucket = ?, updated_at = ? WHERE id = ?',
  );

  for (const id of ids) {
    const rawBefore = db.prepare('SELECT * FROM antibodies WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!rawBefore || rawBefore.status !== 'active') continue;
    const before = rowToAntibody(rawBefore);
    if (ctx && !isRelated(before.trigger_pattern, ctx.failureText, ctx.toolName)) continue;

    let nextBucket: string = ctx ? 'stale_or_bad_advice' : '';
    if (ctx) {
      const verdict = triagePostInjectionFailure(
        before,
        ctx.failureText,
        ctx.toolName,
        ctx.projectScope ?? '*',
      );
      if (verdict.bucket === 'flake_or_transient') {
        recordTriageEvent(db, {
          ruleId: id,
          sessionId: ctx.sessionId,
          toolName: ctx.toolName,
          bucket: verdict.bucket,
          reason: verdict.reason,
          actionTaken: 'skipped_penalty',
        });
        continue;
      }
      if (verdict.shouldQuarantine) {
        db.prepare(
          "UPDATE antibodies SET status = 'quarantined', triage_bucket = ?, retire_reason = ?, updated_at = ? WHERE id = ?",
        ).run(verdict.bucket, verdict.reason.slice(0, 120), now, id);
        recordTriageEvent(db, {
          ruleId: id,
          sessionId: ctx.sessionId,
          toolName: ctx.toolName,
          bucket: verdict.bucket,
          reason: verdict.reason,
          actionTaken: 'quarantined_scope_leak',
        });
        continue;
      }
      if (verdict.bucket === 'ignored_by_agent') {
        nextBucket = verdict.bucket;
        bumpIgnored.run(verdict.bucket, now, id);
        recordTriageEvent(db, {
          ruleId: id,
          sessionId: ctx.sessionId,
          toolName: ctx.toolName,
          bucket: verdict.bucket,
          reason: verdict.reason,
          actionTaken: verdict.shouldPenalize ? 'recorded_ignore_and_fail' : 'protected_generic_rule',
        });
        if (!verdict.shouldPenalize) continue;
      } else {
        nextBucket = verdict.bucket;
        recordTriageEvent(db, {
          ruleId: id,
          sessionId: ctx.sessionId,
          toolName: ctx.toolName,
          bucket: verdict.bucket,
          reason: verdict.reason,
          actionTaken: 'penalized',
        });
      }
    }

    bumpFail.run(nextBucket, now, id);
    penalized.push(id);
    if (!shouldRetire(before.hit_count, before.fail_count + 1)) continue;
    setAntibodyStatus(db, id, 'retired');
    retired.push({ ...before, status: 'retired', fail_count: before.fail_count + 1 });
  }
  return { retired, penalized };
}

/** Antibodies worth sharing: proven by repeated successful injection. */
export function exportableAntibodies(
  db: DatabaseSync,
  minHits: number,
  projectScope = '*',
): Antibody[] {
  const raw = db
    .prepare(
      `SELECT * FROM antibodies
        WHERE status = 'active'
          AND hit_count >= ?
          AND (project_scope = '*' OR project_scope = ? OR ? = '*')
        ORDER BY hit_count DESC, created_at DESC`,
    )
    .all(minHits, projectScope, projectScope) as unknown as Array<Record<string, unknown>>;
  return raw
    .map(rowToAntibody)
    .filter((ab) => !looksEchoPrescription(ab.prescription));
}

export function setPrescription(
  db: DatabaseSync,
  id: number,
  prescription: string,
  source: 'rule' | 'llm' | 'human' | 'host_llm',
): boolean {
  const clean = redact(prescription).trim().slice(0, 200);
  if (!clean) return false;
  const existing = getAntibodyById(db, id);
  const nextGrade = existing
    ? classifyRuleQuality({ ...existing, prescription: clean, prescription_source: source })
    : null;
  const grade = nextGrade?.grade ?? 'advice';
  const info = db
    .prepare(
      `UPDATE antibodies
          SET prescription = ?,
              prescription_source = ?,
              quality_grade = ?,
              rubric_score = ?,
              status = CASE WHEN status = 'quarantined' AND ? != 'quarantined' THEN 'active' ELSE status END,
              updated_at = ?
        WHERE id = ?`,
    )
    .run(
      clean,
      source,
      grade,
      nextGrade?.score ?? 85,
      grade,
      Date.now(),
      id,
    );
  const changed = Number(info.changes) > 0;
  if (changed) {
    const cur = getAntibodyById(db, id);
    if (cur) syncCjkBigrams(db, id, cur.trigger_pattern, cur.symptom, cur.prescription, cur.status);
    bumpRulesEpoch(db);
  }
  return changed;
}

export function consolidateAntibodies(
  db: DatabaseSync,
  keepId: number,
  input: {
    trigger: string;
    hitCount: number;
    failCount: number;
    repairs: string[];
    retireIds: number[];
  },
): void {
  const tx = db.prepare('BEGIN');
  try {
    tx.run();
    db.prepare(
      `UPDATE antibodies SET trigger_pattern = ?, hit_count = ?, fail_count = ?,
        repair_path = ?, updated_at = ? WHERE id = ? AND status = 'active'`,
    ).run(input.trigger.slice(0, 200), input.hitCount, input.failCount, toRepairJson(input.repairs), Date.now(), keepId);
    if (input.retireIds.length > 0) {
      const placeholders = input.retireIds.map(() => '?').join(',');
      db.prepare(
        `UPDATE antibodies SET status = 'retired', updated_at = ?
          WHERE id IN (${placeholders}) AND status = 'active'`,
      ).run(Date.now(), ...input.retireIds);
      const move = db.prepare(
        `INSERT INTO model_hits (rule_id, model, hits, fails, updated_at)
          SELECT ?, model, SUM(hits), SUM(fails), MAX(updated_at) FROM model_hits
           WHERE rule_id IN (${placeholders}) GROUP BY model
          ON CONFLICT(rule_id, model) DO UPDATE SET
            hits = hits + excluded.hits, fails = fails + excluded.fails,
            updated_at = MAX(updated_at, excluded.updated_at)`,
      );
      move.run(keepId, ...input.retireIds);
      db.prepare(`DELETE FROM model_hits WHERE rule_id IN (${placeholders})`).run(
        ...input.retireIds,
      );
    }
    db.prepare('COMMIT').run();
  } catch (error) {
    db.prepare('ROLLBACK').run();
    throw error;
  }
}

export function newestActiveId(db: DatabaseSync): number | null {
  const row = db
    .prepare("SELECT id FROM antibodies WHERE status = 'active' ORDER BY id DESC LIMIT 1")
    .get() as { id: number } | undefined;
  return row?.id ?? null;
}

export function retireZombieAntibodies(db: DatabaseSync, olderThanMs: number): number[] {
  const cutoff = Date.now() - olderThanMs;
  const rows = db
    .prepare(
      `SELECT id FROM antibodies
        WHERE status = 'active' AND hit_count = 0 AND created_at < ?`,
    )
    .all(cutoff) as Array<{ id: number }>;

  const retired: number[] = [];
  for (const row of rows) {
    if (setAntibodyStatus(db, row.id, 'retired')) retired.push(row.id);
  }
  return retired;
}

export function pruneZombieAntibodies(db: DatabaseSync, olderThanMs: number): number[] {
  const cutoff = Date.now() - olderThanMs;
  const rows = db
    .prepare(
      `SELECT id FROM antibodies
        WHERE status = 'active' AND hit_count = 0 AND created_at < ?`,
    )
    .all(cutoff) as Array<{ id: number }>;

  const removed: number[] = [];
  for (const row of rows) {
    if (removeAntibody(db, row.id)) removed.push(row.id);
  }
  return removed;
}
