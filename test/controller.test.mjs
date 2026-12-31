import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';

import { SmartOneController } from '../dist/controller.js';
import { startFakeDevice } from './fakeDevice.mjs';

function quietLog() {
  const lines = [];
  const log = (...args) => lines.push(args.join(' '));
  for (const level of ['info', 'warn', 'error', 'debug', 'success']) {
    log[level] = (...args) => lines.push(`${level}: ${args.join(' ')}`);
  }
  log.lines = lines;
  return log;
}

async function withController(t, { device = {}, unitId = 2, readOnly = false } = {}) {
  const fake = await startFakeDevice(device);
  const log = quietLog();
  const controller = new SmartOneController(
    { name: 'Test', host: '127.0.0.1', port: fake.port, unitId, pollInterval: 60 },
    { readOnly, timeoutMs: 300 },
    log,
  );
  t.after(async () => {
    controller.stop();
    await fake.close();
  });
  return { fake, controller, log };
}

test('finds the single room of a standalone unit', async t => {
  const { controller } = await withController(t);
  controller.start();
  await once(controller, 'discovered');

  assert.equal(controller.serial, String(2416 * 65536 + 347));
  assert.deepEqual([...controller.rooms.keys()], ['0:0']);
  assert.equal(controller.room(0, 0).temperature, 24);
  assert.equal(controller.zones.get(0).operativeMode, 0);
});

test('follows the zone module map to rooms on other bases', async t => {
  // Zone 1 lists base 1 only (bitmap 0b10); its room sits in slot 2 of base 1.
  const { controller } = await withController(t, {
    device: {
      registers: {
        100: [0, 1, 0, 0, 1, 0b10],
        1200: [0],
        [1200 + 400 * 2 + 3260]: [2, 1, 0, 1, 0, 65526, 0, 0, 180, 2, 175],
      },
    },
  });
  controller.start();
  await once(controller, 'discovered');

  assert.deepEqual([...controller.rooms.keys()], ['1:2']);
  const room = controller.room(1, 2);
  assert.equal(room.temperature, -1);
  assert.equal(room.sensorType, 1);
});

test('writes use the documented frames', async t => {
  const { fake, controller } = await withController(t);
  controller.start();
  await once(controller, 'discovered');
  const room = controller.room(0, 0);

  await controller.setRoomManual(room, 21.5);
  await controller.setRoomAutomatic(controller.room(0, 0));
  await controller.setZoneMode(controller.zones.get(0), 2);

  assert.deepEqual(fake.writes, [
    { address: 1209, values: [2, 215] },
    { address: 1209, values: [1] },
    { address: 102, values: [2] },
  ]);
  assert.equal(controller.room(0, 0).mode, 1);
  assert.equal(controller.zones.get(0).zoneMode, 2);
});

test('read-only mode never writes', async t => {
  const { fake, controller } = await withController(t, { readOnly: true });
  controller.start();
  await once(controller, 'discovered');

  await assert.rejects(controller.setRoomManual(controller.room(0, 0), 21));
  assert.deepEqual(fake.writes, []);
});

test('a wrong unit ID reports a timeout that points at the ID', async t => {
  const { controller, log } = await withController(t, { unitId: 1 });
  controller.start();
  // A unit that never came online emits nothing on failure, so wait for the warning.
  const deadline = Date.now() + 3000;
  while (!log.lines.some(line => line.startsWith('warn:')) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }

  assert.equal(controller.online, false);
  assert.equal(controller.rooms.size, 0);
  assert.match(log.lines.find(line => line.startsWith('warn:')), /no reply .* unit 1 .*unit ID/);
});
