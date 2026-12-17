// Offline onboarding regression: synthetic accounts and read-only balance checks only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/database.mjs';
import { Pool } from '../src/gateway.mjs';
import { KukuAccount, UpstreamError } from '../src/upstream.mjs';
import { createDesktopLogin, validDesktopContext } from '../src/desktop-login.mjs';
import { createAccountManager } from '../src/accounts.mjs';
import { createApp } from '../src/server.mjs';
import { toRecords } from '../src/store.mjs';

const context = { source: 'installed_native_client', devuid: 'BDIMXV2-SYNTHETIC-DEVICE-123', device_id: '123456789012345678', clienttype: '401', version: '1.6.5.130', channel: '00000000000000000000000000000000', win64: '1' };
const account = { id: 'fake', bduss: 'FAKE-COOKIE', stoken: 'FAKE-STOKEN', upstream_user_id: '123' };
function setup(t, { configured = true, balance = 50 } = {}) {
  const database = openDatabase({ file: ':memory:' });
  t.after(() => database.close());
  if (configured) database.store('desktop_context').save(context);
  const pool = new Pool([account]);
  database.store('accounts').save({ accounts: toRecords(pool.accounts) });
  const a = pool.accounts[0];
  let points = balance;
  const calls = { report: 0, balance: 0 };
  a.client.vipRemain = async () => { calls.balance++; return { list: [{ assetType: 1, totalPoint: String(points) }] }; };
  a.client.desktopLoginReport = async (c) => { calls.report++; assert.deepEqual(c, context); return { is_new: true, upstream_user_id: '123' }; };
  const initialize = createDesktopLogin({ database, pool });
  return { database, pool, a, initialize, calls, addPoints: (n) => { points += n; } };
}

test('desktop initialization reports once and verifies the observed balance', async (t) => {
  const { initialize, a, calls, addPoints } = setup(t);
  a.client.desktopLoginReport = async (c) => {
    calls.report++; assert.deepEqual(c, context); addPoints(500);
    return { is_new: true, upstream_user_id: '123' };
  };
  const result = await initialize.run(a);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'credited');
  assert.deepEqual(result.reported, ['USER_REPORT']);
  assert.equal(result.balance_before, 50);
  assert.equal(result.balance_after, 550);
  assert.equal(result.balance_delta, 500);
  assert.equal(calls.report, 1);
});

test('a successful report without an observed balance increase is not presented as a credit', async (t) => {
  const { initialize, a } = setup(t);
  const result = await initialize.run(a);
  assert.equal(result.status, 'no_credit');
  assert.equal(result.balance_delta, 0);
});

test('missing or malformed native context never sends an upstream report', async (t) => {
  const { initialize, a, calls, database } = setup(t, { configured: false });
  assert.equal((await initialize.run(a)).code, 'desktop_context_unavailable');
  database.store('desktop_context').save({ ...context, device_id: '0' });
  assert.equal((await initialize.run(a)).status, 'unavailable');
  assert.deepEqual(calls, { report: 0, balance: 0 });
  assert.equal(validDesktopContext({ ...context, source: 'random_device' }), false);
});

test('concurrent requests and duplicate rows of one upstream user report once', async (t) => {
  const { initialize, a, calls } = setup(t);
  const duplicate = { ...a, id: 'duplicate' };
  const [first, second] = await Promise.all([initialize.run(a), initialize.run(duplicate)]);
  assert.equal(first.status, 'no_credit');
  assert.equal(second.replayed, true);
  assert.equal(calls.report, 1);
});

test('completed initialization survives service recreation without repeating the report', async (t) => {
  const { initialize, a, calls, database, pool, addPoints } = setup(t);
  a.client.desktopLoginReport = async () => { calls.report++; addPoints(25); return { is_new: true, upstream_user_id: '123' }; };
  await initialize.run(a);
  const restored = createDesktopLogin({ database, pool });
  assert.equal((await restored.run(a, { retry: true })).replayed, true);
  assert.equal(calls.report, 1);
  assert.equal(restored.state(a).initialization.balance_delta, 25);
});

test('an unknown report outcome is verified read-only and never automatically repeated', async (t) => {
  const { initialize, a, calls, addPoints } = setup(t);
  a.client.desktopLoginReport = async () => { calls.report++; addPoints(500); throw new UpstreamError('PRIVATE-NETWORK-TEXT', { network: true }); };
  const first = await initialize.run(a);
  assert.equal(first.status, 'verification_pending');
  assert.equal(first.balance_delta, 500);
  const again = await initialize.run(a, { retry: true });
  assert.equal(again.status, 'verification_pending');
  assert.equal(calls.report, 1);
  assert.ok(!JSON.stringify(first).includes('PRIVATE-NETWORK-TEXT'));
});

