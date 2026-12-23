// A disposable, loopback-only Homebridge UI. Serve the real npm archive without publishing.
import { spawn } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '../..');
const read = file => JSON.parse(fs.readFileSync(file));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

export async function start() {
  const platform = process.platform + '-' + process.arch;
  const manifest = read(join(root, 'out', platform, 'package.json'));
  const { name, version } = manifest;
  if (manifest.os[0] !== process.platform || manifest.cpu[0] !== process.arch) throw Error('Build the plugin for this host.');
  const archive = fs.readFileSync(join(root, 'out', name + '-' + version + '.tgz'));
  const folder = fs.mkdtempSync(join(tmpdir(), 'plugs-ui-'));
  const storage = join(folder, 'storage');
  const configPath = join(storage, 'config.json');
  const mod = join(storage, 'node_modules');
  const metadataFile = join(folder, 'registry.json');
  const scenario = join(folder, 'alexa.json');
  const simulate = options => write(scenario, options);
  simulate({});
  const prefix = join(folder, 'prefix');
  fs.mkdirSync(mod, { recursive: true });
  fs.mkdirSync(join(prefix, 'lib/node_modules'), { recursive: true });
  const downloads = [];
  const registry = createServer((req, res) => {
    if (req.url === '/' + name) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(fs.readFileSync(metadataFile));
    } else if (req.url === '/plugin.tgz') {
      downloads.push(req.url);
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(archive);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  const registryUrl = 'http://127.0.0.1:' + await listen(registry);
  const now = new Date().toISOString();
  const item = { ...manifest, date: now, links: {}, maintainers: [],
    dist: { tarball: registryUrl + '/plugin.tgz', integrity: 'sha512-' + createHash('sha512').update(archive).digest('base64') } };
  write(metadataFile, { ...item, 'dist-tags': { latest: version }, time: { modified: now },
    versions: { [version]: item } });
  const probe = createServer();
  const port = await listen(probe);
  probe.close();
  await once(probe, 'close');
  const origin = 'http://127.0.0.1:' + port;
  const pin = String(randomInt(10000000, 100000000)).replace(/(\d{3})(\d{2})(\d{3})/, '$1-$2-$3');
  write(configPath, { bridge: { name: 'Test Homebridge', username: '0E:00:00:00:00:01', pin, port: 51826 }, accessories: [], platforms: [
    { platform: 'config', name: 'Config', host: '127.0.0.1', port, auth: 'none', theme: 'purple' },
  ] });
  write(join(storage, 'auth.json'), [{ id: 1, username: 'fixture', name: 'Homebridge Test', admin: true }]);
  write(join(storage, 'package.json'), { name: 'test-homebridge', private: true, dependencies: {} });
  const ui = join(import.meta.dirname, 'homebridge.js');
  const mock = pathToFileURL(join(import.meta.dirname, 'mock-services.mjs')).href;
  const proc = spawn(process.execPath, [ui], {
    cwd: storage,
    env: {
      HOME: folder, PATH: process.env.PATH, TMPDIR: folder, LANG: 'en_US.UTF-8',
      UIX_STORAGE_PATH: storage, UIX_CONFIG_PATH: configPath, UIX_CUSTOM_PLUGIN_PATH: mod, UIX_LOG_NO_TIMESTAMPS: '1',
      // The test user owns storage. Package mode keeps Linux installs unprivileged.
      HOMEBRIDGE_APT_PACKAGE: process.platform === 'linux' ? '1' : '0', HOMEBRIDGE_CONFIG_UI_TERMINAL: '0',
      NODE_OPTIONS: '--import=' + mock, UIX_STRICT_PLUGIN_RESOLUTION: '1',
      TEST_REGISTRY_JSON: metadataFile, TEST_ALEXA_SCENARIO: scenario,
      npm_config_registry: registryUrl, npm_config_prefix: prefix,
      npm_config_cache: join(folder, 'npm-cache'), npm_config_userconfig: join(folder, 'npmrc'),
      npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_ignore_scripts: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', chunk => { output += chunk; });
  proc.stderr.on('data', chunk => { output += chunk; });
  let browser;
  async function close() {
    await browser?.close();
    if (proc.exitCode === null && proc.signalCode === null) {
      const done = once(proc, 'exit');
      proc.kill();
      const timer = setTimeout(() => proc.kill('SIGKILL'), 4000);
      await done;
      clearTimeout(timer);
    }
    registry.close();
    fs.rmSync(folder, { force: true, recursive: true });
  }
  try {
    for (let n = 0; ; n++) {
      if (proc.exitCode !== null || n >= 150) throw Error('The disposable Homebridge UI failed to start.');
      if ((await fetch(origin).catch(() => null))?.ok) break;
      await delay(100);
    }
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    const context = await browser.newContext({ viewport: { width: 1100, height: 830 }, locale: 'en-US' });
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      if (url.origin === 'https://www.amazon.com' && url.pathname === '/ap/signin') {
        const target = new URL(url.searchParams.get('openid.return_to'));
        target.searchParams.set('openid.oa2.authorization_code', 'example-code');
        target.searchParams.set('unused', 'must-stay-local');
        return route.fulfill({ status: 200, contentType: 'text/html',
          body: '<h1>Simulated Amazon sign-in</h1><a href="' + target.href + '">Continue</a>' });
      }
      if (url.origin === 'https://www.amazon.com' && url.pathname === '/ap/maplanding') {
        return route.fulfill({ status: 404, contentType: 'text/html', body: '<h1>404</h1>' });
      }
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const pageErrors = [];
    page.on('pageerror', e => pageErrors.push(e.name));
    await page.goto(origin + '/plugins');
    return { page, close, name, downloads, pageErrors, readConfig: () => read(configPath), storage, simulate,
      log: () => output, installPath: join(mod, name), origin };
  } catch (e) {
    await close();
    throw e;
  }
}
