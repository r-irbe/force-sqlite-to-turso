'use strict';
// Zero-dependency statistical, provenance, preflight, and reporting engine
// for A/A-controlled rotated interleaved benchmarking (bench-report-v1,
// BENCH_RECORD=, raw-samples.tsv, report.md). Node >= 22.0.0 compatible.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const RAW_SAMPLES_TSV_COLUMNS = [
  'arm',
  'slot_id',
  'rep',
  'mode',
  'primary_metric',
  'higher_is_better',
  'raw_val',
  'twin_val',
  'net_val',
  'min_real',
  'min_twin',
  'paired_min_net',
  'wall_ns',
  'instructions',
  'cycles',
  'branch_misses',
  'page_faults',
  'minor_faults',
  'major_faults',
  'ctx_involuntary',
  'cpu_id',
  'cpu_temp_c',
  'gpu_temp_c',
  'binary_sha256',
];

function sortedCopy(values) {
  return values.slice().sort((a, b) => a - b);
}

// Nearest-rank quantile matching rust-mmap-engine bench_metrics.rs and
// BENCHMARK_TOOLKIT_DESIGN.md §4.2: sorted[round((n - 1) * q)].
function quantile(sorted, q) {
  if (!Array.isArray(sorted) || sorted.length === 0) return null;
  const rawIdx = Math.round((sorted.length - 1) * q);
  const idx = Math.max(0, Math.min(sorted.length - 1, rawIdx));
  return sorted[idx];
}

function mean(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) sum += values[i];
  return sum / values.length;
}

function median(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  return quantile(sortedCopy(values), 0.5);
}

function iqr(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const s = sortedCopy(values);
  return quantile(s, 0.75) - quantile(s, 0.25);
}

function trimmedMean20(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const s = sortedCopy(values);
  const n = s.length;
  let k = Math.floor(n * 0.2);
  if (2 * k >= n) k = 0;
  return mean(s.slice(k, n - k));
}

// Exact binomial order-statistic 95% CI for the median.
// Returns [sorted[l], sorted[n - 1 - l]] with largest l where P(Bin(n, 0.5) <= l) <= 0.025.
// For n <= 5, P(Bin(n, 0.5) <= 0) = 2^-n > 0.025, so returns [sorted[0], sorted[n - 1]].
function orderStatCi95Median(sorted) {
  const n = sorted.length;
  if (n === 0) return null;
  if (n <= 5) return [sorted[0], sorted[n - 1]];
  if (n > 1000) {
    const l = Math.max(0, Math.floor((n - 1.96 * Math.sqrt(n)) / 2));
    const u = Math.min(n - 1, n - 1 - l);
    return [sorted[l], sorted[u]];
  }
  const half = Math.floor((n - 1) / 2);
  let term = Math.pow(0.5, n);
  let cdf = term;
  if (cdf > 0.025) return [sorted[0], sorted[n - 1]];
  let l = 0;
  for (let i = 1; i <= half; i += 1) {
    term = (term * (n - i + 1)) / i;
    if (cdf + term <= 0.025) {
      cdf += term;
      l = i;
    } else {
      break;
    }
  }
  return [sorted[l], sorted[n - 1 - l]];
}

function computeSlotStats(rawValues, opts = {}) {
  const paired = Boolean(opts.pairedDifferential);
  const twinValues = Array.isArray(opts.twinValues) ? opts.twinValues : [];
  const hasPaired = paired && twinValues.length === rawValues.length && rawValues.length > 0;
  const netValues = hasPaired
    ? rawValues.map((v, i) => v - twinValues[i])
    : rawValues.slice();

  const s = sortedCopy(netValues);
  const p25 = quantile(s, 0.25);
  const p75 = quantile(s, 0.75);
  const p50 = quantile(s, 0.5);
  const p99 = quantile(s, 0.99);
  const intra = Array.isArray(opts.intraSamples) && opts.intraSamples.length > 0
    ? quantile(sortedCopy(opts.intraSamples), 0.99)
    : null;

  const minReal = hasPaired ? Math.min(...rawValues) : null;
  const minTwin = hasPaired ? Math.min(...twinValues) : null;
  const pairedMinNet = hasPaired ? Math.min(...netValues) : null;
  const minNetGate = hasPaired ? (minReal - minTwin) : (s.length ? s[0] : null);

  return {
    min: minNetGate,
    median: p50,
    iqr: s.length ? p75 - p25 : null,
    trimmed_mean_20: trimmedMean20(s),
    p50,
    p99,
    hdr_p99: intra,
    min_real: minReal,
    min_twin: minTwin,
    paired_min_net: pairedMinNet,
    ci95_median: orderStatCi95Median(s),
  };
}

