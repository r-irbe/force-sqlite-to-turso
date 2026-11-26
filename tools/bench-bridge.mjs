#!/usr/bin/env node
// A/A-controlled rotated interleaved benchmark runner for force-sqlite-to-turso
// Sync Bridge. Supports out-of-process Hrana backends (plane, url, stub),
// fail-closed provenance & fallback guards, BENCH_RECORD= JSONL streaming,
// and bench-report-v1 + raw-samples.tsv + report.md outputs.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const requireC = createRequire(import.meta.url);

const server = requireC('../lib/server.cjs');
const { loadConfigFromObject } = requireC('../lib/config.cjs');
const { wrapDatabaseClass, logOp } = requireC('../lib/shim.cjs');
const stats = requireC('../lib/bench_stats.cjs');

const DEFAULT_PLANE_BIN = path.join(
  os.homedir(),
  'code',
  'loomdb',
  'packages',
  'data-plane',
  'bin',
  'loomdb-plane.cjs',
);

const CORE_SOURCE_FILES = [
  'package.json',
  'register.cjs',
  'lib/bridge.cjs',
  'lib/bridge_worker.cjs',
  'lib/hrana_client.cjs',
  'lib/config.cjs',
  'lib/shim.cjs',
  'lib/route.cjs',
  'lib/server.cjs',
  'lib/bench_stats.cjs',
  'tools/bench-bridge.mjs',
].map((rel) => path.join(REPO_ROOT, rel));

function parseArgs(argv) {
  const opts = {
    backend: 'plane',
    url: null,
    port: null,
    reps: 5,
    warmup: 10,
    iters: 30,
    seed: 0x51a7beef,
    regressionLimit: -5.0,
    variant: null,
    variantBridge: null,
    paired: false,
    benchRecord: process.env.BENCH_RECORD === '1',
    outDir: null,
    out: null,
    tsv: null,
    md: null,
    json: false,
    force: false,
    failOnAaUnstable: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    const parseNum = (rawVal) => (String(rawVal).trim() === '' ? NaN : Number(rawVal));
    switch (arg) {
      case '--backend': opts.backend = next(); break;
      case '--url': opts.url = next(); break;
      case '--port': opts.port = parseNum(next()); break;
      case '--reps': opts.reps = parseNum(next()); break;
      case '--warmup': opts.warmup = parseNum(next()); break;
      case '--iters': opts.iters = parseNum(next()); break;
      case '--seed': opts.seed = parseNum(next()); break;
      case '--regression-limit': opts.regressionLimit = parseNum(next()); break;
      case '--variant': opts.variant = next(); break;
      case '--variant-bridge': opts.variantBridge = next(); break;
      case '--paired': opts.paired = true; break;
      case '--bench-record': opts.benchRecord = true; break;
      case '--out-dir': opts.outDir = next(); break;
      case '--out': opts.out = next(); break;
      case '--tsv': opts.tsv = next(); break;
      case '--md': opts.md = next(); break;
      case '--json': opts.json = true; break;
      case '--force': opts.force = true; break;
      case '--fail-on-aa-unstable': opts.failOnAaUnstable = true; break;
      case '--help':
      case '-h': opts.help = true; break;
      default:
        throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return opts;
}

function isProtectedPath(p) {
  return stats.isProtectedPath(p);
}

function prepareOutputTarget(opts) {
  const paths = {
    json: opts.out ? path.resolve(opts.out) : null,
    tsv: opts.tsv ? path.resolve(opts.tsv) : null,
    md: opts.md ? path.resolve(opts.md) : null,
  };
  if (opts.outDir) {
    const dir = path.resolve(opts.outDir);
    if (isProtectedPath(dir)) {
      throw new Error(`Refusing protected output directory: ${dir}`);
    }
    if (fs.existsSync(dir)) {
      const entries = fs.readdirSync(dir);
      if (entries.length > 0 && !opts.force) {
        throw new Error(`Refusing to overwrite non-empty --out-dir without --force: ${dir}`);
      }
    }
    fs.mkdirSync(dir, { recursive: true });
    if (!paths.json) paths.json = path.join(dir, 'bench-report.json');
    if (!paths.tsv) paths.tsv = path.join(dir, 'raw-samples.tsv');
    if (!paths.md) paths.md = path.join(dir, 'report.md');
  }
  for (const p of Object.values(paths)) {
    if (!p) continue;
    if (isProtectedPath(p)) throw new Error(`Refusing protected output path: ${p}`);
    if (fs.existsSync(p) && !opts.force) {
      throw new Error(`Refusing to overwrite existing output file without --force: ${p}`);
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
  }
  return paths;
}

async function spawnStub(port, env) {
  const stubPath = path.join(REPO_ROOT, 'test', 'fixtures', 'hrana-bench-stub.cjs');
  const child = spawn(process.execPath, [stubPath, String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  let out = '';
  let errOut = '';
  child.stderr.on('data', (d) => { errOut += d; });
  const boundPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Stub start timeout: ${errOut}`)), 10000);
    child.stdout.on('data', (d) => {
      out += d;
      const m = /listening (\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Stub exited prematurely (${code}): ${errOut}`));
    });
  });
  return {
    child,
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    stubPath,
    stop: async () => {
      try { child.kill('SIGTERM'); } catch { /* gone */ }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* gone */ }
          resolve();
        }, 2000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

