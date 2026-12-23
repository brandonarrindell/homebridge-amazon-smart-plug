#!/usr/bin/env node
// One-time Amazon sign-in, read-only discovery and revocation for Amazon Smart Plugs.
// Only the sign-in URL and plug identifiers belong on stdout. Keep both private.
//
//   amazon.mjs setup  DIRECTORY        sign in and choose switches interactively
//   amazon.mjs start  STATE            prepare a sign-in and print Amazon's own sign-in address
//   amazon.mjs finish STATE PASTE OUT  exchange the pasted landing address for a token file
//   amazon.mjs list   TOKEN            list smart plug names and IDs. Read only.
//   amazon.mjs revoke TOKEN            deregister this sign-in at Amazon
import crypto from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

const AGENT = 'AmazonWebView/Amazon Alexa/2.2.651540.0/iOS/18.3.1/iPhone';
const APP_VERSION = '2.2.651540.0';
const TYPE = 'A2IVLV5VM2W81';
const NAME = 'Homebridge Amazon Smart Plugs';
class SetupError extends Error {}
const fail = text => { throw new SetupError(text); };
const save = (file, data) => {
  const part = `${file}.part`;
  fs.writeFileSync(part, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(part, file);
};
const load = file => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { fail('Cannot read the sign-in file as JSON.'); }
};
const call = async (label, url, options) => {
  let reply;
  try { reply = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20000), ...options }); }
  catch (e) { fail(`${label}: no answer (${e.name})`); }
  const text = await reply.text();
  let body;
  try { body = JSON.parse(text); } catch { /* reported by status */ }
  return { status: reply.status, body, cookies: reply.headers.getSetCookie() };
};

function start(file) {
  const serial = crypto.randomBytes(16).toString('hex').toUpperCase();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const client = Buffer.from(`${serial}#${TYPE}`).toString('hex');
  save(file, { serial, verifier, client });
  const q = new URLSearchParams({
    'openid.return_to': 'https://www.amazon.com/ap/maplanding',
    'openid.assoc_handle': 'amzn_dp_project_dee_ios',
    'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
    pageId: 'amzn_dp_project_dee_ios',
    accountStatusPolicy: 'P1',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.mode': 'checkid_setup',
    'openid.ns.oa2': 'http://www.amazon.com/ap/ext/oauth/2',
    'openid.oa2.client_id': `device:${client}`,
    'openid.ns.pape': 'http://specs.openid.net/extensions/pape/1.0',
    'openid.oa2.response_type': 'code',
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.pape.max_auth_age': '0',
    'openid.oa2.scope': 'device_auth_access',
    'openid.oa2.code_challenge_method': 'S256',
    'openid.oa2.code_challenge': crypto.createHash('sha256').update(verifier).digest('base64url'),
    language: 'en_US',
  });
  console.log(`https://www.amazon.com/ap/signin?${q}`);
}

async function finish(file, paste, out) {
  await register(file, fs.readFileSync(paste, 'utf8'), out);
}

async function register(file, landing, out) {
  const { serial, verifier, client } = load(file);
  let code;
  try {
    const u = new URL(landing.trim());
    if (u.origin === 'https://www.amazon.com' && u.pathname === '/ap/maplanding') code = u.searchParams.get('openid.oa2.authorization_code');
  } catch { /* reported below */ }
  if (!code) fail('The pasted text is not the Amazon landing address with a sign-in code.');
  const r = await call('Register', 'https://api.amazon.com/auth/register', {
    method: 'POST',
    headers: { 'User-Agent': AGENT, 'Content-Type': 'application/json', Accept: 'application/json', 'Accept-Language': 'en-US',
      'x-amzn-identity-auth-domain': 'api.amazon.com' },
    body: JSON.stringify({
      requested_extensions: ['device_info', 'customer_info'],
      cookies: { website_cookies: [], domain: '.amazon.com' },
      registration_data: { domain: 'Device', app_version: APP_VERSION, device_type: TYPE,
        device_name: `%FIRST_NAME%'s%DUPE_STRATEGY_1ST%${NAME}`, os_version: '18.3.1', device_serial: serial,
        device_model: 'iPhone', app_name: NAME, software_version: '1' },
      auth_data: { client_id: client, authorization_code: code, code_verifier: verifier, code_algorithm: 'SHA-256', client_domain: 'DeviceLegacy' },
      user_context_map: { frc: crypto.randomBytes(313).toString('base64') },
      requested_token_type: ['bearer', 'mac_dms', 'website_cookies'],
    }),
  });
  const token = r.body?.response?.success?.tokens?.bearer?.refresh_token;
  if (r.status !== 200 || typeof token !== 'string' || !token) fail(`Register: HTTP ${r.status}, no token`);
  save(out, { version: 1, domain: 'amazon.com', refreshToken: token, registeredAt: new Date().toISOString() });
  console.log('Signed in. Token file written.');
}