// Deterministic Mulberry32 PRNG.
function mulberry32(seed) {
  let a = (seed >>> 0) || 0x51a7beef;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Kalibera-Jones run-level ratio bootstrap CI: 100 * (mean(var_boot) / mean(base_boot) - 1).
// Returns null if R < 5 (Regime B requires R >= 5 for bootstrap CIs).
function kaliberaJonesBootstrapCi(baseRuns, varRuns, opts = {}) {
  if (!Array.isArray(baseRuns) || !Array.isArray(varRuns)) return null;
  const nB = baseRuns.length;
  const nV = varRuns.length;
  if (nB < 5 || nV < 5) return null;
  const baseM = mean(baseRuns);
  if (baseM === null || baseM <= 0) return null;

  const resamples = opts.resamples || 10000;
  const rng = mulberry32(opts.seed !== undefined ? opts.seed : 0x51a7beef);
  const diffs = new Array(resamples);

  for (let b = 0; b < resamples; b += 1) {
    let sumB = 0;
    for (let i = 0; i < nB; i += 1) sumB += baseRuns[Math.floor(rng() * nB)];
    const mB = sumB / nB;
    if (mB <= 0) return null;
    let sumV = 0;
    for (let i = 0; i < nV; i += 1) sumV += varRuns[Math.floor(rng() * nV)];
    const mV = sumV / nV;
    diffs[b] = 100 * (mV / mB - 1);
  }
  diffs.sort((a, b) => a - b);
  return [quantile(diffs, 0.025), quantile(diffs, 0.975)];
}

// Stratified per-slot Kalibera-Jones geometric-mean ratio bootstrap for aggregate comparisons.
function kaliberaJonesStratifiedAggregateCi(slotPairs, opts = {}) {
  if (!Array.isArray(slotPairs) || slotPairs.length === 0) return null;
  for (const pair of slotPairs) {
    if (!pair.baseRuns || !pair.varRuns || pair.baseRuns.length < 5 || pair.varRuns.length < 5) {
      return null;
    }
    if (mean(pair.baseRuns) <= 0 || mean(pair.varRuns) <= 0) return null;
  }

  const resamples = opts.resamples || 10000;
  const rng = mulberry32(opts.seed !== undefined ? opts.seed : 0x51a7cafe);
  const S = slotPairs.length;
  const diffs = new Array(resamples);

  for (let b = 0; b < resamples; b += 1) {
    let logRatioSum = 0;
    for (let s = 0; s < S; s += 1) {
      const { baseRuns, varRuns } = slotPairs[s];
      const nB = baseRuns.length;
      const nV = varRuns.length;
      let sumB = 0;
      for (let i = 0; i < nB; i += 1) sumB += baseRuns[Math.floor(rng() * nB)];
      let sumV = 0;
      for (let i = 0; i < nV; i += 1) sumV += varRuns[Math.floor(rng() * nV)];
      const mB = sumB / nB;
      const mV = sumV / nV;
      if (mB <= 0 || mV <= 0) return null;
      logRatioSum += Math.log(mV / mB);
    }
    diffs[b] = 100 * (Math.exp(logRatioSum / S) - 1);
  }
  diffs.sort((a, b) => a - b);
  return [quantile(diffs, 0.025), quantile(diffs, 0.975)];
}

// Complementary error function erfc(x) for x >= 0 (Abramowitz & Stegun 7.1.26,
// max error <= 1.5e-7; sufficient and exact at 4-6 decimals for p-values).
function erfc(x) {
  const ax = Math.abs(x);
  if (ax === 0) return 1;
  const t = 1 / (1 + 0.3275911 * ax);
  const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const res = poly * Math.exp(-ax * ax);
  return x >= 0 ? res : 2 - res;
}

// Exact two-sided Mann-Whitney U for n < 8 && m < 8 (conditional permutation over
// pooled mid-ranks so ties are handled exactly), and tie-corrected continuity-corrected
// normal approximation ('normal_tie_corrected') otherwise.
// Polarity-normalized prob_superiority_a12 and cliffs_delta ALWAYS mean:
//   cliffs_delta > 0 && prob_superiority_a12 > 0.5 => variant beats baseline.
function mannWhitneyU(variantRuns, baselineRuns, higherIsBetter = true) {
  if (!Array.isArray(variantRuns) || !Array.isArray(baselineRuns)) return null;
  const n = variantRuns.length;
  const m = baselineRuns.length;
  if (n === 0 || m === 0) return null;

  let uRaw = 0;
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < m; j += 1) {
      if (variantRuns[i] > baselineRuns[j]) uRaw += 1;
      else if (variantRuns[i] === baselineRuns[j]) uRaw += 0.5;
    }
  }

  const nm = n * m;
  const uDir = higherIsBetter ? uRaw : nm - uRaw;
  const a12 = uDir / nm;
  const cliffsDelta = 2 * a12 - 1;

  // Compute pooled mid-ranks and tie counts.
  const N = n + m;
  const indexed = new Array(N);
  for (let i = 0; i < n; i += 1) indexed[i] = { v: variantRuns[i], idx: i };
  for (let j = 0; j < m; j += 1) indexed[n + j] = { v: baselineRuns[j], idx: n + j };
  indexed.sort((a, b) => a.v - b.v);

  const midRanks = new Array(N);
  let tieCorrectionSum = 0;
  let pos = 0;
  while (pos < N) {
    let end = pos + 1;
    while (end < N && indexed[end].v === indexed[pos].v) end += 1;
    const count = end - pos;
    const avgRank = (pos + 1 + end) / 2;
    for (let k = pos; k < end; k += 1) midRanks[k] = avgRank;
    if (count > 1) tieCorrectionSum += count * count * count - count;
    pos = end;
  }

  const useExact = n < 8 && m < 8;
  if (useExact) {
    const mu = nm / 2;
    const obsDiff = Math.abs(uRaw - mu);
    const baseOffset = (n * (n + 1)) / 2;
    let extreme = 0;
    let total = 0;

    function walk(startIdx, remaining, rankSum) {
      if (remaining === 0) {
        const u = rankSum - baseOffset;
        if (Math.abs(u - mu) >= obsDiff - 1e-9) extreme += 1;
        total += 1;
        return;
      }
      const limit = N - remaining;
      for (let idx = startIdx; idx <= limit; idx += 1) {
        walk(idx + 1, remaining - 1, rankSum + midRanks[idx]);
      }
    }

    walk(0, n, 0);
    const p = total > 0 ? Math.min(1, extreme / total) : 1;
    return {
      u_raw: uRaw,
      u_dir: uDir,
      mann_whitney_p: p,
      mann_whitney_method: 'exact_two_sided',
      cliffs_delta: cliffsDelta,
      prob_superiority_a12: a12,
    };
  }

  // Tie-corrected normal approximation.
  const mu = nm / 2;
  const variance = N > 1
    ? (nm / 12) * (N + 1 - tieCorrectionSum / (N * (N - 1)))
    : 0;
  let p = 1.0;
  if (variance > 0) {
    const sigma = Math.sqrt(variance);
    const diff = Math.abs(uRaw - mu);
    const z = diff <= 0.5 ? 0 : (diff - 0.5) / sigma;
    p = z === 0 ? 1.0 : Math.min(1.0, Math.max(0.0, erfc(z / Math.SQRT2)));
  }
  return {
    u_raw: uRaw,
    u_dir: uDir,
    mann_whitney_p: p,
    mann_whitney_method: 'normal_tie_corrected',
    cliffs_delta: cliffsDelta,
    prob_superiority_a12: a12,
  };
}

