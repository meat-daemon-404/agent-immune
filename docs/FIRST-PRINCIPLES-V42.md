# First-Principles Architecture Audit & v4.2 Hardening

Date: `2026-12-27`

## 1. Live Production Evidence (Read-Only Audit)

Running `node scripts/bench-real-corpus.mjs` against the three local production
SQLite databases (cloned into `:memory:` so live files are never mutated)
exposed a massive gap between synthetic benchmarks and real injections:

| Host DB | Active Rules | Total Hits | Junk Hits (v4.1 gate) | Wildcard Scope | Unique Models | `guard_events` |
|---|---:|---:|---:|---:|---:|---:|
| ZCode (`~/.zcode/.../immune.sqlite`) | 30 | 26,698 | **20,733 (77.7%)** | 30 / 30 | 29 | 0 |
| Antigravity (`~/.gemini/config/.dsh/immune.sqlite`) | 15 | 5,885 | **700 (11.9%)** | 15 / 15 | 9 | 0 |
| DSH (`~/.dsh/immune.sqlite`) | 0 | 0 | 0 (0.0%) | 0 / 0 | 0 | 0 |
| **Total** | **45** | **32,583** | **21,433 (SNR 34.2%)** | **45 / 45** | **33** | **0** |

Concrete failure modes uncovered:

1. **Hygiene short-circuit in `core/store/open.ts`**: once a database reached
   `PRAGMA user_version = 4`, `openDatabase()` returned early and bypassed
   `repairLibraryHygiene()`. Older polluted libraries (ZCode) never re-ran
   tightened admission rules.
2. **Chat & self-noise leakage in `core/hygiene.ts`**: conversational Chinese
   requests (e.g., rule `#90` with `2,914` hits) and self-referential traces
   mentioning `antibodies.ts` / `cordis.patch.yml` / `immune-dash.sqlite` passed
   through unquarantined.
3. **Inverted selection pressure in ranking**: generic noisy rules accumulated
   thousands of injections (`hit_count = 1,000–2,914`) with `0.2%–3.7%` failure
   rates, keeping them immortal while clean low-hit rules ranked below them.
4. **O(N) `%substring%` `LIKE` fallback for 2-char CJK terms**: FTS5 trigram
   cannot index 2-char CJK words; at 10,000 rules the `LIKE` scan took `2.22 ms`
   versus `0.86 ms` for FTS5 trigram.
5. **Version drift**: the repository was at `v4.1.0` (`origin/main` at
   `957af76`), while ZCode's cached plugins lagged at `1.0.58` / `1.1.5`.

## 2. Untapped Local Multi-Model Session Corpus

| Root | Files | Size |
|---|---:|---:|
| `~/.zcode/cli/rollout` | 39 | 23,916.4 MB |
| `~/.codex/sessions` | 152 | 879.8 MB |
| `~/.dsh/sessions` | 384 | 525.7 MB |
| `~/.zcode/v2` | 125 | 88.1 MB |
| `~/.claude/projects` | 45 | 43.8 MB |
| `~/.codex/archived_sessions` | 31 | 20.8 MB |
| `~/.gemini/antigravity-cli` | 382 | 18.6 MB |

## 3. Changes Shipped in v4.2 Hardening

- **`core/hygiene.ts`**:
  - Added `HYGIENE_POLICY_VERSION = 2`.
  - Tightened `SCRIPT_DUMP_OR_CHAT_RE` for conversational Chinese requests and
    added `SELF_NOISE_TRIGGER_RE` for unrewritten plugin self-traces.
- **`core/store/open.ts`**:
  - Decoupled one-shot `repairLibraryHygiene()` and `cjk_bigrams` backfill from
    `PRAGMA user_version` using `meta.hygiene_policy_version` and
    `meta.cjk_bigrams_ready`. Fast-path opens remain a single indexed PK read.
- **`core/store/schema.ts` & `core/store/antibodies.ts`**:
  - Added additive `cjk_bigrams(gram, rule_id, in_trigger)` inverted index table
    with `idx_cjk_bigrams_gram`, maintained on insert/merge/update/status/delete.
  - Wired `findMatches()` to use B-tree `cjk_bigrams` lookup with transparent
    fallback to `LIKE` on legacy unpopulated DBs.
  - Added `RULES_EPOCH_META_KEY` (`meta.rules_epoch`) bumped on rule mutations.
  - Added `wilsonLowerBound()` and `effectiveReliabilityFactor()`, preserving
    all existing `shouldRetire()` unit-test contracts.
- **`core/store/rerank.ts`**:
  - Applied `effectiveReliabilityFactor(hit_count, fail_count, ignored_count)`
    so high-hit rules with persistent failures or ignores are demoted.
- **Benchmarks & tests**:
  - Added `scripts/bench-real-corpus.mjs` (read-only multi-host audit +
    in-memory hygiene dry-run).
  - Expanded `scripts/bench-scale.mjs` to `300 / 3,000 / 10,000` rules.
  - Added `test/v42-first-principles.test.mjs`.

## 4. Measured Before/After Scaling (`scripts/bench-scale.mjs`)

| Tier | Before Indexing | After Indexing | Before p50 / p95 / max | After p50 / p95 / max | Speedup |
|---|---:|---:|---:|---:|---:|
| `N = 300` | 92 ms (0.31 ms/rule) | 137 ms (0.46 ms/rule) | 1.37 / 1.98 / 6.96 ms | **0.26 / 0.55 / 5.69 ms** | 5.3× p50 / 3.6× p95 |
| `N = 3,000` | 3,175 ms (1.06 ms/rule) | 1,245 ms (0.41 ms/rule) | 6.01 / 8.73 / 16.21 ms | **0.33 / 0.84 / 2.76 ms** | 18.2× p50 / 10.4× p95 |
| `N = 10,000` | 30,707 ms (3.07 ms/rule) | **4,041 ms (0.40 ms/rule)** | 22.67 / 31.23 / 54.45 ms | **0.26 / 0.50 / 3.11 ms** | **87.2× p50 / 62.5× p95 / 7.6× write** |

Two root causes accounted for the entire blow-up:
1. `findMergeCandidates()` previously ran 8 full-table `LIKE '%token%'` scans per
   insert (`O(N^2)`). Switching to `antibodies_fts MATCH` collapsed indexing to
   constant `0.40 ms/rule` at `10,000` rules.
2. Unbounded `cjk_bigrams` joins materialized 10,000-row temp B-trees on common
   grams (`df > 300`). Filtering out high-DF stop-grams kept p95 at `0.50 ms`
   across all tiers.

## 5. Verification

- `npm run build` — passed
- `npm run check` — passed (7 manifests / 10 version fields aligned; baseline recorded at `4.1.0` prior to `4.2.x` bump, 354 relative imports, 107 source↔dist pairs)
- `npm test` — **336 pass / 0 fail / 2 skipped** (incl. 4 new v4.2 tests)
- `node scripts/bench-recall.mjs` — R@1 100% / R@3 100% / FP 0%
- `node scripts/bench-seed-recall.mjs` — R@1 100% / R@3 100% / FP 0% (0/9)
- `node scripts/bench-tool-latency.mjs` — PASS (0 failed)
- `node scripts/bench-scale.mjs` — all 3 tiers (`300 / 3,000 / 10,000`) ok
