/**
 * Verifiable delivery receipt ledger (v2), inspired by `D:\PAT-HOT\beacon`.
 *
 * Each rule delivery/outcome writes a lightweight chained SHA-256 receipt so
 * model attribution, cross-model survival, and token savings are cryptographically
 * auditable rather than unverified aggregate counters.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { DeliveryReceipt } from './types.js';

export type ReceiptOutcome = DeliveryReceipt['outcome'];

function computeDigest(
  prevDigest: string,
  payload: {
    ruleId: number;
    sessionId: string;
    model: string;
    projectScope: string;
    outcome: ReceiptOutcome;
    tokensEst: number;
    createdAt: number;
  },
): string {
  // Canonical JSON array prevents delimiter collisions if sessionId/model contains `|`.
  const raw = JSON.stringify([
    prevDigest,
    payload.ruleId,
    payload.sessionId,
    payload.model,
    payload.projectScope,
    payload.outcome,
    payload.tokensEst,
    payload.createdAt,
  ]);
  return createHash('sha256').update(raw).digest('hex').slice(0, 24);
}

function computeLegacyPipeDigest(
  prevDigest: string,
  payload: {
    ruleId: number;
    sessionId: string;
    model: string;
    projectScope: string;
    outcome: ReceiptOutcome;
    tokensEst: number;
    createdAt: number;
  },
): string {
  const raw = [
    prevDigest,
    payload.ruleId,
    payload.sessionId,
    payload.model,
    payload.projectScope,
    payload.outcome,
    payload.tokensEst,
    payload.createdAt,
  ].join('|');
  return createHash('sha256').update(raw).digest('hex').slice(0, 24);
}

/** Conservative default token-saving estimate per verified held delivery when no measured retry median exists. */
export const DEFAULT_HELD_TOKENS_EST = 420;

/**
 * Append one chained delivery receipt inside `BEGIN IMMEDIATE` so concurrent
 * hook processes serialize their digest link and never fork the SHA-256 chain.
 */
