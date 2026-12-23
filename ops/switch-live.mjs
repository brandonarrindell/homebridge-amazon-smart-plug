// Changes the REAL plug's power state for five seconds and attempts to restore it.
//   node ops/switch-live.mjs --confirm-switch PACKAGE_DIR TOKEN_FILE ENDPOINT_ID
import { loadPlug } from './live.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
const [confirm, dir, tokenFile, endpointId] = process.argv.slice(2);
if (confirm !== '--confirm-switch' || !dir || !tokenFile || !endpointId) {
  console.error('This changes a real plug. Check the load first. Usage: switch-live.mjs --confirm-switch PACKAGE_DIR TOKEN_FILE ENDPOINT_ID');
  process.exit(2);
}
const { api, on } = loadPlug(dir, tokenFile, endpointId);
const before = await on.handleGetRequest();
console.log('before:', before);
try {
  await on.handleSetRequest(!before);
  console.log('after switching:', await on.handleGetRequest());
  await sleep(5000);
  console.log('5 s later:', await on.handleGetRequest());
} catch {
  process.exitCode = 1;
  console.error('Switch test failed. Attempting to restore the original state.');
} finally {
  try {
    await on.handleSetRequest(before);
    const end = await on.handleGetRequest();
    if (end !== before) throw new Error('State mismatch');
    console.log('end:', end);
  } catch {
    process.exitCode = 1;
    console.error('Could not confirm restoration. Check the plug immediately.');
  } finally { api.signalShutdown(); }
}