function wrapTelemetryDb(db, logFile, dbLabel) {
  const cfg = { logFile, stores: [] };
  const wrapped = Object.create(db);
  wrapped.prepare = (sql) => {
    const t0 = process.hrtime.bigint();
    const stmt = db.prepare(sql);
    logOp(cfg, 'prepare', dbLabel, Number(process.hrtime.bigint() - t0) / 1e6);
    const wStmt = Object.create(stmt);
    for (const m of ['run', 'get', 'all', 'iterate']) {
      if (typeof stmt[m] !== 'function') continue;
      wStmt[m] = (...a) => {
        const st0 = process.hrtime.bigint();
        try {
          return stmt[m](...a);
        } finally {
          logOp(cfg, `stmt.${m}`, dbLabel, Number(process.hrtime.bigint() - st0) / 1e6);
        }
      };
    }
    return wStmt;
  };
  wrapped.exec = (sql) => {
    const t0 = process.hrtime.bigint();
    try {
      return db.exec(sql);
    } finally {
      logOp(cfg, 'exec', dbLabel, Number(process.hrtime.bigint() - t0) / 1e6);
    }
  };
  wrapped.transaction = (fn) => {
    const tx = db.transaction(fn);
    return (...a) => {
      const t0 = process.hrtime.bigint();
      try {
        return tx(...a);
      } finally {
        logOp(cfg, 'transaction', dbLabel, Number(process.hrtime.bigint() - t0) / 1e6);
      }
    };
  };
  return wrapped;
}

function inspectRouteLog(logFile) {
  if (!fs.existsSync(logFile)) {
    return { sqldRouted: 0, fallbacks: 0, degraded: 0 };
  }
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
  let sqldRouted = 0;
  let fallbacks = 0;
  let degraded = 0;
  for (const line of lines) {
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (parsed.op === 'sqld_routed') sqldRouted += 1;
    if (parsed.op === 'route_fallback_to_sqlite') fallbacks += 1;
    if (parsed.op === 'mode_degraded') degraded += 1;
  }
  return { sqldRouted, fallbacks, degraded };
}

