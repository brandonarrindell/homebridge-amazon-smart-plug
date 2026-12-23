// Run Homebridge's child process through plugin loading and HAP construction.
// Stop at the network boundary so this fixture never advertises a bridge.
import { BridgeService } from './node_modules/homebridge/dist/bridgeService.js';
import { household } from '../fixtures/alexa.mjs';

globalThis.fetch = household;
BridgeService.prototype.checkBridgePort = async () => {};
BridgeService.prototype.publishBridge = function () {
  const { Service, Characteristic } = this.api.hap;
  const items = this.bridge.bridgedAccessories;
  const switches = items.map(a => ({ name: a.displayName, uuid: a.UUID }));
  const on = items[0].getService(Service.Switch).getCharacteristic(Characteristic.On);
  on.handleGetRequest().then(value => process.send({ id: 'switches', switches, value }),
    () => process.send({ id: 'read-error' }));
};
await import('./node_modules/homebridge/dist/childBridgeFork.js');
