// The compiled addon in Homebridge's own loader, against a fake Amazon. Nothing leaves the process.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { HomebridgeAPI } from './node_modules/homebridge/dist/api.js';
import { BridgeService } from './node_modules/homebridge/dist/bridgeService.js';
import { Plugin } from './node_modules/homebridge/dist/plugin.js';

const dir = resolve(import.meta.dirname, '../out', `${process.platform}-${process.arch}`);
const manifest = JSON.parse(fs.readFileSync(join(dir, 'package.json')));
const ID = 'amzn1.alexa.endpoint.00000000-0000-0000-0000-00000000000a';
const SECOND = ID.slice(0, -1) + 'b';
const plugs = [{ name: 'Desk Lamp', endpointId: ID }, { name: 'Fan', endpointId: SECOND }];
const worlds = new Map();
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });

// Tests run side by side. Each one is told apart by its own token, which is also its cookie.
globalThis.fetch = async (url, options) => {
  const u = new URL(url);
  assert.equal(options.redirect, 'manual');
  const form = u.pathname === '/ap/exchangetoken/cookies' && new URLSearchParams(options.body);
  const key = form ? form.get('source_token') : /at-main=([^;]+)/.exec(options.headers.Cookie)?.[1];
  const w = worlds.get(key);
  assert.ok(w, `unknown caller for ${url}`);
  return w.serve(u, options, form);
};

let serial = 0;
async function world(t, setup = {}) {
  const token = `Atnr-secret-${++serial}`;
  const storage = fs.mkdtempSync(join(tmpdir(), 'smart-plug-'));
  const file = join(storage, 'amazon-smart-plugs-token.json');
  if (setup.token !== null) fs.writeFileSync(file, setup.token ?? JSON.stringify({ version: 1, refreshToken: token }));
  const w = { power: 'OFF', link: 'OK', lag: 0, calls: [], session: 0, logs: [], hook: null, file, token, ...setup.world };
  w.devices = new Map([[ID, w], [SECOND, { power: 'ON', link: 'OK', lag: 0 }]]);
  w.requests = [];
  const hang = signal => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason)));
  w.serve = async (u, o, form) => {
    let kind = 'read', body;
    if (form) kind = 'exchange';
    else if (u.pathname === '/api/language') kind = 'csrf';
    else {
      assert.equal(u.href, 'https://alexa.amazon.com/nexus/v1/graphql');
      body = JSON.parse(o.body);
      if (body.operationName === 'setEndpointFeatures') kind = 'command';
    }
    w.calls.push(kind);
    const target = kind === 'command' ? body.variables.setEndpointFeaturesInput.featureControlRequests[0].endpointId
      : kind === 'read' ? /endpointIds: \["([^"]+)"\]/.exec(body.query)?.[1] : undefined;
    if (body) w.requests.push([kind, target]);
    const device = w.devices.get(target);
    const special = await w.hook?.(kind, w.calls.filter(k => k === kind).length, target, o);
    if (special === 'hang') return hang(o.signal);
    if (special instanceof Error) throw special;
    if (special) return special;
    if (kind === 'exchange') {
      assert.equal(u.host, 'www.amazon.com');
      w.session++;
      return json({ response: { tokens: { cookies: { '.amazon.com': [{ Name: 'at-main', Value: token }, { Name: 'x-main', Value: '"q"' }] } } } });
    }
    if (kind === 'csrf') return new Response('{}', { headers: [['set-cookie', `csrf=c${w.session}; Path=/; Secure`], ['set-cookie', 'other=1; Path=/']] });
    assert.equal(o.headers.csrf, `c${w.session}`);
    assert.match(o.headers.Cookie, /x-main="q"/);
    if (kind === 'command') {
      const [r] = body.variables.setEndpointFeaturesInput.featureControlRequests;
      assert.equal(r.featureName, 'power');
      assert.equal(body.variables.setEndpointFeaturesInput.featureControlRequests.length, 1);
      const next = r.featureOperationName === 'turnOn' ? 'ON' : 'OFF';
      if (device.lag !== null) setTimeout(() => { device.power = next; }, device.lag);
      return json({ data: { setEndpointFeatures: { featureControlResponses: [{ ...r, code: 'SUCCESS' }], errors: null } } });
    }
    assert.ok(body.query.includes(`["${target}"]`));
    return json({ data: { listEndpoints: { endpoints: [{ endpointId: target, features: [
      { name: 'power', properties: [{ __typename: 'Power', powerStateValue: device.power }] },
      { name: 'connectivity', properties: [{ __typename: 'Reachability', reachabilityStatusValue: device.link }] },
      { name: 'endpointHealth', properties: [{ __typename: 'UnknownFeatureProperty' }] },
      { name: 'x', properties: null }] }] } } });
  };
  worlds.set(token, w);
  const api = new HomebridgeAPI();
  api.user = { storagePath: () => storage };
  const push = (...a) => w.logs.push(a.join(' '));
  const log = Object.assign(push, { info: push, warn: push, error: push, debug: push });
  t.after(() => { api.emit('shutdown'); fs.rmSync(storage, { recursive: true, force: true }); });
  let Platform;
  api.on('registerPlatform', (name, ctor, plugin) => {
    assert.deepEqual([name, plugin], ['AmazonSmartPlugs', 'homebridge-amazon-smart-plug']);
    Platform = ctor;
  });
  const plugin = new Plugin(manifest.name, dir, manifest);
  await plugin.load();
  await plugin.initialize(api);
  w.api = api;
  w.plugin = plugin;
  w.log = log;
  w.make = config => {
    const instance = new Platform(log, { name: 'Amazon Smart Plugs', plugs: plugs.slice(0, 1), ...config }, api);
    assert.equal(HomebridgeAPI.isStaticPlatformPlugin(instance), true);
    let accessories;
    instance.accessories(rows => { accessories = rows; });
    return { instance, accessories };
  };
  if (setup.make !== false) {
    const { instance, accessories } = w.make(setup.config);
    w.instance = instance;
    w.accessories = accessories;
    w.switches = accessories.map(row => row.getServices()[1].getCharacteristic(api.hap.Characteristic.On));
    w.services = accessories[0].getServices();
    w.on = w.switches[0];
    w.get = (i = 0) => w.switches[i].handleGetRequest();
    w.set = (v, i = 0) => w.switches[i].handleSetRequest(v);
  }
  w.count = kind => w.calls.filter(k => k === kind).length;
  w.status = { comm: api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE, late: api.hap.HAPStatus.OPERATION_TIMED_OUT };
  return w;
}
const rejects = (p, status) => assert.rejects(p, e => e === status || assert.fail(`rejected with ${e}`));

