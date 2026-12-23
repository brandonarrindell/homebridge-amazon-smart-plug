// Boot the same web app as hb-service and report the installed Homebridge
// version to its IPC service. No HAP listeners or LAN advertisements are needed.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { app, HomebridgeIpcService } = await import('./node_modules/homebridge-config-ui-x/dist/main.js');
const modulePath = join(import.meta.dirname, 'node_modules/homebridge');
const pkg = JSON.parse(readFileSync(join(modulePath, 'package.json')));
(await app).get(HomebridgeIpcService).setHomebridgeVersion(pkg.version, modulePath);
