import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const requireC = createRequire(import.meta.url);

const stats = requireC('../lib/bench_stats.cjs');
const { wrapDatabaseClass } = requireC('../lib/shim.cjs');
const { loadConfigFromObject } = requireC('../lib/config.cjs');

test('nearest-rank quantiles, IQR, trimmedMean20, and orderStatCi95Median match §5.1 reference values', () => {
  const vals = [2540.1, 2558.3, 2565.7, 2551.0, 2560.2];
  const sorted = vals.slice().sort((a, b) => a - b);
  assert.equal(stats.quantile(sorted, 0.25), 2551.0);
  assert.equal(stats.quantile(sorted, 0.5), 2558.3);
  assert.equal(stats.quantile(sorted, 0.75), 2560.2);
  assert.equal(stats.quantile(sorted, 0.99), 2565.7);
  assert.ok(Math.abs(stats.iqr(vals) - 9.2) < 1e-9);
  assert.ok(Math.abs(stats.trimmedMean20(vals) - 2556.5) < 1e-9);
  assert.deepEqual(stats.orderStatCi95Median(sorted), [2540.1, 2565.7]);

  // N=3 and N=8 nearest-rank checks
  assert.equal(stats.iqr([10, 20, 40]), 20);
  const s8 = [1, 2, 3, 4, 5, 6, 7, 8];
  assert.equal(stats.quantile(s8, 0.25), 3);
  assert.equal(stats.quantile(s8, 0.75), 6);
  assert.deepEqual(stats.orderStatCi95Median(s8), [1, 8]);
  assert.deepEqual(stats.orderStatCi95Median([1, 2, 3, 4, 5, 6, 7, 8, 9]), [2, 8]);
});

test('computeSlotStats supports paired and unpaired modes', () => {
  const unpaired = stats.computeSlotStats([100, 110, 105, 102, 108], {
    pairedDifferential: false,
    intraSamples: [90, 100, 110, 120, 200],
  });
  assert.equal(unpaired.min_real, null);
  assert.equal(unpaired.min_twin, null);
  assert.equal(unpaired.paired_min_net, null);
  assert.equal(unpaired.hdr_p99, 200);

  const paired = stats.computeSlotStats([100, 110, 105, 102, 108], {
    pairedDifferential: true,
    twinValues: [10, 12, 10, 11, 10],
  });
  assert.equal(paired.min_real, 100);
  assert.equal(paired.min_twin, 10);
  assert.equal(paired.paired_min_net, 90);
  assert.equal(paired.min, 90);
  assert.equal(paired.median, 95);

  // D6: stats.min in paired mode is min_real - min_twin (distinct from paired_min_net = min(net_values))
  const pairedDistinct = stats.computeSlotStats([100, 110, 105, 102, 108], {
    pairedDifferential: true,
    twinValues: [5, 20, 10, 10, 10],
  });
  assert.equal(pairedDistinct.min_real, 100);
  assert.equal(pairedDistinct.min_twin, 5);
  assert.equal(pairedDistinct.min, 95);
  assert.equal(pairedDistinct.paired_min_net, 90);
});

test('Mann-Whitney U uses exact permutation for n < 8 && m < 8 and normal_tie_corrected otherwise', () => {
  const identical = stats.mannWhitneyU([5, 5, 5, 5, 5], [5, 5, 5, 5, 5], false);
  assert.equal(identical.mann_whitney_method, 'exact_two_sided');
  assert.equal(identical.mann_whitney_p, 1);
  assert.equal(identical.cliffs_delta, 0);
  assert.equal(identical.prob_superiority_a12, 0.5);

  // Latency (higher_is_better: false): strictly smaller variant beats baseline -> a12=1, delta=1
  const faster = stats.mannWhitneyU([10, 11, 12, 13, 14], [20, 21, 22, 23, 24], false);
  assert.equal(faster.mann_whitney_method, 'exact_two_sided');
  assert.ok(Math.abs(faster.mann_whitney_p - 2 / 252) < 1e-12);
  assert.equal(faster.prob_superiority_a12, 1.0);
  assert.equal(faster.cliffs_delta, 1.0);

  // Throughput (higher_is_better: true): strictly smaller variant loses -> a12=0, delta=-1
  const slowerHib = stats.mannWhitneyU([10, 11, 12, 13, 14], [20, 21, 22, 23, 24], true);
  assert.equal(slowerHib.prob_superiority_a12, 0.0);
  assert.equal(slowerHib.cliffs_delta, -1.0);

  // Asymmetric n=5, m=8 switches to normal_tie_corrected (matches benchlab/stats.py n < 8 and m < 8)
  const asym = stats.mannWhitneyU(
    [1, 2, 3, 4, 5],
    [10, 11, 12, 13, 14, 15, 16, 17],
    false,
  );
  assert.equal(asym.mann_whitney_method, 'normal_tie_corrected');

  // N >= 8 switches to tie-corrected normal_tie_corrected
  const n8 = stats.mannWhitneyU(
    [1, 2, 3, 4, 5, 6, 7, 8],
    [10, 11, 12, 13, 14, 15, 16, 17],
    false,
  );
  assert.equal(n8.mann_whitney_method, 'normal_tie_corrected');
  assert.ok(n8.mann_whitney_p < 0.002);
  assert.equal(n8.cliffs_delta, 1.0);

  const n8Tied = stats.mannWhitneyU(
    [5, 5, 5, 5, 5, 5, 5, 5],
    [5, 5, 5, 5, 5, 5, 5, 5],
    false,
  );
  assert.equal(n8Tied.mann_whitney_method, 'normal_tie_corrected');
  assert.equal(n8Tied.mann_whitney_p, 1.0);
});

test('Kalibera-Jones bootstrap CI requires R >= 5 and matches §5.1 reference multi-slot benchmark', () => {
  assert.equal(stats.kaliberaJonesBootstrapCi([1, 2, 3, 4], [2, 3, 4, 5]), null);

  const mkSlot = (id, vals) => ({
    slot_id: id,
    params: {},
    samples: { primary_metric: 'tok_per_s', higher_is_better: true, raw_values: vals, twin_values: [], net_values: vals },
    stats: stats.computeSlotStats(vals),
  });
  const baseSlots = [
    mkSlot('pp512', [2540.1, 2558.3, 2565.7, 2551.0, 2560.2]),
    mkSlot('tg128', [142.0, 143.1, 142.8, 142.5, 143.4]),
  ];
  const aaSlots = [
    mkSlot('pp512', [2546.0, 2555.2, 2561.8, 2550.4, 2557.0]),
    mkSlot('tg128', [142.2, 142.9, 143.0, 142.4, 143.2]),
  ];
  const varSlots = [
    mkSlot('pp512', [2720.5, 2735.1, 2742.8, 2728.0, 2739.4]),
    mkSlot('tg128', [141.6, 142.4, 142.3, 142.0, 142.8]),
  ];

  const aaCmp = stats.compareBaselineAA({ baselineSlots: baseSlots, aaSlots });
  assert.equal(aaCmp.verdict, 'PASS_AA_ANCHOR');
  assert.ok(Math.abs(aaCmp.aa_noise_floor_pct - 0.420168) < 0.01);

  const varCmp = stats.compareVariantVsBaseline({
    baselineSlots: baseSlots,
    variantSlots: varSlots,
    aaComparison: aaCmp,
    perSlotRegressionLimitPct: -1.0,
    seed: 12345,
    resamples: 5000,
  });
  assert.equal(varCmp.verdict, 'PASS_SIGNIFICANT_IMPROVEMENT');
  assert.ok(Math.abs(varCmp.aggregate_pct_delta - 3.2165) < 0.02);
  assert.ok(Math.abs(varCmp.worst_slot_regression_pct - (-0.3501)) < 0.01);
  assert.ok(varCmp.ci95_diff_pct[0] > 2.5 && varCmp.ci95_diff_pct[1] < 4.0);
  assert.ok(Math.abs(varCmp.mann_whitney_p - 2 / 252) < 1e-6);
  assert.equal(varCmp.cliffs_delta, 1.0);
  assert.equal(varCmp.prob_superiority_a12, 1.0);
});