function buildSlots(iters) {
  return [
    {
      slot_id: 'stmt_run_insert',
      params: { iters, op: 'INSERT INTO bench_kv' },
      prepare(db) {
        return { stmt: db.prepare('INSERT INTO bench_kv (k, v) VALUES (?, ?)'), seq: 0 };
      },
      runIter(ctx, arm, rep, i) {
        ctx.seq += 1;
        const r = ctx.stmt.run(`ins-${arm}-${rep}-${i}`, `val-${ctx.seq}`);
        if (!r || r.changes !== 1 || !Number.isInteger(r.lastInsertRowid) || r.lastInsertRowid <= 0) {
          throw new Error(`stmt_run_insert parity mismatch: ${JSON.stringify(r)}`);
        }
      },
    },
    {
      slot_id: 'stmt_get_hit',
      params: { iters, op: 'SELECT v FROM bench_kv WHERE id = ?' },
      prepare(db) {
        return { stmt: db.prepare('SELECT v FROM bench_kv WHERE id = ?') };
      },
      runIter(ctx, _arm, _rep, i) {
        const id = (i % 50) + 1;
        const expected = `seed-v-${id}`;
        const row = ctx.stmt.get(id);
        if (!row || row.v !== expected) {
          throw new Error(`stmt_get_hit parity mismatch for id=${id}: got ${JSON.stringify(row)}`);
        }
      },
    },
    {
      slot_id: 'stmt_all_50',
      params: { iters, limit: 50, op: 'SELECT id, k, v FROM bench_kv LIMIT 50' },
      prepare(db) {
        return { stmt: db.prepare('SELECT id, k, v FROM bench_kv LIMIT 50') };
      },
      runIter(ctx) {
        const rows = ctx.stmt.all();
        if (!Array.isArray(rows) || rows.length !== 50) {
          throw new Error(`stmt_all_50 parity mismatch: len=${rows && rows.length}`);
        }
      },
    },
    {
      slot_id: 'tx_commit_5',
      params: { iters, batch_size: 5, op: 'transaction(5x INSERT)' },
      prepare(db) {
        const ins = db.prepare('INSERT INTO bench_kv (k, v) VALUES (?, ?)');
        const tx = db.transaction((prefix) => {
          for (let j = 0; j < 5; j += 1) {
            const r = ins.run(`${prefix}-${j}`, `txv-${j}`);
            if (!r || r.changes !== 1) throw new Error('tx insert failed');
          }
          return 5;
        });
        return { db, tx };
      },
      runIter(ctx, arm, rep, i) {
        const res = ctx.tx(`tx-${arm}-${rep}-${i}`);
        if (res !== 5 || ctx.db.inTransaction !== false) {
          throw new Error(`tx_commit_5 parity mismatch: res=${res} inTx=${ctx.db.inTransaction}`);
        }
      },
    },
    {
      slot_id: 'exec_multi',
      params: { iters, statements: 2, op: 'exec(INSERT; UPDATE)' },
      prepare(db) {
        return { db };
      },
      runIter(ctx, arm, rep, i) {
        const key = `ex_${arm}_${rep}_${i}`;
        const changes = ctx.db.exec(
          `INSERT INTO bench_kv (k, v) VALUES ('${key}', 'v1'); UPDATE bench_kv SET v = 'v2' WHERE k = '${key}';`
        );
        if (!Number.isFinite(changes) || changes < 2) {
          throw new Error(`exec_multi parity mismatch: changes=${changes}`);
        }
      },
    },
  ];
}

// Adjacent twin_null no-op harness loop to subtract fixed JS loop/hrtime overhead when --paired is enabled.
function measureTwinNullLoop(iters) {
  let sink = 0;
  const iterUs = new Array(iters);
  const tStart = process.hrtime.bigint();
  for (let i = 0; i < iters; i += 1) {
    const it0 = process.hrtime.bigint();
    sink = (sink + i + 1) | 0;
    const it1 = process.hrtime.bigint();
    iterUs[i] = Number(it1 - it0) / 1000;
  }
  const tEnd = process.hrtime.bigint();
  if (sink < 0) throw new Error('unreachable');
  return {
    medianUs: stats.median(iterUs),
    wallNs: Number(tEnd - tStart),
  };
}

