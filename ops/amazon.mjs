#!/usr/bin/env node
// One-time Amazon sign-in, read-only discovery and revocation for Amazon Smart Plugs.
// Only the sign-in URL and plug identifiers belong on stdout. Keep both private.
//
//   amazon.mjs setup  DIRECTORY        sign in and choose switches interactively
//   amazon.mjs start  STATE            prepare a sign-in and print Amazon's own sign-in address
//   amazon.mjs finish STATE PASTE OUT  exchange the pasted landing address for a token file
//   amazon.mjs list   TOKEN            list smart plug names and IDs. Read only.
//   amazon.mjs revoke TOKEN            deregister this sign-in at Amazon
import { cleanName, discover, landingCode, register, revoke as revokeToken, SetupError, startSignIn, validEndpoint } from '../homebridge-ui/amazon.mjs';
import fs from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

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

function start(file) {
  const { state, url } = startSignIn();
  save(file, state);
  console.log(url);
}

async function finish(file, paste, out) {
  const token = await register(load(file), landingCode(fs.readFileSync(paste, 'utf8')));
  save(out, token);
  console.log('Signed in. Token file written.');
}

async function revoke(file) {
  const status = await revokeToken(load(file));
  console.log(`Deregister: HTTP ${status}. Delete the token file once this says 200.`);
}

async function list(file) {
  const plugs = await discover(load(file));
  if (!plugs.length) console.log('No smart plugs found.');
  for (const plug of plugs) console.log(JSON.stringify(plug));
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
        save(token, await register(load(state), landingCode(landing)));
      } finally {
        fs.rmSync(state, { force: true });
      }
    }
    const plugs = (await discover(load(token))).filter(p => validEndpoint(p.endpointId));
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
