// The command-line helpers run in isolated Node processes with fetch replaced before import.
import { test } from 'node:test';
import { household } from './fixtures/alexa.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const plug = 'amzn1.alexa.endpoint.00000000-0000-0000-0000-00000000000a';
const helper = resolve(import.meta.dirname, '../ops/amazon.mjs');

function offline(t, serve) {
  const cwd = mkdtempSync(join(tmpdir(), 'plug-ops-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const mock = 'globalThis.fetch = ' + String(serve);
  const prelude = 'data:text/javascript;base64,' + Buffer.from(mock).toString('base64');
  const invoke = (script, args, input = '') => spawnSync(process.execPath, ['--import', prelude, script, ...args],
    { cwd, encoding: 'utf8', input, timeout: 10000 });
  const run = (...args) => invoke(helper, args);
  const setup = (input, dir = 'selection') => invoke(helper, ['setup', dir], input);
  return { cwd, run, setup, invoke };
}

test('sign-in saves a private token and never echoes the landing code or token', t => {
  const { cwd, run } = offline(t, async (url, { body }) => {
    const auth = JSON.parse(body).auth_data;
    if (url !== 'https://api.amazon.com/auth/register' || auth.authorization_code !== 'example-code' || !auth.code_verifier) {
      throw new Error('invalid registration');
    }
    return Response.json({ response: { success: { tokens: { bearer: { refresh_token: 'fixture-only' } } } } });
  });
  const start = run('start', 'state.json');
  assert.equal(start.status, 0);
  assert.equal(new URL(start.stdout.trim()).hostname, 'www.amazon.com');
  writeFileSync(join(cwd, 'landing.txt'), 'https://www.amazon.com/ap/maplanding?openid.oa2.authorization_code=example-code');
  const done = run('finish', 'state.json', 'landing.txt', 'token.json');
  assert.equal(done.status, 0);
  assert.doesNotMatch(done.stdout + done.stderr, /example-code|fixture-only/);
  assert.equal(JSON.parse(readFileSync(join(cwd, 'token.json'))).refreshToken, 'fixture-only');
  for (const path of ['state.json', 'token.json']) assert.equal(statSync(join(cwd, path)).mode & 0o777, 0o600);
});

test('discovery prints only plug names and IDs, even if Alexa sends extra household data', t => {
  const { cwd, run } = offline(t, async (url, options) => {
    if (url.endsWith('/cookies')) {
      return Response.json({ response: { tokens: { cookies: { '.amazon.com': [{ Name: 'at-main', Value: 'fixture-cookie' }] } } } });
    }
    if (url.endsWith('/language')) return new Response('{}', { headers: { 'set-cookie': 'csrf=fixture-csrf' } });
    if (!url.endsWith('/graphql') || /serialNumber|additionalApplianceDetails|setEndpointFeatures/.test(options.body)) throw new Error('unexpected request');
    return Response.json({ data: { endpoints: { items: [
      { friendlyName: 'Lamp', id: 'amzn1.alexa.endpoint.00000000-0000-0000-0000-00000000000a',
        legacyAppliance: { applianceTypes: ['SMARTPLUG'] }, serialNumber: 'private-serial' },
      { friendlyName: 'Desk', id: 'second-plug', displayCategories: { primary: { value: 'SMARTPLUG' } } },
      { friendlyName: 'Private camera', id: 'private-id', legacyAppliance: { applianceTypes: ['CAMERA'] } },
    ] } } });
  });
  writeFileSync(join(cwd, 'token.json'), JSON.stringify({ refreshToken: 'fixture-only' }));
  const list = run('list', 'token.json');
  assert.equal(list.status, 0);
  assert.deepEqual(list.stdout.trim().split('\n').map(line => JSON.parse(line)), [
    { name: 'Lamp', endpointId: plug }, { name: 'Desk', endpointId: 'second-plug' },
  ]);
  assert.doesNotMatch(list.stdout + list.stderr, /private|fixture/i);
});

test('invalid files, wrong landing pages and server errors do not disclose their contents', t => {
  const { cwd, run } = offline(t, async () => Response.json({ response: { error: { code: 'private-error' } } }, { status: 401 }));
  writeFileSync(join(cwd, 'token.json'), 'invalid-private-value');
  const damaged = run('list', 'token.json');
  writeFileSync(join(cwd, 'token.json'), JSON.stringify({ refreshToken: 'fixture-only' }));
  const denied = run('list', 'token.json');
  writeFileSync(join(cwd, 'landing.txt'), 'https://example.org/ap/maplanding?openid.oa2.authorization_code=private-code');
  const badURL = run('finish', 'token.json', 'landing.txt', 'result.json');
  for (const result of [damaged, denied, badURL]) {
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /private-|fixture-only/);
  }
  assert.match(badURL.stderr, /landing address/);
  assert.match(denied.stderr, /401/);
});

test('the live switch helper refuses to run without explicit confirmation', () => {
  const result = spawnSync(process.execPath, [resolve(import.meta.dirname, '../ops/switch-live.mjs'), 'missing', 'missing', plug], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--confirm-switch/);
});

test('guided setup signs in once and saves only the selected switches and their chosen names', t => {
  const { cwd, setup } = offline(t, household);
  const dir = join(cwd, 'selection');
  const done = setup('https://www.amazon.com/ap/maplanding?openid.oa2.authorization_code=hidden-value\n1,3,3\nReading Lamp\n\n');
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /Saved 2 switches/);
  assert.doesNotMatch(done.stdout + done.stderr, /hidden-value|mock-sign-in|mock-csrf|Duplicate|Private|amzn1[.]alexa/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'plugs.json'))), [
    { name: 'Reading Lamp', endpointId: plug }, { name: 'Fan', endpointId: plug.slice(0, -1) + 'c' },
  ]);
  assert.equal(existsSync(join(dir, 'state.json')), false);
  assert.equal(existsSync(join(dir, 'landing.txt')), false);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  for (const f of ['plugs.json', 'token.json']) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600);
  const next = setup('all\n\n\n\n');
  assert.equal(next.status, 0, next.stderr);
  assert.doesNotMatch(next.stdout, /signin\?/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'plugs.json'))).map(p => p.name), ['Lamp', 'Desk', 'Fan']);
});