function isPmuMultiplexed(pmu) {
  if (!pmu || typeof pmu !== 'object') return false;
  const avail = Boolean(pmu.perf_available);
  const mux = Boolean(pmu.multiplexed);
  const te = pmu.time_enabled_ns;
  const tr = pmu.time_running_ns;
  if (mux) return true;
  if (avail && te !== null && te !== undefined && (te === 0 || (tr !== null && tr !== undefined && tr < te))) {
    return true;
  }
  return false;
}

function getSlotMinGate(slot, netVals) {
  if (slot && slot.stats && typeof slot.stats.min === 'number') {
    return slot.stats.min;
  }
  if (Array.isArray(netVals) && netVals.length > 0) {
    return Math.min(...netVals);
  }
  return null;
}

function compareBaselineAA({
  baselineSlots,
  aaSlots,
  pairedDifferential = false,
  mode = 'live',
  baselineParityPassed = true,
  aaParityPassed = true,
  allowMultiplexed = false,
}) {
  const higherIsBetter = baselineSlots.length > 0
    ? Boolean(baselineSlots[0].samples.higher_is_better)
    : false;
  const aaById = new Map(aaSlots.map((s) => [s.slot_id, s]));
  const perSlot = [];
  let maxFloor = 0;
  let invalid = baselineSlots.length === 0;
  let anyMux = false;

  for (const baseSlot of baselineSlots) {
    const aaSlot = aaById.get(baseSlot.slot_id);
    if (isPmuMultiplexed(baseSlot.pmu) || (aaSlot && isPmuMultiplexed(aaSlot.pmu))) {
      anyMux = true;
    }
    const baseNet = (baseSlot.samples && baseSlot.samples.net_values) || [];
    const aaNet = (aaSlot && aaSlot.samples && aaSlot.samples.net_values) || [];
    const medBase = median(baseNet);
    const medAa = median(aaNet);
    const baseMinGate = getSlotMinGate(baseSlot, baseNet);

    if (
      medBase === null
      || medBase <= 0
      || medAa === null
      || aaNet.length === 0
      || (pairedDifferential && (baseMinGate === null || baseMinGate <= 0))
    ) {
      invalid = true;
      perSlot.push({
        slot_id: baseSlot.slot_id,
        aa_rel_delta_pct: 0,
        aa_iqr_ratio_pct: 0,
        aa_noise_floor_pct: 0,
      });
      continue;
    }

    const relDeltaPct = (Math.abs(medAa - medBase) / medBase) * 100;
    const len = Math.min(baseNet.length, aaNet.length);
    const diffs = new Array(len);
    for (let i = 0; i < len; i += 1) diffs[i] = aaNet[i] - baseNet[i];
    const diffIqr = iqr(diffs);
    const iqrRatioPct = ((1.5 * (diffIqr === null ? 0 : diffIqr)) / medBase) * 100;
    const floorPct = Math.max(relDeltaPct, iqrRatioPct);
    if (floorPct > maxFloor) maxFloor = floorPct;

    perSlot.push({
      slot_id: baseSlot.slot_id,
      aa_rel_delta_pct: relDeltaPct,
      aa_iqr_ratio_pct: iqrRatioPct,
      aa_noise_floor_pct: floorPct,
    });
  }

  let verdict;
  if (invalid) {
    verdict = 'INVALID_BASELINE';
  } else if (
    mode !== 'live'
    || !baselineParityPassed
    || !aaParityPassed
    || (!allowMultiplexed && anyMux)
  ) {
    verdict = 'FAIL_AA_DRIFT';
  } else {
    verdict = 'PASS_AA_ANCHOR';
  }

  return {
    higher_is_better: higherIsBetter,
    aa_noise_floor_pct: maxFloor,
    verdict,
    per_slot: perSlot,
  };
}

