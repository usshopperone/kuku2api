// Isolated backend regression tests: fake accounts and upstream methods, no network or credits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, unlinkSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from '../src/gateway.mjs';
import { createApp } from '../src/server.mjs';
import { createFileStore, createKeyRing, toRecords } from '../src/store.mjs';
import { resolveAdminToken } from '../src/admin-token.mjs';

function temporaryFile(t, name) {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const dir = mkdtempSync(path.join(root, '.hardening-'));
  t.after(() => {
    assert.equal(path.dirname(dir), root);
    assert.ok(path.basename(dir).startsWith('.hardening-'));
    rmSync(dir, { recursive: true, force: true });
  });
  return path.join(dir, name);
}

test('administrator bootstrap generates distinct 256-bit secrets, saves them and displays a save reminder', (t) => {
  const file = temporaryFile(t, 'admin-token.json');
  const output = [];
  const token = resolveAdminToken({ file, envToken: '', logger: { log: (s) => output.push(s) } });
  assert.match(token, /^kuku-admin-[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(token.slice('kuku-admin-'.length), 'base64url').length, 32);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, token);
  assert.equal(output.filter((s) => s === token).length, 1);
  assert.ok(output.some((s) => s.includes('请立即保存')));
  const other = resolveAdminToken({ file: temporaryFile(t, 'other.json'), envToken: '', logger: { log() {} } });
  assert.notEqual(other, token);
});

test('administrator bootstrap reuses its persisted token without printing it again', (t) => {
  const file = temporaryFile(t, 'admin-token.json');
  const token = resolveAdminToken({ file, envToken: '', logger: { log() {} } });
  assert.equal(resolveAdminToken({ file, envToken: ' ', logger: { log() { assert.fail('secret reprinted'); } } }), token);
});

test('explicit ADMIN_TOKEN overrides the generated token without creating or modifying its file', (t) => {
  const file = temporaryFile(t, 'admin-token.json');
  const options = { file, envToken: 'operator-configured-token', logger: { log() { assert.fail('explicit secret printed'); } } };
  assert.equal(resolveAdminToken(options), options.envToken);
  assert.throws(() => readFileSync(file), { code: 'ENOENT' });
  writeFileSync(file, 'preserved operator data');
  assert.equal(resolveAdminToken(options), options.envToken);
  assert.equal(readFileSync(file, 'utf8'), 'preserved operator data');
});

test('corrupt or invalid administrator token files refuse startup and never rotate or quote secrets', (t) => {
  const file = temporaryFile(t, 'admin-token.json');
  for (const raw of ['{"token":"PRIVATE-SENTINEL",', '{"token":"demo-admin-key"}', '{"token":123}']) {
    writeFileSync(file, raw);
    assert.throws(() => resolveAdminToken({ file, envToken: '', logger: { log() { assert.fail('secret printed'); } } }), (e) => !e.message.includes('PRIVATE-SENTINEL'));
    assert.equal(readFileSync(file, 'utf8'), raw);
  }
});

test('administrator token persistence failure aborts without displaying an unusable secret', (t) => {
  const file = path.join(temporaryFile(t, 'unused'), 'missing-parent', 'admin-token.json');
  assert.throws(() => resolveAdminToken({ file, envToken: '', logger: { log() { assert.fail('unpersisted secret printed'); } } }), /could not be saved/);
});

test('a generated administrator token protects existing routes; the old demo token cannot authorize them', async (t) => {
  const token = resolveAdminToken({ file: temporaryFile(t, 'admin-token.json'), envToken: '', logger: { log() {} } });
  const pool = new Pool([]);
  const app = createApp({ pool, adminToken: token });
  for (const [provided, expected] of [[undefined, 401], ['demo-admin-key', 401], [token, 200]]) {
    const req = { url: '/pool/admin/keys', method: 'GET', headers: provided ? { 'x-admin-token': provided } : {}, async *[Symbol.asyncIterator]() {} };
    const res = { statusCode: null, writeHead(status) { this.statusCode = status; }, end(body) { assert.ok(!body.includes(token)); } };
    await app(req, res);
    assert.equal(res.statusCode, expected);
  }
});

