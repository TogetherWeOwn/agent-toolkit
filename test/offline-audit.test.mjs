import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { OfflineAudit } from '../packages/core/src/testing/offline-audit.ts';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'offline-audit-'));
  const path = join(dir, 'audit.sqlite');
  const owners = [];
  const open = () => { const owner = new OfflineAudit(path); owners.push(owner); return owner; };
  t.after(() => { for (const owner of owners) { try { owner.close(); } catch {} } rmSync(dir, { recursive: true, force: true }); });
  return { path, open };
}
const good = () => ({ read: async () => 7, close: async () => {} });
const outcomes = audit => audit.records().map(row => row.outcome);
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

test('rejects transient and relative database paths', () => {
  for (const path of ['', ':memory:', 'file::memory:?cache=shared', 'relative.sqlite']) {
    assert.throws(() => new OfflineAudit(path), /persistent absolute/);
  }
});

test('expired queued work is not invoked and elapsed work receives abort', async t => {
  const delay = () => { const end = performance.now() + 25; while (performance.now() < end) {} };
  const first = fixture(t).open();
  let invoked = false;
  const queued = first.run({ read: async () => { invoked = true; }, close: async () => {} }, 5);
  delay();
  assert.deepEqual(await queued, { ok: false });
  assert.equal(invoked, false);
  const second = fixture(t).open();
  let aborted = false;
  const result = await second.run({ read: async signal => {
    signal.addEventListener('abort', () => { aborted = true; });
    delay();
  }, close: async () => {} }, 5);
  assert.deepEqual(result, { ok: false });
  assert.equal(aborted, true);
});

test('a blocked event loop cannot turn an expired operation into success', async t => {
  for (const phase of ['read', 'close']) {
    const f = fixture(t), audit = f.open();
    const delay = () => { const end = performance.now() + 25; while (performance.now() < end) {} };
    assert.deepEqual(await audit.run({
      read: async () => { if (phase === 'read') delay(); return 1; },
      close: async () => { if (phase === 'close') delay(); },
    }, 5), { ok: false });
    assert.deepEqual(await f.open().run(good(), 100), { ok: false });
  }
});

test('only guarded run admits work and success is recorded first', async t => {
  const f = fixture(t), audit = f.open();
  assert.equal(audit.begin, undefined);
  assert.equal(audit.admit, undefined);
  assert.equal(audit.finish, undefined);
  assert.deepEqual(await audit.run(good(), 100), { ok: true, value: 7 });
  assert.deepEqual(outcomes(audit), ['success']);
  assert.deepEqual(await audit.run(good(), 100), { ok: true, value: 7 });
});

test('a rejected close preserves prior success and blocks retries before and after reopening', async t => {
  const f = fixture(t), audit = f.open();
  assert.deepEqual(await audit.run(good(), 100), { ok: true, value: 7 });
  const [success] = audit.records();

  const calls = [];
  const operation = {
    read: async () => { calls.push('read'); return 9; },
    close: async () => { calls.push('close'); throw new Error('close failed'); },
  };
  assert.deepEqual(await audit.run(operation, 100), { ok: false });
  assert.deepEqual(calls, ['read', 'close']);
  assert.deepEqual(outcomes(audit), ['success', 'pending']);

  assert.deepEqual(await audit.run(operation, 100), { ok: false });
  assert.deepEqual(outcomes(audit), ['success', 'pending', 'refused']);

  const reopened = f.open();
  assert.deepEqual(await reopened.run(operation, 100), { ok: false });
  assert.deepEqual(calls, ['read', 'close']);
  assert.deepEqual(outcomes(reopened), ['success', 'unknown', 'refused', 'refused']);
  assert.deepEqual(reopened.records()[0], success);
});

test('concurrent and reopened owners fence the stale owner', async t => {
  const f = fixture(t), first = f.open(), second = f.open(), read = deferred(), started = deferred();
  const running = first.run({ read: async () => { started.resolve(); return read.promise; }, close: async () => {} }, 1000);
  await started.promise;
  let invoked = false;
  assert.deepEqual(await second.run({ read: async () => { invoked = true; }, close: async () => {} }, 100), { ok: false });
  assert.equal(invoked, false);
  const reopened = f.open();
  read.resolve(9);
  assert.deepEqual(await running, { ok: false });
  assert.deepEqual(await reopened.run(good(), 100), { ok: false });
  assert.deepEqual(outcomes(reopened), ['unknown', 'refused', 'refused']);
});

test('delayed read, delayed close and cancellation leave irreversible holds', async t => {
  for (const phase of ['read', 'close', 'cancel']) {
    const f = fixture(t), audit = f.open(), later = deferred(), started = deferred();
    const controller = new AbortController();
    const running = audit.run({
      read: async () => { if (phase !== 'close') { started.resolve(); return later.promise; } return 1; },
      close: async () => { if (phase === 'close') { started.resolve(); await later.promise; } },
    }, 15, controller.signal);
    await started.promise;
    if (phase === 'cancel') controller.abort();
    assert.deepEqual(await running, { ok: false });
    later.resolve(2);
    const reopened = f.open();
    assert.deepEqual(await reopened.run(good(), 100), { ok: false });
    assert.deepEqual(outcomes(reopened), ['unknown', 'refused']);
  }
});

test('failed durable admission and completion refuse success', async t => {
  const f = fixture(t), audit = f.open(), db = new DatabaseSync(f.path);
  t.after(() => db.close());
  let calls = 0;
  db.exec("CREATE TRIGGER no_insert BEFORE INSERT ON offline_calls BEGIN SELECT RAISE(ABORT, 'no'); END");
  assert.deepEqual(await audit.run({ read: async () => { calls++; }, close: async () => {} }, 100), { ok: false });
  assert.equal(calls, 0);
  db.exec('DROP TRIGGER no_insert');
  db.exec("CREATE TRIGGER no_success BEFORE UPDATE ON offline_calls WHEN NEW.outcome='success' BEGIN SELECT RAISE(ABORT, 'no'); END");
  assert.deepEqual(await audit.run(good(), 100), { ok: false });
  db.exec('DROP TRIGGER no_success');
  const reopened = f.open();
  assert.deepEqual(await reopened.run(good(), 100), { ok: false });
  assert.deepEqual(outcomes(reopened), ['unknown', 'refused']);
});

test('process exit during synthetic read or close retains unknown across restart', async t => {
  for (const phase of ['read', 'close']) {
    const f = fixture(t);
    const module = new URL('../packages/core/src/testing/offline-audit.ts', import.meta.url).href;
    const script = `import { OfflineAudit } from ${JSON.stringify(module)}; const a = new OfflineAudit(process.argv[1]); await a.run({ read: async () => { if (process.argv[2] === 'read') process.exit(73); return 1; }, close: async () => process.exit(74) }, 1000);`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.path, phase], { timeout: 5000 });
    assert.equal(child.status, phase === 'read' ? 73 : 74);
    const reopened = f.open();
    assert.deepEqual(await reopened.run(good(), 100), { ok: false });
    assert.deepEqual(outcomes(reopened), ['unknown', 'refused']);
  }
});