function compareVariantVsBaseline({
  baselineSlots,
  variantSlots,
  aaComparison,
  pairedDifferential = false,
  perSlotRegressionLimitPct = -5.0,
  mode = 'live',
  baselineParityPassed = true,
  variantParityPassed = true,
  allowMultiplexed = false,
  seed = 0x51a7beef,
  resamples = 10000,
}) {
  const higherIsBetter = baselineSlots.length > 0
    ? Boolean(baselineSlots[0].samples.higher_is_better)
    : false;
  const varById = new Map(variantSlots.map((s) => [s.slot_id, s]));
  const aaById = new Map(((aaComparison && aaComparison.per_slot) || []).map((s) => [s.slot_id, s]));
  const parityOk = Boolean(baselineParityPassed) && Boolean(variantParityPassed);
  const aaVerdict = aaComparison ? aaComparison.verdict : null;

  let baselineInvalid = !baselineSlots.length || !aaComparison || aaVerdict === 'INVALID_BASELINE';
  let anyMux = false;
  const slotEntries = [];

  for (let idx = 0; idx < baselineSlots.length; idx += 1) {
    const baseSlot = baselineSlots[idx];
    const varSlot = varById.get(baseSlot.slot_id);
    const baseNet = (baseSlot.samples && baseSlot.samples.net_values) || [];
    const varNet = (varSlot && varSlot.samples && varSlot.samples.net_values) || [];
    const medBase = median(baseNet);
    const medVar = median(varNet);
    const baseMinGate = getSlotMinGate(baseSlot, baseNet);
    const slotMux = isPmuMultiplexed(baseSlot.pmu) || (varSlot ? isPmuMultiplexed(varSlot.pmu) : false);
    if (slotMux) anyMux = true;

    if (
      medBase === null
      || medBase <= 0
      || baseNet.length === 0
      || (pairedDifferential && (baseMinGate === null || baseMinGate <= 0))
    ) {
      baselineInvalid = true;
    }

    const aaSlot = aaById.get(baseSlot.slot_id);
    const slotFloor = aaSlot ? aaSlot.aa_noise_floor_pct : (aaComparison ? aaComparison.aa_noise_floor_pct : 0) || 0;

    slotEntries.push({
      idx,
      slotId: baseSlot.slot_id,
      baseNet,
      varNet,
      medBase,
      medVar,
      slotMux,
      slotFloor,
    });
  }

  const perSlot = [];
  const favorableDeltas = [];
  const minSlotReps = slotEntries.length > 0
    ? Math.min(...slotEntries.map((e) => Math.min(e.baseNet.length, e.varNet.length)))
    : 0;
  const positiveForGeomean = !baselineInvalid && slotEntries.length > 0 && slotEntries.every(
    (e) => e.medBase !== null
      && e.medBase > 0
      && e.medVar !== null
      && e.medVar > 0
      && e.baseNet.length > 0
      && e.varNet.length > 0
      && e.baseNet.every((x) => x > 0)
      && e.varNet.every((x) => x > 0),
  );

  for (const e of slotEntries) {
    const { idx, slotId, baseNet, varNet, medBase, medVar, slotMux, slotFloor } = e;
    const hasSamples = baseNet.length > 0 && varNet.length > 0;
    const mwu = hasSamples ? mannWhitneyU(varNet, baseNet, higherIsBetter) : null;
    const pctDelta = (medBase !== null && medBase > 0 && medVar !== null)
      ? ((medVar - medBase) / medBase) * 100
      : 0;
    const rawFavorable = higherIsBetter ? pctDelta : -pctDelta;
    const favorable = rawFavorable === 0 ? 0 : rawFavorable;
    favorableDeltas.push(favorable);
    const exceedsFloor = Math.abs(pctDelta) > slotFloor;

    const allPos = !baselineInvalid
      && hasSamples
      && baseNet.every((x) => x > 0)
      && varNet.every((x) => x > 0);
    const ci95 = allPos
      ? kaliberaJonesBootstrapCi(baseNet, varNet, { seed: seed + idx, resamples })
      : null;

    const ciFavorable = ci95 !== null && (higherIsBetter ? ci95[0] > 0.0 : ci95[1] < 0.0);
    const ciRegression = ci95 !== null && (higherIsBetter ? ci95[1] < 0.0 : ci95[0] > 0.0);
    const minReps = Math.min(baseNet.length, varNet.length);

    let slotVerdict;
    if (baselineInvalid) {
      slotVerdict = 'INVALID_BASELINE';
    } else if (!parityOk) {
      slotVerdict = 'FAIL_PARITY';
    } else if (!allowMultiplexed && slotMux) {
      slotVerdict = 'FAIL_MULTIPLEXED_PMU';
    } else if (favorable < perSlotRegressionLimitPct) {
      slotVerdict = 'FAIL_SLOT_REGRESSION';
    } else if (
      mode === 'live'
      && aaVerdict === 'PASS_AA_ANCHOR'
      && minReps >= 5
      && favorable > slotFloor
      && mwu !== null
      && mwu.mann_whitney_p < 0.05
      && ciFavorable
    ) {
      slotVerdict = 'PASS_SIGNIFICANT_IMPROVEMENT';
    } else if (
      favorable < -slotFloor
      && mwu !== null
      && mwu.mann_whitney_p < 0.05
      && ciRegression
    ) {
      slotVerdict = 'FAIL_REGRESSION';
    } else {
      slotVerdict = 'INCONCLUSIVE_WITHIN_AA_FLOOR';
    }

    perSlot.push({
      slot_id: slotId,
      pct_delta: pctDelta,
      ci95_diff_pct: ci95,
      mann_whitney_p: mwu ? mwu.mann_whitney_p : null,
      mann_whitney_method: mwu ? mwu.mann_whitney_method : null,
      cliffs_delta: mwu ? mwu.cliffs_delta : 0,
      prob_superiority_a12: mwu ? mwu.prob_superiority_a12 : 0.5,
      exceeds_aa_floor: exceedsFloor,
      verdict: slotVerdict,
    });
  }

  if (slotEntries.length === 0) {
    return {
      higher_is_better: higherIsBetter,
      aggregate_pct_delta: 0,
      ci95_diff_pct: null,
      worst_slot_regression_pct: 0,
      mann_whitney_p: null,
      mann_whitney_method: null,
      cliffs_delta: 0,
      prob_superiority_a12: 0.5,
      exceeds_aa_floor: false,
      verdict: 'INVALID_BASELINE',
      per_slot: perSlot,
    };
  }

  const S = slotEntries.length;
  let aggregatePctDelta;
  let aggMwu;
  let aggCi95;

  if (positiveForGeomean) {
    let logMedRatioSum = 0;
    for (const e of slotEntries) {
      logMedRatioSum += Math.log(e.medVar / e.medBase);
    }
    aggregatePctDelta = 100 * (Math.exp(logMedRatioSum / S) - 1);

    const baseRepGeo = new Array(minSlotReps);
    const varRepGeo = new Array(minSlotReps);
    for (let r = 0; r < minSlotReps; r += 1) {
      let logB = 0;
      let logV = 0;
      for (let s = 0; s < S; s += 1) {
        logB += Math.log(slotEntries[s].baseNet[r]);
        logV += Math.log(slotEntries[s].varNet[r]);
      }
      baseRepGeo[r] = Math.exp(logB / S);
      varRepGeo[r] = Math.exp(logV / S);
    }
    aggMwu = mannWhitneyU(varRepGeo, baseRepGeo, higherIsBetter);
    aggCi95 = kaliberaJonesStratifiedAggregateCi(
      slotEntries.map((e) => ({ baseRuns: e.baseNet, varRuns: e.varNet })),
      { seed: seed + 1000, resamples },
    );
  } else {
    aggregatePctDelta = perSlot.reduce((acc, ps) => acc + ps.pct_delta, 0) / S;
    aggMwu = {
      mann_whitney_p: 1.0,
      mann_whitney_method: minSlotReps >= 8 ? 'normal_tie_corrected' : 'exact_two_sided',
      cliffs_delta: 0,
      prob_superiority_a12: 0.5,
    };
    aggCi95 = null;
  }

  const rawWorst = Math.min(...favorableDeltas);
  const worstSlotRegressionPct = rawWorst === 0 ? 0 : rawWorst;
  const rawAggFav = higherIsBetter ? aggregatePctDelta : -aggregatePctDelta;
  const aggFavorable = rawAggFav === 0 ? 0 : rawAggFav;
  const aggFloor = (aaComparison && aaComparison.aa_noise_floor_pct) || 0;
  const aggExceedsFloor = Math.abs(aggregatePctDelta) > aggFloor;
  const aggCiFavorable = aggCi95 !== null && (higherIsBetter ? aggCi95[0] > 0.0 : aggCi95[1] < 0.0);
  const aggCiRegression = aggCi95 !== null && (higherIsBetter ? aggCi95[1] < 0.0 : aggCi95[0] > 0.0);

  let verdict;
  if (baselineInvalid) {
    verdict = 'INVALID_BASELINE';
  } else if (!parityOk) {
    verdict = 'FAIL_PARITY';
  } else if (!allowMultiplexed && anyMux) {
    verdict = 'FAIL_MULTIPLEXED_PMU';
  } else if (worstSlotRegressionPct < perSlotRegressionLimitPct) {
    verdict = 'FAIL_SLOT_REGRESSION';
  } else if (
    mode === 'live'
    && aaVerdict === 'PASS_AA_ANCHOR'
    && minSlotReps >= 5
    && aggFavorable > aggFloor
    && aggMwu.mann_whitney_p !== null
    && aggMwu.mann_whitney_p < 0.05
    && aggCiFavorable
  ) {
    verdict = 'PASS_SIGNIFICANT_IMPROVEMENT';
  } else if (
    aggFavorable < -aggFloor
    && aggMwu.mann_whitney_p !== null
    && aggMwu.mann_whitney_p < 0.05
    && aggCiRegression
  ) {
    verdict = 'FAIL_REGRESSION';
  } else {
    verdict = 'INCONCLUSIVE_WITHIN_AA_FLOOR';
  }

  return {
    higher_is_better: higherIsBetter,
    aggregate_pct_delta: aggregatePctDelta,
    ci95_diff_pct: aggCi95,
    worst_slot_regression_pct: worstSlotRegressionPct,
    mann_whitney_p: aggMwu.mann_whitney_p,
    mann_whitney_method: aggMwu.mann_whitney_method,
    cliffs_delta: aggMwu.cliffs_delta,
    prob_superiority_a12: aggMwu.prob_superiority_a12,
    exceeds_aa_floor: aggExceedsFloor,
    verdict,
    per_slot: perSlot,
  };
}