test('administrators can read console GET routes independently of ordinary keys without authorizing model calls', async () => {
  const pool = new Pool([]);
  const app = createApp({ pool, adminToken: 'fake-admin', apiKeys: ['fake-api-key'] });
  async function call(headers, url = '/pool/state', method = 'GET', target = app) {
    const req = { url, method, headers, async *[Symbol.asyncIterator]() {} };
    const res = { statusCode: null, writeHead(status) { this.statusCode = status; }, end(body) { this.body = JSON.parse(body); } };
    await target(req, res);
    return res;
  }
  for (const headers of [
    { 'x-admin-token': 'fake-admin' },
    { authorization: 'Bearer fake-admin' },
    { 'x-admin-token': 'fake-admin', authorization: 'Bearer stale-key', 'x-api-key': 'stale-key' },
    { 'x-admin-token': 'wrong-admin', authorization: 'Bearer fake-admin' },
    { authorization: 'Bearer fake-api-key' },
    { 'x-api-key': 'fake-api-key', 'x-admin-token': 'wrong-admin' },
  ]) {
    const res = await call(headers);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.accounts, []);
    assert.equal(res.body.admin_enabled, true);
    assert.equal(res.body.api_open, false);
    assert.equal(res.body.api_key_count, 1);
    assert.ok(!JSON.stringify(res.body).includes('fake-admin'));
  }
  for (const headers of [{}, { 'x-admin-token': 'wrong-admin' }, { authorization: 'Bearer stale-key' }]) {
    assert.equal((await call(headers)).statusCode, 401);
  }
  for (const [method, url] of [
    ['POST', '/v1/chat/completions'], ['POST', '/v1/responses'], ['GET', '/v1/responses'],
    ['GET', '/v1/responses/resp-fake'], ['DELETE', '/v1/responses/resp-fake'],
    ['POST', '/pool/state'], ['GET', '/pool/state/'], ['POST', '/pool/points'],
    ['POST', '/pool/health'], ['POST', '/v1/models'],
  ]) {
    for (const headers of [{ 'x-admin-token': 'fake-admin' }, { authorization: 'Bearer fake-admin', 'x-admin-token': 'fake-admin' }]) {
      assert.equal((await call(headers, url, method)).statusCode, 401, `${method} ${url}`);
    }
  }
  const noAdmin = createApp({ pool, apiKeys: ['fake-api-key'] });
  assert.equal((await call({ 'x-admin-token': '' }, '/pool/state', 'GET', noAdmin)).statusCode, 401);
  const local = createApp({ pool });
  assert.equal((await call({}, '/pool/state', 'GET', local)).statusCode, 200);

  for (const url of ['/pool/state', '/pool/health?account=fake', '/pool/points?account=fake', '/v1/models']) {
    for (const headers of [
      { 'x-admin-token': 'fake-admin' }, { authorization: 'Bearer fake-admin' },
      { 'x-admin-token': 'fake-admin', authorization: 'Bearer stale-key' },
      { authorization: 'Bearer fake-api-key' },
    ]) assert.equal((await call(headers, url)).statusCode, 200, url);
    for (const headers of [{}, { 'x-admin-token': 'wrong-admin' }, { authorization: 'Bearer stale-key' }]) {
      assert.equal((await call(headers, url)).statusCode, 401, url);
    }
    assert.equal((await call({ 'x-admin-token': '' }, url, 'GET', noAdmin)).statusCode, 401, url);
    const publicServer = createApp({ pool, adminToken: 'fake-admin', allowUnkeyedModels: false });
    assert.equal((await call({ 'x-admin-token': 'fake-admin' }, url, 'GET', publicServer)).statusCode, 200, url);
    assert.equal((await call({}, url, 'GET', publicServer)).statusCode, 401, url);
  }
});

function poolWithAccount() {
  return new Pool([{ id: 'fake', bduss: 'FAKE-BDUSS', stoken: 'FAKE-STOKEN', priority: 0 }]);
}

test('a corrupt JSON file remains in place and errors never quote its contents', (t) => {
  const file = temporaryFile(t, 'state.json');
  const raw = 'FAKE-PRIVATE-MARKER broken json';
  writeFileSync(file, raw);
  const store = createFileStore(file);
  for (let i = 0; i < 2; i++) {
    assert.throws(() => store.load(), (e) => e.message.includes('state.json') && !e.message.includes('FAKE-PRIVATE-MARKER'));
    assert.equal(readFileSync(file, 'utf8'), raw);
  }
});

test('corrupt persisted keys stop startup instead of reopening anonymous API access', (t) => {
  const file = temporaryFile(t, 'keys.json');
  writeFileSync(file, '{broken');
  assert.throws(() => createKeyRing({ file }));
  assert.throws(() => createKeyRing({ file, envKeys: ['fake-env-key'] }));
});

test('invalid key-file structure is refused while a missing file remains local mode', (t) => {
  const file = temporaryFile(t, 'keys.json');
  assert.equal(createKeyRing({ file }).count(), 0);
  for (const value of [{ keys: {} }, { keys: [{ id: 'fake', key: '' }] }, { accounts: [] }]) {
    writeFileSync(file, JSON.stringify(value));
    assert.throws(() => createKeyRing({ file }));
  }
});

test('failed key revocation leaves the last key active and authentication enabled', (t) => {
  const file = temporaryFile(t, 'keys.json');
  const ring = createKeyRing({ file });
  const issued = ring.add('fake');
  unlinkSync(file);
  mkdirSync(file); // A directory at the file path reliably makes saving fail on Windows too.
  assert.throws(() => ring.remove(issued.id));
  assert.equal(ring.count(), 1);
  assert.equal(ring.ok(issued.key), true);
});

test('failed key issuance never activates a secret that was not saved or returned', (t) => {
  const file = temporaryFile(t, 'keys.json');
  const ring = createKeyRing({ file });
  mkdirSync(file);
  assert.throws(() => ring.add('fake'));
  assert.equal(ring.count(), 0);
});

async function patch(pool, body) {
  const app = createApp({ pool, adminToken: 'fake-admin' });
  const req = { url: '/pool/admin/accounts/fake', method: 'PATCH', headers: { 'x-admin-token': 'fake-admin' }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } };
  const res = { statusCode: null, writeHead(status) { this.statusCode = status; }, end() {} };
  await app(req, res);
  return res.statusCode;
}

test('invalid priority PATCH leaves earlier account fields untouched', async () => {
  const pool = poolWithAccount();
  const before = toRecords(pool.accounts);
  assert.equal(await patch(pool, { alias: 'changed', priority: 'bad' }), 400);
  assert.deepEqual(toRecords(pool.accounts), before);
});

test('invalid credential PATCH leaves metadata and scheduling state untouched', async () => {
  const pool = poolWithAccount();
  pool.accounts[0].auth_dead = true;
  pool.accounts[0].cooldown_until = 123456;
  const before = toRecords(pool.accounts);
  assert.equal(await patch(pool, { alias: 'changed', disabled: true, bduss: '' }), 400);
  assert.deepEqual(toRecords(pool.accounts), before);
  assert.equal(pool.accounts[0].auth_dead, true);
  assert.equal(pool.accounts[0].cooldown_until, 123456);
});