async function isTcpPortOpen(port, host = '127.0.0.1', timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function assertPortFree(port) {
  if (!Number.isInteger(port) || port <= 0) return;
  const tcpOpen = await isTcpPortOpen(port, '127.0.0.1', 1000);
  if (tcpOpen) {
    throw new Error(`FAIL-CLOSED: port collision — TCP listener already bound on 127.0.0.1:${port}`);
  }
  const preHealth = await server.health({ server: { healthUrl: `http://127.0.0.1:${port}/health` } });
  if (preHealth.ok) {
    throw new Error(`FAIL-CLOSED: port collision — healthy server already listening at 127.0.0.1:${port}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node tools/bench-bridge.mjs [--backend plane|stub|url] [--url <http://...>] [--port <N>] [--reps 5] [--warmup 10] [--iters 30] [--variant shim_telemetry|<label>] [--variant-bridge <path>] [--paired] [--bench-record] [--out-dir <dir>] [--out <file>] [--tsv <file>] [--md <file>] [--json] [--force] [--fail-on-aa-unstable]');
    return;
  }
  if (!['plane', 'stub', 'url'].includes(opts.backend)) {
    throw new Error(`Unsupported --backend '${opts.backend}' (expected plane|stub|url)`);
  }
  if (!Number.isInteger(opts.reps) || opts.reps < 5) throw new Error('--reps must be >= 5');
  if (!Number.isInteger(opts.warmup) || opts.warmup < 0) throw new Error('--warmup must be >= 0');
  if (!Number.isInteger(opts.iters) || opts.iters < 1) throw new Error('--iters must be >= 1');
  if (!Number.isFinite(opts.regressionLimit) || opts.regressionLimit > 0) {
    throw new Error('--regression-limit must be a finite number <= 0');
  }
  if (opts.port !== null && (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535)) {
    throw new Error('--port must be an integer between 0 and 65535');
  }

  const outPaths = prepareOutputTarget(opts);
  const sanitizedEnv = stats.cleanEnv(process.env);
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstt-bench-'));
  const routeLogFile = path.join(runDir, 'route.log');
  const telemetryLogFile = path.join(runDir, 'telemetry.log');

  let managedPlaneCfg = null;
  let stubHandle = null;
  let serverUrl = opts.url;
  let healthUrl = null;
  let backendBinaryPath = null;
  let provenanceMode = 'failed';
  const openedDbs = [];

  try {
    if (opts.backend === 'plane') {
      const planeBin = process.env.LOOMDB_PLANE_BIN || DEFAULT_PLANE_BIN;
      if (!fs.existsSync(planeBin)) {
        throw new Error(`FAIL-CLOSED: LOOMDB_PLANE_BIN not found at ${planeBin}`);
      }
      backendBinaryPath = planeBin;
      const port = opts.port !== null ? opts.port : Number(process.env.BRIDGE_BENCH_PORT || 8093);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('--port for --backend plane must be an integer between 1 and 65535');
      }
      serverUrl = `http://127.0.0.1:${port}`;
      healthUrl = `${serverUrl}/health`;

      await assertPortFree(port);

      const planeCfgPath = path.join(runDir, 'plane.json');
      fs.writeFileSync(planeCfgPath, JSON.stringify({
        socket: path.join(runDir, 'plane.sock'),
        pidFile: path.join(runDir, 'plane.pid'),
        logFile: path.join(runDir, 'plane.log'),
        readers: 2,
        ring: { slotBytes: 1024, slots: 1024 },
        hrana: { port },
        dbs: { main: path.join(runDir, 'main.db') },
      }, null, 2));

      managedPlaneCfg = loadConfigFromObject({
        mode: 'sqld',
        stateDir: runDir,
        server: {
          command: process.execPath,
          args: [planeBin, 'start', '--config', planeCfgPath],
          env: sanitizedEnv,
          healthUrl,
          url: serverUrl,
          startTimeoutMs: 20000,
        },
      }, { ...sanitizedEnv, HOME: runDir });
      if (managedPlaneCfg.server) {
        managedPlaneCfg.server.env = sanitizedEnv;
      }

      const started = await server.start(managedPlaneCfg);
      if (!started.ok) {
        throw new Error(`FAIL-CLOSED: loomdb-plane failed to start: ${started.detail}`);
      }
      provenanceMode = 'live';
    } else if (opts.backend === 'url') {
      if (!serverUrl) throw new Error('--url <http://...> is required with --backend url');
      serverUrl = serverUrl.replace(/\/+$/, '');
      healthUrl = `${serverUrl}/health`;
      const h = await server.health({ server: { healthUrl } });
      if (!h.ok) {
        throw new Error(`FAIL-CLOSED: external Hrana endpoint unhealthy at ${healthUrl}: ${h.detail}`);
      }
      provenanceMode = 'live';
    } else if (opts.backend === 'stub') {
      const requestedPort = opts.port !== null ? opts.port : 0;
      await assertPortFree(requestedPort);
      stubHandle = await spawnStub(requestedPort, sanitizedEnv);
      serverUrl = stubHandle.url;
      healthUrl = `${serverUrl}/health`;
      backendBinaryPath = stubHandle.stubPath;
      provenanceMode = 'simulated';
    }

    const baseBinaryFiles = backendBinaryPath
      ? [...CORE_SOURCE_FILES, backendBinaryPath]
      : CORE_SOURCE_FILES;
    const baseProv = stats.collectProvenance({
      repoDir: REPO_ROOT,
      mode: provenanceMode,
      adapter: 'node-force-sqlite-bridge',
      sourceFiles: CORE_SOURCE_FILES,
      binaryFiles: baseBinaryFiles,
      flags: `backend=${opts.backend};node=${process.version}`,
    });
    const preflight = stats.collectPreflight();

    const armNames = ['baseline', 'baseline_aa'];
    const variantLabel = opts.variant || (opts.variantBridge ? 'variant_bridge' : null);
    if (variantLabel) {
      if (armNames.includes(variantLabel)) {
        throw new Error(`Invalid --variant label '${variantLabel}'`);
      }
      armNames.push(variantLabel);
    }

    const armBuildMap = {
      baseline: { ...baseProv.build },
      baseline_aa: { ...baseProv.build },
    };
    if (variantLabel) {
      const varSrc = opts.variantBridge
        ? [...CORE_SOURCE_FILES, path.resolve(opts.variantBridge)]
        : CORE_SOURCE_FILES;
      const varBin = backendBinaryPath ? [...varSrc, backendBinaryPath] : varSrc;
      const varProv = stats.collectProvenance({
        repoDir: REPO_ROOT,
        mode: provenanceMode,
        adapter: 'node-force-sqlite-bridge',
        sourceFiles: varSrc,
        binaryFiles: varBin,
        flags: `backend=${opts.backend};variant=${variantLabel};node=${process.version}`,
      });
      armBuildMap[variantLabel] = varProv.build;
    }

    if (
      armBuildMap.baseline_aa.binary_sha256 !== armBuildMap.baseline.binary_sha256
      || armBuildMap.baseline_aa.source_sha256 !== armBuildMap.baseline.source_sha256
    ) {
      throw new Error('INVARIANT FAILURE: baseline_aa artifact SHA-256 differs from baseline');
    }

    let fallbackSentryTriggered = false;
    class FallbackSentryDatabase {
      constructor() {
        fallbackSentryTriggered = true;
      }
    }

    const armCfg = loadConfigFromObject({
      mode: 'sqld',
      logFile: routeLogFile,
      stateDir: runDir,
      server: { url: serverUrl, healthUrl },
      stores: [{ match: 'bench.db', route: 'sqld' }],
    }, { ...sanitizedEnv, HOME: runDir });

    const WrappedDb = wrapDatabaseClass(FallbackSentryDatabase, armCfg);
    const armDbs = {};
    for (const arm of armNames) {
      let db;
      if (arm === variantLabel && opts.variantBridge) {
        const mod = requireC(path.resolve(opts.variantBridge));
        const VariantBridge = mod.BridgeDatabase || mod;
        db = new VariantBridge('bench.db', armCfg);
      } else {
        db = new WrappedDb('bench.db');
      }
      if (fallbackSentryTriggered || !db || typeof db.prepare !== 'function' || db instanceof FallbackSentryDatabase) {
        provenanceMode = 'failed';
        throw new Error(`FAIL-CLOSED: silent fallback to local SQLite detected on arm '${arm}'`);
      }
      if (arm === variantLabel && variantLabel === 'shim_telemetry') {
        db = wrapTelemetryDb(db, telemetryLogFile, 'bench.db');
      }
      armDbs[arm] = db;
      openedDbs.push(db);
    }

    // Seed deterministic benchmark table via baseline connection.
    const seedDb = armDbs.baseline;
    seedDb.exec('DROP TABLE IF EXISTS bench_kv; CREATE TABLE bench_kv (id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT, v TEXT)');
    const seedTx = seedDb.transaction(() => {
      const ins = seedDb.prepare('INSERT INTO bench_kv (k, v) VALUES (?, ?)');
      for (let id = 1; id <= 60; id += 1) {
        ins.run(`seed-k-${id}`, `seed-v-${id}`);
      }
    });
    seedTx();

    const slots = buildSlots(opts.iters);
    const slotContexts = {};
    for (const arm of armNames) {
      slotContexts[arm] = slots.map((s) => s.prepare(armDbs[arm]));
    }

    // Warmup pass outside timed window.
    if (opts.warmup > 0) {
      for (let w = 0; w < opts.warmup; w += 1) {
        for (let sIdx = 0; sIdx < slots.length; sIdx += 1) {
          for (const arm of armNames) {
            slots[sIdx].runIter(slotContexts[arm][sIdx], arm, -1, w);
          }
        }
      }
    }

    // Storage for per-arm, per-slot samples.
    const sampleStore = {};
    for (const arm of armNames) {
      sampleStore[arm] = slots.map(() => ({
        rawValues: [],
        twinValues: [],
        intraSamples: [],
        minorFaults: [],
        majorFaults: [],
        involuntaryCtx: [],
        vmHwmKb: 0,
      }));
    }

    const tsvRows = [];
    const armParityPassed = Object.fromEntries(armNames.map((a) => [a, true]));

    // Rotated Latin-square interleaved execution: shift = (rep + slotIdx) % K.
    for (let rep = 0; rep < opts.reps; rep += 1) {
      for (let slotIdx = 0; slotIdx < slots.length; slotIdx += 1) {
        const slot = slots[slotIdx];
        const shift = (rep + slotIdx) % armNames.length;
        const rotated = armNames.slice(shift).concat(armNames.slice(0, shift));

        for (const arm of rotated) {
          const store = sampleStore[arm][slotIdx];
          const ctx = slotContexts[arm][slotIdx];
          const iterLatenciesUs = new Array(opts.iters);

          const ruBefore = process.resourceUsage();
          const repStart = process.hrtime.bigint();
          try {
            for (let i = 0; i < opts.iters; i += 1) {
              const t0 = process.hrtime.bigint();
              slot.runIter(ctx, arm, rep, i);
              const t1 = process.hrtime.bigint();
              const us = Number(t1 - t0) / 1000;
              iterLatenciesUs[i] = us;
              store.intraSamples.push(us);
            }
          } catch (err) {
            armParityPassed[arm] = false;
            provenanceMode = 'failed';
            throw err;
          }
          const repEnd = process.hrtime.bigint();
          const ruAfter = process.resourceUsage();

          const rawVal = stats.median(iterLatenciesUs);
          const wallNs = Number(repEnd - repStart);
          const minorDelta = Math.max(0, ruAfter.minorPageFault - ruBefore.minorPageFault);
          const majorDelta = Math.max(0, ruAfter.majorPageFault - ruBefore.majorPageFault);
          const voluntaryDelta = Math.max(0, ruAfter.voluntaryContextSwitches - ruBefore.voluntaryContextSwitches);
          const ctxDelta = Math.max(0, ruAfter.involuntaryContextSwitches - ruBefore.involuntaryContextSwitches);
          const vmHwmKb = ruAfter.maxRSS || 0;

          store.rawValues.push(rawVal);
          store.minorFaults.push(minorDelta);
          store.majorFaults.push(majorDelta);
          store.involuntaryCtx.push(ctxDelta);
          store.vmHwmKb = Math.max(store.vmHwmKb, vmHwmKb);

          let twinVal = null;
          let twinWallNs = null;
          if (opts.paired) {
            const twin = measureTwinNullLoop(opts.iters);
            twinVal = twin.medianUs;
            twinWallNs = twin.wallNs;
            store.twinValues.push(twinVal);
          }

          const netVal = opts.paired ? rawVal - twinVal : rawVal;
          const binSha = armBuildMap[arm].binary_sha256;

          if (opts.benchRecord) {
            const nullPmu = {
              perf_available: false,
              multiplexed: false,
              instructions: null,
              cycles: null,
              time_enabled_ns: null,
              time_running_ns: null,
              page_faults: null,
              branch_misses: null,
              llc_load_misses: null,
              dtlb_load_misses: null,
              errno: 0,
            };
            process.stdout.write(stats.formatBenchRecord({
              schema: 'bench-record-v1',
              arm,
              slot_id: slot.slot_id,
              rep,
              mode: 'real',
              primary_metric: 'latency_us',
              higher_is_better: false,
              raw_value: rawVal,
              pmu: nullPmu,
              disturbance: {
                minor_faults: minorDelta,
                major_faults: majorDelta,
                voluntary_ctx: voluntaryDelta,
                involuntary_ctx: ctxDelta,
                migrated: false,
                vm_hwm_kb: vmHwmKb,
                cpu_temp_c: preflight.cpu_temp_start_c,
              },
              wall_ns: wallNs,
              binary_sha256: binSha,
            }));
            if (opts.paired) {
              process.stdout.write(stats.formatBenchRecord({
                schema: 'bench-record-v1',
                arm,
                slot_id: slot.slot_id,
                rep,
                mode: 'twin_null',
                primary_metric: 'latency_us',
                higher_is_better: false,
                raw_value: twinVal,
                pmu: nullPmu,
                disturbance: {
                  minor_faults: 0,
                  major_faults: 0,
                  voluntary_ctx: 0,
                  involuntary_ctx: 0,
                  migrated: false,
                  vm_hwm_kb: null,
                  cpu_temp_c: preflight.cpu_temp_start_c,
                },
                wall_ns: twinWallNs,
                binary_sha256: binSha,
              }));
            }
          }

          tsvRows.push({
            arm,
            slot_id: slot.slot_id,
            rep,
            mode: 'real',
            primary_metric: 'latency_us',
            higher_is_better: false,
            raw_val: rawVal,
            twin_val: twinVal,
            net_val: netVal,
            min_real: null,
            min_twin: null,
            paired_min_net: null,
            wall_ns: wallNs,
            instructions: null,
            cycles: null,
            branch_misses: null,
            page_faults: null,
            minor_faults: minorDelta,
            major_faults: majorDelta,
            ctx_involuntary: ctxDelta,
            cpu_id: null,
            cpu_temp_c: preflight.cpu_temp_start_c,
            gpu_temp_c: null,
            binary_sha256: binSha,
          });
        }
      }
    }

    // Fail-closed route log audit: assert zero silent fallbacks or mode degradation.
    const logAudit = inspectRouteLog(routeLogFile);
    if (
      fallbackSentryTriggered
      || logAudit.fallbacks > 0
      || logAudit.degraded > 0
      || (logAudit.sqldRouted === 0 && !opts.variantBridge)
    ) {
      provenanceMode = 'failed';
      for (const arm of armNames) armParityPassed[arm] = false;
      throw new Error(
        `FAIL-CLOSED: route log audit failed (sqld_routed=${logAudit.sqldRouted}, fallbacks=${logAudit.fallbacks}, degraded=${logAudit.degraded})`,
      );
    }

    // Build arms block.
    const armsObj = {};
    for (const arm of armNames) {
      const slotEntries = slots.map((slot, idx) => {
        const st = sampleStore[arm][idx];
        const netValues = opts.paired
          ? st.rawValues.map((v, i) => v - st.twinValues[i])
          : st.rawValues.slice();
        const slotStats = stats.computeSlotStats(st.rawValues, {
          pairedDifferential: opts.paired,
          twinValues: st.twinValues,
          intraSamples: st.intraSamples,
        });
        return {
          slot_id: slot.slot_id,
          params: opts.paired
            ? { ...slot.params, twin_kind: 'no_op_harness_loop' }
            : { ...slot.params },
          samples: {
            primary_metric: 'latency_us',
            higher_is_better: false,
            raw_values: st.rawValues,
            twin_values: opts.paired ? st.twinValues : [],
            net_values: netValues,
          },
          stats: slotStats,
          pmu: {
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
          disturbance: {
            minor_faults_max: Math.max(...st.minorFaults),
            major_faults_max: Math.max(...st.majorFaults),
            involuntary_ctx_max: Math.max(...st.involuntaryCtx),
            migrated_any: false,
            vm_hwm_kb: st.vmHwmKb,
            numa_local_hit_pct: null,
          },
        };
      });

      armsObj[arm] = {
        build: armBuildMap[arm],
        parity: {
          passed: armParityPassed[arm],
          oracle: 'exact_hrana_row_and_changes_check',
          alloc_bytes: null,
        },
        slots: slotEntries,
      };
    }

    // Fill paired min fields into TSV rows now that slot stats exist.
    if (opts.paired) {
      const slotStatMap = new Map();
      for (const arm of armNames) {
        for (const s of armsObj[arm].slots) {
          slotStatMap.set(`${arm}:${s.slot_id}`, s.stats);
        }
      }
      for (const row of tsvRows) {
        const st = slotStatMap.get(`${row.arm}:${row.slot_id}`);
        if (st && row.mode === 'real') {
          row.min_real = st.min_real;
          row.min_twin = st.min_twin;
          row.paired_min_net = st.paired_min_net;
        }
      }
    }

    const aaComp = stats.compareBaselineAA({
      baselineSlots: armsObj.baseline.slots,
      aaSlots: armsObj.baseline_aa.slots,
      pairedDifferential: opts.paired,
      mode: provenanceMode,
      baselineParityPassed: armParityPassed.baseline,
      aaParityPassed: armParityPassed.baseline_aa,
    });
    const comparisons = { baseline_aa: aaComp };
    if (variantLabel) {
      comparisons[variantLabel] = stats.compareVariantVsBaseline({
        baselineSlots: armsObj.baseline.slots,
        variantSlots: armsObj[variantLabel].slots,
        aaComparison: aaComp,
        pairedDifferential: opts.paired,
        perSlotRegressionLimitPct: opts.regressionLimit,
        mode: provenanceMode,
        baselineParityPassed: armParityPassed.baseline,
        variantParityPassed: armParityPassed[variantLabel],
        seed: opts.seed,
      });
    }

    const tsCompact = baseProv.provenance.timestamp_utc.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const report = stats.buildBenchReportV1({
      runId: `${tsCompact}-force-sqlite-bridge-${opts.backend}`,
      provenance: { ...baseProv.provenance, mode: provenanceMode },
      preflight,
      executionPolicy: {
        reps: opts.reps,
        regime: 'stochastic_wall_r5',
        schedule: 'interleaved-latin-rotated',
        paired_differential: opts.paired,
        aa_control_arm: 'baseline_aa',
        cache_state: opts.warmup > 0 ? 'warm' : 'unmanaged',
        open_loop_interval_ns: null,
        per_slot_regression_limit_pct: opts.regressionLimit,
      },
      arms: armsObj,
      comparisonsVsBaseline: comparisons,
    });

    if (outPaths.json) fs.writeFileSync(outPaths.json, `${JSON.stringify(report, null, 2)}\n`);
    if (outPaths.tsv) fs.writeFileSync(outPaths.tsv, stats.formatRawSamplesTsv(tsvRows));
    if (outPaths.md) fs.writeFileSync(outPaths.md, stats.formatMarkdownReport(report));

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else if (!opts.benchRecord) {
      console.log(
        `BENCH BRIDGE OK: mode=${report.provenance.mode} reps=${opts.reps} slots=${slots.length} aa_floor=${aaComp.aa_noise_floor_pct.toFixed(2)}% aa_verdict=${aaComp.verdict}`,
      );
    }

    if (opts.failOnAaUnstable && aaComp.verdict !== 'PASS_AA_ANCHOR') {
      throw new Error(`A/A anchor failed: ${aaComp.verdict}`);
    }
  } finally {
    for (const db of openedDbs) {
      try { db.close(); } catch { /* best effort */ }
    }
    if (stubHandle) {
      await stubHandle.stop();
    }
    if (managedPlaneCfg) {
      try { await server.stop(managedPlaneCfg); } catch { /* best effort */ }
    }
    try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

main().catch((err) => {
  console.error(`BENCH BRIDGE FAIL: ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
