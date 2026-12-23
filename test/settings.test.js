// Exercise the packaged Homebridge UI helper through its actual IPC protocol.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { household } from './fixtures/alexa.mjs';

const server = resolve(import.meta.dirname, '../out', process.platform + '-' + process.arch, 'homebridge-ui/server.js');
const file = id => 'amazon-smart-plugs-token-' + id + '.json';
const platform = { platform: 'AmazonSmartPlugs', name: 'Amazon Smart Plugs', _bridge: { username: '0E:00:00:00:00:02' } };

async function session(t, { config, handler = household, advanceClock = false } = {}) {
  const storage = fs.mkdtempSync(join(tmpdir(), 'plug-settings-'));
  const configPath = join(storage, 'config.json');
  const save = block => fs.writeFileSync(configPath, JSON.stringify({ platforms: block ? [block] : [] }));
  save(config);
  const harness = [
    'const household = ' + household.toString(),
    'globalThis.fetch = ' + handler.toString(),
    advanceClock ? 'let now = 1; Date.now = () => (now += 700000)' : '',
  ].join(';\n');
  const child = fork(server, [], { cwd: storage, silent: true,
    execArgv: ['--import', 'data:text/javascript;base64,' + Buffer.from(harness).toString('base64')],
    env: { HOMEBRIDGE_STORAGE_PATH: storage, HOMEBRIDGE_CONFIG_PATH: configPath } });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  const close = async () => {
    if (!child.connected) return;
    const done = once(child, 'exit');
    child.disconnect();
    await done;
  };
  t.after(async () => {
    await close();
    fs.rmSync(storage, { recursive: true, force: true });
    assert.doesNotMatch(log, /example-code|mock-sign-in|mock-csrf|private-value|maplanding|refreshToken/);
  });
  const next = async () => (await once(child, 'message', { signal: AbortSignal.timeout(5000) }))[0];
  assert.equal((await next()).action, 'ready');
  let id = 0;
  const request = async (path, body = {}) => {
    const result = next();
    child.send({ action: 'request', requestId: ++id, path, body });
    const { action, payload } = await result;
    assert.equal(action, 'response');
    assert.equal(payload.requestId, id);
    assert.equal(payload.success, true);
    assert.doesNotMatch(JSON.stringify(payload.data), /example-code|mock-sign-in|mock-csrf|private-value|refreshToken|code_verifier/);
    return payload.data;
  };
  const tokens = () => fs.readdirSync(storage).filter(path => path.includes('token'));
  return { request, save, close, tokens, storage };
}

test('authentication challenges expire, cannot be replayed, and do not persist to disk', async t => {
  const { request, tokens } = await session(t, { advanceClock: true });
  assert.equal((await request('/open')).status, 'sign-in');
  assert.deepEqual(await request('/connect', { code: 'example-code' }), { status: 'restart' });
  assert.deepEqual(tokens(), []);
});

test('a failed registration and a reused login are rejected without leaking the Amazon response', async t => {
  const { request, tokens } = await session(t, {
    handler: async () => Response.json({ error: 'private-value' }, { status: 401 }),
  });
  const { url } = await request('/open');
  assert.equal(new URL(url).origin, 'https://www.amazon.com');
  assert.equal((await request('/connect', { code: 'example-code' })).status, 'registration');
  assert.equal((await request('/connect', { code: 'example-code' })).status, 'restart');
  assert.notEqual((await request('/sign-in')).url, url);
  assert.deepEqual(tokens(), []);
});

test('a temporary discovery failure keeps the new sign-in in memory for retry', async t => {
  const { request, tokens, close } = await session(t, {
    handler: async (url, options) => {
      if (url.endsWith('/graphql') && !globalThis.retried) {
        globalThis.retried = true;
        return Response.json({ errors: [{ message: 'private-value' }] });
      }
      return household(url, options);
    },
  });
  await request('/open');
  assert.equal((await request('/connect', { code: 'example-code' })).status, 'network');
  assert.deepEqual(tokens(), []);
  const result = await request('/refresh');
  assert.equal(result.status, 'connected');
  assert.deepEqual(result.plugs.map(p => p.name), ['Lamp', 'Desk', 'Fan']);
  assert.equal(tokens().length, 1);
  await close();
  assert.deepEqual(tokens(), []);
});

test('only a saved replacement retires the previous managed token', async t => {
  const old = 'b'.repeat(32);
  const { request, tokens, storage, save, close } = await session(t, { config: { ...platform, accountId: old } });
  fs.writeFileSync(join(storage, file(old)), JSON.stringify({ refreshToken: 'mock-sign-in' }), { mode: 0o600 });
  const start = await request('/open');
  assert.equal(start.status, 'connected');
  assert.equal(start.bridge, undefined);
  assert.equal(start.accountId, old);
  await request('/sign-in');
  const fresh = await request('/connect', { code: 'example-code' });
  assert.notEqual(fresh.accountId, old);
  assert.equal(tokens().length, 2);
  save({ ...platform, accountId: fresh.accountId, plugs: fresh.plugs });
  await close();
  assert.deepEqual(tokens(), [file(fresh.accountId)]);
});

test('existing file sign-ins work without disclosing the path or configuration to the dialog', async t => {
  const { request, storage } = await session(t, { config: { ...platform, anotherSetting: 'private-value' } });
  fs.writeFileSync(join(storage, 'amazon-smart-plugs-token.json'), JSON.stringify({ refreshToken: 'mock-sign-in' }));
  const response = await request('/open', { tokenFile: 'ignored.json' });
  assert.equal(response.status, 'connected');
  assert.equal(response.accountId, undefined);
  assert.equal(response.plugs.length, 3);
  assert.ok(!JSON.stringify(response).includes(storage));
});

test('an expired account, damaged settings and an empty list are distinct outcomes', async t => {
  const expired = await session(t, {
    config: { ...platform, accountId: 'c'.repeat(32) },
    handler: async () => Response.json({ message: 'private-value' }, { status: 403 }),
  });
  fs.writeFileSync(join(expired.storage, file('c'.repeat(32))), '{"refreshToken":"mock-sign-in"}');
  assert.equal((await expired.request('/open')).status, 'expired');
  const invalid = await session(t, { config: { ...platform, accountId: '../invalid' } });
  assert.equal((await invalid.request('/open')).status, 'expired');
  const empty = await session(t, {
    handler: async (url, options) => url.endsWith('/graphql')
      ? Response.json({ data: { endpoints: { items: [] } } }) : household(url, options),
  });
  await empty.request('/open');
  const result = await empty.request('/connect', { code: 'example-code' });
  assert.equal(result.status, 'connected');
  assert.deepEqual(result.plugs, []);
  assert.deepEqual(empty.tokens(), []);
});