const form = data => ({ method: 'POST',
  headers: { 'User-Agent': AGENT, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'Accept-Language': 'en-US',
    'x-amzn-identity-auth-domain': 'api.amazon.com' },
  body: new URLSearchParams(data) });

async function session(token) {
  const r = await call('Exchange', 'https://www.amazon.com/ap/exchangetoken/cookies', form({
    'di.os.name': 'iOS', app_version: APP_VERSION, domain: '.amazon.com', source_token: token.refreshToken,
    requested_token_type: 'auth_cookies', source_token_type: 'refresh_token', 'di.hw.version': 'iPhone',
    'di.sdk.version': '6.12.4', app_name: NAME, 'di.os.version': '16.6' }));
  const list = r.body?.response?.tokens?.cookies?.['.amazon.com'];
  if (!Array.isArray(list) || !list.length) fail(`Exchange: HTTP ${r.status}, no cookies`);
  const jar = new Map(list.map(c => [c.Name, c.Value]));
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  for (const path of ['/api/language', '/spa/index.html', '/api/devices-v2/device?cached=false']) {
    const c = await call('CSRF', `https://alexa.amazon.com${path}`, { headers: { 'User-Agent': AGENT, Cookie: cookie(), Accept: '*/*',
      Referer: 'https://alexa.amazon.com/spa/index.html', Origin: 'https://alexa.amazon.com' } });
    for (const line of c.cookies) {
      const m = /^([^=]+)=([^;]*)/.exec(line);
      if (m) jar.set(m[1], m[2]);
    }
    if (jar.has('csrf')) break;
  }
  return (label, method, path, data) => call(label, `https://alexa.amazon.com${path}`, { method,
    headers: { 'User-Agent': AGENT, Cookie: cookie(), csrf: jar.get('csrf') ?? '', Accept: 'application/json; charset=utf-8',
      'Accept-Language': 'en-US', 'Content-Type': 'application/json; charset=utf-8',
      Referer: 'https://alexa.amazon.com/spa/index.html', Origin: 'https://alexa.amazon.com' },
    body: data && JSON.stringify(data) });
}

async function discover(file) {
  const api = await session(load(file));
  // A household can also contain cameras, locks and other people's devices.
  // Request only enough information to select the plug. Never dump a raw response.
  const q = `query { endpoints { items { id friendlyName displayCategories { primary { value } }
    legacyAppliance { applianceTypes } } } }`;
  const r = await api('Endpoints', 'POST', '/nexus/v1/graphql', { query: q });
  const items = r.body?.data?.endpoints?.items;
  if (r.status !== 200 || !Array.isArray(items) || r.body?.errors?.length) {
    fail(`Endpoints: HTTP ${r.status}, could not list plugs`);
  }
  const plugs = items.filter(i => {
    const types = i.legacyAppliance?.applianceTypes ?? [];
    return [...types, i.displayCategories?.primary?.value].some(t => /^(SMART[_ ]?)?PLUG$/i.test(t));
  });
  const unique = new Map();
  for (const { friendlyName, id } of plugs) {
    if (typeof id === 'string' && !unique.has(id)) unique.set(id, { name: friendlyName, endpointId: id });
  }
  return [...unique.values()];
}

async function list(file) {
  const plugs = await discover(file);
  if (!plugs.length) console.log('No smart plugs found.');
  for (const plug of plugs) console.log(JSON.stringify(plug));
}

async function revoke(file) {
  const r = await call('Token', 'https://api.amazon.com/auth/token', form({ app_name: NAME, app_version: APP_VERSION,
    'di.sdk.version': '6.12.4', source_token: load(file).refreshToken, package_name: 'com.amazon.echo', 'di.hw.version': 'iPhone',
    platform: 'iOS', requested_token_type: 'access_token', source_token_type: 'refresh_token', 'di.os.name': 'iOS',
    'di.os.version': '16.6', current_version: '6.12.4' }));
  if (!r.body?.access_token) fail(`Token: HTTP ${r.status}, no token`);
  const d = await call('Deregister', 'https://api.amazon.com/auth/deregister', { method: 'POST',
    headers: { Authorization: `Bearer ${r.body.access_token}`, 'Content-Type': 'application/json', 'User-Agent': AGENT },
    body: '{"deregister_all_existing_accounts":false}' });
  console.log(`Deregister: HTTP ${d.status}. Delete the token file once this says 200.`);
}