test('invalid selection, cancellation and a failed sign-in cannot replace an existing selection', t => {
  const { cwd, setup } = offline(t, household);
  const first = setup('https://www.amazon.com/ap/maplanding?openid.oa2.authorization_code=hidden-value\n0,8\n2\n\n');
  assert.equal(first.status, 0);
  assert.match(first.stdout, /Choose at least one/);
  const file = join(cwd, 'selection', 'plugs.json');
  const original = readFileSync(file);
  assert.deepEqual(JSON.parse(original), [{ name: 'Desk', endpointId: plug.slice(0, -1) + 'b' }]);
  assert.equal(setup('1,2\nNew name\n').status, 1);
  assert.deepEqual(readFileSync(file), original);
  const denied = setup('https://example.org/ap/maplanding?openid.oa2.authorization_code=hidden-value\n', 'other');
  assert.equal(denied.status, 1);
  assert.doesNotMatch(denied.stdout + denied.stderr, /hidden-value/);
  for (const name of ['token.json', 'state.json', 'plugs.json']) assert.equal(existsSync(join(cwd, 'other', name)), false);
});

test('the manual read harness loads the platform and queries only the requested plug', t => {
  const { cwd, invoke } = offline(t, household);
  const token = join(cwd, 'token.json');
  writeFileSync(token, JSON.stringify({ refreshToken: 'mock-sign-in' }));
  const dir = resolve(import.meta.dirname, '../out', `${process.platform}-${process.arch}`);
  const done = invoke(resolve(import.meta.dirname, '../ops/read-live.mjs'), [dir, token, plug]);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /On = true/);
  assert.doesNotMatch(done.stdout + done.stderr, /mock-sign-in|amzn1[.]alexa/);
});