test('explicit refusal permits a manual retry while preserving the verified identity', async (t) => {
  const { initialize, a, calls } = setup(t);
  a.client.desktopLoginReport = async () => { calls.report++; throw new UpstreamError('refused', { code: 123 }); };
  assert.equal((await initialize.run(a)).status, 'failed');
  assert.equal((await initialize.run(a)).replayed, true);
  a.client.desktopLoginReport = async () => { calls.report++; return { is_new: true, upstream_user_id: '123' }; };
  assert.equal((await initialize.run(a, { retry: true })).status, 'no_credit');
  assert.equal(calls.report, 2);
});

test('missing balance remains unknown rather than being inferred as zero', async (t) => {
  const { initialize, a } = setup(t);
  a.client.vipRemain = async () => ({ list: [] });
  const result = await initialize.run(a);
  assert.equal(result.status, 'balance_unknown');
  assert.equal(result.balance_before, null);
  assert.equal(result.balance_after, null);
  assert.equal(result.balance_delta, null);
});

test('a failed persistence checkpoint blocks the external report', async (t) => {
  const { initialize, a, database, calls } = setup(t);
  const original = database.store;
  t.mock.method(database, 'store', (name) => {
    const store = original(name);
    return name.startsWith('desktop_login:') ? { ...store, save() { throw new Error('disk failed'); } } : store;
  });
  await assert.rejects(initialize.run(a), /disk failed/);
  assert.equal(calls.report, 0);
});

test('account admission succeeds and stays persisted when optional initialization fails', async (t) => {
  const { pool, database } = setup(t);
  t.mock.method(KukuAccount.prototype, 'userIdentity', async () => '456');
  let called = 0;
  const manager = createAccountManager({ pool, store: database.store('accounts'), deviceId: '123', initializeDesktop: async () => { called++; throw new Error('failed'); } });
  const result = await manager.add({ id: 'new', bduss: 'NEW-COOKIE', stoken: 'NEW-STOKEN' });
  assert.equal(result.ok, true);
  assert.equal(result.desktop_login.status, 'verification_pending');
  assert.ok(database.store('accounts').load().accounts.some((a) => a.id === 'new'));
  assert.equal((await manager.add({ id: 'newer', bduss: 'NEW-COOKIE', stoken: 'NEW-STOKEN' })).error.code, 'account_already_exists');
  assert.equal(called, 1);
});

test('identity mismatch refuses initialization', async (t) => {
  const { initialize, a, calls } = setup(t);
  a.client.desktopLoginReport = async () => { calls.report++; return { is_new: true, upstream_user_id: 'other' }; };
  const result = await initialize.run(a);
  assert.equal(result.code, 'desktop_identity_mismatch');
  assert.equal(calls.report, 1);
});

test('upstream desktop report returns identity fields only and drops private session values', async () => {
  const client = new KukuAccount(account);
  client.json = async (route, options) => {
    assert.equal(route, '/api/genflowpro/common/userreport');
    assert.equal(options.query.devuid, context.devuid);
    assert.equal(options.query.clienttype, '401');
    return { uk: 123, is_new: '1', bdstoken: 'PRIVATE-TOKEN', uinfo: 'PRIVATE-SIGN-KEY' };
  };
  assert.deepEqual(await client.desktopLoginReport(context), { is_new: true, upstream_user_id: '123' });
});

async function call(app, method, url, body = {}, token = 'admin') {
  const req = { method, url, headers: { 'x-admin-token': token }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } };
  const res = { statusCode: 200, writeHead(status) { this.statusCode = status; }, end(body) { this.body = body; } };
  await app(req, res);
  return { status: res.statusCode, json: JSON.parse(res.body) };
}

test('desktop admin routes enforce authentication and keep native context private', async (t) => {
  const { pool, database, calls, a, addPoints } = setup(t);
  a.client.desktopLoginReport = async () => { calls.report++; addPoints(500); return { is_new: true, upstream_user_id: '123' }; };
  const app = createApp({ pool, database, adminToken: 'admin' });
  const route = '/pool/admin/accounts/fake/desktop-login';
  assert.equal((await call(app, 'POST', route, {}, 'wrong')).status, 401);
  const status = await call(app, 'GET', route);
  assert.equal(status.json.configured, true);
  assert.equal(calls.report, 0);
  const run = await call(app, 'POST', route);
  assert.equal(run.json.balance_delta, 500);
  const saved = await call(app, 'GET', route);
  assert.equal(saved.json.initialization.status, 'credited');
  assert.ok(!JSON.stringify(saved.json).includes(context.devuid));
  assert.equal((await call(app, 'POST', route, { devuid: 'fake-device' })).status, 400);
  assert.equal((await call(app, 'POST', route, { retry: 'true' })).status, 400);
  assert.equal((await call(app, 'PUT', route)).status, 405);
  assert.equal((await call(app, 'GET', '/pool/admin/accounts/missing/desktop-login')).status, 404);
});
