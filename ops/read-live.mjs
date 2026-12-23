// Reads the real plug once through the compiled plugin. It has no way to send a command.
//   node ops/read-live.mjs PACKAGE_DIR TOKEN_FILE ENDPOINT_ID
import { loadPlug } from './live.mjs';
const [dir, tokenFile, endpointId] = process.argv.slice(2);
const real = globalThis.fetch;
globalThis.fetch = async (url, o) => {
  if (String(o.body).includes('setEndpointFeatures')) throw new Error('read only');
  const start = performance.now();
  const r = await real(url, o);
  console.log(`${o.method} ${new URL(url).host}${new URL(url).pathname}: HTTP ${r.status}, ${Math.round(performance.now() - start)} ms`);
  return r;
};
const { api, on } = loadPlug(dir, tokenFile, endpointId);
try { console.log('On =', await on.handleGetRequest()); }
finally { api.signalShutdown(); }
