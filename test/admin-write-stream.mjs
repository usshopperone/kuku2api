import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { longOperationJson } from '../src/server.mjs';

function response() {
  const res = new EventEmitter();
  res.chunks = [];
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; res.headersSent = true; };
  res.write = chunk => res.chunks.push(chunk);
  res.end = chunk => { if (chunk) res.chunks.push(chunk); res.writableEnded = true; };
  return res;
}

function heartbeat(t) {
  let tick, cleared = 0;
  const token = { unref() {} };
  t.mock.method(globalThis, 'setInterval', (fn, delay) => { assert.equal(delay, 10_000); tick = fn; return token; });
  t.mock.method(globalThis, 'clearInterval', id => { assert.equal(id, token); cleared++; });
  return { tick: () => tick(), cleared: () => cleared };
}

test('long operation errors before the first heartbeat preserve normal error handling', async t => {
  const h = heartbeat(t), res = response();
  await assert.rejects(longOperationJson(res, async () => { throw new Error('early'); }), /early/);
  assert.equal(res.headersSent, undefined);
  assert.equal(h.cleared(), 1);
});

test('late operation failures remain readable and redact upstream credentials', async t => {
  const h = heartbeat(t), res = response();
  let fail;
  const running = longOperationJson(res, () => new Promise((resolve, reject) => { fail = reject; }));
  h.tick();
  fail(new Error('late BDUSS=synthetic-secret'));
  await running;
  assert.deepEqual(JSON.parse(res.chunks.join('')), { ok: false, error: { message: 'late BDUSS=<redacted>', type: 'server_error' } });
  assert.equal(h.cleared(), 1);
  assert.equal(res.listenerCount('close'), 0);
});

test('disconnect stops heartbeats without cancelling or repeating an upstream operation', async t => {
  const h = heartbeat(t), res = response();
  let finish, calls = 0;
  const running = longOperationJson(res, () => { calls++; return new Promise(resolve => { finish = resolve; }); });
  h.tick();
  res.destroyed = true;
  res.emit('close');
  h.tick();
  finish({ ok: true });
  await running;
  assert.equal(calls, 1);
  assert.equal(res.chunks.join(''), ' ');
  assert.equal(res.writableEnded, undefined);
  assert.equal(res.listenerCount('close'), 0);
  assert.equal(h.cleared(), 1);
});
