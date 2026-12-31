import { EventEmitter } from 'node:events';
import type { Logging } from 'homebridge';

import { ModbusConnection } from './modbus.js';
import {
  basesInMap,
  describeSensorErrors,
  encodeTemperature,
  MAX_ZONES,
  parseRoom,
  parseSystem,
  parseZone,
  ROOM_LENGTH,
  ROOM_OFFSET,
  roomAddress,
  RoomMode,
  type RoomState,
  ROOMS_PER_BASE,
  SYSTEM_BLOCK,
  SYSTEM_LENGTH,
  ZONE_LENGTH,
  ZONE_OFFSET,
  zoneAddress,
  ZoneMode,
  type ZoneState,
} from './registers.js';

export interface ControllerConfig {
  name?: string;
  host: string;
  port: number;
  unitId: number;
  /** Seconds between polls. */
  pollInterval: number;
}

export interface ControllerOptions {
  readOnly: boolean;
  timeoutMs: number;
}

const REFRESH_AFTER_WRITE_MS = 1_500;

/**
 * Owns one SmartOne365 unit: finds its rooms, polls them, and writes to them.
 *
 * Events: 'discovered' after each enumeration (startup and after every reconnect),
 * 'update' after each poll and whenever the online state or a value changes.
 */
export class SmartOneController extends EventEmitter {
  readonly key: string;
  serial?: string;
  online = false;
  readonly rooms = new Map<string, RoomState>();
  readonly zones = new Map<number, ZoneState>();

  private readonly connection: ModbusConnection;
  private enumeratedGeneration = -1;
  private timer?: NodeJS.Timeout;
  private polling = false;
  private refreshRequested = false;
  private stopped = false;
  private lastError?: string;

  constructor(
    readonly config: ControllerConfig,
    private readonly options: ControllerOptions,
    private readonly log: Logging,
  ) {
    super();
    this.key = `${config.host}:${config.port}:${config.unitId}`;
    this.connection = new ModbusConnection({
      host: config.host,
      port: config.port,
      unitId: config.unitId,
      timeoutMs: options.timeoutMs,
    });
  }

  static roomKey(baseId: number, roomId: number): string {
    return `${baseId}:${roomId}`;
  }

  get name(): string {
    return this.config.name ?? this.serial ?? this.key;
  }

  get readOnly(): boolean {
    return this.options.readOnly;
  }

  room(baseId: number, roomId: number): RoomState | undefined {
    return this.rooms.get(SmartOneController.roomKey(baseId, roomId));
  }

  start(): void {
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.connection.close();
  }

  /** Room mode 1. */
  async setRoomAutomatic(room: RoomState): Promise<void> {
    const address = roomAddress(room.baseId, room.roomId) + ROOM_OFFSET.mode;
    await this.write(`room ${room.roomId} mode automatic (FC06 ${address} = 1)`, () =>
      this.connection.writeRegister(address, RoomMode.Automatic),
    );
    this.updateRoom(room, { mode: RoomMode.Automatic });
  }

  /** Room mode 2 with a manual temperature, in one FC16 write since +10 only applies in mode 2. */
  async setRoomManual(room: RoomState, celsius: number): Promise<void> {
    const address = roomAddress(room.baseId, room.roomId) + ROOM_OFFSET.mode;
    const values = [RoomMode.Manual, encodeTemperature(celsius)];
    await this.write(`room ${room.roomId} manual ${celsius.toFixed(1)}°C (FC16 ${address} = [${values}])`, () =>
      this.connection.writeRegisters(address, values),
    );
    this.updateRoom(room, { mode: RoomMode.Manual, manualTarget: celsius });
  }

  async setZoneMode(zone: ZoneState, mode: number): Promise<void> {
    const address = zoneAddress(zone.zoneId) + ZONE_OFFSET.zoneMode;
    const label = Object.keys(ZoneMode).find(k => ZoneMode[k as keyof typeof ZoneMode] === mode) ?? mode;
    await this.write(`zone ${zone.zoneId} mode ${label} (FC06 ${address} = ${mode})`, () =>
      this.connection.writeRegister(address, mode),
    );
    const current = this.zones.get(zone.zoneId);
    if (current) {
      current.zoneMode = mode;
    }
    this.changed();
  }

  /** Applies a written value to the latest polled state, which may be a newer object. */
  private updateRoom(room: RoomState, values: Partial<RoomState>): void {
    const current = this.room(room.baseId, room.roomId);
    if (current) {
      Object.assign(current, values);
    }
    this.changed();
  }

  private async write(description: string, send: () => Promise<void>): Promise<void> {
    if (this.options.readOnly) {
      throw new Error(`read-only mode, not writing ${description}`);
    }
    this.log.info(`${this.name}: writing ${description}`);
    try {
      await send();
    } catch (error) {
      this.log.error(`${this.name}: write failed, ${description}: ${message(error)}`);
      throw error;
    }
  }