function sha256Manifest(files, baseDir) {
  const unique = Array.from(new Set(files.map((f) => path.resolve(f)))).sort();
  const hash = crypto.createHash('sha256');
  for (const absPath of unique) {
    const label = baseDir ? path.relative(baseDir, absPath) : path.basename(absPath);
    if (!fs.existsSync(absPath)) {
      hash.update(`${label}:MISSING\n`);
      continue;
    }
    const content = fs.readFileSync(absPath);
    const fileSha = crypto.createHash('sha256').update(content).digest('hex');
    hash.update(`${label}:${fileSha}\n`);
  }
  return hash.digest('hex');
}

function readTrimmed(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

function collectProvenance({
  repoDir,
  mode = 'simulated',
  adapter = 'node-force-sqlite-bridge',
  sourceFiles = [],
  binaryFiles = [],
  flags = '',
} = {}) {
  let gitSha = '0'.repeat(40);
  let gitDirty = false;
  if (repoDir) {
    try {
      const sha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (/^[0-9a-f]{40}$/i.test(sha)) gitSha = sha.toLowerCase();
      const statusOut = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      gitDirty = statusOut.length > 0;
    } catch {
      // non-git fallback
    }
  }

  const cpus = os.cpus() || [];
  const cpuModel = cpus.length && cpus[0].model ? cpus[0].model.trim() : 'unknown';
  const ramGb = Math.round(os.totalmem() / (1024 * 1024 * 1024));
  const hardwareFingerprint = `${os.arch()}|${cpuModel}|${cpus.length}c|ram=${ramGb}G`;

  const provenance = {
    timestamp_utc: new Date().toISOString(),
    mode,
    git_sha: gitSha,
    git_dirty: gitDirty,
    adapter,
    toolchain: `node-${process.version}`,
    hardware_fingerprint: hardwareFingerprint,
    kernel_release: os.release(),
  };

  const sourceSha256 = sha256Manifest(sourceFiles, repoDir);
  const binarySha256 = sha256Manifest(binaryFiles.length ? binaryFiles : sourceFiles, repoDir);

  return {
    provenance,
    build: {
      source_sha256: sourceSha256,
      binary_sha256: binarySha256,
      flags,
    },
  };
}

function parseCpuList(spec) {
  if (!spec) return [];
  const out = [];
  for (const part of spec.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const range = /^(\d+)-(\d+)$/.exec(trimmed);
    if (range) {
      const lo = Number(range[1]);
      const hi = Number(range[2]);
      if (hi - lo <= 1024) {
        for (let i = lo; i <= hi; i += 1) out.push(i);
      }
    } else if (/^\d+$/.test(trimmed)) {
      out.push(Number(trimmed));
    }
  }
  return out;
}

function readCpuTempC() {
  try {
    const thermalDir = '/sys/class/thermal';
    if (fs.existsSync(thermalDir)) {
      const entries = fs.readdirSync(thermalDir).filter((e) => e.startsWith('thermal_zone'));
      for (const entry of entries) {
        const typeStr = (readTrimmed(path.join(thermalDir, entry, 'type')) || '').toLowerCase();
        if (/pkg|cpu|k10temp|acpitz|tctl/.test(typeStr)) {
          const raw = readTrimmed(path.join(thermalDir, entry, 'temp'));
          const n = Number(raw);
          if (Number.isFinite(n) && n > 0) return n > 1000 ? n / 1000 : n;
        }
      }
    }
  } catch {
    // unreadable
  }
  return null;
}

function collectPreflight() {
  const warnings = [];
  const totalCpus = (os.cpus() || []).length;
  let cpuPinnedTo = [];
  const statusTxt = readTrimmed('/proc/self/status');
  if (statusTxt) {
    const m = /^Cpus_allowed_list:\s*(.+)$/m.exec(statusTxt);
    if (m) {
      const allowed = parseCpuList(m[1]);
      if (allowed.length > 0 && allowed.length < totalCpus) {
        cpuPinnedTo = allowed;
      }
    }
  }

  const governor = readTrimmed('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor');
  if (governor && governor !== 'performance') {
    warnings.push(`cpufreq scaling_governor is '${governor}' (recommended: 'performance')`);
  }

  const minFreqRaw = readTrimmed('/sys/devices/system/cpu/cpu0/cpufreq/scaling_min_freq');
  const maxFreqRaw = readTrimmed('/sys/devices/system/cpu/cpu0/cpufreq/scaling_max_freq');
  let freqPinnedKhz = null;
  if (minFreqRaw !== null && maxFreqRaw !== null && /^\d+$/.test(minFreqRaw) && /^\d+$/.test(maxFreqRaw)) {
    freqPinnedKhz = [Number(minFreqRaw), Number(maxFreqRaw)];
    if (freqPinnedKhz[0] !== freqPinnedKhz[1]) {
      warnings.push(`CPU frequency not pinned (${freqPinnedKhz[0]}..${freqPinnedKhz[1]} kHz)`);
    }
  }

  let turboDisabled = null;
  const boostRaw = readTrimmed('/sys/devices/system/cpu/cpufreq/boost');
  const noTurboRaw = readTrimmed('/sys/devices/system/cpu/intel_pstate/no_turbo');
  if (boostRaw === '0' || noTurboRaw === '1') turboDisabled = true;
  else if (boostRaw === '1' || noTurboRaw === '0') turboDisabled = false;

  let thpMode = null;
  const thpRaw = readTrimmed('/sys/kernel/mm/transparent_hugepage/enabled');
  if (thpRaw) {
    const m = /\[([^\]]+)\]/.exec(thpRaw);
    thpMode = m ? m[1] : thpRaw;
  }

  let perfEventParanoid = null;
  const paranoidRaw = readTrimmed('/proc/sys/kernel/perf_event_paranoid');
  if (paranoidRaw !== null && /^-?\d+$/.test(paranoidRaw)) {
    perfEventParanoid = Number(paranoidRaw);
    if (perfEventParanoid > 1) {
      warnings.push(`perf_event_paranoid=${perfEventParanoid} (>1 disables unprivileged hardware PMU)`);
    }
  }

  const cpuTempStartC = readCpuTempC();

  return {
    cpu_pinned_to: cpuPinnedTo,
    governor,
    freq_pinned_khz: freqPinnedKhz,
    turbo_disabled: turboDisabled,
    thp_mode: thpMode,
    smt_sibling_busy_pct: null,
    cpu_temp_start_c: cpuTempStartC,
    gpu_temp_start_c: null,
    perf_event_paranoid: perfEventParanoid,
    warnings,
  };
}

