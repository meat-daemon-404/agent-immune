/**
 * Library snapshots: export / import for cross-machine and team sync.
 *
 * The format is deliberately boring JSON with an explicit format tag, so a
 * future version can refactor the table without breaking old snapshots. Merge
 * semantics are conservative on purpose:
 *
 *  - the prescription is the identity (same rule as the store's own dedupe);
 *  - when both sides know a rule, hit and fail counts take the MAX (a rule used
 *    on two machines has two independent tallies, not two conflicting ones);
 *  - status is active when EITHER side says active — retirement is one
 *    machine's judgement, not a consensus decision;
 *  - rows missing trigger or prescription are counted invalid, not fatal.
 */
import { redact } from './redact.js';
export const SNAPSHOT_FORMAT = 'dsh-immune-library';
export const SNAPSHOT_VERSION = 1;
export function exportLibrary(store) {
    const rows = store.listAll(true).filter((a) => a.status !== 'quarantined');
    return {
        format: SNAPSHOT_FORMAT,
        version: SNAPSHOT_VERSION,
        exported_at: new Date().toISOString(),
        count: rows.length,
        antibodies: rows.map((a) => ({
            trigger_pattern: redact(a.trigger_pattern),
            symptom: redact(a.symptom),
            prescription: redact(a.prescription),
            hit_count: a.hit_count,
            fail_count: a.fail_count,
            status: a.status,
            tool_name: a.tool_name,
            repair_path: (a.repair_path ?? []).map((step) => redact(step)),
            ...(a.project_scope ? { project_scope: a.project_scope } : {}),
            ...(a.quality_grade ? { quality_grade: a.quality_grade } : {}),
            ...(typeof a.rubric_score === 'number' ? { rubric_score: a.rubric_score } : {}),
            ...(a.root_cause ? { root_cause: a.root_cause } : {}),
            ...(a.prescription_source ? { prescription_source: a.prescription_source } : {}),
            ...(a.origin ? { origin: a.origin } : {}),
            created_at: a.created_at,
        })),
    };
}
function asNumber(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
function asStatus(value) {
    if (value === 'quarantined')
        return 'quarantined';
    return value === 'retired' ? 'retired' : 'active';
}
/**
 * Merge a snapshot into the store. Returns the per-row outcome counts so the
 * caller can report exactly what happened.
 */
export function importLibrary(store, snapshot) {
    const report = { added: 0, merged: 0, invalid: 0 };
    if (typeof snapshot !== 'object' || snapshot === null)
        return report;
    const raw = snapshot.antibodies;
    if (!Array.isArray(raw))
        return report;
    const existingByPrescription = new Map();
    for (const row of store.listAll(true)) {
        if (!existingByPrescription.has(row.prescription)) {
            existingByPrescription.set(row.prescription, row);
        }
    }
    for (const item of raw) {
        if (typeof item !== 'object' || item === null) {
            report.invalid += 1;
            continue;
        }
        const row = item;
        const trigger = typeof row.trigger_pattern === 'string' ? redact(row.trigger_pattern).trim() : '';
        const prescription = typeof row.prescription === 'string' ? redact(row.prescription).trim() : '';
        const symptom = typeof row.symptom === 'string' ? redact(row.symptom).trim() : '';
        const repairPath = Array.isArray(row.repair_path)
            ? row.repair_path.filter((v) => typeof v === 'string').map((v) => redact(v).trim()).filter(Boolean)
            : [];
        if (!trigger || !prescription) {
            report.invalid += 1;
            continue;
        }
        const incoming = {
            trigger_pattern: trigger,
            symptom: symptom || '(imported rule)',
            prescription,
            hit_count: Math.max(0, asNumber(row.hit_count, 0)),
            fail_count: Math.max(0, asNumber(row.fail_count, 0)),
            status: asStatus(row.status),
            tool_name: typeof row.tool_name === 'string' ? row.tool_name : null,
            repair_path: repairPath,
            created_at: asNumber(row.created_at, Date.now()),
        };
        const existing = existingByPrescription.get(incoming.prescription);
        if (existing) {
            const mergedHits = Math.max(existing.hit_count, incoming.hit_count);
            const mergedFails = Math.max(existing.fail_count, incoming.fail_count);
            const mergedStatus = existing.status === 'active' || incoming.status === 'active'
                ? 'active'
                : existing.status === 'quarantined' && incoming.status === 'quarantined'
                    ? 'quarantined'
                    : 'retired';
            const earliestCreated = existing.created_at > 0 && incoming.created_at > 0
                ? Math.min(existing.created_at, incoming.created_at)
                : existing.created_at || incoming.created_at;
            const changed = mergedHits !== existing.hit_count ||
                mergedFails !== existing.fail_count ||
                mergedStatus !== existing.status ||
                earliestCreated !== existing.created_at;
            if (changed) {
                // status has no numeric setter; go through setStatus when it changed.
                if (mergedStatus !== existing.status)
                    store.setStatus(existing.id, mergedStatus);
                applyTallies(store, existing.id, mergedHits, mergedFails, earliestCreated);
                existing.hit_count = mergedHits;
                existing.fail_count = mergedFails;
                existing.status = mergedStatus;
                existing.created_at = earliestCreated;
            }
            report.merged += 1;
            continue;
        }
        const created = {
            trigger_pattern: incoming.trigger_pattern,
            symptom: incoming.symptom,
            prescription: incoming.prescription,
            tool_name: incoming.tool_name,
            ...(typeof row.project_scope === 'string' && row.project_scope.trim()
                ? { project_scope: row.project_scope.trim() }
                : {}),
            ...(typeof row.prescription_source === 'string' && row.prescription_source.trim()
                ? {
                    prescription_source: row.prescription_source.trim() === 'human' ? 'import' : row.prescription_source.trim(),
                }
                : {}),
            ...(typeof row.origin === 'string' ? { origin: row.origin } : {}),
            ...(incoming.status === 'quarantined' ? { status: 'quarantined' } : {}),
            ...(repairPath.length > 0 ? { repair_path: repairPath } : {}),
        };
        const id = store.insert(created);
        if (id === null) {
            report.invalid += 1;
            continue;
        }
        if (incoming.hit_count > 0 || incoming.fail_count > 0) {
            applyTallies(store, id, incoming.hit_count, incoming.fail_count, incoming.created_at);
        }
        if (incoming.status === 'retired' || incoming.status === 'quarantined') {
            store.setStatus(id, incoming.status);
        }
        const insertedRow = store.byId(id);
        if (insertedRow)
            existingByPrescription.set(insertedRow.prescription, insertedRow);
        report.added += 1;
    }
    return report;
}
/** Set tallies (and optionally creation time) directly; import owns merge policy. */
function applyTallies(store, id, hitCount, failCount, createdAt) {
    const db = store.db;
    if (createdAt && createdAt > 0) {
        // Snapshot time is preserved so zombie aging counts from the original
        // lesson, not from when this machine imported it.
        db.prepare('UPDATE antibodies SET hit_count = ?, fail_count = ?, created_at = ? WHERE id = ?').run(hitCount, failCount, createdAt, id);
        return;
    }
    db.prepare('UPDATE antibodies SET hit_count = ?, fail_count = ? WHERE id = ?').run(hitCount, failCount, id);
}
