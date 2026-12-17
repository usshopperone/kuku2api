// Synthetic HTTP upstream only. Reproduce an official terminal frame on a still-open socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Pool, MODEL_INDEX } from '../src/gateway.mjs';
import { KukuAccount } from '../src/upstream.mjs';
import { createApp } from '../src/server.mjs';
import { openDatabase } from '../src/database.mjs';

async function fixture(t, { terminal = 'TURN_DONE', newline = '\n', incomplete = false, stall = false, stallJson = null, wrongReply = false, requiresClient = null, streamTimeoutMs = stall ? 200 : 1500 } = {}) {
  const previous = process.env.KUKU_BASE_URL;
  const calls = { turns: 0, released: 0, sent: [] };
  let notifyStreamStarted;
  const streamStarted = new Promise(resolve => { notifyStreamStarted = resolve; });
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const path = new URL(req.url, 'http://synthetic').pathname;
    const json = (data) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: { code: 0 }, data })); };
    if (path === stallJson) { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{'); return; }
    if (path === '/wenchain/genflow/idallochstr') return json({ chat_id: 'session', query_id: 'reply' });
    if (path === '/wenchain/genflowpro/sendmsg') { calls.turns++; calls.sent.push(JSON.parse(raw).data); return json({}); }
    if (path !== '/wenchain/genflowpro/sse/getchatcontent') { res.writeHead(404); return res.end(); }
    res.on('close', () => { calls.released++; });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frame = (type, data = {}) => `data: ${JSON.stringify({ type, data: { reply_id: 'reply', ...data } })}${newline}${newline}`;
    res.write(frame('TEXT_BLOCK_DELTA', { delta: 'synthetic' }));
    res.write(frame('MODEL_CALL_END', { input_tokens: 12, output_tokens: 3 }));
    res.write(frame('REPLY_END'));
    res.write(frame('ACTUAL_POINT', { consume_points: 0.02 }));
    notifyStreamStarted();
    if (wrongReply) res.write(frame('TURN_DONE', { reply_id: 'another-reply' }));
    if (requiresClient) { res.write(frame(requiresClient)); return; }
    if (incomplete) return res.end();
    if (stall) return; // Including MODEL_CALL_END/REPLY_END must not mean success.
    const ending = terminal === '[DONE]' ? `data: [DONE]${newline}${newline}` : frame(terminal);
    // Split CRLF and the terminal event across network writes.
    res.write(ending.slice(0, -1));
    setImmediate(() => { if (!res.destroyed) res.write(ending.slice(-1)); });
    // Intentionally leave the response open; the backend must close it itself.
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  process.env.KUKU_BASE_URL = `http://127.0.0.1:${upstream.address().port}`;
  const database = openDatabase({ file: ':memory:' });
  const pool = new Pool([{ id: 'fake', bduss: 'synthetic', stoken: 'synthetic' }], { database, logger: { warn() {}, log() {} } });
  // Shared CI runners can pause longer than 150 ms even for loopback requests.
  // Keep short budgets only where the test deliberately waits for a deadline.
  pool.accounts[0].client = new KukuAccount({ bduss: 'synthetic', stoken: 'synthetic' }, { requestTimeoutMs: stallJson ? 150 : 1500, streamTimeoutMs });
  MODEL_INDEX.set('synthetic', { model_name: 'synthetic', display_name: 'synthetic' });
  pool.refreshModelIndex = async () => {};
  t.after(async () => {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    database.close();
    MODEL_INDEX.delete('synthetic');
    if (previous === undefined) delete process.env.KUKU_BASE_URL; else process.env.KUKU_BASE_URL = previous;
  });
  const chat = (signal) => pool.chat({ account: pool.accounts[0], model: { id: 'synthetic' }, messages: [{ role: 'user', content: 'synthetic' }], think_mode: 1 }, () => {}, signal);
  return { pool, database, calls, chat, streamStarted };
}

for (const terminal of ['TURN_DONE', 'FINISH', '[DONE]']) {
  test(`${terminal} finishes a still-open upstream socket and retains final usage and points`, { timeout: 5000 }, async t => {
    const { chat, calls } = await fixture(t, { terminal, newline: '\r\n' });
    const result = await chat();
    assert.equal(result.content, 'synthetic');
    assert.equal(result.usage.total_tokens, 15);
    assert.equal(result.consume_points, 0.02);
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(calls.released, 1);
  });
}

test('socket EOF without a turn terminal fails and preserves observed API cost', { timeout: 5000 }, async t => {
  const { chat, database } = await fixture(t, { incomplete: true });
  await assert.rejects(chat(), e => e.code === 'upstream_incomplete');
  assert.deepEqual({ ...database.sql.prepare('SELECT status,consume_points FROM usage_records').get() }, { status: 'failed', consume_points: 0.02 });
});

test('intermediate frames and a different reply terminal cannot finish a stalled API turn; queue is released', { timeout: 5000 }, async t => {
  const { pool, chat } = await fixture(t, { stall: true, wrongReply: true });
  await assert.rejects(chat(), e => e.code === 'upstream_timeout');
  assert.equal(pool.queues.size, 0);
});

test('JSON deadline also aborts a hanging response body', { timeout: 5000 }, async t => {
  const { pool } = await fixture(t, { stallJson: '/api/test' });
  await assert.rejects(pool.accounts[0].client.json('/api/test'), e => e.network && e.code === 'upstream_timeout' && e.status === 504);
});

test('caller cancellation interrupts a live SSE body promptly', { timeout: 5000 }, async t => {
  const { chat, streamStarted } = await fixture(t, { stall: true, streamTimeoutMs: 1500 });
  const controller = new AbortController();
  const rejected = assert.rejects(chat(controller.signal), e => e.network && e.retryUnsafe && e.code !== 'upstream_timeout');
  await streamStarted;
  controller.abort();
  await rejected;
});

test('an ambiguous paid turn cannot automatically fail over to another account', { timeout: 5000 }, async t => {
  const { pool, calls } = await fixture(t, { incomplete: true });
  pool.accounts.push({ ...pool.accounts[0], id: 'second', priority: 1 });
  const app = createApp({ pool, adminToken: 'synthetic-admin' });
  const req = { url: '/v1/chat/completions', method: 'POST', headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ model: 'synthetic', messages: [{ role: 'user', content: 'synthetic' }] })); } };
  let status;
  let body;
  const res = { writeHead(s) { status = s; }, end(value) { body = JSON.parse(value); } };
  await app(req, res);
  assert.equal(status, 502);
  assert.equal(body.error.code, 'upstream_incomplete');
  assert.equal(calls.turns, 1);
});

for (const requiresClient of ['REQUIRE_EXTERNAL_EXECUTION', 'AWAITING_INPUT']) {
  test(`${requiresClient} immediately stops a paused API turn with a clear error`, { timeout: 5000 }, async t => {
    const { chat, pool } = await fixture(t, { requiresClient });
    await assert.rejects(chat(), e => e.code === 'upstream_requires_client');
    assert.equal(pool.queues.size, 0);
  });
}

test('an explicitly new API session does not resume an existing session', { timeout: 5000 }, async t => {
  const { pool } = await fixture(t);
  const oldKey = 'fake:old';
  pool.sessions.set(oldKey, { session_id: 'old-paused', client_session_id: 'old-client', turn: 2 });
  const result = await pool.chat({ account: pool.accounts[0], model: { id: 'synthetic' }, messages: [{ role: 'user', content: 'synthetic' }], sessionKey: 'api:new' });
  assert.equal(result.content, 'synthetic');
  assert.equal(pool.sessions.get(oldKey).turn, 2);
  assert.ok([...pool.sessions.values()].some(session => session.logical_key === 'api:new'));
});