// Sanitize environment variables before spawning child processes.
// Always strips SAIR_API_KEY and sensitive credential/token env vars.
function cleanEnv(env = process.env, opts = {}) {
  const allow = new Set(Array.isArray(opts.allowKeys) ? opts.allowKeys : []);
  const out = {};
  const sensitiveKeyRe = /^(SAIR_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GITHUB_TOKEN|GH_TOKEN|HF_TOKEN|NPM_TOKEN|PYPI_API_TOKEN|TURSO_AUTH_TOKEN|LIBSQL_AUTH_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN)$/i;
  const sensitiveSuffixRe = /(^SAIR_|_API_KEY$|_AUTH_TOKEN$|_ACCESS_TOKEN$|_SECRET$|_SECRET_KEY$|_PASSWORD$|_PRIVATE_KEY$|_CREDENTIAL$)/i;

  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined) continue;
    if (!allow.has(k) && (sensitiveKeyRe.test(k) || sensitiveSuffixRe.test(k))) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

const PROTECTED_FILENAMES = new Set([
  'SUBMISSIONS.md',
  'LEDGER.md',
  'submission-ledger.jsonl',
  '.env',
  '.ssh',
  '.git',
  '_contest',
  'submit',
]);

function isProtectedCandidatePath(candidatePath) {
  const norm = String(candidatePath).replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (PROTECTED_FILENAMES.has(part)) return true;
    if (part.startsWith('.env.')) return true;
    if (part.endsWith('.pem')) return true;
    if (part === 'kernel' && i + 1 < parts.length && parts[i + 1] === 'contest-mirror') {
      return true;
    }
    if (part === 'kernel' && i + 2 < parts.length && parts[i + 2] === 'submit') {
      return true;
    }
    if (
      part === '.pi'
      && i + 2 < parts.length
      && parts[i + 1] === 'harness-bridge'
      && parts[i + 2] === 'policy.json'
    ) {
      return true;
    }
  }
  return false;
}

function splitRawPath(p) {
  const parsed = path.parse(p);
  const rel = p.slice(parsed.root.length);
  return {
    root: parsed.root || path.sep,
    parts: rel.split(/[\\/]+/).filter(Boolean),
  };
}

function resolveCandidatePaths(targetPath) {
  const rawStr = String(targetPath);
  const abs = path.resolve(rawStr);
  const rawAbs = path.isAbsolute(rawStr) ? rawStr : `${process.cwd()}${path.sep}${rawStr}`;
  const candidates = [abs];
  if (rawAbs !== abs) candidates.push(rawAbs);

  let state = splitRawPath(rawAbs);
  const visited = new Set([`${state.root}:${state.parts.join('/')}`]);
  const maxHops = 40;

  for (let hop = 0; hop < maxHops; hop += 1) {
    const stack = [];
    let expanded = false;

    for (let i = 0; i < state.parts.length; i += 1) {
      const part = state.parts[i];
      if (part === '.') continue;
      if (part === '..') {
        if (stack.length > 0) stack.pop();
        continue;
      }

      const prefix = path.join(state.root, ...stack, part);
      let st;
      try {
        st = fs.lstatSync(prefix);
      } catch {
        const remaining = state.parts.slice(i);
        candidates.push(path.resolve(state.root, ...stack, ...remaining));
        break;
      }

      if (st.isSymbolicLink()) {
        let rawTarget;
        try {
          rawTarget = fs.readlinkSync(prefix);
        } catch {
          break;
        }
        const hopTarget = path.resolve(path.dirname(prefix), rawTarget);
        candidates.push(hopTarget);
        const parsedTarget = splitRawPath(rawTarget);
        const tailParts = state.parts.slice(i + 1);
        const nextRoot = path.isAbsolute(rawTarget) ? parsedTarget.root : state.root;
        const nextParts = path.isAbsolute(rawTarget)
          ? [...parsedTarget.parts, ...tailParts]
          : [...stack, ...parsedTarget.parts, ...tailParts];
        const nextNormalized = path.resolve(nextRoot, ...nextParts);
        candidates.push(nextNormalized);

        const visitKey = `${nextRoot}:${nextParts.join('/')}`;
        if (visited.has(visitKey)) {
          return candidates;
        }
        visited.add(visitKey);
        state = { root: nextRoot, parts: nextParts };
        expanded = true;
        break;
      }

      stack.push(part);
    }

    if (!expanded) {
      candidates.push(path.resolve(state.root, ...stack));
      break;
    }
  }

  return candidates;
}

