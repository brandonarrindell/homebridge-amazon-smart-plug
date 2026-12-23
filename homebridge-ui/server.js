// One process per Homebridge settings dialog. The browser gets display names,
// endpoint IDs and a reference to the sign-in. Refresh tokens stay on the host.
import { HomebridgePluginUiServer } from '@homebridge/plugin-ui-utils';
import { randomBytes } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { cleanName, discover, register, SetupError, startSignIn, validEndpoint } from './amazon.mjs';

const ALIAS = 'AmazonSmartPlugs';
const QUALIFIED = 'homebridge-amazon-smart-plug-blood.' + ALIAS;
const TTL = 10 * 60 * 1000;
const randomId = () => randomBytes(16).toString('hex');

function configuration(path) {
  const config = JSON.parse(readFileSync(path, 'utf8'));
  const blocks = (config.platforms ?? []).filter(p => [ALIAS, QUALIFIED].includes(p?.platform));
  if (blocks.length > 1) throw new SetupError('Multiple platforms', 'multiple');
  return { config, block: blocks[0] };
}

// A first install gets its own child bridge. Never regenerate an existing identity.
async function childBridge(config) {
  const used = JSON.stringify(config).toUpperCase();
  let username;
  do {
    username = '0E:' + randomBytes(5).toString('hex').match(/../g).join(':').toUpperCase();
  } while (used.includes(username));
  for (let tries = 0; tries < 10; tries++) {
    const port = await new Promise((resolve, reject) => {
      const server = createServer().once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        server.close(() => resolve(port));
      });
    });
    if (!used.includes(String(port))) return { name: 'Amazon Smart Plugs', username, port };
  }
  throw new SetupError('No available port', 'storage');
}

class SmartPlugSettings extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.handle('/open', () => this.open());
    this.handle('/sign-in', () => this.signIn());
    this.handle('/connect', data => this.connect(data));
    this.handle('/refresh', () => this.devices());
    // The UI closes the helper after its own Save or Close. A cancelled dialog
    // must never replace an existing Amazon sign-in.
    process.prependOnceListener('disconnect', () => this.cleanup());
    this.ready();
  }

  handle(path, action) {
    this.onRequest(path, async data => {
      if (this.busy) return { status: 'busy' };
      this.busy = true;
      try {
        return await action(data);
      } catch (error) {
        // The Homebridge server logs uncaught errors. Avoid forwarding Amazon
        // replies, input, file paths, or stack traces to it or to the browser.
        return { status: error instanceof SetupError ? error.reason : 'storage' };
      } finally {
        this.busy = false;
      }
    });
  }

  tokenPath(id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new SetupError('Invalid reference', 'expired');
    return join(this.homebridgeStoragePath, 'amazon-smart-plugs-token-' + id + '.json');
  }

  cleanup() {
    if (!this.draft) return;
    try {
      const { block } = configuration(this.homebridgeConfigPath);
      if (block?.accountId !== this.draft) unlinkSync(this.tokenPath(this.draft));
      else if (this.oldId && this.oldId !== this.draft) unlinkSync(this.tokenPath(this.oldId));
    } catch { /* Leave credentials untouched if the saved config cannot be verified. */ }
  }

  async open() {
    const { config, block } = configuration(this.homebridgeConfigPath);
    if (!block && !this.bridge) this.bridge = await childBridge(config);
    if (this.token) return this.devices();
    if (!block) return this.signIn();
    this.oldId = block.accountId;
    const file = this.oldId ? this.tokenPath(this.oldId)
      : block.tokenFile || join(this.homebridgeStoragePath, 'amazon-smart-plugs-token.json');
    let token;
    try {
      token = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return this.signIn();
      throw error;
    }
    if (typeof token?.refreshToken !== 'string' || !token.refreshToken.trim()) return this.signIn();
    this.token = token;
    return this.devices();
  }

  signIn() {
    const { state, url } = startSignIn();
    this.pending = { state, expires: Date.now() + TTL };
    return { status: 'sign-in', url };
  }

  async connect({ code }) {
    if (!this.pending || Date.now() >= this.pending.expires) return { status: 'restart' };
    const { state } = this.pending;
    this.pending = undefined;
    const token = await register(state, code);
    this.token = token;
    this.fresh = true;
    return this.devices();
  }

  async devices() {
    if (!this.token) return this.open();
    const plugs = (await discover(this.token)).flatMap(({ name, endpointId }) => {
      if (!validEndpoint(endpointId)) return [];
      return [{ name: cleanName(name) || 'Smart Plug', endpointId }];
    });
    if (this.fresh && plugs.length) {
      const next = randomId();
      const file = this.tokenPath(next);
      writeFileSync(file, JSON.stringify(this.token) + '\n', { mode: 0o600, flag: 'wx' });
      if (this.draft) this.cleanup();
      this.draft = next;
      this.fresh = false;
    }
    return { status: 'connected', plugs, accountId: this.draft || this.oldId, bridge: this.bridge };
  }
}

new SmartPlugSettings();