describe('Amazon Smart Plugs', { concurrency: true }, () => {
  test('the package includes the native plugin, documentation and self-contained settings panel', () => {
    assert.deepEqual([manifest.os, manifest.cpu], [[process.platform], [process.arch]]);
    assert.equal(manifest.private, process.platform === 'linux' ? undefined : true);
    assert.equal(manifest.name, 'homebridge-amazon-smart-plug');
    assert.ok(manifest.keywords.includes('homebridge-plugin'));
    assert.deepEqual(manifest.libc, process.platform === 'linux' ? ['glibc'] : undefined);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['README.md', 'config.schema.json', 'homebridge-ui', 'licenses', 'node_modules', 'package.json', 'smartplugs.node']);
    assert.equal(JSON.parse(fs.readFileSync(join(dir, 'config.schema.json'))).customUi, true);
    assert.equal(manifest.scripts, undefined);
    assert.equal(manifest.main, './smartplugs.node');
    assert.equal(manifest.dependencies['@homebridge/plugin-ui-utils'],
      JSON.parse(fs.readFileSync(join(dir, 'node_modules/@homebridge/plugin-ui-utils/package.json'))).version);
  });

  test('a saved UI sign-in takes precedence over the previous account and fails closed if removed', async t => {
    const accountId = 'a'.repeat(32);
    const w = await world(t, { config: { accountId } });
    const managed = join(w.file, '..', 'amazon-smart-plugs-token-' + accountId + '.json');
    await rejects(w.get(), w.status.comm);
    assert.equal(w.calls.length, 0);
    fs.renameSync(w.file, managed);
    assert.equal(await w.get(), false);
    assert.equal(w.count('exchange'), 1);
    assert.equal(w.make({ accountId: '../invalid' }).accessories.length, 0);
    assert.ok(w.logs.every(line => !line.includes(accountId)));
  });

  test('it is one switch, and unknown is an error, not off', async t => {
    const w = await world(t);
    assert.equal(w.services.length, 2);
    assert.ok(w.services[1] instanceof w.api.hap.Service.Switch);
    assert.equal(w.services[1].displayName, 'Desk Lamp');
    assert.equal(w.on.statusCode, w.status.comm);
    assert.equal(w.calls.length, 0);
  });

  test('a read is live and never sends a command', async t => {
    const w = await world(t);
    assert.equal(await w.get(), false);
    w.power = 'ON';
    assert.equal(await w.get(), true);
    assert.deepEqual(w.calls, ['exchange', 'csrf', 'read', 'read']);
  });

  test('reads at the same time share one request', async t => {
    const w = await world(t);
    assert.deepEqual(await Promise.all([w.get(), w.get(), w.get()]), [false, false, false]);
    assert.equal(w.count('read'), 1);
  });

  test('a command succeeds only once the plug reports the new state', async t => {
    const w = await world(t, { world: { lag: 700 } });
    const start = Date.now();
    await w.set(true);
    assert.ok(Date.now() - start >= 650);
    assert.equal(w.power, 'ON');
    assert.equal(w.count('command'), 1);
    assert.ok(w.count('read') >= 2);
    assert.ok(w.logs.some(l => /Turned on, confirmed/.test(l)));
    await w.set(false);
    assert.equal(w.power, 'OFF');
  });

  test('an accepted command that never takes effect fails and is not repeated', async t => {
    const w = await world(t, { world: { lag: null } });
    const start = Date.now();
    await rejects(w.set(true), w.status.late);
    assert.ok(Date.now() - start < 8500);
    assert.equal(w.count('command'), 1);
    assert.ok(w.logs.some(l => /did not confirm/.test(l)));
    await sleep(2300); // the follow-up read shows the truth
    assert.equal(w.on.value, false);
    assert.equal(w.on.statusCode, 0);
    assert.equal(w.count('command'), 1);
  });

  test('a refused command fails at once', async t => {
    const w = await world(t);
    w.hook = kind => kind === 'command' && json({ data: { setEndpointFeatures: { featureControlResponses: [
      { endpointId: ID, featureName: 'power', featureOperationName: 'turnOn', code: 'ENDPOINT_UNREACHABLE' }], errors: null } } });
    await rejects(w.set(true), w.status.comm);
    assert.equal(w.count('command'), 1);
  });

  test('an offline plug is an error, gets no command, and recovers', async t => {
    const w = await world(t, { world: { power: 'ON', link: 'UNREACHABLE' } });
    await rejects(w.get(), w.status.comm);
    await rejects(w.set(false), w.status.comm);
    assert.equal(w.count('command'), 0);
    w.link = 'OK';
    await w.set(false);
    assert.equal(w.count('command'), 1);
    assert.ok(w.logs.some(l => /offline/.test(l)));
    assert.ok(w.logs.some(l => /Working again/.test(l)));
  });

  test('an expired session is renewed once and the refused command is sent again', async t => {
    const w = await world(t);
    await w.get();
    w.hook = (kind, n) => kind === 'command' && n === 1 && new Response('', { status: 401 });
    await w.set(true);
    assert.equal(w.power, 'ON');
    assert.deepEqual([w.count('exchange'), w.count('command')], [2, 2]);
  });

  test('a session that is always refused does not loop', async t => {
    const w = await world(t);
    w.hook = kind => kind === 'read' && new Response('', { status: 302, headers: { location: 'https://evil.example/' } });
    await rejects(w.get(), w.status.comm);
    assert.deepEqual([w.count('exchange'), w.count('read')], [2, 2]);
  });

  test('a server error on a command is reported and not repeated', async t => {
    const w = await world(t);
    w.hook = kind => kind === 'command' && new Response('oops', { status: 503 });
    await rejects(w.set(true), w.status.comm);
    assert.equal(w.count('command'), 1);
  });

  test('a rejected sign-in is not tried again until the file changes', async t => {
    const w = await world(t);
    w.hook = kind => kind === 'exchange' && json({ response: { error: { code: 'InvalidToken' } } }, 400);
    await rejects(w.get(), w.status.comm);
    await rejects(w.get(), w.status.comm);
    assert.equal(w.count('exchange'), 1);
    assert.equal(w.logs.filter(l => /Sign in again/.test(l)).length, 1);
    w.hook = null;
    worlds.set(`${w.token}-new`, w);
    fs.writeFileSync(w.file, JSON.stringify({ refreshToken: `${w.token}-new` }));
    assert.equal(await w.get(), false);
  });

  test('network failure is an error, never the last value, and the next read recovers', async t => {
    const w = await world(t, { world: { power: 'ON' } });
    assert.equal(await w.get(), true);
    w.hook = () => new TypeError('fetch failed');
    await rejects(w.get(), w.status.comm);
    assert.notEqual(w.on.statusCode, 0);
    w.hook = null;
    assert.equal(await w.get(), true);
  });

  test('a silent Amazon times out, for a queued read too', async t => {
    const w = await world(t);
    await w.get();
    w.hook = () => 'hang';
    const start = Date.now();
    const set = rejects(w.set(true), w.status.late);
    const get = rejects(w.get(), w.status.late);
    await get;
    assert.ok(Date.now() - start < 6500);
    await set;
    assert.ok(Date.now() - start < 8500);
    assert.deepEqual([w.count('command'), w.count('read')], [1, 1]);
    w.hook = null;
    assert.equal(await w.get(), false);
  });

  test('quick opposite taps run in order and end at the last one', async t => {
    const w = await world(t, { world: { lag: 50 } });
    const log = [];
    await Promise.all([w.set(true).then(() => log.push('on')), w.set(false).then(() => log.push('off'))]);
    assert.deepEqual(log, ['on', 'off']);
    assert.equal(await w.get(), false);
    assert.equal(w.count('command'), 2);
  });

  test('a missing or damaged sign-in file, or malformed replies, are errors', async t => {
    const none = await world(t, { token: null });
    await rejects(none.get(), none.status.comm);
    for (const token of ['{bad', '{}', 'null', '{"refreshToken":5}']) {
      const w = await world(t, { token });
      await rejects(w.get(), w.status.comm);
      assert.equal(w.calls.length, 0);
    }
    for (const reply of ['', 'null', '<html>', '{"data":null,"errors":[{"message":"Rate exceeded"}]}']) {
      const w = await world(t);
      w.hook = kind => kind === 'read' && new Response(reply);
      await rejects(w.get(), w.status.comm);
      w.hook = kind => kind === 'exchange' && new Response(reply);
    }
    for (const reply of ['', 'null', '[]', '{"response":{"tokens":{"cookies":{".amazon.com":[]}}}}']) {
      const w = await world(t);
      w.hook = kind => kind === 'exchange' && new Response(reply);
      await rejects(w.get(), w.status.comm);
    }
  });

  test('a partial GraphQL response with an error never reports a cached power state', async t => {
    const w = await world(t);
    w.hook = kind => kind === 'read' && json({ errors: [{ message: 'Unavailable' }],
      data: { listEndpoints: { endpoints: [{ endpointId: ID, features: [
        { name: 'power', properties: [{ powerStateValue: 'ON' }] },
        { name: 'connectivity', properties: [{ reachabilityStatusValue: 'OK' }] },
      ] }] } } });
    await rejects(w.get(), w.status.comm);
    assert.notEqual(w.on.statusCode, 0);
    w.hook = null;
    assert.equal(await w.get(), false);
  });

  test('invalid or duplicate rows are skipped without losing valid switches', async t => {
    const w = await world(t, { make: false });
    const invalid = [undefined, 5, '', 'amzn1.alexa.endpoint.x"]}){evil}'].map(endpointId => ({ name: 'Bad', endpointId }));
    const { accessories } = w.make({ plugs: [null, ...invalid, { name: ' ', endpointId: ID }, ...plugs, plugs[0]] });
    assert.deepEqual(accessories.map(p => p.name), ['Desk Lamp', 'Fan']);
    assert.ok(w.logs.some(line => line.includes('already configured')));
    for (const rows of [null, {}, 'invalid', []]) assert.equal(w.make({ plugs: rows }).accessories.length, 0);
    assert.ok(w.logs.every(line => !line.includes('amzn1.')));
    assert.equal(w.calls.length, 0);
  });

  test('polling starts at launch, follows outside changes and stops at shutdown', async t => {
    const w = await world(t);
    const events = [];
    w.on.on('change', e => events.push([e.newValue, e.reason]));
    w.hook = (kind, n) => kind === 'read' && n === 1 && new Response('', { status: 500 });
    w.api.emit('didFinishLaunching');
    await sleep(300);
    assert.notEqual(w.on.statusCode, 0);
    w.power = 'ON';
    await sleep(5400); // the first retry comes after 5 seconds
    assert.equal(w.on.value, true);
    assert.equal(w.on.statusCode, 0);
    assert.deepEqual(events, [[true, 'event']]);
    w.api.emit('shutdown');
    const n = w.calls.length;
    await rejects(w.get(), w.status.comm);
    assert.equal(w.calls.length, n);
  });

  test('no secret reaches the log', async t => {
    const w = await world(t);
    await w.set(true);
    w.hook = () => new TypeError(`fetch failed ${w.token}`);
    await rejects(w.get(), w.status.comm);
    assert.ok(w.logs.length > 1);
    assert.doesNotMatch(w.logs.join('\n'), /secret|c1\b|at-main/);
  });
});