function isProtectedPath(targetPath) {
  if (!targetPath) return false;
  return resolveCandidatePaths(targetPath).some((cand) => isProtectedCandidatePath(cand));
}

function buildBenchRecordV1(rec) {
  const pmuIn = rec && rec.pmu && typeof rec.pmu === 'object' ? rec.pmu : {};
  const distIn = rec && rec.disturbance && typeof rec.disturbance === 'object' ? rec.disturbance : {};
  const rawVal = rec && rec.raw_value !== undefined ? rec.raw_value : rec && rec.value;

  const pmu = {
    perf_available: Boolean(pmuIn.perf_available),
    multiplexed: Boolean(pmuIn.multiplexed),
    instructions: pmuIn.instructions ?? null,
    cycles: pmuIn.cycles ?? null,
    time_enabled_ns: pmuIn.time_enabled_ns ?? null,
    time_running_ns: pmuIn.time_running_ns ?? null,
    page_faults: pmuIn.page_faults ?? null,
    branch_misses: pmuIn.branch_misses ?? null,
    llc_load_misses: pmuIn.llc_load_misses ?? null,
    dtlb_load_misses: pmuIn.dtlb_load_misses ?? null,
    errno: pmuIn.errno !== undefined && pmuIn.errno !== null ? pmuIn.errno : 0,
  };
  if (pmuIn.branches !== undefined && pmuIn.branches !== null) {
    pmu.branches = pmuIn.branches;
  }

  const disturbance = {
    minor_faults: distIn.minor_faults !== undefined ? distIn.minor_faults : (rec.minor_faults ?? null),
    major_faults: distIn.major_faults !== undefined ? distIn.major_faults : (rec.major_faults ?? null),
    voluntary_ctx: distIn.voluntary_ctx !== undefined ? distIn.voluntary_ctx : (rec.voluntary_ctx ?? null),
    involuntary_ctx: distIn.involuntary_ctx !== undefined ? distIn.involuntary_ctx : (rec.involuntary_ctx ?? null),
    migrated: distIn.migrated !== undefined ? distIn.migrated : false,
    vm_hwm_kb: distIn.vm_hwm_kb !== undefined ? distIn.vm_hwm_kb : (rec.vm_hwm_kb ?? null),
    cpu_temp_c: distIn.cpu_temp_c !== undefined ? distIn.cpu_temp_c : (rec.cpu_temp_c ?? null),
  };
  if (distIn.cpu_id !== undefined && distIn.cpu_id !== null) disturbance.cpu_id = distIn.cpu_id;
  if (distIn.gpu_temp_c !== undefined && distIn.gpu_temp_c !== null) disturbance.gpu_temp_c = distIn.gpu_temp_c;

  const out = {
    schema: 'bench-record-v1',
    arm: rec.arm,
    slot_id: rec.slot_id,
    rep: rec.rep,
    mode: rec.mode,
    primary_metric: rec.primary_metric,
    higher_is_better: Boolean(rec.higher_is_better),
    raw_value: rawVal,
    pmu,
    disturbance,
  };
  if (rec.wall_ns !== undefined && rec.wall_ns !== null) {
    out.wall_ns = rec.wall_ns;
  }
  if (rec.binary_sha256 !== undefined && rec.binary_sha256 !== null) {
    out.binary_sha256 = rec.binary_sha256;
  }
  return out;
}

function formatBenchRecord(rec) {
  return `BENCH_RECORD=${JSON.stringify(buildBenchRecordV1(rec))}\n`;
}

function buildBenchReportV1({
  runId,
  provenance,
  preflight,
  executionPolicy,
  arms,
  comparisonsVsBaseline,
}) {
  return {
    schema: 'bench-report-v1',
    run_id: runId,
    provenance,
    preflight,
    execution_policy: executionPolicy,
    arms,
    comparisons_vs_baseline: comparisonsVsBaseline,
  };
}

function sanitizeTsvCell(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/[\t\r\n]/g, ' ');
}