  /** Publishes a local change now and confirms it with a poll shortly after. */
  private changed(): void {
    this.emit('update');
    this.refreshRequested = true;
    if (!this.polling) {
      this.schedule(REFRESH_AFTER_WRITE_MS);
    }
  }

  private schedule(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), delayMs);
  }

  private async tick(): Promise<void> {
    if (this.polling || this.stopped) {
      return;
    }
    this.polling = true;
    this.refreshRequested = false;
    try {
      if (!this.serial || this.connection.generation !== this.enumeratedGeneration) {
        await this.enumerate();
      } else {
        await this.poll();
      }
      if (this.lastError) {
        this.log.info(`${this.name}: connection restored`);
        this.lastError = undefined;
      }
      this.online = true;
      this.emit('update');
    } catch (error) {
      const text = message(error);
      if (text !== this.lastError) {
        this.log.warn(`${this.name}: ${text}`);
        this.lastError = text;
      } else {
        this.log.debug(`${this.name}: ${text}`);
      }
      if (this.online) {
        this.online = false;
        this.emit('update');
      }
    } finally {
      this.polling = false;
      this.schedule(this.refreshRequested ? REFRESH_AFTER_WRITE_MS : this.config.pollInterval * 1000);
    }
  }

  /** System block → zones → bases from each zone's module bitmap → populated room slots. */
  private async enumerate(): Promise<void> {
    const system = parseSystem(await this.connection.readHoldingRegisters(SYSTEM_BLOCK, SYSTEM_LENGTH));
    const generation = this.connection.generation;
    if (this.serial && this.serial !== system.serial) {
      this.log.warn(`${this.name}: serial changed from ${this.serial} to ${system.serial}; a different unit answers at ${this.key}`);
    }

    const zoneCount = Math.min(Math.max(system.zoneCount, 1), MAX_ZONES);
    const zones: ZoneState[] = [];
    for (let z = 0; z < zoneCount; z++) {
      zones.push(parseZone(await this.connection.readHoldingRegisters(zoneAddress(z), ZONE_LENGTH)));
    }

    // A standalone unit leaves its base block zeroed, so the bitmap is the only source of
    // bases; fall back to base 0 when no zone lists any module.
    const bases = [...new Set(zones.flatMap(zone => basesInMap(zone.moduleMap)))].sort();
    if (bases.length === 0) {
      bases.push(0);
    }

    const rooms: RoomState[] = [];
    for (const baseId of bases) {
      for (let roomId = 0; roomId < ROOMS_PER_BASE; roomId++) {
        const room = parseRoom(baseId, roomId, await this.connection.readHoldingRegisters(roomAddress(baseId, roomId), ROOM_LENGTH));
        if (room) {
          rooms.push(room);
        }
      }
    }

    this.serial = system.serial;
    this.zones.clear();
    zones.forEach((zone, z) => this.zones.set(z, { ...zone, zoneId: z }));
    this.rooms.clear();
    for (const room of rooms) {
      this.rooms.set(SmartOneController.roomKey(room.baseId, room.roomId), room);
      this.reportSensorErrors(room, 0);
    }
    this.enumeratedGeneration = generation;

    const roomList = rooms.map(r => `base ${r.baseId} room ${r.roomId}`).join(', ') || 'none';
    this.log.info(`${this.name}: unit ${system.serial}, ${zones.length} zone(s), rooms: ${roomList}`);
    this.emit('discovered');
  }

  private async poll(): Promise<void> {
    for (const [z, previous] of this.zones) {
      const zone = { ...parseZone(await this.connection.readHoldingRegisters(zoneAddress(z), ZONE_LENGTH)), zoneId: z };
      if (zone.operativeMode !== previous.operativeMode || zone.zoneMode !== previous.zoneMode) {
        this.log.debug(`${this.name}: zone ${z} operative ${previous.operativeMode}→${zone.operativeMode}, mode ${previous.zoneMode}→${zone.zoneMode}`);
      }
      this.zones.set(z, zone);
    }
    for (const [key, previous] of this.rooms) {
      const regs = await this.connection.readHoldingRegisters(roomAddress(previous.baseId, previous.roomId), ROOM_LENGTH);
      const room = parseRoom(previous.baseId, previous.roomId, regs);
      if (!room) {
        // The slot emptied; enumerate again on the next tick.
        this.enumeratedGeneration = -1;
        continue;
      }
      this.reportSensorErrors(room, previous.sensorErrors);
      this.rooms.set(key, room);
    }
  }

  private reportSensorErrors(room: RoomState, previousMask: number): void {
    if (room.sensorErrors === previousMask) {
      return;
    }
    const errors = describeSensorErrors(room.sensorErrors);
    if (errors.length) {
      this.log.warn(`${this.name}: room ${room.roomId} sensor reports ${errors.join(', ')}`);
    } else {
      this.log.info(`${this.name}: room ${room.roomId} sensor errors cleared`);
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
