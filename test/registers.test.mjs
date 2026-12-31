import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  decodeTemperature,
  effectiveTarget,
  encodeTemperature,
  parseRoom,
  parseSystem,
  roomAddress,
  zoneAddress,
} from '../dist/registers.js';

test('temperatures above 60000 are negative tenths', () => {
  assert.equal(decodeTemperature(240), 24);
  assert.equal(decodeTemperature(60000), 6000);
  assert.equal(decodeTemperature(65526), -1);
  assert.equal(encodeTemperature(-1), 65526);
  assert.equal(encodeTemperature(21.5), 215);
});

test('block addresses follow the vendor strides', () => {
  assert.equal(zoneAddress(0), 100);
  assert.equal(zoneAddress(1), 230);
  assert.equal(roomAddress(0, 0), 1200);
  assert.equal(roomAddress(0, 1), 1600);
  assert.equal(roomAddress(1, 0), 4460);
  assert.equal(roomAddress(2, 3), 1200 + 1200 + 6520);
});

test('serial combines the hi and lo words', () => {
  const regs = [2416, 347, 20, 58, 31, 12, 2026, 1024, 0, 1];
  assert.deepEqual(parseSystem(regs), { serial: String(2416 * 65536 + 347), zoneCount: 1 });
});

test('room parsing reads the live test unit and skips empty slots', () => {
  const live = [0, 0, 0, 2, 0, 240, 58, 162, 195, 1, 200];
  assert.deepEqual(parseRoom(0, 0, live), {
    baseId: 0,
    roomId: 0,
    zoneId: 0,
    sensorType: 2,
    sensorErrors: 0,
    temperature: 24,
    humidity: 58,
    dewpoint: 16.2,
    scheduleTarget: 19.5,
    mode: 1,
    manualTarget: 20,
  });
  assert.equal(parseRoom(0, 1, new Array(11).fill(0)), undefined);
});

test('target comes from +8 except in manual mode, where it is +10', () => {
  const room = parseRoom(0, 0, [0, 0, 0, 2, 0, 240, 58, 162, 195, 1, 200]);
  assert.equal(effectiveTarget(room), 19.5);
  assert.equal(effectiveTarget({ ...room, mode: 2 }), 20);
  // Manual temporary is driven by the device, which reports it in +8.
  assert.equal(effectiveTarget({ ...room, mode: 3 }), 19.5);
});
