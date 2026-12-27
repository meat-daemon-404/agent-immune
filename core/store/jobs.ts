import type { DatabaseSync } from 'node:sqlite';

/** A distillation job waiting for (or held by) the background worker. */
export interface DistillJob {
  id: number;
  tool_name: string;
  failure_trace: string;
  success_trace: string;
  injected_ids: string;
  human_hint?: string;
  /** Action-diff provenance (JSON text in the DB, parsed on claim). */
  repair_path?: string[];
  /** ROADMAP 1.4b: '' (self-repair) or 'user_correction'. */
  origin?: string;
  project_scope?: string;
  cwd?: string;
  status: string;
  note: string;
  created_at: number;
  updated_at: number;
}

export function enqueueJob(
  db: DatabaseSync,
  toolName: string,
  failureTrace: string,
  successTrace: string,
  injectedIds: number[],
  humanHint = '',
  repairPath: string[] = [],
  origin = '',
  projectScope = '*',
  cwd = '',
): number {
  const now = Date.now();
  const info = db
    .prepare(
      `INSERT INTO distill_jobs
         (tool_name, failure_trace, success_trace, injected_ids, human_hint, repair_path, origin, project_scope, cwd, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
    .run(
      toolName,
      failureTrace,
      successTrace,
      JSON.stringify(injectedIds),
      humanHint,
      JSON.stringify(repairPath.slice(-3)),
      origin,
      projectScope,
      cwd,
      now,
      now,
    );
  return Number(info.lastInsertRowid);
}

/**
 * Claim the oldest pending job atomically.
 *
 * A single UPDATE ... RETURNING is used so two workers racing on the same
 * database cannot both take the same job.
 */
export function claimJob(db: DatabaseSync): DistillJob | null {
  const row = db
    .prepare(
      `UPDATE distill_jobs SET status = 'running', updated_at = ?
        WHERE id = (
          SELECT id FROM distill_jobs WHERE status = 'pending'
           ORDER BY created_at ASC LIMIT 1
        )
        RETURNING *`,
    )
    .get(Date.now()) as (DistillJob & { repair_path?: unknown }) | undefined;
  if (!row) return null;
  // The column stores JSON text; surface it as an array like the antibodies do.
  try {
    const parsed: unknown = JSON.parse(String(row.repair_path ?? '[]'));
    row.repair_path = Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === 'string')
      : [];
  } catch {
    row.repair_path = [];
  }
  return row;
}

/**
 * Claim up to `count` pending jobs atomically.
 *
 * One statement per claim keeps the race posture of `claimJob`; batching is the
 * caller's concern so a partial claim is still safe.
 */
export function claimJobs(db: DatabaseSync, count: number): DistillJob[] {
  const out: DistillJob[] = [];
  const wanted = Math.max(1, Math.min(count, 16));
  for (let i = 0; i < wanted; i += 1) {
    const job = claimJob(db);
    if (!job) break;
    out.push(job);
  }
  return out;
}

export function finishJob(
  db: DatabaseSync,
  id: number,
  status: 'done' | 'failed' | 'skipped',
  note?: string,
): void {
  if (note === undefined) {
    // No note argument = leave the note alone: finishJobNote may have just
    // recorded a degradation reason the terminal status must not wipe.
    db.prepare('UPDATE distill_jobs SET status = ?, updated_at = ? WHERE id = ?').run(
      status,
      Date.now(),
      id,
    );
    return;
  }
  db.prepare('UPDATE distill_jobs SET status = ?, note = ?, updated_at = ? WHERE id = ?').run(
    status,
    note.slice(0, 400),
    Date.now(),
    id,
  );
}

/** Newest jobs for telemetry (ROADMAP 3.3); read-only. */
export function listRecentJobs(db: DatabaseSync, limit = 500): DistillJob[] {
  const rows = db
    .prepare('SELECT * FROM distill_jobs ORDER BY created_at DESC LIMIT ?')
    .all(limit) as unknown as Array<DistillJob & { repair_path?: unknown }>;
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(String(row.repair_path ?? '[]'));
      row.repair_path = Array.isArray(parsed)
        ? parsed.filter((v): v is string => typeof v === 'string')
        : [];
    } catch {
      row.repair_path = [];
    }
  }
  return rows;
}

/** Fixed elapsed-week window shared by the two evolution chart series. */
export const EVOLUTION_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const EVOLUTION_WEEKS = 8;

/**
 * Completed jobs in the eight evolution weeks, oldest first. Aggregate only the
 * requested window against the existing (status, created_at) index instead
 * of retrieving a sample of jobs (and their traces). One statement observes
 * a single snapshot; buckets use elapsed time, not calendar weeks.
 */
export function countCompletedJobWeeks(
  db: DatabaseSync,
  now: number,
): number[] {
  const counts = new Array<number>(EVOLUTION_WEEKS).fill(0);
  if (!Number.isFinite(now)) return counts;
  const rows = db.prepare(
    `WITH RECURSIVE buckets(age_bucket) AS (
       VALUES (0)
       UNION ALL SELECT age_bucket + 1 FROM buckets WHERE age_bucket + 1 < ?
     )
     SELECT age_bucket, (
       SELECT COUNT(*) FROM distill_jobs
       WHERE status = 'done'
         AND created_at > ? - (age_bucket + 1) * ?
         AND created_at <= ? - age_bucket * ?
     ) AS n FROM buckets`,
  ).all(EVOLUTION_WEEKS, now, EVOLUTION_WEEK_MS, now, EVOLUTION_WEEK_MS) as Array<{
    age_bucket: number;
    n: number;
  }>;
  for (const row of rows) {
    if (row.age_bucket >= 0 && row.age_bucket < EVOLUTION_WEEKS) {
      counts[EVOLUTION_WEEKS - 1 - row.age_bucket] = row.n;
    }
  }
  return counts;
}

/**
 * How long a 'running' claim may be silent before another drain may take it.
 *
 * A claim is only held for the life of one drain, and the drain aborts its
 * model calls at its own deadline — but `backfill --budget-ms` may legitimately
 * pass ten minutes, so a five-minute window let a hook's turn-end drain steal
 * jobs out from under a live backfill and distil the same episode twice. The
 * window must therefore exceed the largest legal budget (plus request
 * overhead), not the common one.
 */
export const STUCK_JOB_MS = 15 * 60 * 1000;

/** Recover jobs whose worker died mid-flight, so they are not lost forever. */
export function requeueStuckJobs(db: DatabaseSync, olderThanMs = STUCK_JOB_MS): number {
  const info = db
    .prepare(
      `UPDATE distill_jobs SET status = 'pending', updated_at = ?
        WHERE status = 'running' AND updated_at < ?`,
    )
    .run(Date.now(), Date.now() - olderThanMs);
  return Number(info.changes);
}

export function pendingJobCount(db: DatabaseSync): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM distill_jobs WHERE status = 'pending'").get() as
    | { n: number }
    | undefined;
  return row?.n ?? 0;
}