// Suppress the terminal's echo and keep the landing address out of shell history.
// The async iterator also supports a pipe, without losing lines pasted together.
function prompt() {
  let hidden = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (hidden) done();
      else process.stdout.write(chunk, encoding, done);
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: !!process.stdin.isTTY, historySize: 0 });
  const lines = rl[Symbol.asyncIterator]();
  rl.on('SIGINT', () => rl.close());
  return {
    async ask(label, secret = false) {
      hidden = secret;
      process.stdout.write(label);
      const answer = await lines.next();
      hidden = false;
      if (secret || !process.stdin.isTTY) console.log();
      if (answer.done) fail('Setup cancelled. No plug selection was saved.');
      return answer.value.trim();
    },
    close() { rl.close(); },
  };
}

function selection(text, size) {
  if (text.toLowerCase() === 'all') return Array.from({ length: size }, (_, i) => i);
  if (!/^\d+(?:\s*,\s*\d+)*$/.test(text)) return [];
  const rows = text.split(',').map(n => Number(n) - 1);
  return rows.some(n => n < 0 || n >= size) ? [] : [...new Set(rows)];
}

const cleanName = name => typeof name === 'string' ? name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim() : '';

async function setup(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    fail('Choose a private directory you own. Create one with mktemp -d.');
  }
  const token = join(dir, 'token.json');
  const state = join(dir, 'state.json');
  const ui = prompt();
  try {
    if (!fs.existsSync(token)) {
      console.log('Sign in on Amazon.com using the link below. Keep the link and the final address private.');
      start(state);
      try {
        const landing = await ui.ask('After sign-in, paste the full final Amazon address here, even if the page says 404 (input hidden): ', true);
        await register(state, landing, token);
      } finally {
        fs.rmSync(state, { force: true });
      }
    }
    const plugs = (await discover(token)).filter(p => /^amzn1\.alexa\.endpoint\.[a-zA-Z0-9.-]{9,107}$/.test(p.endpointId));
    if (!plugs.length) fail('No supported plugs found. Check the Alexa account and that each plug is set up in Alexa.');
    console.log('\nAvailable plugs');
    for (const [i, p] of plugs.entries()) {
      const label = cleanName(p.name) || 'Smart Plug';
      console.log(`  ${i + 1}. ${label}  (ID ending in ${p.endpointId.slice(-6)})`);
    }
    let chosen;
    do {
      chosen = selection(await ui.ask('Which plugs should appear in Apple Home? Enter numbers separated by commas, or all: '), plugs.length);
      if (!chosen.length) console.log('Choose at least one number from the list.');
    } while (!chosen.length);
    if (chosen.length > 149) fail('Choose up to 149 plugs per bridge.');
    const namesFile = join(dir, 'names.json');
    const saved = fs.existsSync(namesFile) ? load(namesFile) : {};
    const rows = [];
    for (const i of chosen) {
      const plug = plugs[i];
      const suggested = cleanName(saved[plug.endpointId]) || cleanName(plug.name) || `Smart Plug ${i + 1}`;
      let name = '';
      do {
        name = cleanName(await ui.ask(`Switch name for plug ${i + 1} [${suggested}]: `)) || suggested;
        if (Buffer.byteLength(name) > 64) console.log('Choose a shorter name (up to 64 UTF-8 bytes).');
      } while (Buffer.byteLength(name) > 64);
      rows.push({ name, endpointId: plug.endpointId });
    }
    save(join(dir, 'plugs.json'), rows);
    console.log(`Saved ${rows.length} switch${rows.length === 1 ? '' : 'es'} in plugs.json. No devices were switched.`);
  } finally {
    ui.close();
  }
}

const [op, ...args] = process.argv.slice(2);
const commands = { setup: [setup, 1], start: [start, 1], finish: [finish, 3], list: [list, 1], revoke: [revoke, 1] };
const run = Object.hasOwn(commands, op) && commands[op];
try {
  if (!run || args.length !== run[1]) fail('Usage: amazon.mjs setup DIRECTORY | start STATE | finish STATE PASTE OUT | list TOKEN | revoke TOKEN');
  await run[0](...args);
} catch (error) {
  console.error(error instanceof SetupError ? error.message : 'Could not complete the request. Check the input files and try again.');
  process.exitCode = 1;
}
