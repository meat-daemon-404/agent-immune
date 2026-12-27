/**
 * `immune doctor` — installation health checks.
 *
 * Borrowed from pro-workflow's /doctor: "confirms SQLite store, hooks, skills
 * load". Support begins with the machine answering its own questions, so each
 * check names the concrete fix instead of just failing.
 *
 * Every check returns a row; the CLI prints them and exits non-zero when any
 * check failed, so it can gate a script.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImmuneStore } from '../../core/store/index.js';
import { GlobalStore, globalDbPathFor } from '../../core/store/global.js';
import { resolveDbPath } from '../../core/store/path.js';
import { findConsolidationCandidates, findLessonGroups } from '../../core/consolidate.js';
import { guardMode } from '../../core/guards.js';
import { readLlmConfig } from '../../core/llm.js';
import { resolveDrainBudgetMs } from '../../core/runtime.js';
import { sleepReviewGroupsOf } from '../../core/sleep-consolidate.js';
import { connectStatus, verifyConnectedPaths } from '../../core/connect.js';
import { verifyVaccineLockfile } from '../../core/vaccine.js';
import { dshDirOf, ROOT_MARKER } from './root-marker.js';
/** The package's engines bar, as a pure predicate so tests can pin it. */
export function nodeVersionSatisfied(version) {
    const [majorRaw = '0', minorRaw = '0'] = version.split('.');
    const major = Number(majorRaw);
    const minor = Number(minorRaw);
    // engines: `^22.19.0 || >=24.0.0` — node:sqlite's DatabaseSync.backup()
    // needs 22.19+. A bare `major >= 22` would call 22.0 healthy even though
    // npm refuses to install the package there.
    return (major === 22 && minor >= 19) || major >= 24;
}
function nodeVersionOk() {
    const ok = nodeVersionSatisfied(process.versions.node);
    return {
        name: 'node ^22.19 || >=24 (node:sqlite)',
        ok,
        detail: `running ${process.versions.node} · engines: ^22.19.0 || >=24.0.0`,
    };
}
function ftsProbe() {
    try {
        const store = new ImmuneStore({ dbPath: ':memory:' });
        const id = store.insert({
            trigger_pattern: '跨域 CORS probe',
            symptom: 'probe 跨域',
            prescription: 'probe fix',
        });
        const found = id !== null && store.match('跨域').length > 0;
        store.close();
        return found
            ? { name: 'FTS5 trigram + CJK fallback', ok: true, detail: 'probe matched' }
            : { name: 'FTS5 trigram + CJK fallback', ok: false, detail: 'inserted rule was not recalled' };
    }
    catch (error) {
        return {
            name: 'FTS5 trigram + CJK fallback',
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
        };
    }
}
function databaseChecks(store) {
    const results = [];
    results.push({ name: 'database opens', ok: true, detail: store.dbPath });
    try {
        const shared = new GlobalStore(globalDbPathFor(store.dbPath));
        shared.listAll(true);
        shared.close();
        results.push({ name: 'shared library readable', ok: true, detail: globalDbPathFor(store.dbPath) });
    }
    catch (error) {
        results.push({
            name: 'shared library readable',
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
        });
    }
    return results;
}
function markerChecks() {
    const results = [];
    const marker = join(dshDirOf(), ROOT_MARKER);
    if (!existsSync(marker)) {
        const hasConnectedHost = connectStatus().some((row) => row.state === 'connected');
        if (hasConnectedHost) {
            results.push({
                name: 'plugin marker (.dsh/immune-root.txt)',
                ok: true,
                detail: 'optional outside ZCode — connected host hooks resolve workspace .dsh/immune.sqlite directly',
            });
            return results;
        }
        results.push({
            name: 'plugin marker (.dsh/immune-root.txt)',
            ok: false,
            detail: 'missing — run `immune connect` or run any ZCode plugin command once',
        });
        return results;
    }
    const lines = readFileSync(marker, 'utf8').split('\n');
    const root = lines[0]?.trim() ?? '';
    const db = lines[1]?.trim() ?? '';
    results.push({
        name: 'plugin marker (.dsh/immune-root.txt)',
        ok: root.length > 0 && existsSync(root),
        detail: root || '(empty)',
    });
    results.push({
        name: 'database path from marker',
        ok: db.length > 0 && existsSync(db),
        detail: db || '(missing)',
    });
    return results;
}
function mcpCheck() {
    // doctor.js and mcp-server.js compile into the same directory, so the check
    // is a sibling lookup. The earlier three-levels-up walk produced
    // dist/dsh-immune-system/dist/... — a path that can never exist.
    const here = fileURLToPath(import.meta.url);
    const server = join(here, '..', 'mcp-server.js');
    const ok = existsSync(server);
    return {
        name: 'MCP server script',
        ok,
        detail: ok ? server : `missing: ${server}`,
    };
}
/** Check the native web-UI wiring declared by the plugin manifests. */
function nativeUiCheck() {
    const name = 'Native UI contract';
    try {
        const here = fileURLToPath(import.meta.url);
        // Compiles to <plugin>/dist/zcode/src/doctor.js, so the package root is
        // FOUR levels up: src -> zcode -> dist -> <plugin>.
        const pluginRoot = join(here, '..', '..', '..', '..');
        // Vendored `~/.dsh-immune` installs hold a minimal ESM marker + version.json, not DSH client assets.
        if (existsSync(join(pluginRoot, 'version.json'))) {
            return {
                name,
                ok: true,
                detail: 'vendored hook runtime (~/.dsh-immune) — use `immune ui` for standalone dashboard',
            };
        }
        const manifests = [
            join(pluginRoot, 'package.json'),
            // When run from the repo instead of an installed copy, the manifest that
            // actually declares the client lives one level down.
            join(pluginRoot, 'dsh-immune-system', 'package.json'),
        ];
        for (const manifestPath of manifests) {
            if (!existsSync(manifestPath))
                continue;
            const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
            const dsh = (raw.dsh ?? {});
            const client = (dsh.client ?? null);
            const exportsField = (raw.exports ?? {});
            const clientExport = exportsField['./client'];
            if (!client)
                return { name, ok: false, detail: `${manifestPath}: dsh.client missing` };
            if (typeof clientExport !== 'string') {
                return { name, ok: false, detail: `${manifestPath}: exports["./client"] missing` };
            }
            // Resolve the declared bundle and prove it is a loader-registered module.
            const bundlePath = join(dirname(manifestPath), clientExport.replace(/^\.\//, ''));
            if (!existsSync(bundlePath)) {
                return { name, ok: false, detail: `client bundle not found: ${bundlePath}` };
            }
            const source = readFileSync(bundlePath, 'utf8');
            if (!source.includes('__ModuleLoader__')) {
                return { name, ok: false, detail: `client bundle lacks __ModuleLoader__: ${bundlePath}` };
            }
            return {
                name,
                ok: true,
                detail: `dsh.client + exports["./client"] -> ${clientExport} (loader-registered)`,
            };
        }
        return { name, ok: false, detail: 'no plugin manifest found next to the build' };
    }
    catch (error) {
        return { name, ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
}
/** One row of storage-footprint telemetry: file size plus live row counts. */
function storageRow(store) {
    const s = store.stats();
    const kb = s.dbBytes === null ? 'n/a' : `${Math.max(1, Math.round(s.dbBytes / 1024))} KiB`;
    return {
        name: 'storage',
        ok: true,
        detail: `${kb} db · ${s.pendingFailures} pending · ${s.sessions} sessions · ${s.jobsTotal} jobs (${s.jobsPending} queued)`,
    };
}
/**
 * Library hygiene, reported where an operator already looks.
 *
 * Two rules with one symptom and different prescriptions are usually a stale
 * generic symptom, not a merge candidate: on this machine #47 and #48 share a
 * sentence and score 44%. Silence about that is worse than a line saying
 * "look at it", but it must not turn doctor red — the library still works.
 */
function ruleHygieneRow(store) {
    const mergeable = findConsolidationCandidates(store).length;
    const groups = findLessonGroups(store).filter((group) => group.maxSimilarity < 0.7);
    if (mergeable === 0 && groups.length === 0) {
        return { name: 'rule hygiene', ok: true, detail: 'no duplicate or same-symptom groups' };
    }
    const parts = [];
    if (mergeable > 0)
        parts.push(`${mergeable} mergeable duplicate pair(s)`);
    if (groups.length > 0)
        parts.push(`${groups.length} same-symptom group(s) below the merge bar`);
    return {
        name: 'rule hygiene',
        ok: true,
        detail: `${parts.join(' · ')} - review with \`immune consolidate --dry-run\``,
    };
}
/**
 * A reasoning-model channel can take 30-120 s per call, but the turn-end drain
 * aborts at the budget. Without a warning the LLM path silently falls back to
 * the rule distiller on every turn and the operator never learns why.
 */
function llmBudgetRow(env = process.env) {
    const llm = readLlmConfig(env);
    const budget = resolveDrainBudgetMs(env);
    if (!llm) {
        return { name: 'LLM budget', ok: true, detail: `no LLM configured - deterministic rule path (budget ${budget} ms)` };
    }
    const tight = budget < llm.timeoutMs;
    return {
        name: 'LLM budget',
        ok: !tight,
        detail: tight
            ? `clamped budget ${budget} ms < LLM timeout ${llm.timeoutMs} ms (${llm.model}) - turn-end distillation uses the rule path; run \`immune backfill\` or adjust IMMUNE_DISTILL_BUDGET_MS / IMMUNE_LLM_TIMEOUT_MS`
            : `clamped budget ${budget} ms covers the ${llm.timeoutMs} ms LLM timeout (${llm.model})`,
    };
}
function receiptChainRow(store) {
    const summary = store.receiptSummary(500);
    if (summary.total === 0) {
        return { name: 'receipt chain', ok: true, detail: '0 receipts recorded yet' };
    }
    const held = summary.byOutcome.held ?? 0;
    const scopeNote = summary.chainScope === 'recent_window'
        ? `SHA-256 recent ${summary.verifiedCount}-receipt window verified`
        : 'SHA-256 chain verified';
    return {
        name: 'receipt chain',
        ok: summary.chainValid,
        detail: summary.chainValid
            ? `${summary.total} receipt(s) (${held} held) · ${scopeNote}`
            : `${summary.total} receipt(s) · SHA-256 chain BROKEN (possible ledger tampering)`,
    };
}
function guardRow(store) {
    const mode = guardMode();
    const summary = store.guardEventSummary(5);
    return {
        name: 'pre-flight guard',
        ok: true,
        detail: `IMMUNE_GUARD=${mode} · ${summary.total} interception(s) logged`,
    };
}
function vaccineLockfileRow() {
    const lockPath = join(process.cwd(), '.immune', 'vaccine.lock.json');
    if (!existsSync(lockPath))
        return null;
    try {
        const report = verifyVaccineLockfile(readFileSync(lockPath, 'utf8'));
        return {
            name: 'vaccine lockfile',
            ok: report.valid,
            detail: report.valid
                ? `${lockPath} · SHA-256 verified (${report.antibodyCount} rules)`
                : `${lockPath} · INVALID (${report.reason})`,
        };
    }
    catch (error) {
        return {
            name: 'vaccine lockfile',
            ok: false,
            detail: `${lockPath} · unreadable (${error instanceof Error ? error.message : String(error)})`,
        };
    }
}
/**
 * `immune connect` writes fixed paths into the host configs; an npx cache
 * sweep or an uninstall can leave them pointing at files that no longer
 * exist, the host then runs hooks that fail silently. This check names the
 * concrete fix instead of letting the breakage fester.
 */
function connectPathsCheck() {
    const issues = verifyConnectedPaths();
    if (issues.length === 0) {
        return { name: 'connect hooks', ok: true, detail: 'no broken hook paths' };
    }
    const parts = issues.map((issue) => `${issue.host}: ${issue.broken.length} hook command(s) point at missing files`);
    return {
        name: 'connect hooks',
        ok: false,
        detail: `${parts.join(' · ')} — re-run: npx dsh-immune-system@latest connect <host>`,
    };
}
/**
 * ROADMAP 3.1/2.4b/2.3b lifecycle, reported where an operator already looks.
 * Advisory and never red (#31): probation clears itself on re-validation, the
 * sleep-review clusters are a pointer to `immune consolidate`, detours are
 * telemetry — nothing here is a fixable failure.
 */
function lifecycleRow(store) {
    const all = store.listAll(true);
    const probation = all.filter((rule) => (rule.probation_at ?? 0) > 0 && rule.status === 'active').length;
    const superseded = all.filter((rule) => rule.retire_reason === 'superseded_by_env_upgrade').length;
    const reviewGroups = sleepReviewGroupsOf(store);
    const detours = store.detourCount();
    const parts = [];
    if (probation > 0)
        parts.push(`${probation} rule(s) on env probation`);
    if (superseded > 0)
        parts.push(`${superseded} superseded by env upgrades`);
    if (reviewGroups > 0)
        parts.push(`${reviewGroups} sleep-review cluster(s)`);
    if (detours > 0)
        parts.push(`${detours} detour row(s) — \`immune detours\``);
    return {
        name: 'lifecycle',
        ok: true,
        detail: parts.length > 0 ? parts.join(' · ') : 'no probation, review queues or detour telemetry',
    };
}
export function runDoctor(store, options = {}) {
    const results = [nodeVersionOk(), ftsProbe()];
    results.push(...databaseChecks(store));
    if (!options.pluginRoot)
        results.push(...markerChecks());
    results.push(mcpCheck(), nativeUiCheck());
    results.push(connectPathsCheck());
    const s = store.stats();
    results.push({
        name: 'counts',
        ok: true,
        detail: `${s.active} active / ${s.retired} retired` +
            (s.quarantined > 0 ? ` / ${s.quarantined} quarantined` : '') +
            ` / ${s.jobsPending} queued jobs / ${s.suppressedRepeats} repeats suppressed`,
    });
    results.push(storageRow(store));
    results.push({ name: 'schema', ok: true, detail: `v${store.schemaVersion()}` });
    results.push(guardRow(store));
    results.push(receiptChainRow(store));
    const vaccineRow = vaccineLockfileRow();
    if (vaccineRow)
        results.push(vaccineRow);
    results.push(ruleHygieneRow(store));
    results.push(lifecycleRow(store));
    results.push(llmBudgetRow());
    if (s.llmDistilled > 0 || s.llmFallbacks > 0) {
        // Advisory, not a health gate. The counters are cumulative: one degraded
        // backfill months ago would keep `immune doctor` red forever, which trains
        // people to ignore the exit code. The note still names the reason.
        results.push({
            name: 'LLM runtime',
            ok: true,
            detail: `${s.llmDistilled} rule(s) from the model · ${s.llmFallbacks} degraded to the rule path` +
                (s.llmFallbacks > 0 ? ' (historical; distill_jobs.note says why)' : ''),
        });
    }
    return results;
}
/** Resolve the database the same way hooks do, for doctor's own store. */
export function doctorDbPath() {
    return resolveDbPath();
}
