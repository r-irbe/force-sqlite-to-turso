#!/usr/bin/env node
'use strict';
// Out-of-process Hrana v2 JSON stub server for offline benchmark testing
// (provenance.mode = "simulated"). Because BridgeDatabase blocks the caller's
// thread in Atomics.wait, the HTTP endpoint MUST run in a child process.
//
// Usage: node test/fixtures/hrana-bench-stub.cjs [port]
//   port 0 = ephemeral; prints "listening <port>" on stdout.

const http = require('http');

const port = Number(process.argv[2] || 0);

let nextId = 1;
let rows = [];
let txSnapshot = null;

function decodeArg(arg) {
  if (arg === null || arg === undefined) return null;
  if (typeof arg !== 'object') return arg;
  if (arg.type === 'integer') return Number(arg.value);
  if (arg.type === 'float') return Number(arg.value);
  if (arg.type === 'text') return String(arg.value);
  if (arg.type === 'blob') return { type: 'blob', base64: arg.base64 || '' };
  if (arg.type === 'null') return null;
  return arg;
}

function encodeCell(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'object' && val.type === 'blob') return val;
  if (typeof val === 'number') {
    return Number.isInteger(val)
      ? { type: 'integer', value: String(val) }
      : { type: 'float', value: val };
  }
  return { type: 'text', value: String(val) };
}

function okExec(cols, outRows, changes = 0, lastInsertRowid = 0) {
  return {
    type: 'ok',
    response: {
      type: 'execute',
      result: {
        cols: cols.map((name) => ({ name })),
        rows: outRows.map((r) => r.map(encodeCell)),
        affected_row_count: changes,
        last_insert_rowid: lastInsertRowid,
      },
    },
  };
}

function unquoteSqlLit(s) {
  const trimmed = s.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function executeSql(stmt) {
  const sql = String((stmt && stmt.sql) || '').trim();
  const args = Array.isArray(stmt && stmt.args) ? stmt.args.map(decodeArg) : [];
  const upper = sql.toUpperCase();

  if (upper === 'SELECT 1' || upper === 'SELECT 1 AS OK') {
    return okExec(['1'], [[1]], 0, 0);
  }
  if (upper === 'BEGIN') {
    txSnapshot = { nextId, rows: rows.map((r) => ({ ...r })) };
    return okExec([], [], 0, 0);
  }
  if (upper === 'COMMIT') {
    txSnapshot = null;
    return okExec([], [], 0, 0);
  }
  if (upper === 'ROLLBACK') {
    if (txSnapshot) {
      nextId = txSnapshot.nextId;
      rows = txSnapshot.rows;
      txSnapshot = null;
    }
    return okExec([], [], 0, 0);
  }
  if (/^DROP TABLE/i.test(sql) || /^CREATE TABLE/i.test(sql)) {
    if (/^DROP TABLE/i.test(sql)) {
      rows = [];
      nextId = 1;
    }
    return okExec([], [], 0, 0);
  }
  if (/^INSERT INTO\s+bench_kv/i.test(sql)) {
    let k;
    let v;
    if (args.length >= 2) {
      k = String(args[0]);
      v = String(args[1]);
    } else {
      const m = /VALUES\s*\(\s*('(?:[^']|'')*')\s*,\s*('(?:[^']|'')*')\s*\)/i.exec(sql);
      k = m ? unquoteSqlLit(m[1]) : 'k';
      v = m ? unquoteSqlLit(m[2]) : 'v';
    }
    const id = nextId;
    nextId += 1;
    rows.push({ id, k, v });
    return okExec([], [], 1, id);
  }
  if (/^UPDATE\s+bench_kv\s+SET\s+v\s*=\s*/i.test(sql)) {
    const m = /^UPDATE\s+bench_kv\s+SET\s+v\s*=\s*('(?:[^']|'')*'|\?)\s+WHERE\s+k\s*=\s*('(?:[^']|'')*'|\?)/i.exec(sql);
    const newV = m && m[1] === '?' ? String(args[0]) : m ? unquoteSqlLit(m[1]) : 'updated';
    const matchK = m && m[2] === '?' ? String(args[m[1] === '?' ? 1 : 0]) : m ? unquoteSqlLit(m[2]) : '';
    let changed = 0;
    for (const r of rows) {
      if (r.k === matchK) {
        r.v = newV;
        changed += 1;
      }
    }
    return okExec([], [], changed, 0);
  }
  if (/^SELECT\s+count\(\*\)\s+AS\s+n\s+FROM\s+bench_kv/i.test(sql)) {
    return okExec(['n'], [[rows.length]], 0, 0);
  }
  if (/^SELECT\s+v\s+FROM\s+bench_kv\s+WHERE\s+id\s*=\s*\?/i.test(sql)) {
    const targetId = Number(args[0]);
    const hit = rows.find((r) => r.id === targetId);
    return okExec(['v'], hit ? [[hit.v]] : [], 0, 0);
  }
  if (/^SELECT\s+id,\s*k,\s*v\s+FROM\s+bench_kv/i.test(sql)) {
    const limitMatch = /LIMIT\s+(\d+|\?)/i.exec(sql);
    let limit = rows.length;
    if (limitMatch) {
      limit = limitMatch[1] === '?' ? Number(args[0]) : Number(limitMatch[1]);
    }
    const sliced = rows.slice(0, Math.max(0, limit)).map((r) => [r.id, r.k, r.v]);
    return okExec(['id', 'k', 'v'], sliced, 0, 0);
  }
  if (/^PRAGMA\s+/i.test(sql)) {
    return okExec(['value'], [[0]], 0, 0);
  }
  return okExec([], [], 0, 0);
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, stub: true }));
    return;
  }
  if (req.method === 'POST' && req.url === '/v2/pipeline') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let parsed = {};
      try {
        parsed = JSON.parse(body || '{}');
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid json' }));
        return;
      }
      const results = (parsed.requests || []).map((r) => {
        if (r.type === 'close') return { type: 'ok', response: { type: 'close' } };
        if (r.type === 'execute') return executeSql(r.stmt);
        return { type: 'error', error: { message: `unsupported request type: ${r.type}`, code: 'STUB_UNSUPPORTED' } };
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ baton: null, results }));
    });
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1', () => {
  console.log(`listening ${server.address().port}`);
});

process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('SIGINT', () => { server.close(() => process.exit(0)); });
