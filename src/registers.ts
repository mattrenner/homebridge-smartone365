/**
 * SmartOne365 (Eurotherm SmartComfort365) Modbus register map.
 *
 * All values are FC03 holding registers, big-endian uint16. Temperatures are 0.1 °C,
 * with values above 60000 meaning negative (subtract 65536).
 */

export const MAX_READ_COUNT = 125;

export const SYSTEM_BLOCK = 50;
export const SYSTEM_LENGTH = 10;
export const REG_ZONE_COUNT = 59;

export const ZONE_BASE = 100;
export const ZONE_STRIDE = 130;
export const ZONE_LENGTH = 6;
export const MAX_ZONES = 8;

export const ROOM_BASE = 1200;
export const ROOM_STRIDE = 400;
export const BASE_STRIDE = 3260;
export const ROOM_LENGTH = 11;
export const MAX_BASES = 8;
export const ROOMS_PER_BASE = 8;

export const ZONE_OFFSET = { operativeMode: 1, zoneMode: 2 } as const;
export const ROOM_OFFSET = { mode: 9, manualTemperature: 10 } as const;

export const OperativeMode = { Cooling: 0, Heating: 1 } as const;

export const ZoneMode = { Home: 0, Off: 1, Away: 2, Holiday: 3 } as const;

/** Room modes. Only Automatic and Manual are writable. */
export const RoomMode = {
  Off: 0,
  Automatic: 1,
  Manual: 2,
  ManualTemporary: 3,
  Party: 4,
  EarlyBird: 5,
  Goodnight: 6,
} as const;

export const SensorType = { TemperatureOnly: 1, TemperatureHumidity: 2 } as const;

export const SENSOR_ERRORS: ReadonlyArray<[number, string]> = [
  [1, 'sensor disconnected'],
  [8, 'condensation alarm'],
  [16, 'high humidity (cooling inhibited)'],
  [32, 'temperature error'],
  [64, 'humidity error'],
  [256, 'humidity off scale'],
  [512, 'replace batteries'],
];

/** Zone id is 0-7 (the zone block's +0 and the room block's +2). */
export function zoneAddress(zoneId: number): number {
  return ZONE_BASE + ZONE_STRIDE * zoneId;
}

/** Base id is 0-7, room id is 0-7 within its base. */
export function roomAddress(baseId: number, roomId: number): number {
  return ROOM_BASE + ROOM_STRIDE * roomId + BASE_STRIDE * baseId;
}

export function decodeTemperature(raw: number): number {
  return (raw > 60000 ? raw - 65536 : raw) / 10;
}

export function encodeTemperature(celsius: number): number {
  return Math.round(celsius * 10) & 0xffff;
}

export function describeSensorErrors(mask: number): string[] {
  return SENSOR_ERRORS.filter(([bit]) => (mask & bit) !== 0).map(([, text]) => text);
}

export interface SystemInfo {
  serial: string;
  zoneCount: number;
}

export interface ZoneState {
  zoneId: number;
  operativeMode: number;
  zoneMode: number;
  moduleCount: number;
  moduleMap: number;
}

export interface RoomState {
  baseId: number;
  roomId: number;
  zoneId: number;
  sensorType: number;
  sensorErrors: number;
  temperature: number;
  humidity: number;
  dewpoint: number;
  scheduleTarget: number;
  mode: number;
  manualTarget: number;
}

export function parseSystem(regs: number[]): SystemInfo {
  const serial = ((regs[0] << 16) | regs[1]) >>> 0;
  return { serial: String(serial), zoneCount: regs[REG_ZONE_COUNT - SYSTEM_BLOCK] };
}

export function parseZone(regs: number[]): ZoneState {
  return {
    zoneId: regs[0],
    operativeMode: regs[1],
    zoneMode: regs[2],
    moduleCount: regs[4],
    moduleMap: regs[5],
  };
}

/**
 * Parses the room block read from slot (baseId, roomId). The slot address identifies the
 * room; the block's own id registers are not trusted for that. Returns undefined for an
 * empty slot (sensor type not 1 or 2).
 */
export function parseRoom(baseId: number, roomId: number, regs: number[]): RoomState | undefined {
  const sensorType = regs[3];
  if (sensorType !== SensorType.TemperatureOnly && sensorType !== SensorType.TemperatureHumidity) {
    return undefined;
  }
  return {
    baseId,
    roomId,
    zoneId: regs[2],
    sensorType,
    sensorErrors: regs[4],
    temperature: decodeTemperature(regs[5]),
    humidity: regs[6],
    dewpoint: decodeTemperature(regs[7]),
    scheduleTarget: decodeTemperature(regs[8]),
    mode: regs[9],
    manualTarget: decodeTemperature(regs[10]),
  };
}

/**
 * The temperature the room is actually aiming for. In manual mode the device uses the
 * manual temperature (+10); in every other mode +8 holds the current target.
 */
export function effectiveTarget(room: RoomState): number {
  return room.mode === RoomMode.Manual ? room.manualTarget : room.scheduleTarget;
}

/** Bases listed in a zone's module bitmap: bit n means base n. */
export function basesInMap(moduleMap: number): number[] {
  const bases: number[] = [];
  for (let b = 0; b < MAX_BASES; b++) {
    if (moduleMap & (1 << b)) {
      bases.push(b);
    }
  }
  return bases;
}
