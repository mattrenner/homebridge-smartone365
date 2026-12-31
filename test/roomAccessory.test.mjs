import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';

import * as hap from '@homebridge/hap-nodejs';

import { SmartOneController } from '../dist/controller.js';
import { RoomAccessory } from '../dist/roomAccessory.js';
import { startFakeDevice } from './fakeDevice.mjs';

const { OFF, COOL, AUTO } = hap.Characteristic.TargetHeatingCoolingState;
const log = Object.assign(() => undefined, { info() {}, warn() {}, error() {}, debug() {}, success() {} });

/** A RoomAccessory for room (0, 0) of a fake unit, driven the way HomeKit drives it. */
async function thermostatFor(t, registers = {}) {
  const fake = await startFakeDevice({ registers });
  const controller = new SmartOneController(
    { name: 'Test', host: '127.0.0.1', port: fake.port, unitId: 2, pollInterval: 60 },
    { readOnly: false, timeoutMs: 300 },
    log,
  );
  t.after(async () => {
    controller.stop();
    await fake.close();
  });
  controller.start();
  await once(controller, 'discovered');

  const accessory = new hap.Accessory('Test', hap.uuid.generate(`test-${fake.port}`));
  accessory.context = { kind: 'room', serial: controller.serial, controllerKey: controller.key, baseId: 0, roomId: 0 };
  const platform = { api: { hap }, log, options: { dewpointSensor: true } };
  new RoomAccessory(platform, accessory, controller);
  const target = accessory.getService(hap.Service.Thermostat).getCharacteristic(hap.Characteristic.TargetHeatingCoolingState);
  return { fake, controller, target };
}

test('a room alone in its zone turns off through the zone mode', async t => {
  const { fake, controller, target } = await thermostatFor(t);
  assert.deepEqual(target.props.validValues, [OFF, COOL, AUTO]);

  await target.handleSetRequest(OFF);
  assert.equal(target.value, OFF);

  // Back on: the zone returns home first; the room was already automatic.
  await target.handleSetRequest(AUTO);
  assert.equal(controller.zones.get(0).zoneMode, 0);
  assert.deepEqual(fake.writes, [
    { address: 102, values: [1] },
    { address: 102, values: [0] },
  ]);
});

test('a room sharing its zone is never offered OFF', async t => {
  // A second populated room in zone 0, in slot 1 of base 0.
  const { fake, target } = await thermostatFor(t, { 1600: [1, 0, 0, 1, 0, 210, 0, 0, 200, 1, 200] });
  assert.deepEqual(target.props.validValues, [COOL, AUTO]);

  await assert.rejects(target.handleSetRequest(OFF));
  assert.deepEqual(fake.writes, []);
});