describe('Multiple plugs on one Homebridge platform', { concurrency: true }, () => {
  test('Homebridge builds separate accessories with stable identities after rename and reorder', async t => {
    const w = await world(t, { make: false });
    async function bridgeFor(rows) {
      const bridge = new w.api.hap.Bridge('Test Bridge', w.api.hap.uuid.generate('test-bridge'));
      const service = Object.create(BridgeService.prototype);
      service.bridge = bridge;
      const { instance } = w.make({ plugs: rows });
      await service.loadPlatformAccessories(w.plugin, instance, 'AmazonSmartPlugs', w.log);
      return bridge.bridgedAccessories;
    }
    const original = await bridgeFor(plugs);
    assert.deepEqual(original.map(a => a.displayName), ['Desk Lamp', 'Fan']);
    assert.notEqual(original[0].UUID, original[1].UUID);
    const changed = await bridgeFor([plugs[1], { name: 'Reading Light', endpointId: ID }]);
    assert.deepEqual(changed.map(a => a.UUID), [original[1].UUID, original[0].UUID]);
    assert.equal(changed[1].displayName, 'Reading Light');
    const sameName = await bridgeFor(plugs.map(row => ({ ...row, name: 'Lamp' })));
    assert.deepEqual(sameName.map(a => a.UUID), original.map(a => a.UUID));
    const remaining = await bridgeFor([plugs[1]]);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].UUID, original[1].UUID);
    for (const row of original) {
      assert.ok(row.getService(w.api.hap.Service.Switch));
      const serial = row.getService(w.api.hap.Service.AccessoryInformation).getCharacteristic(w.api.hap.Characteristic.SerialNumber).value;
      assert.doesNotMatch(serial, /amzn1|00000000-0000/);
    }
    assert.equal(w.calls.length, 0);
  });

  test('independent reads and simultaneous opposite commands use one Amazon session', async t => {
    const w = await world(t, { config: { plugs } });
    assert.deepEqual(await Promise.all([w.get(), w.get(1)]), [false, true]);
    assert.deepEqual([w.count('exchange'), w.count('csrf')], [1, 1]);
    await Promise.all([w.set(true), w.set(false, 1)]);
    assert.deepEqual(await Promise.all([w.get(), w.get(1)]), [true, false]);
    assert.deepEqual(w.requests.filter(([kind]) => kind === 'command'), [['command', ID], ['command', SECOND]]);
    assert.equal(w.session, 1);
    assert.ok(w.logs.some(s => s.includes('[Fan] Turned off')));
    assert.ok(w.logs.some(s => s.includes('[Desk Lamp] Turned on')));
  });

  test('offline status and command failures affect only the corresponding plug', async t => {
    const w = await world(t, { config: { plugs } });
    w.devices.get(SECOND).link = 'UNREACHABLE';
    await rejects(w.get(1), w.status.comm);
    await Promise.all([w.set(true), rejects(w.set(false, 1), w.status.comm)]);
    assert.equal(await w.get(), true);
    assert.deepEqual(w.requests.filter(([kind]) => kind === 'command'), [['command', ID]]);
    assert.equal(w.on.statusCode, 0);
    assert.equal(w.switches[1].statusCode, w.status.comm);
    w.devices.get(SECOND).link = 'OK';
    await w.set(false, 1);
    assert.equal(await w.get(1), false);
    assert.equal(await w.get(), true);
  });

  test('a slow request and a queued write never block another endpoint or run after shutdown', async t => {
    const w = await world(t, { config: { plugs } });
    const waiting = Promise.withResolvers();
    w.hook = (kind, n, target) => {
      if (kind === 'read' && target === ID) {
        waiting.resolve();
        return 'hang';
      }
    };
    const read = rejects(w.get(), w.status.comm);
    await waiting.promise;
    const write = rejects(w.set(true), w.status.comm);
    assert.equal(await w.get(1), true);
    w.api.signalShutdown();
    await Promise.all([read, write]);
    await sleep(30);
    assert.equal(w.count('command'), 0);
    assert.ok(w.accessories.every(p => p.pending.size === 0));
  });

  test('a delayed rejection of an older session does not discard the new session', async t => {
    const w = await world(t, { config: { plugs } });
    await w.get();
    const late = Promise.withResolvers();
    w.hook = async (kind, n, target, options) => {
      if (kind === 'read' && options.headers.csrf === 'c1') {
        if (target === SECOND) await late.promise;
        return new Response('', { status: 401 });
      }
    };
    const first = w.get();
    const second = w.get(1);
    assert.equal(await first, false);
    late.resolve();
    assert.equal(await second, true);
    assert.deepEqual([w.count('exchange'), w.count('csrf')], [2, 2]);
  });

  test('failed shared sign-in releases every waiting switch and can recover', async t => {
    const w = await world(t, { config: { plugs } });
    w.hook = kind => kind === 'csrf' && new Response('', { status: 503 });
    await Promise.all([rejects(w.get(), w.status.comm), rejects(w.get(1), w.status.comm)]);
    assert.deepEqual(w.calls, ['exchange', 'csrf']);
    w.hook = null;
    assert.deepEqual(await Promise.all([w.get(), w.get(1)]), [false, true]);
    assert.equal(w.session, 2);
  });

  test('the wrong endpoint in a reply cannot satisfy a read or acknowledge a write', async t => {
    const w = await world(t, { config: { plugs } });
    w.hook = kind => {
      if (kind === 'read') return json({ data: { listEndpoints: { endpoints: [{ endpointId: SECOND, features: [
        { name: 'power', properties: [{ powerStateValue: 'ON' }] },
        { name: 'connectivity', properties: [{ reachabilityStatusValue: 'OK' }] },
      ] }] } } });
      if (kind === 'command') return json({ data: { setEndpointFeatures: { featureControlResponses: [
        { endpointId: SECOND, featureName: 'power', featureOperationName: 'turnOn', code: 'SUCCESS' },
      ] } } });
    };
    await rejects(w.get(), w.status.comm);
    await rejects(w.set(true), w.status.comm);
    assert.equal(w.count('command'), 1);
    assert.equal(await w.get(1), true);
  });

  test('one pair of lifecycle listeners handles many switches', async t => {
    const rows = Array.from({ length: 32 }, (_, i) => ({ name: 'Lamp ' + (i + 1), endpointId: ID + '-' + i }));
    const w = await world(t, { config: { plugs: rows } });
    assert.equal(w.accessories.length, rows.length);
    assert.equal(w.api.listenerCount('didFinishLaunching'), 1);
    assert.equal(w.api.listenerCount('shutdown'), 1);
    w.api.signalFinished();
    w.api.signalShutdown();
    await sleep(180);
    assert.deepEqual(w.calls, []);
  });
});
