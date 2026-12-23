import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once, on } from 'node:events';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { start } from './fixture.js';
import { SettingsPage } from './settings-page.js';

async function startChildBridge(f, config) {
  const manifest = JSON.parse(readFileSync(join(f.installPath, 'package.json')));
  assert.equal(manifest.scripts, undefined);
  const child = fork(join(import.meta.dirname, 'child-bridge.js'), [], {
    cwd: f.storage, env: { HOME: f.storage }, silent: true, execArgv: [],
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  const done = once(child, 'exit');
  const events = on(child, 'message', { close: ['exit'], signal: AbortSignal.timeout(15000) });
  let online = false, switches;
  try {
    for await (const [event] of events) {
      if (event.id === 'ready') {
        child.send({ id: 'load', data: {
          type: 'platform', identifier: config.platform, pluginConfig: [config], pluginPath: f.installPath,
          bridgeConfig: { ...f.readConfig().bridge, ...config._bridge },
          bridgeOptions: { customStoragePath: f.storage, cachedAccessoriesDir: join(f.storage, 'accessories'),
            cachedAccessoriesItemName: 'cachedAccessories', externalAccessoriesItemName: 'externalAccessories' },
        } });
      } else if (event.id === 'loaded') {
        assert.equal(event.data.version, manifest.version);
        child.send({ id: 'start' });
      } else if (event.id === 'online') online = true;
      else if (event.id === 'read-error') assert.fail('The bridge could not read the configured plug.');
      else if (event.id === 'switches') {
        assert.equal(event.value, true);
        switches = event.switches;
      }
      if (online && switches) break;
    }
    assert.ok(online && switches, 'The child bridge did not finish loading.');
    assert.deepEqual(switches.map(s => s.name), config.plugs.map(p => p.name));
    assert.equal(new Set(switches.map(s => s.uuid)).size, config.plugs.length);
    return switches;
  } finally {
    if (child.connected) child.disconnect();
    await done;
    assert.doesNotMatch(log, /example-code|mock-sign-in|mock-csrf|must-stay-local|maplanding/);
  }
}

test('install and manage Amazon Smart Plugs through Homebridge UI', { timeout: 120000 }, async t => {
  const f = await start();
  t.after(f.close);
  const panel = new SettingsPage(f);
  const { page, ui } = panel;
  const tokens = () => readdirSync(f.storage).filter(n => n.startsWith('amazon-smart-plugs-token-'));
  const initial = f.readConfig();
  let first, switches;

  await t.test('the Plugins catalog installs the archive and opens Settings', async () => {
    await panel.install();
    assert.equal(f.downloads.length, 1);
    await page.getByRole('button', { name: 'Save', disabled: true, exact: true }).waitFor({ timeout: 3000 });
    assert.equal(tokens().length, 0);
    assert.deepEqual(f.readConfig(), initial);
  });

  await t.test('sign-in rejects unrelated addresses and shows only smart plugs', async () => {
    await panel.startSignIn();
    await panel.address.fill('https://example.org/ap/maplanding?openid.oa2.authorization_code=wrong');
    await panel.connect.click();
    await ui.getByRole('alert').waitFor();
    assert.equal(await panel.address.inputValue(), '');
    assert.equal(tokens().length, 0);
    await panel.finishSignIn();
    assert.equal(await ui.getByRole('checkbox').count(), 4);
    assert.equal(await ui.getByText(/camera|lock|duplicate/i).count(), 0);
    await page.getByRole('button', { name: 'Save', disabled: true, exact: true }).waitFor({ timeout: 3000 });
  });

  await t.test('select, rename and refresh without losing edits, then save two switches', async () => {
    await panel.pick('Select all plugs').check();
    await panel.pick('Desk').uncheck();
    await panel.label('Lamp').fill(' ');
    await ui.getByText(/nonempty name/).waitFor();
    await page.getByRole('button', { name: 'Save', disabled: true, exact: true }).waitFor({ timeout: 3000 });
    await panel.label('Lamp').fill('Office Light');
    await ui.getByRole('button', { name: 'Refresh' }).click();
    await panel.pick('Lamp').waitFor();
    assert.equal(await panel.label('Lamp').inputValue(), 'Office Light');
    assert.deepEqual(f.readConfig(), initial);
    await panel.saveChanges();
    assert.equal(f.readConfig().platforms.length, 2);
    first = f.readConfig().platforms[1];
    assert.equal(first.platform, 'AmazonSmartPlugs');
    assert.deepEqual(first.plugs.map(p => p.name), ['Office Light', 'Fan']);
    assert.notEqual(first._bridge.username, initial.bridge.username);
    assert.ok(first._bridge.port > 0);
    assert.match(first.accountId, /^[0-9a-f]{32}$/);
    assert.deepEqual(tokens(), ['amazon-smart-plugs-token-' + first.accountId + '.json']);
    assert.equal(statSync(join(f.storage, tokens()[0])).mode & 0o777, 0o600);
    assert.doesNotMatch(JSON.stringify(f.readConfig()), /token|cookie|example-code|mock-sign-in|maplanding|must-stay-local/i);
    switches = await startChildBridge(f, first);
  });

  await t.test('reopen on a phone and cancel a new sign-in without changing the saved account', async () => {
    assert.ok(first, 'Initial settings were not saved.');
    await page.setViewportSize({ width: 375, height: 812 });
    await panel.open();
    assert.ok(await panel.pick('Fan').isChecked());
    assert.equal(await panel.label('Lamp').inputValue(), 'Office Light');
    assert.ok(await ui.locator('body').evaluate(body => body.scrollWidth <= body.clientWidth));
    await ui.getByRole('button', { name: 'Sign in again' }).click();
    await panel.startSignIn();
    await panel.finishSignIn();
    assert.equal(tokens().length, 2);
    await page.getByRole('button', { name: 'Close', exact: true }).last().click();
    await page.locator('iframe').waitFor({ state: 'detached' });
    for (let i = 0; i < 60 && tokens().length !== 1; i++) await delay(50);
    assert.deepEqual(tokens(), ['amazon-smart-plugs-token-' + first.accountId + '.json']);
    assert.deepEqual(f.readConfig().platforms[1], first);
  });

  await t.test('add and remove plugs without changing credentials, bridge or existing names', async () => {
    assert.ok(first, 'Initial settings were not saved.');
    await panel.open();
    await panel.pick('Desk').check();
    await panel.pick('Fan').uncheck();
    await panel.label('Desk').fill('Desk Light');
    await panel.saveChanges();
    const second = f.readConfig().platforms[1];
    assert.equal(second.accountId, first.accountId);
    assert.deepEqual(second._bridge, first._bridge);
    assert.deepEqual(second.plugs.map(p => p.name), ['Office Light', 'Desk Light']);
    assert.deepEqual(second.plugs[0], first.plugs[0]);
    assert.deepEqual(f.readConfig().platforms[0], initial.platforms[0]);
    const updated = await startChildBridge(f, second);
    assert.deepEqual(updated[0], switches[0]);
    assert.notEqual(updated[1].uuid, switches[1].uuid);
  });

  await t.test('recover from a network outage and renew an expired account without losing names or pairing', async () => {
    const saved = f.readConfig().platforms[1];
    f.simulate({ unavailable: true });
    const retry = ui.getByRole('button', { name: 'Try again' });
    await panel.open(retry);
    await ui.getByText(/could not reach Alexa/i).waitFor();
    assert.ok(await panel.save.isDisabled());
    f.simulate({ expired: true });
    await retry.click();
    await ui.getByText(/Amazon needs you to sign in again/i).waitFor();
    f.simulate({ missingDesk: true });
    await panel.startSignIn();
    await panel.finishSignIn();
    await ui.getByText(/missing from this account/i).waitFor();
    assert.ok(await panel.save.isDisabled());
    assert.deepEqual(f.readConfig().platforms[1], saved);
    f.simulate({});
    await ui.getByRole('button', { name: 'Refresh' }).click();
    assert.equal(await panel.label('Desk').inputValue(), 'Desk Light');
    await panel.saveChanges();
    const renewed = f.readConfig().platforms[1];
    assert.notEqual(renewed.accountId, saved.accountId);
    assert.deepEqual(renewed, { ...saved, accountId: renewed.accountId });
    for (let i = 0; i < 60 && tokens().length !== 1; i++) await delay(50);
    assert.deepEqual(tokens(), ['amazon-smart-plugs-token-' + renewed.accountId + '.json']);
    const next = await startChildBridge(f, renewed);
    assert.deepEqual(next[0], switches[0]);
    assert.doesNotMatch(f.log(), /mock-sign-in|mock-csrf|example-code|must-stay-local|maplanding/);
    assert.deepEqual(f.pageErrors, []);
  });
});
