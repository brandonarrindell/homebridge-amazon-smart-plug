// Shared harness for manual checks. This only loads the requested switch.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { HomebridgeAPI } from '../test/node_modules/homebridge/dist/api.js';

export function loadPlug(dir, tokenFile, endpointId) {
  if (!dir || !tokenFile || !endpointId) throw new Error('Provide PACKAGE_DIR TOKEN_FILE ENDPOINT_ID');
  const api = new HomebridgeAPI();
  let Platform;
  api.on('registerPlatform', (name, ctor) => { Platform = ctor; });
  createRequire(import.meta.url)(resolve(dir))(api);
  const log = Object.assign(() => {}, { info: m => console.log(m), warn: m => console.log(`WARN ${m}`) });
  const instance = new Platform(log, { tokenFile, plugs: [{ name: 'Smart Plug', endpointId }] }, api);
  let plug;
  instance.accessories(rows => { [plug] = rows; });
  if (!plug) throw new Error('Check the endpoint ID.');
  const on = plug.getServices()[1].getCharacteristic(api.hap.Characteristic.On);
  return { api, on };
}