export function recordDeliveryReceipt(
  db: DatabaseSync,
  entry: {
    ruleId: number;
    sessionId: string;
    model: string;
    projectScope?: string;
    outcome: ReceiptOutcome;
    tokensEst?: number;
  },
): void {
  let began = false;
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
      began = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Only proceed inline when caller ALREADY holds a transaction; on
      // SQLITE_BUSY/lock contention bail out rather than forking the chain.
      if (!/within a transaction/i.test(msg)) return;
    }
    const last = db
      .prepare('SELECT digest FROM delivery_receipts ORDER BY id DESC LIMIT 1')
      .get() as { digest?: string } | undefined;
    const prevDigest = last?.digest ?? 'genesis';
    const createdAt = Date.now();
    const projectScope = entry.projectScope ?? '*';
    const tokensEst = Math.max(0, Math.trunc(entry.tokensEst ?? 0));
    const digest = computeDigest(prevDigest, {
      ruleId: entry.ruleId,
      sessionId: entry.sessionId,
      model: entry.model,
      projectScope,
      outcome: entry.outcome,
      tokensEst,
      createdAt,
    });
    db.prepare(
      `INSERT INTO delivery_receipts
         (rule_id, session_id, model, project_scope, outcome, tokens_est, digest, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.ruleId,
      entry.sessionId,
      entry.model,
      projectScope,
      entry.outcome,
      tokensEst,
      digest,
      createdAt,
    );
    if (began) db.exec('COMMIT');
  } catch {
    if (began) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }
    // Non-fatal telemetry.
  }
}

/**
 * Emit verified `'held'` receipts at turn close for antibodies that were
 * delivered in `sessionId` during the current window and were NOT followed
 * by a `'failed'` receipt or already credited `'held'` in that window.
 *
 * Executed inside ONE `BEGIN IMMEDIATE` transaction so concurrent turn-end
 * hooks cannot double-credit the same held receipt or fork the SHA-256 chain.
 * Returns how many new `'held'` receipts were appended.
 */
export function recordHeldReceiptsForSession(
  db: DatabaseSync,
  opts: {
    sessionId: string;
    ruleIds: ReadonlyArray<number>;
    model: string;
    projectScope?: string;
    tokensPerHold?: number;
    windowMs?: number;
  },
): number {
  const uniqueIds = [...new Set(opts.ruleIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (!opts.sessionId || uniqueIds.length === 0) return 0;

  const since = Date.now() - (opts.windowMs ?? 30 * 60 * 1000);
  const tokensEst = Math.max(0, Math.trunc(opts.tokensPerHold ?? DEFAULT_HELD_TOKENS_EST));
  let credited = 0;
  let began = false;
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
      began = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/within a transaction/i.test(msg)) return 0;
    }

    const priorStmt = db.prepare(
      `SELECT 1 FROM delivery_receipts
        WHERE session_id = ? AND rule_id = ? AND created_at >= ? AND outcome IN ('failed', 'held')
        LIMIT 1`,
    );
    for (const ruleId of uniqueIds) {
      const exists = priorStmt.get(opts.sessionId, ruleId, since);
      if (exists !== undefined) continue;
      recordDeliveryReceipt(db, {
        ruleId,
        sessionId: opts.sessionId,
        model: opts.model,
        projectScope: opts.projectScope ?? '*',
        outcome: 'held',
        tokensEst,
      });
      credited += 1;
    }
    if (began) db.exec('COMMIT');
  } catch {
    if (began) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }
    return 0;
  }
  return credited;
}

export interface ReceiptSummary {
  total: number;
  byOutcome: Record<string, number>;
  byModel: Array<{ model: string; total: number; failed: number; held: number }>;
  estimatedTokensSaved: number;
  chainValid: boolean;
  chainScope: 'full' | 'recent_window';
  verifiedCount: number;
  latestDigest: string;
}

/** Verify digest chain integrity over recent receipts and summarize ROI. */
export function summarizeReceipts(db: DatabaseSync, verifyLimit = 500): ReceiptSummary {
  const totalRow = db.prepare('SELECT COUNT(*) AS n FROM delivery_receipts').get() as { n: number | bigint };
  const total = Number(totalRow.n);
  const cap = Math.max(1, Math.trunc(verifyLimit));

  let rows: DeliveryReceipt[];
  let prev = 'genesis';
  if (total <= cap) {
    rows = db
      .prepare('SELECT * FROM delivery_receipts ORDER BY id ASC')
      .all() as unknown as DeliveryReceipt[];
  } else {
    const desc = db
      .prepare('SELECT * FROM delivery_receipts ORDER BY id DESC LIMIT ?')
      .all(cap) as unknown as DeliveryReceipt[];
    rows = desc.reverse();
    const firstId = rows[0]?.id;
    if (firstId !== undefined) {
      const prior = db
        .prepare('SELECT digest FROM delivery_receipts WHERE id < ? ORDER BY id DESC LIMIT 1')
        .get(firstId) as { digest?: string } | undefined;
      prev = prior?.digest ?? 'genesis';
    }
  }

  let chainValid = true;
  for (const row of rows) {
    const payload = {
      ruleId: row.rule_id,
      sessionId: row.session_id,
      model: row.model,
      projectScope: row.project_scope,
      outcome: row.outcome,
      tokensEst: row.tokens_est,
      createdAt: row.created_at,
    };
    const expected = computeDigest(prev, payload);
    const legacyExpected = computeLegacyPipeDigest(prev, payload);
    if (expected !== row.digest && legacyExpected !== row.digest) chainValid = false;
    prev = row.digest;
  }

  // Aggregate outcomes, per-model breakdown, and total verified held tokens
  // across ALL receipts via SQL so totals stay exact once `total > verifyLimit`
  // and `'delivered'` receipts are never conflated with `'held'` outcomes.
  const byOutcome: Record<string, number> = {};
  const outcomeRows = db
    .prepare('SELECT outcome, COUNT(*) AS n FROM delivery_receipts GROUP BY outcome')
    .all() as Array<{ outcome: string; n: number | bigint }>;
  for (const r of outcomeRows) {
    byOutcome[r.outcome] = Number(r.n);
  }

  const savedRow = db
    .prepare("SELECT COALESCE(SUM(tokens_est), 0) AS s FROM delivery_receipts WHERE outcome = 'held'")
    .get() as { s?: number | bigint } | undefined;
  const estimatedTokensSaved = Number(savedRow?.s ?? 0);

  const modelRows = db
    .prepare(
      `SELECT model,
              COUNT(*) AS total,
              SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN outcome = 'held' THEN 1 ELSE 0 END) AS held
         FROM delivery_receipts
        GROUP BY model
        ORDER BY total DESC`,
    )
    .all() as Array<{ model: string; total: number | bigint; failed: number | bigint; held: number | bigint }>;

  return {
    total,
    byOutcome,
    byModel: modelRows.map((m) => ({
      model: m.model,
      total: Number(m.total),
      failed: Number(m.failed),
      held: Number(m.held),
    })),
    estimatedTokensSaved,
    chainValid,
    chainScope: total <= cap ? 'full' : 'recent_window',
    verifiedCount: rows.length,
    latestDigest: rows.at(-1)?.digest ?? 'genesis',
  };
}