test('Regime B verdicts: INVALID_BASELINE, INCONCLUSIVE_WITHIN_AA_FLOOR, FAIL_SLOT_REGRESSION, and latency PASS', () => {
  const mkLatSlot = (id, vals) => ({
    slot_id: id,
    params: {},
    samples: { primary_metric: 'latency_us', higher_is_better: false, raw_values: vals, twin_values: [], net_values: vals },
    stats: stats.computeSlotStats(vals),
  });

  // 1. INVALID_BASELINE when median <= 0
  const zeroBase = [mkLatSlot('s1', [0, 0, 0, 0, 0])];
  const aaZero = stats.compareBaselineAA({ baselineSlots: zeroBase, aaSlots: [mkLatSlot('s1', [1, 1, 1, 1, 1])] });
  assert.equal(aaZero.verdict, 'INVALID_BASELINE');
  const invVar = stats.compareVariantVsBaseline({
    baselineSlots: zeroBase,
    variantSlots: [mkLatSlot('s1', [1, 1, 1, 1, 1])],
    aaComparison: aaZero,
  });
  assert.equal(invVar.verdict, 'INVALID_BASELINE');

  // 2. INCONCLUSIVE_WITHIN_AA_FLOOR when variant delta lies inside AA noise floor
  const base = [mkLatSlot('s1', [100, 102, 104, 101, 103]), mkLatSlot('s2', [200, 202, 204, 201, 203])];
  const noisyAa = [mkLatSlot('s1', [106, 98, 105, 99, 107]), mkLatSlot('s2', [201, 203, 202, 200, 204])];
  const aaNoisy = stats.compareBaselineAA({ baselineSlots: base, aaSlots: noisyAa });
  const withinFloor = stats.compareVariantVsBaseline({
    baselineSlots: base,
    variantSlots: [mkLatSlot('s1', [99, 100, 101, 98, 100]), mkLatSlot('s2', [198, 199, 200, 197, 199])],
    aaComparison: aaNoisy,
  });
  assert.equal(withinFloor.verdict, 'INCONCLUSIVE_WITHIN_AA_FLOOR');

  // 3. FAIL_SLOT_REGRESSION when aggregate improves on latency (lower) but one slot gets slower beyond limit
  const calmAa = stats.compareBaselineAA({
    baselineSlots: base,
    aaSlots: [mkLatSlot('s1', [100.1, 102.0, 103.9, 101.1, 103.0]), mkLatSlot('s2', [200.1, 202.0, 203.9, 201.0, 203.1])],
  });
  const regressed = stats.compareVariantVsBaseline({
    baselineSlots: base,
    variantSlots: [
      mkLatSlot('s1', [50, 51, 52, 50, 51]), // -50% latency (big improvement)
      mkLatSlot('s2', [224, 226, 228, 225, 227]), // +11.8% slower (regression = -11.8%)
    ],
    aaComparison: calmAa,
    perSlotRegressionLimitPct: -5.0,
  });
  assert.equal(regressed.verdict, 'FAIL_SLOT_REGRESSION');
  assert.ok(regressed.worst_slot_regression_pct < -5.0);
  assert.equal(regressed.per_slot[1].verdict, 'FAIL_SLOT_REGRESSION');

  // 4. Latency PASS_SIGNIFICANT_IMPROVEMENT (higher_is_better: false, lower is better)
  const improved = stats.compareVariantVsBaseline({
    baselineSlots: base,
    variantSlots: [
      mkLatSlot('s1', [80, 81, 82, 80, 81]),
      mkLatSlot('s2', [160, 161, 162, 160, 161]),
    ],
    aaComparison: calmAa,
    perSlotRegressionLimitPct: -5.0,
  });
  assert.equal(improved.verdict, 'PASS_SIGNIFICANT_IMPROVEMENT');
  assert.ok(improved.aggregate_pct_delta < -15);
  assert.ok(improved.ci95_diff_pct[1] < 0);
  assert.equal(improved.cliffs_delta, 1.0);
  assert.equal(improved.prob_superiority_a12, 1.0);
});

test('cleanEnv strips SAIR_API_KEY and secret env vars; provenance emits 40-hex git_sha and 64-hex sha256', () => {
  const sanitized = stats.cleanEnv({
    PATH: '/usr/bin',
    HOME: '/home/u',
    SAIR_API_KEY: 'sair-secret-value',
    OPENAI_API_KEY: 'sk-123',
    TURSO_AUTH_TOKEN: 'tok-123',
    CUSTOM_PASSWORD: 'pw',
    LOOMDB_PLANE_BIN: '/opt/plane.cjs',
  });
  assert.equal(sanitized.SAIR_API_KEY, undefined);
  assert.equal(sanitized.OPENAI_API_KEY, undefined);
  assert.equal(sanitized.TURSO_AUTH_TOKEN, undefined);
  assert.equal(sanitized.CUSTOM_PASSWORD, undefined);
  assert.equal(sanitized.PATH, '/usr/bin');
  assert.equal(sanitized.LOOMDB_PLANE_BIN, '/opt/plane.cjs');

  const prov = stats.collectProvenance({
    repoDir: REPO_ROOT,
    mode: 'simulated',
    sourceFiles: [path.join(REPO_ROOT, 'lib', 'bench_stats.cjs')],
    binaryFiles: [path.join(REPO_ROOT, 'lib', 'bench_stats.cjs')],
  });
  assert.match(prov.provenance.git_sha, /^[0-9a-f]{40}$/);
  assert.equal(typeof prov.provenance.git_dirty, 'boolean');
  assert.match(prov.build.source_sha256, /^[0-9a-f]{64}$/);
  assert.match(prov.build.binary_sha256, /^[0-9a-f]{64}$/);

  const pre = stats.collectPreflight();
  assert.ok(Array.isArray(pre.cpu_pinned_to));
  assert.ok(Array.isArray(pre.warnings));
  assert.ok('perf_event_paranoid' in pre);
});