function formatRawSamplesTsv(rows) {
  const lines = [RAW_SAMPLES_TSV_COLUMNS.join('\t')];
  for (const row of rows || []) {
    lines.push(RAW_SAMPLES_TSV_COLUMNS.map((col) => sanitizeTsvCell(row[col])).join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

function fmtNum(v, digits = 3) {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
  return Number(v).toFixed(digits);
}

function formatMarkdownReport(report) {
  const prov = report.provenance || {};
  const pre = report.preflight || {};
  const pol = report.execution_policy || {};
  const arms = report.arms || {};
  const comps = report.comparisons_vs_baseline || {};

  const lines = [];
  lines.push(`# Benchmark Report: ${report.run_id}`);
  lines.push('');
  lines.push('## 1. Provenance & Preflight Environment');
  lines.push('');
  lines.push(`- **Schema**: \`${report.schema}\``);
  lines.push(`- **Timestamp (UTC)**: \`${prov.timestamp_utc}\``);
  lines.push(`- **Mode**: \`${prov.mode}\``);
  lines.push(`- **Git**: \`${prov.git_sha}\` (dirty: \`${prov.git_dirty}\`)`);
  lines.push(`- **Adapter / Toolchain**: \`${prov.adapter}\` / \`${prov.toolchain}\``);
  lines.push(`- **Hardware / Kernel**: \`${prov.hardware_fingerprint}\` / \`${prov.kernel_release}\``);
  lines.push(`- **Schedule**: \`${pol.schedule}\` (\`reps=${pol.reps}\`, \`regime=${pol.regime}\`, \`paired=${pol.paired_differential}\`, \`cache=${pol.cache_state}\`)`);
  lines.push(`- **Preflight**: governor=\`${pre.governor}\`, freq_khz=\`${JSON.stringify(pre.freq_pinned_khz)}\`, thp=\`${pre.thp_mode}\`, perf_event_paranoid=\`${pre.perf_event_paranoid}\`, cpu_temp_c=\`${pre.cpu_temp_start_c}\``);
  if (Array.isArray(pre.warnings) && pre.warnings.length > 0) {
    lines.push(`- **Preflight Warnings**: ${pre.warnings.map((w) => `\`${w}\``).join('; ')}`);
  }
  lines.push('');
  lines.push('## 2. Aggregate & A/A Noise-Floor Verdicts');
  lines.push('');
  lines.push('| Comparison Arm | Higher Is Better | Delta % | CI95 Diff % | AA Floor % | MWU p | Method | Cliff delta | A12 | Worst Slot % | Verdict |');
  lines.push('|---|---:|---:|---|---:|---:|---|---:|---:|---:|---|');

  for (const [armName, cmp] of Object.entries(comps)) {
    if (armName === 'baseline_aa') {
      lines.push(`| ${armName} | ${cmp.higher_is_better} | 0.000 | n/a | ${fmtNum(cmp.aa_noise_floor_pct)} | n/a | n/a | n/a | n/a | n/a | ${cmp.verdict} |`);
    } else {
      const ciStr = Array.isArray(cmp.ci95_diff_pct)
        ? `[${fmtNum(cmp.ci95_diff_pct[0])}, ${fmtNum(cmp.ci95_diff_pct[1])}]`
        : 'n/a';
      lines.push(
        `| ${armName} | ${cmp.higher_is_better} | ${fmtNum(cmp.aggregate_pct_delta)} | ${ciStr} | ${fmtNum(comps.baseline_aa ? comps.baseline_aa.aa_noise_floor_pct : null)} | ${fmtNum(cmp.mann_whitney_p, 4)} | ${cmp.mann_whitney_method} | ${fmtNum(cmp.cliffs_delta)} | ${fmtNum(cmp.prob_superiority_a12)} | ${fmtNum(cmp.worst_slot_regression_pct)} | ${cmp.verdict} |`
      );
    }
  }

  lines.push('');
  lines.push('## 3. Per-Slot Breakdown');
  lines.push('');
  lines.push('| Arm | Slot | Label | Median | IQR | Trimmed20 | P99 | Delta % vs Base | AA Floor % | MWU p | Verdict |');
  lines.push('|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|');

  const aaSlotMap = new Map(
    ((comps.baseline_aa && comps.baseline_aa.per_slot) || []).map((s) => [s.slot_id, s])
  );
  for (const [armName, armData] of Object.entries(arms)) {
    const cmp = comps[armName];
    const cmpMap = new Map(((cmp && cmp.per_slot) || []).map((s) => [s.slot_id, s]));
    for (const slot of armData.slots || []) {
      const label = pol.paired_differential ? 'paired-net' : 'isolated-wall';
      const cmpSlot = cmpMap.get(slot.slot_id);
      const aaSlot = aaSlotMap.get(slot.slot_id);
      const deltaStr = armName === 'baseline'
        ? '0.000'
        : armName === 'baseline_aa'
          ? fmtNum(aaSlot ? aaSlot.aa_rel_delta_pct : null)
          : fmtNum(cmpSlot ? cmpSlot.pct_delta : null);
      const floorStr = fmtNum(aaSlot ? aaSlot.aa_noise_floor_pct : null);
      const pStr = cmpSlot && cmpSlot.mann_whitney_p !== undefined ? fmtNum(cmpSlot.mann_whitney_p, 4) : 'n/a';
      const vStr = armName === 'baseline'
        ? 'BASELINE'
        : armName === 'baseline_aa'
          ? (cmp ? cmp.verdict : 'n/a')
          : (cmpSlot ? cmpSlot.verdict : 'n/a');
      lines.push(
        `| ${armName} | ${slot.slot_id} | ${label} | ${fmtNum(slot.stats.median)} | ${fmtNum(slot.stats.iqr)} | ${fmtNum(slot.stats.trimmed_mean_20)} | ${fmtNum(slot.stats.p99)} | ${deltaStr} | ${floorStr} | ${pStr} | ${vStr} |`
      );
    }
  }

  lines.push('');
  lines.push('## 4. PMU & Systems Disturbance');
  lines.push('');
  lines.push('| Arm | Slot | Perf Available | Minor Faults Max | Major Faults Max | Involuntary Ctx Max | VmHWM KB | Binary SHA-256 (prefix) |');
  lines.push('|---|---|---|---:|---:|---:|---:|---|');

  for (const [armName, armData] of Object.entries(arms)) {
    const binPrefix = armData.build && armData.build.binary_sha256
      ? armData.build.binary_sha256.slice(0, 12)
      : 'n/a';
    for (const slot of armData.slots || []) {
      const pmu = slot.pmu || {};
      const dist = slot.disturbance || {};
      lines.push(
        `| ${armName} | ${slot.slot_id} | ${Boolean(pmu.perf_available)} | ${dist.minor_faults_max ?? 'n/a'} | ${dist.major_faults_max ?? 'n/a'} | ${dist.involuntary_ctx_max ?? 'n/a'} | ${dist.vm_hwm_kb ?? 'n/a'} | \`${binPrefix}\` |`
      );
    }
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

module.exports = {
  RAW_SAMPLES_TSV_COLUMNS,
  quantile,
  mean,
  median,
  iqr,
  trimmedMean20,
  orderStatCi95Median,
  computeSlotStats,
  mulberry32,
  kaliberaJonesBootstrapCi,
  kaliberaJonesStratifiedAggregateCi,
  erfc,
  mannWhitneyU,
  compareBaselineAA,
  compareVariantVsBaseline,
  sha256Manifest,
  collectProvenance,
  collectPreflight,
  cleanEnv,
  isProtectedPath,
  buildBenchRecordV1,
  formatBenchRecord,
  buildBenchReportV1,
  formatRawSamplesTsv,
  formatMarkdownReport,
};