test('bench-bridge.mjs --backend stub emits BENCH_RECORD=, rotated schedule, simulated mode, identical AA SHA-256, TSV, and Markdown', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstt-bench-test-'));
  try {
    const r = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'),
        '--backend', 'stub',
        '--reps', '5',
        '--iters', '6',
        '--warmup', '1',
        '--paired',
        '--variant', 'shim_telemetry',
        '--bench-record',
        '--out-dir', outDir,
      ],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...process.env, SAIR_API_KEY: 'must-be-stripped' },
      },
    );
    assert.equal(r.status, 0, `bench-bridge failed: ${r.stderr}`);

    // Parse BENCH_RECORD= lines and check rotated schedule positions and bench-record-v1 shape
    const records = r.stdout
      .split('\n')
      .filter((line) => line.startsWith('BENCH_RECORD='))
      .map((line) => JSON.parse(line.slice('BENCH_RECORD='.length)));

    // 3 arms * 5 slots * 5 reps * 2 modes (real + twin_null) = 150 records
    assert.equal(records.length, 150);
    for (const rec of records) {
      assertBenchRecordV1(rec);
    }
    const realRecords = records.filter((rec) => rec.mode === 'real');
    assert.equal(realRecords.length, 75);
    assert.ok(realRecords.every((rec) => /^[0-9a-f]{64}$/.test(rec.binary_sha256)));

    // Confirm rotated order across slots in rep=0
    const rep0Slot0 = realRecords.filter((rec) => rec.rep === 0 && rec.slot_id === 'stmt_run_insert').map((rec) => rec.arm);
    const rep0Slot1 = realRecords.filter((rec) => rec.rep === 0 && rec.slot_id === 'stmt_get_hit').map((rec) => rec.arm);
    assert.deepEqual(rep0Slot0, ['baseline', 'baseline_aa', 'shim_telemetry']);
    assert.deepEqual(rep0Slot1, ['baseline_aa', 'shim_telemetry', 'baseline']);

    // Check bench-report.json schema and A/A invariance
    const reportPath = path.join(outDir, 'bench-report.json');
    const tsvPath = path.join(outDir, 'raw-samples.tsv');
    const mdPath = path.join(outDir, 'report.md');
    assert.ok(fs.existsSync(reportPath));
    assert.ok(fs.existsSync(tsvPath));
    assert.ok(fs.existsSync(mdPath));

    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(report.schema, 'bench-report-v1');
    assert.equal(report.provenance.mode, 'simulated');
    assert.match(report.provenance.git_sha, /^[0-9a-f]{40}$/);
    assert.equal(report.execution_policy.schedule, 'interleaved-latin-rotated');
    assert.equal(report.execution_policy.regime, 'stochastic_wall_r5');
    assert.equal(report.execution_policy.paired_differential, true);
    assert.equal(report.arms.baseline_aa.build.binary_sha256, report.arms.baseline.build.binary_sha256);
    assert.equal(report.arms.baseline_aa.build.source_sha256, report.arms.baseline.build.source_sha256);
    assert.equal(report.arms.baseline.parity.passed, true);
    assert.equal(report.arms.baseline.slots.length, 5);
    assert.equal(report.comparisons_vs_baseline.baseline_aa.verdict, 'FAIL_AA_DRIFT');
    assert.equal(report.comparisons_vs_baseline.shim_telemetry.mann_whitney_method, 'exact_two_sided');
    assert.equal(report.comparisons_vs_baseline.shim_telemetry.per_slot.length, 5);
    assert.ok(
      report.comparisons_vs_baseline.shim_telemetry.per_slot.every(
        (ps) => ps.mann_whitney_method === 'exact_two_sided',
      ),
    );
    assert.notEqual(report.comparisons_vs_baseline.shim_telemetry.verdict, 'PASS_SIGNIFICANT_IMPROVEMENT');
    assert.deepEqual(validateReportSemantic(report, { requireLive: false }), []);

    // Check TSV 24-column header and row count (1 header + 75 paired rows = 1 row per arm/slot/rep)
    const tsvLines = fs.readFileSync(tsvPath, 'utf8').trim().split('\n');
    assert.equal(tsvLines.length, 76);
    assert.equal(tsvLines[0].split('\t').length, 24);
    assert.equal(tsvLines[0], stats.RAW_SAMPLES_TSV_COLUMNS.join('\t'));
    const firstDataCols = tsvLines[1].split('\t');
    assert.equal(firstDataCols[3], 'real');
    assert.notEqual(firstDataCols[7], ''); // twin_val
    assert.notEqual(firstDataCols[8], ''); // net_val
    assert.notEqual(firstDataCols[9], ''); // min_real
    assert.notEqual(firstDataCols[10], ''); // min_twin
    assert.notEqual(firstDataCols[11], ''); // paired_min_net

    // Check Markdown 4-section headings
    const md = fs.readFileSync(mdPath, 'utf8');
    assert.ok(md.includes('## 1. Provenance & Preflight Environment'));
    assert.ok(md.includes('## 2. Aggregate & A/A Noise-Floor Verdicts'));
    assert.ok(md.includes('## 3. Per-Slot Breakdown'));
    assert.ok(md.includes('## 4. PMU & Systems Disturbance'));

    // Immutable out-dir guard: second write without --force must fail closed
    const overwriteAttempt = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'),
        '--backend', 'stub',
        '--reps', '5',
        '--iters', '1',
        '--warmup', '0',
        '--out-dir', outDir,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.notEqual(overwriteAttempt.status, 0);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('fail-closed guards: --reps < 5, --fail-on-aa-unstable on stub, missing LOOMDB_PLANE_BIN, port collision, route_fallback_to_sqlite, and bridge-live --bench hook', async () => {
  // 0a. --reps 3 rejected
  const shortReps = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'), '--backend', 'stub', '--reps', '3', '--iters', '1'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.notEqual(shortReps.status, 0);
  assert.match(shortReps.stderr, /--reps must be >= 5/);

  // 0b. --fail-on-aa-unstable rejects non-live stub (aa_verdict=FAIL_AA_DRIFT)
  const unstableStub = spawnSync(
    process.execPath,
    [
      path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'),
      '--backend', 'stub',
      '--reps', '5',
      '--iters', '2',
      '--warmup', '0',
      '--fail-on-aa-unstable',
    ],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.notEqual(unstableStub.status, 0);
  assert.match(unstableStub.stderr, /FAIL_AA_DRIFT/);

  // 1. Missing LOOMDB_PLANE_BIN fails closed (never skips with exit 0)
  const missingPlane = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'), '--backend', 'plane', '--reps', '5', '--iters', '1'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, LOOMDB_PLANE_BIN: '/nonexistent/loomdb-plane.cjs' },
    },
  );
  assert.notEqual(missingPlane.status, 0);
  assert.match(missingPlane.stderr, /FAIL-CLOSED/);

  // 2. Pre-port collision guard aborts when /health is already healthy on target port.
  // Must use async spawn (not spawnSync) so occupant's HTTP server can answer /health.
  const occupant = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => occupant.listen(0, '127.0.0.1', resolve));
  const occupiedPort = occupant.address().port;
  try {
    const collision = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [
          path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'),
          '--backend', 'stub',
          '--port', String(occupiedPort),
          '--reps', '5',
          '--iters', '1',
        ],
        { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('exit', (status) => resolve({ status, stderr }));
    });
    assert.notEqual(collision.status, 0);
    assert.match(collision.stderr, /port collision/);
  } finally {
    await new Promise((resolve) => occupant.close(resolve));
  }

  // 3. Shim route_fallback_to_sqlite detection when endpoint is unreachable
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstt-fallback-test-'));
  try {
    const logFile = path.join(tmpDir, 'route.log');
    const cfg = loadConfigFromObject({
      mode: 'sqld',
      logFile,
      stateDir: tmpDir,
      server: { url: 'http://127.0.0.1:1', healthUrl: 'http://127.0.0.1:1/health' },
      stores: [{ match: 'bench.db', route: 'sqld' }],
    }, { HOME: tmpDir });
    let fellBack = false;
    class SentryDb { constructor() { fellBack = true; } }
    const Wrapped = wrapDatabaseClass(SentryDb, cfg);
    new Wrapped('bench.db');
    assert.equal(fellBack, true);
    const logContent = fs.readFileSync(logFile, 'utf8');
    assert.match(logContent, /route_fallback_to_sqlite/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. test/bridge-live.mjs --bench delegation works cleanly
  const hookRun = spawnSync(
    process.execPath,
    [
      path.join(REPO_ROOT, 'test', 'bridge-live.mjs'),
      '--bench',
      '--backend', 'stub',
      '--reps', '5',
      '--iters', '3',
      '--warmup', '1',
    ],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.equal(hookRun.status, 0, `bridge-live --bench failed: ${hookRun.stderr}`);
  assert.match(hookRun.stdout, /BENCH BRIDGE OK: mode=simulated/);
});


test('D1/D4/D5: bench-record-v1 shape, non-live promotion gate, FAIL_PARITY, FAIL_REGRESSION, FAIL_MULTIPLEXED_PMU, and medVar <= 0', () => {
  // 1. formatBenchRecord emits exact bench-record-v1 shape with nested pmu & disturbance
  const line = stats.formatBenchRecord({
    arm: 'baseline',
    slot_id: 'stmt_get_hit',
    rep: 0,
    mode: 'real',
    primary_metric: 'latency_us',
    higher_is_better: false,
    raw_value: 12.5,
    minor_faults: 1,
    major_faults: 0,
    voluntary_ctx: 2,
    involuntary_ctx: 0,
    vm_hwm_kb: 4096,
    cpu_temp_c: 45.2,
    wall_ns: 125000,
    binary_sha256: 'a'.repeat(64),
    // legacy extra keys must not leak to top-level
    params: { foo: 1 },
    execution_mode: 'simulated',
    parity_passed: true,
    source_sha256: 'b'.repeat(64),
  });
  assert.ok(line.startsWith('BENCH_RECORD=') && line.endsWith('\n'));
  const parsedRec = JSON.parse(line.slice('BENCH_RECORD='.length));
  assertBenchRecordV1(parsedRec);

  const mkSlot = (id, vals, opts = {}) => ({
    slot_id: id,
    params: {},
    samples: { primary_metric: 'latency_us', higher_is_better: false, raw_values: vals, twin_values: [], net_values: vals },
    stats: stats.computeSlotStats(vals),
    pmu: opts.pmu || {
      perf_available: false,
      multiplexed: false,
      instructions_min: null,
      cycles_min: null,
      ipc: null,
      branch_misses_min: null,
      llc_misses_min: null,
      dtlb_misses_min: null,
      page_faults_min: null,
    },
  });

  const base = [
    mkSlot('s1', [100, 101, 102, 100, 101]),
    mkSlot('s2', [200, 201, 202, 200, 201]),
  ];
  const aa = [
    mkSlot('s1', [100.1, 101.0, 101.9, 100.2, 101.1]),
    mkSlot('s2', [200.1, 201.0, 201.9, 200.1, 201.0]),
  ];
  const fasterVar = [
    mkSlot('s1', [70, 71, 72, 70, 71]),
    mkSlot('s2', [140, 141, 142, 140, 141]),
  ];

  // 2. Non-live modes block PASS_AA_ANCHOR and PASS_SIGNIFICANT_IMPROVEMENT (aggregate & per_slot)
  for (const mode of ['simulated', 'advisory', 'failed']) {
    const aaNonLive = stats.compareBaselineAA({ baselineSlots: base, aaSlots: aa, mode });
    assert.equal(aaNonLive.verdict, 'FAIL_AA_DRIFT');
    const varNonLive = stats.compareVariantVsBaseline({
      baselineSlots: base,
      variantSlots: fasterVar,
      aaComparison: aaNonLive,
      mode,
    });
    assert.equal(varNonLive.verdict, 'INCONCLUSIVE_WITHIN_AA_FLOOR');
    assert.ok(varNonLive.per_slot.every((ps) => ps.verdict === 'INCONCLUSIVE_WITHIN_AA_FLOOR'));
  }

  // 3. Live A/A anchor + parity failure -> FAIL_AA_DRIFT / FAIL_PARITY
  const aaBadParity = stats.compareBaselineAA({
    baselineSlots: base,
    aaSlots: aa,
    mode: 'live',
    baselineParityPassed: false,
  });
  assert.equal(aaBadParity.verdict, 'FAIL_AA_DRIFT');

  const aaLive = stats.compareBaselineAA({ baselineSlots: base, aaSlots: aa, mode: 'live' });
  assert.equal(aaLive.verdict, 'PASS_AA_ANCHOR');

  const failParity = stats.compareVariantVsBaseline({
    baselineSlots: base,
    variantSlots: fasterVar,
    aaComparison: aaLive,
    mode: 'live',
    variantParityPassed: false,
  });
  assert.equal(failParity.verdict, 'FAIL_PARITY');
  assert.ok(failParity.per_slot.every((ps) => ps.verdict === 'FAIL_PARITY'));

  // 4. Multiplexed PMU -> FAIL_MULTIPLEXED_PMU
  const muxVar = [
    mkSlot('s1', [70, 71, 72, 70, 71], { pmu: { perf_available: true, multiplexed: true } }),
    mkSlot('s2', [140, 141, 142, 140, 141]),
  ];
  const failMux = stats.compareVariantVsBaseline({
    baselineSlots: base,
    variantSlots: muxVar,
    aaComparison: aaLive,
    mode: 'live',
  });
  assert.equal(failMux.verdict, 'FAIL_MULTIPLEXED_PMU');
  assert.equal(failMux.per_slot[0].verdict, 'FAIL_MULTIPLEXED_PMU');

  // 5. FAIL_REGRESSION (statistically significant regression within perSlotRegressionLimitPct=-10)
  const mildRegressVar = [
    mkSlot('s1', [104, 105, 106, 104, 105]), // ~+4% slower (favorable = -4%, > -10% limit, < -AA floor)
    mkSlot('s2', [208, 209, 210, 208, 209]),
  ];
  const failReg = stats.compareVariantVsBaseline({
    baselineSlots: base,
    variantSlots: mildRegressVar,
    aaComparison: aaLive,
    perSlotRegressionLimitPct: -10.0,
    mode: 'live',
  });
  assert.equal(failReg.verdict, 'FAIL_REGRESSION');
  assert.ok(failReg.per_slot.every((ps) => ps.verdict === 'FAIL_REGRESSION'));

  // 6. Variant median <= 0 does NOT yield INVALID_BASELINE (skips CI/geomean, matches benchlab/stats.py)
  const zeroVar = [
    mkSlot('s1', [0, 0, 0, 0, 0]),
    mkSlot('s2', [150, 151, 152, 150, 151]),
  ];
  const zeroVarCmp = stats.compareVariantVsBaseline({
    baselineSlots: base,
    variantSlots: zeroVar,
    aaComparison: aaLive,
    mode: 'live',
  });
  assert.notEqual(zeroVarCmp.verdict, 'INVALID_BASELINE');
  assert.equal(zeroVarCmp.ci95_diff_pct, null);
  assert.equal(zeroVarCmp.per_slot[0].ci95_diff_pct, null);
  assert.notEqual(zeroVarCmp.per_slot[0].verdict, 'INVALID_BASELINE');
});

test('D2/D3: --reps 8 --variant emits regime stochastic_wall_r5 and mann_whitney_method normal_tie_corrected', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstt-bench-r8-'));
  try {
    const r = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'),
        '--backend', 'stub',
        '--reps', '8',
        '--iters', '4',
        '--warmup', '1',
        '--variant', 'shim_telemetry',
        '--out-dir', outDir,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(r.status, 0, `bench-bridge --reps 8 failed: ${r.stderr}`);
    const report = JSON.parse(fs.readFileSync(path.join(outDir, 'bench-report.json'), 'utf8'));
    assert.equal(report.execution_policy.reps, 8);
    assert.equal(report.execution_policy.regime, 'stochastic_wall_r5');
    assert.equal(report.comparisons_vs_baseline.baseline_aa.verdict, 'FAIL_AA_DRIFT');
    assert.equal(report.comparisons_vs_baseline.shim_telemetry.mann_whitney_method, 'normal_tie_corrected');
    assert.ok(
      report.comparisons_vs_baseline.shim_telemetry.per_slot.every(
        (ps) => ps.mann_whitney_method === 'normal_tie_corrected',
      ),
    );
    assert.deepEqual(validateReportSemantic(report, { requireLive: false }), []);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('D8: isProtectedPath resolves symlinks and blocks all protected targets', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstt-prot-test-'));
  try {
    assert.equal(stats.isProtectedPath('/tmp/safe-bench-out/report.json'), false);
    for (const rel of [
      'SUBMISSIONS.md',
      'LEDGER.md',
      'submission-ledger.jsonl',
      '.env',
      '.env.local',
      'certs/server.pem',
      '.git/config',
      '.ssh/id_ed25519',
      '_contest/run/report.json',
      'kernel/contest-mirror/foo',
      'kernel/mertens/submit/out.json',
      'submit/out.json',
      '.pi/harness-bridge/policy.json',
    ]) {
      assert.equal(stats.isProtectedPath(path.join(tmpDir, rel)), true, `expected protected: ${rel}`);
    }

    const secretDir = path.join(tmpDir, '.git');
    fs.mkdirSync(secretDir, { recursive: true });
    const symlinkDir = path.join(tmpDir, 'harmless-alias');
    fs.symlinkSync(secretDir, symlinkDir);
    assert.equal(stats.isProtectedPath(path.join(symlinkDir, 'new-file.json')), true);

    const danglingLink = path.join(tmpDir, 'dangling-alias');
    fs.symlinkSync(path.join(tmpDir, 'SUBMISSIONS.md'), danglingLink);
    assert.equal(stats.isProtectedPath(danglingLink), true);

    // Multi-hop dangling symlinks (2-hop and 3-hop, relative & absolute, directory) and symlink loops
    const hop1 = path.join(tmpDir, 'hop1');
    const hop2 = path.join(tmpDir, 'hop2');
    const hop3 = path.join(tmpDir, 'hop3');
    fs.symlinkSync('SUBMISSIONS.md', hop1);
    fs.symlinkSync('hop1', hop2);
    fs.symlinkSync(hop2, hop3);
    assert.equal(stats.isProtectedPath(hop2), true);
    assert.equal(stats.isProtectedPath(hop3), true);

    const absHop1 = path.join(tmpDir, 'abs-hop1');
    const absHop2 = path.join(tmpDir, 'abs-hop2');
    fs.symlinkSync(path.join(tmpDir, '.env'), absHop1);
    fs.symlinkSync(absHop1, absHop2);
    assert.equal(stats.isProtectedPath(absHop2), true);

    const relHop1 = path.join(tmpDir, 'rel-hop1');
    const relHop2 = path.join(tmpDir, 'rel-hop2');
    const relHop3 = path.join(tmpDir, 'rel-hop3');
    fs.symlinkSync('LEDGER.md', relHop1);
    fs.symlinkSync('rel-hop1', relHop2);
    fs.symlinkSync('rel-hop2', relHop3);
    assert.equal(stats.isProtectedPath(relHop3), true);

    const dirHop1 = path.join(tmpDir, 'dir-hop1');
    const dirHop2 = path.join(tmpDir, 'dir-hop2');
    fs.symlinkSync('.git', dirHop1);
    fs.symlinkSync('dir-hop1', dirHop2);
    assert.equal(stats.isProtectedPath(path.join(dirHop2, 'config')), true);

    const loopA = path.join(tmpDir, 'loopA');
    const loopB = path.join(tmpDir, 'loopB');
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);
    assert.equal(stats.isProtectedPath(loopA), false);

    // CLI fail-closed check on 2-hop dangling symlink targeting SUBMISSIONS.md
    const cliAttempt = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'),
        '--backend', 'stub',
        '--reps', '5',
        '--iters', '1',
        '--warmup', '0',
        '--out', hop2,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.notEqual(cliAttempt.status, 0);
    assert.match(cliAttempt.stderr, /Refusing protected output path/);
    assert.equal(fs.existsSync(path.join(tmpDir, 'SUBMISSIONS.md')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Iteration 2 regressions: server.env preservation without $ expansion, plane child env sanitization, CLI bounds, raw TCP collision, and stats parity', async () => {
  // 1. loadConfigFromObject preserves server.env without $ expansion mangling
  const cfgNoEnv = loadConfigFromObject({
    mode: 'sqld',
    stateDir: '/tmp/t-no-env',
    server: { command: 'node', url: 'http://127.0.0.1:8099', healthUrl: 'http://127.0.0.1:8099/health' },
  }, { HOME: '/expanded/home' });
  assert.equal(cfgNoEnv.server.env, undefined);

  const cfgWithEnv = loadConfigFromObject({
    mode: 'sqld',
    stateDir: '${HOME}/state',
    server: {
      command: 'node',
      args: ['--flag', '$HOME'],
      env: {
        PATH: '/usr/bin',
        LITERAL_DOLLAR: '$HOME/keep/${UNSET_VAR}/$1',
        NON_STRING_IGNORED: 42,
      },
      url: 'http://127.0.0.1:8099',
      healthUrl: 'http://127.0.0.1:8099/health',
    },
  }, { HOME: '/expanded/home', UNSET_VAR: 'should-not-expand' });
  assert.equal(cfgWithEnv.stateDir, '/expanded/home/state');
  assert.deepEqual(cfgWithEnv.server.args, ['--flag', '/expanded/home']);
  assert.deepEqual(cfgWithEnv.server.env, {
    PATH: '/usr/bin',
    LITERAL_DOLLAR: '$HOME/keep/${UNSET_VAR}/$1',
  });

  // 2. cleanEnv aligns with benchlab/bundle.py (HF_TOKEN, PYPI_API_TOKEN, *_ACCESS_TOKEN, *_PRIVATE_KEY)
  const cleanExtra = stats.cleanEnv({
    PATH: '/usr/bin',
    SAIR_API_KEY: 's1',
    OPENAI_API_KEY: 's2',
    HF_TOKEN: 's3',
    PYPI_API_TOKEN: 's4',
    FOO_ACCESS_TOKEN: 's5',
    SSH_PRIVATE_KEY: 's6',
    SAFE_VAR: 'ok',
  });
  for (const k of ['SAIR_API_KEY', 'OPENAI_API_KEY', 'HF_TOKEN', 'PYPI_API_TOKEN', 'FOO_ACCESS_TOKEN', 'SSH_PRIVATE_KEY']) {
    assert.equal(cleanExtra[k], undefined, `expected ${k} stripped`);
  }
  assert.equal(cleanExtra.SAFE_VAR, 'ok');

  // 3. bench-bridge.mjs --backend plane strips secrets from spawned LOOMDB_PLANE_BIN child env
  const tmpPlaneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstt-plane-env-'));
  try {
    const dumpPath = path.join(tmpPlaneDir, 'child-env.json');
    const mockPlaneBin = path.join(tmpPlaneDir, 'mock-plane.cjs');
    fs.writeFileSync(mockPlaneBin, `
      const fs = require('fs');
      const http = require('http');
      const cfgIdx = process.argv.indexOf('--config');
      const cfg = JSON.parse(fs.readFileSync(process.argv[cfgIdx + 1], 'utf8'));
      fs.writeFileSync(process.env.MOCK_ENV_DUMP_PATH, JSON.stringify(process.env));
      const srv = http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(500);
        res.end('mock stop');
      });
      srv.listen(cfg.hrana.port, '127.0.0.1');
      process.on('SIGTERM', () => srv.close(() => process.exit(0)));
    `);

    const probeSrv = net.createServer();
    await new Promise((resolve) => probeSrv.listen(0, '127.0.0.1', resolve));
    const freePort = probeSrv.address().port;
    await new Promise((resolve) => probeSrv.close(resolve));

    const planeRun = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [
          path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'),
          '--backend', 'plane',
          '--port', String(freePort),
          '--reps', '5',
          '--iters', '1',
          '--warmup', '0',
        ],
        {
          cwd: REPO_ROOT,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            LOOMDB_PLANE_BIN: mockPlaneBin,
            MOCK_ENV_DUMP_PATH: dumpPath,
            SAIR_API_KEY: 'sair-leak-test',
            OPENAI_API_KEY: 'openai-leak-test',
            HF_TOKEN: 'hf-leak-test',
            FOO_ACCESS_TOKEN: 'access-leak-test',
            BAR_PRIVATE_KEY: 'priv-leak-test',
            CLEAN_PROBE_VAR: 'preserved-value',
          },
        },
      );
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('exit', (status) => resolve({ status, stderr }));
    });
    assert.notEqual(planeRun.status, 0);
    assert.ok(fs.existsSync(dumpPath), `mock plane did not write env dump: ${planeRun.stderr}`);
    const childEnv = JSON.parse(fs.readFileSync(dumpPath, 'utf8'));
    assert.equal(childEnv.SAIR_API_KEY, undefined);
    assert.equal(childEnv.OPENAI_API_KEY, undefined);
    assert.equal(childEnv.HF_TOKEN, undefined);
    assert.equal(childEnv.FOO_ACCESS_TOKEN, undefined);
    assert.equal(childEnv.BAR_PRIVATE_KEY, undefined);
    assert.equal(childEnv.CLEAN_PROBE_VAR, 'preserved-value');
  } finally {
    fs.rmSync(tmpPlaneDir, { recursive: true, force: true });
  }

  // 4. CLI validation: --regression-limit > 0, --port invalid, and raw TCP occupant pre-spawn check
  const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstt-cli-val-'));
  try {
    for (const badLimit of ['5', 'NaN', '']) {
      const posLimit = spawnSync(
        process.execPath,
        [
          path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'),
          '--backend', 'stub',
          '--reps', '5',
          '--iters', '1',
          '--regression-limit', badLimit,
          '--out-dir', tmpOutDir,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      assert.notEqual(posLimit.status, 0);
      assert.match(posLimit.stderr, /--regression-limit must be a finite number <= 0/);
      assert.equal(fs.existsSync(path.join(tmpOutDir, 'bench-report.json')), false);
    }

    for (const badPort of ['abc', '70000', '-1']) {
      const badPortRun = spawnSync(
        process.execPath,
        [
          path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'),
          '--backend', 'stub',
          '--port', badPort,
          '--reps', '5',
          '--iters', '1',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      assert.notEqual(badPortRun.status, 0);
      assert.match(badPortRun.stderr, /--port must be an integer between 0 and 65535/);
    }
  } finally {
    fs.rmSync(tmpOutDir, { recursive: true, force: true });
  }

  // Raw TCP listener (never sends HTTP response) must fail closed pre-spawn
  const rawTcp = net.createServer((sock) => { sock.on('error', () => {}); });
  await new Promise((resolve) => rawTcp.listen(0, '127.0.0.1', resolve));
  const rawPort = rawTcp.address().port;
  try {
    const tcpCollision = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [
          path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'),
          '--backend', 'stub',
          '--port', String(rawPort),
          '--reps', '5',
          '--iters', '1',
        ],
        { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('exit', (status) => resolve({ status, stderr }));
    });
    assert.notEqual(tcpCollision.status, 0);
    assert.match(tcpCollision.stderr, /port collision/);
    assert.doesNotMatch(tcpCollision.stderr, /Stub exited prematurely/);
  } finally {
    await new Promise((resolve) => rawTcp.close(resolve));
  }

  // 5. Statistical parity polish:
  // 5a. Exact 5% equality (95 vs 100 with aa=105) -> INCONCLUSIVE_WITHIN_AA_FLOOR (not IEEE-754 false trigger)
  const mkLat = (id, rawVals, opts = {}) => ({
    slot_id: id,
    params: {},
    samples: {
      primary_metric: 'latency_us',
      higher_is_better: false,
      raw_values: rawVals,
      twin_values: opts.twinValues || [],
      net_values: opts.pairedDifferential ? rawVals.map((v, i) => v - opts.twinValues[i]) : rawVals,
    },
    stats: stats.computeSlotStats(rawVals, opts),
  });
  const exactBase = [mkLat('s1', [100, 100, 100, 100, 100])];
  const exactAa = [mkLat('s1', [105, 105, 105, 105, 105])];
  const exactVar = [mkLat('s1', [95, 95, 95, 95, 95])];
  const exactAaCmp = stats.compareBaselineAA({ baselineSlots: exactBase, aaSlots: exactAa, mode: 'live' });
  assert.equal(exactAaCmp.aa_noise_floor_pct, 5);
  const exactVarCmp = stats.compareVariantVsBaseline({
    baselineSlots: exactBase,
    variantSlots: exactVar,
    aaComparison: exactAaCmp,
    mode: 'live',
  });
  assert.equal(exactVarCmp.per_slot[0].pct_delta, -5);
  assert.equal(exactVarCmp.per_slot[0].verdict, 'INCONCLUSIVE_WITHIN_AA_FLOOR');

  // 5b. compareBaselineAA & compareVariantVsBaseline with pairedDifferential=true and min <= 0 -> INVALID_BASELINE
  const pairedNegMinBase = [mkLat('s1', [10, 20, 20, 20, 20], { pairedDifferential: true, twinValues: [15, 15, 15, 15, 15] })];
  assert.equal(pairedNegMinBase[0].stats.min, -5); // min_real(10) - min_twin(15) = -5 <= 0, while median(5) > 0
  const pairedAa = [mkLat('s1', [20, 20, 20, 20, 20], { pairedDifferential: true, twinValues: [5, 5, 5, 5, 5] })];
  const pairedAaCmp = stats.compareBaselineAA({
    baselineSlots: pairedNegMinBase,
    aaSlots: pairedAa,
    pairedDifferential: true,
    mode: 'live',
  });
  assert.equal(pairedAaCmp.verdict, 'INVALID_BASELINE');
  const pairedVarCmp = stats.compareVariantVsBaseline({
    baselineSlots: pairedNegMinBase,
    variantSlots: pairedAa,
    aaComparison: { ...pairedAaCmp, verdict: 'PASS_AA_ANCHOR' },
    pairedDifferential: true,
    mode: 'live',
  });
  assert.equal(pairedVarCmp.verdict, 'INVALID_BASELINE');

  // 5c. Partial invalid baseline (1 of 2 slots has median === 0) computes aggregate_pct_delta & worst_slot_regression_pct
  const partialBase = [
    mkLat('s0', [0, 0, 0, 0, 0]),
    mkLat('s1', [100, 101, 102, 100, 101]), // median = 101
  ];
  const partialAa = [
    mkLat('s0', [1, 1, 1, 1, 1]),
    mkLat('s1', [100, 101, 102, 100, 101]),
  ];
  const partialVar = [
    mkLat('s0', [10, 10, 10, 10, 10]),
    mkLat('s1', [80, 81, 82, 80, 81]), // median = 81 -> pct_delta = (81-101)/101*100 = -19.80198...
  ];
  const partialAaCmp = stats.compareBaselineAA({ baselineSlots: partialBase, aaSlots: partialAa, mode: 'live' });
  assert.equal(partialAaCmp.verdict, 'INVALID_BASELINE');
  const partialVarCmp = stats.compareVariantVsBaseline({
    baselineSlots: partialBase,
    variantSlots: partialVar,
    aaComparison: partialAaCmp,
    mode: 'live',
  });
  assert.equal(partialVarCmp.verdict, 'INVALID_BASELINE');
  assert.ok(partialVarCmp.per_slot.every((ps) => ps.verdict === 'INVALID_BASELINE'));
  assert.ok(Math.abs(partialVarCmp.aggregate_pct_delta - (-19.801980198019802 / 2)) < 1e-9);
  assert.equal(partialVarCmp.worst_slot_regression_pct, 0);
});

test('Offline schema & golden-vector validation against the pinned owner', (t) => {
  const contractsRoot = path.join(REPO_ROOT, 'vendor', 'lifecycle-guard');
  const schemaPath = path.join(contractsRoot, 'schemas', 'bench-report.v1.json');
  const vectorsRoot = path.join(contractsRoot, 'vectors', 'bench-report.v1');
  if (!fs.existsSync(schemaPath)) {
    const message = 'Initialize the pinned owner with scripts/init-sparse-submodules.sh init';
    assert.notEqual(process.env.FORCE_SQLITE_VALIDATE_CONTRACTS, '1', message);
    t.skip(message);
    return;
  }

  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

  // 1. Validate generated reports (reps=5 paired and reps=8 unpaired) against frozen Draft-07 schema
  for (const args of [
    ['--backend', 'stub', '--reps', '5', '--iters', '4', '--warmup', '1', '--paired', '--variant', 'shim_telemetry'],
    ['--backend', 'stub', '--reps', '8', '--iters', '4', '--warmup', '1', '--variant', 'shim_telemetry'],
  ]) {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstt-schema-val-'));
    try {
      const r = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'tools', 'bench-bridge.mjs'), ...args, '--out-dir', outDir],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      assert.ifError(r.error);
      assert.equal(r.status, 0, r.stderr);
      const report = JSON.parse(fs.readFileSync(path.join(outDir, 'bench-report.json'), 'utf8'));
      assert.deepEqual(validateDraft7Schema(report, schema, schema), []);
      assert.deepEqual(validateReportSemantic(report, { requireLive: false }), []);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  // 2. Validate frozen golden vectors
  assert.ok(fs.existsSync(vectorsRoot), 'The pinned owner vectors are required');
  for (const file of fs.readdirSync(path.join(vectorsRoot, 'valid')).filter((f) => f.endsWith('.json'))) {
    const doc = JSON.parse(fs.readFileSync(path.join(vectorsRoot, 'valid', file), 'utf8'));
    assert.deepEqual(validateDraft7Schema(doc, schema, schema), [], `valid vector failed schema: ${file}`);
    const reqLive = !['advisory', 'failed'].includes(doc.provenance && doc.provenance.mode);
    assert.deepEqual(validateReportSemantic(doc, { requireLive: reqLive }), [], `valid vector failed semantic: ${file}`);
  }
  for (const file of fs.readdirSync(path.join(vectorsRoot, 'invalid')).filter((f) => f.endsWith('.json'))) {
    const doc = JSON.parse(fs.readFileSync(path.join(vectorsRoot, 'invalid', file), 'utf8'));
    const errs = validateDraft7Schema(doc, schema, schema);
    assert.ok(errs.length > 0, `invalid vector unexpectedly passed schema: ${file}`);
  }
  for (const file of fs.readdirSync(path.join(vectorsRoot, 'semantic-invalid')).filter((f) => f.endsWith('.json'))) {
    const doc = JSON.parse(fs.readFileSync(path.join(vectorsRoot, 'semantic-invalid', file), 'utf8'));
    assert.deepEqual(validateDraft7Schema(doc, schema, schema), [], `semantic-invalid vector failed schema: ${file}`);
    const semErrs = validateReportSemantic(doc, { requireLive: true });
    assert.ok(semErrs.length > 0, `semantic-invalid vector unexpectedly passed semantic check: ${file}`);
  }
});

function assertBenchRecordV1(rec) {
  const reqTop = [
    'schema', 'arm', 'slot_id', 'rep', 'mode',
    'primary_metric', 'higher_is_better', 'raw_value', 'pmu', 'disturbance',
  ];
  const allowedTop = new Set([...reqTop, 'wall_ns', 'binary_sha256']);
  for (const k of reqTop) {
    assert.ok(Object.prototype.hasOwnProperty.call(rec, k), `missing top-level key ${k}`);
  }
  for (const k of Object.keys(rec)) {
    assert.ok(allowedTop.has(k), `unexpected top-level key ${k}`);
  }
  assert.equal(rec.schema, 'bench-record-v1');
  assert.ok(typeof rec.arm === 'string' && rec.arm.length > 0);
  assert.ok(typeof rec.slot_id === 'string' && rec.slot_id.length > 0);
  assert.ok(Number.isInteger(rec.rep) && rec.rep >= 0);
  assert.ok(rec.mode === 'real' || rec.mode === 'twin_null');
  assert.ok(typeof rec.primary_metric === 'string' && rec.primary_metric.length > 0);
  assert.equal(typeof rec.higher_is_better, 'boolean');
  assert.ok(typeof rec.raw_value === 'number' && Number.isFinite(rec.raw_value));

  const reqPmu = [
    'perf_available', 'multiplexed', 'instructions', 'cycles',
    'time_enabled_ns', 'time_running_ns', 'page_faults',
    'branch_misses', 'llc_load_misses', 'dtlb_load_misses', 'errno',
  ];
  const allowedPmu = new Set([...reqPmu, 'branches']);
  assert.ok(rec.pmu && typeof rec.pmu === 'object' && !Array.isArray(rec.pmu));
  for (const k of reqPmu) assert.ok(Object.prototype.hasOwnProperty.call(rec.pmu, k), `missing pmu.${k}`);
  for (const k of Object.keys(rec.pmu)) assert.ok(allowedPmu.has(k), `unexpected pmu.${k}`);
  assert.equal(typeof rec.pmu.perf_available, 'boolean');
  assert.equal(typeof rec.pmu.multiplexed, 'boolean');
  assert.ok(Number.isInteger(rec.pmu.errno));

  const reqDist = ['minor_faults', 'major_faults', 'voluntary_ctx', 'involuntary_ctx', 'migrated'];
  const allowedDist = new Set([...reqDist, 'cpu_id', 'vm_hwm_kb', 'cpu_temp_c', 'gpu_temp_c']);
  assert.ok(rec.disturbance && typeof rec.disturbance === 'object' && !Array.isArray(rec.disturbance));
  for (const k of reqDist) assert.ok(Object.prototype.hasOwnProperty.call(rec.disturbance, k), `missing disturbance.${k}`);
  for (const k of Object.keys(rec.disturbance)) assert.ok(allowedDist.has(k), `unexpected disturbance.${k}`);
  assert.equal(typeof rec.disturbance.migrated, 'boolean');
}

function validateReportSemantic(doc, { requireLive = true } = {}) {
  const errors = [];
  const mode = doc.provenance && doc.provenance.mode;
  if (requireLive && mode !== 'live') {
    errors.push(`provenance.mode must be 'live' when requireLive=true (got ${mode})`);
  }
  const pol = doc.execution_policy || {};
  if (pol.regime === 'deterministic_pmu_r3' && pol.reps < 3) {
    errors.push(`deterministic_pmu_r3 requires reps >= 3 (got ${pol.reps})`);
  }
  if (pol.regime === 'stochastic_wall_r5' && pol.reps < 5) {
    errors.push(`stochastic_wall_r5 requires reps >= 5 (got ${pol.reps})`);
  }
  const hasComparisons = Object.keys(doc.comparisons_vs_baseline || {}).length > 0;
  const aaArm = pol.aa_control_arm;
  if ((aaArm !== null && !(aaArm in (doc.arms || {}))) || ((mode === 'live' || hasComparisons) && !(aaArm in (doc.arms || {})))) {
    errors.push(`aa_control_arm '${aaArm}' not present in arms`);
  }
  if ((mode === 'live' || hasComparisons) && !('baseline' in (doc.arms || {}))) {
    errors.push("missing 'baseline' arm");
  }
  const armSlotIds = {};
  const armMux = {};
  const armParityFailed = {};
  for (const [armName, arm] of Object.entries(doc.arms || {})) {
    armParityFailed[armName] = arm.parity && arm.parity.passed === false;
    const seen = new Set();
    const mux = new Set();
    for (const slot of arm.slots || []) {
      if (seen.has(slot.slot_id)) errors.push(`duplicate slot_id ${slot.slot_id}`);
      seen.add(slot.slot_id);
      const { raw_values: raw, twin_values: twin, net_values: net } = slot.samples;
      if (raw.length !== pol.reps) errors.push(`${armName}.${slot.slot_id} raw_values len != reps`);
      if (net.length !== pol.reps) errors.push(`${armName}.${slot.slot_id} net_values len != reps`);
      if (pol.paired_differential) {
        if (twin.length !== raw.length) errors.push(`${armName}.${slot.slot_id} paired twin_values len mismatch`);
        if (slot.stats.min_real === null || slot.stats.min_twin === null || slot.stats.paired_min_net === null) {
          errors.push(`${armName}.${slot.slot_id} paired stats null`);
        }
      } else {
        if (twin.length !== 0) errors.push(`${armName}.${slot.slot_id} non-paired twin_values must be empty`);
        if (slot.stats.min_real !== null || slot.stats.min_twin !== null || slot.stats.paired_min_net !== null) {
          errors.push(`${armName}.${slot.slot_id} non-paired stats must be null`);
        }
      }
      if (slot.pmu && slot.pmu.multiplexed) mux.add(slot.slot_id);
    }
    armSlotIds[armName] = seen;
    armMux[armName] = mux;
  }
  const passVerdicts = new Set(['PASS_SIGNIFICANT_IMPROVEMENT', 'PASS_DETERMINISTIC_DOMINANCE', 'PASS_AA_ANCHOR']);
  for (const [cmpName, cmp] of Object.entries(doc.comparisons_vs_baseline || {})) {
    if (!(cmpName in (doc.arms || {}))) errors.push(`comparison ${cmpName} missing from arms`);
    const parityFailed = armParityFailed.baseline || armParityFailed[cmpName];
    const muxSet = new Set([...(armMux.baseline || []), ...(armMux[cmpName] || [])]);
    if (passVerdicts.has(cmp.verdict)) {
      if (mode !== 'live') errors.push(`non-live comparison ${cmpName} cannot hold ${cmp.verdict}`);
      if (muxSet.size > 0) errors.push(`multiplexed PMU blocks ${cmp.verdict}`);
      if (parityFailed) errors.push(`failed parity blocks ${cmp.verdict}`);
    }
    for (const ps of cmp.per_slot || []) {
      if (passVerdicts.has(ps.verdict)) {
        if (mode !== 'live') errors.push(`non-live per_slot ${ps.slot_id} cannot hold ${ps.verdict}`);
        if (muxSet.has(ps.slot_id)) errors.push(`multiplexed PMU on ${ps.slot_id} blocks ${ps.verdict}`);
        if (parityFailed) errors.push(`failed parity blocks ${ps.verdict}`);
      }
    }
  }
  return errors;
}

function validateDraft7Schema(value, node, root, p = '$') {
  const errs = [];
  if (node.$ref) {
    const defName = node.$ref.replace(/^#\/definitions\//, '');
    return validateDraft7Schema(value, root.definitions[defName], root, p);
  }
  if (node.type) {
    const allowedTypes = Array.isArray(node.type) ? node.type : [node.type];
    const matches = allowedTypes.some((t) => {
      if (t === 'null') return value === null;
      if (t === 'boolean') return typeof value === 'boolean';
      if (t === 'string') return typeof value === 'string';
      if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
      if (t === 'integer') return typeof value === 'number' && Number.isInteger(value);
      if (t === 'array') return Array.isArray(value);
      if (t === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
      return false;
    });
    if (!matches) {
      errs.push(`${p}: expected type ${allowedTypes.join('|')}`);
      return errs;
    }
  }
  if (Object.prototype.hasOwnProperty.call(node, 'const') && value !== node.const) {
    errs.push(`${p}: expected const ${JSON.stringify(node.const)}`);
  }
  if (node.enum && !node.enum.includes(value)) {
    errs.push(`${p}: value ${JSON.stringify(value)} not in enum`);
  }
  if (typeof value === 'string') {
    if (node.minLength !== undefined && value.length < node.minLength) {
      errs.push(`${p}: length < ${node.minLength}`);
    }
    if (node.pattern && !new RegExp(node.pattern).test(value)) {
      errs.push(`${p}: failed pattern ${node.pattern}`);
    }
    if (node.format === 'date-time') {
      const rfc3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
      if (!rfc3339.test(value) || Number.isNaN(Date.parse(value))) {
        errs.push(`${p}: invalid RFC3339 date-time`);
      }
    }
  }
  if (typeof value === 'number') {
    if (node.minimum !== undefined && value < node.minimum) errs.push(`${p}: ${value} < ${node.minimum}`);
    if (node.maximum !== undefined && value > node.maximum) errs.push(`${p}: ${value} > ${node.maximum}`);
    if (node.exclusiveMinimum !== undefined && value <= node.exclusiveMinimum) {
      errs.push(`${p}: ${value} <= ${node.exclusiveMinimum}`);
    }
  }
  if (Array.isArray(value)) {
    if (node.minItems !== undefined && value.length < node.minItems) errs.push(`${p}: minItems`);
    if (node.maxItems !== undefined && value.length > node.maxItems) errs.push(`${p}: maxItems`);
    if (node.items) {
      for (let i = 0; i < value.length; i += 1) {
        errs.push(...validateDraft7Schema(value[i], node.items, root, `${p}[${i}]`));
      }
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (node.minProperties !== undefined && keys.length < node.minProperties) errs.push(`${p}: minProperties`);
    if (node.required) {
      for (const reqKey of node.required) {
        if (!Object.prototype.hasOwnProperty.call(value, reqKey)) {
          errs.push(`${p}: missing required ${reqKey}`);
        }
      }
    }
    for (const k of keys) {
      if (node.properties && Object.prototype.hasOwnProperty.call(node.properties, k)) {
        errs.push(...validateDraft7Schema(value[k], node.properties[k], root, `${p}.${k}`));
      } else if (node.additionalProperties === false) {
        errs.push(`${p}: unexpected property ${k}`);
      } else if (node.additionalProperties && typeof node.additionalProperties === 'object') {
        errs.push(...validateDraft7Schema(value[k], node.additionalProperties, root, `${p}.${k}`));
      }
    }
  }
  return errs;
}
