import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import { type ControllerConfig, SmartOneController } from './controller.js';
import { RoomAccessory } from './roomAccessory.js';
import { ZoneAccessory } from './zoneAccessory.js';

export const PLUGIN_NAME = 'homebridge-smartone365';
export const PLATFORM_NAME = 'SmartOne365';

const DEFAULT_PORT = 502;
const DEFAULT_POLL_SECONDS = 20;
const MIN_POLL_SECONDS = 5;
const REQUEST_TIMEOUT_MS = 3_000;

export interface AccessoryContext {
  kind: 'room' | 'zone';
  /** Unit serial; with the room or zone ids it makes the accessory's UUID. */
  serial: string;
  /** host:port:unitId of the controller that last owned this accessory. */
  controllerKey: string;
  baseId?: number;
  roomId?: number;
  zoneId?: number;
}

export interface PlatformOptions {
  dewpointSensor: boolean;
  awaySwitch: boolean;
  readOnly: boolean;
}

type Handler = RoomAccessory | ZoneAccessory;

export class SmartOnePlatform implements DynamicPlatformPlugin {
  readonly options: PlatformOptions;
  private readonly controllers: SmartOneController[] = [];
  private readonly accessories = new Map<string, PlatformAccessory<AccessoryContext>>();
  private readonly handlers = new Map<string, Handler>();

  constructor(
    readonly log: Logging,
    readonly config: PlatformConfig,
    readonly api: API,
  ) {
    this.options = {
      dewpointSensor: config.dewpointSensor !== false,
      awaySwitch: config.awaySwitch !== false,
      readOnly: config.readOnly === true,
    };
    for (const entry of (config.controllers as unknown[] | undefined) ?? []) {
      const controllerConfig = parseControllerConfig(entry);
      if (typeof controllerConfig === 'string') {
        log.error(`Skipping controller ${JSON.stringify(entry)}: ${controllerConfig}`);
        continue;
      }
      this.controllers.push(
        new SmartOneController(controllerConfig, { readOnly: this.options.readOnly, timeoutMs: REQUEST_TIMEOUT_MS }, log),
      );
    }
    if (this.controllers.length === 0) {
      log.warn('No controllers configured');
    }
    if (this.options.readOnly) {
      log.info('Read-only mode: the plugin will not write to any unit');
    }

    api.on('didFinishLaunching', () => this.start());
    api.on('shutdown', () => this.controllers.forEach(controller => controller.stop()));
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory as PlatformAccessory<AccessoryContext>);
  }

  private start(): void {
    for (const controller of this.controllers) {
      // Cached accessories answer "No Response" until their unit has been read.
      for (const accessory of this.accessories.values()) {
        if (accessory.context.controllerKey === controller.key) {
          this.bind(accessory, controller);
        }
      }
      controller.on('discovered', () => this.reconcile(controller));
      controller.start();
    }
  }

  /** Creates, rebinds, and removes accessories to match what the unit reported. */
  private reconcile(controller: SmartOneController): void {
    const serial = controller.serial!;
    const wanted = new Map<string, { context: AccessoryContext; name: string }>();

    for (const room of controller.rooms.values()) {
      const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${serial}:room:${room.baseId}:${room.roomId}`);
      wanted.set(uuid, {
        context: { kind: 'room', serial, controllerKey: controller.key, baseId: room.baseId, roomId: room.roomId },
        name: roomName(controller, room.baseId, room.roomId),
      });
    }
    if (this.options.awaySwitch) {
      for (const zone of controller.zones.values()) {
        const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${serial}:zone:${zone.zoneId}`);
        wanted.set(uuid, {
          context: { kind: 'zone', serial, controllerKey: controller.key, zoneId: zone.zoneId },
          name: zoneName(controller, zone.zoneId),
        });
      }
    }

    const stale = [...this.accessories.values()].filter(
      accessory =>
        !wanted.has(accessory.UUID) && (accessory.context.serial === serial || accessory.context.controllerKey === controller.key),
    );
    if (stale.length) {
      for (const accessory of stale) {
        this.log.info(`Removing ${accessory.displayName}, no longer reported by ${controller.name}`);
        this.handlers.get(accessory.UUID)?.dispose();
        this.handlers.delete(accessory.UUID);
        this.accessories.delete(accessory.UUID);
      }
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }

    const added: PlatformAccessory<AccessoryContext>[] = [];
    for (const [uuid, { context, name }] of wanted) {
      let accessory = this.accessories.get(uuid);
      if (!accessory) {
        this.log.info(`Adding ${name}`);
        accessory = new this.api.platformAccessory<AccessoryContext>(name, uuid);
        accessory.context = context;
        this.accessories.set(uuid, accessory);
        added.push(accessory);
      } else if (accessory.context.controllerKey !== context.controllerKey) {
        this.log.info(`${accessory.displayName} moved to ${controller.key}`);
        accessory.context = context;
        this.api.updatePlatformAccessories([accessory]);
      }
      this.bind(accessory, controller);
    }
    if (added.length) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, added);
    }
  }

  private bind(accessory: PlatformAccessory<AccessoryContext>, controller: SmartOneController): void {
    const existing = this.handlers.get(accessory.UUID);
    if (existing) {
      if (existing.controller === controller) {
        return;
      }
      existing.dispose();
    }
    const handler =
      accessory.context.kind === 'zone'
        ? new ZoneAccessory(this, accessory, controller)
        : new RoomAccessory(this, accessory, controller);
    this.handlers.set(accessory.UUID, handler);
  }
}

function roomName(controller: SmartOneController, baseId: number, roomId: number): string {
  const single = controller.rooms.size === 1;
  if (!controller.config.name) {
    return `Unit ${controller.serial} Room ${roomId}`;
  }
  if (single) {
    return controller.config.name;
  }
  return baseId === 0 ? `${controller.config.name} Room ${roomId + 1}` : `${controller.config.name} Base ${baseId + 1} Room ${roomId + 1}`;
}

function zoneName(controller: SmartOneController, zoneId: number): string {
  const base = controller.config.name ?? `Unit ${controller.serial}`;
  return controller.zones.size === 1 ? `${base} Away` : `${base} Zone ${zoneId + 1} Away`;
}

/** Returns the parsed config, or a reason it is unusable. */
export function parseControllerConfig(entry: unknown): ControllerConfig | string {
  if (!entry || typeof entry !== 'object') {
    return 'not an object';
  }
  const raw = entry as Record<string, unknown>;
  if (typeof raw.host !== 'string' || raw.host.trim() === '') {
    return 'host is required';
  }
  const unitId = Number(raw.unitId);
  if (raw.unitId === undefined || !Number.isInteger(unitId) || unitId < 0 || unitId > 247) {
    return 'unitId is required (the Modbus ID set in the wall menu, 0-247)';
  }
  const port = raw.port === undefined ? DEFAULT_PORT : Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return 'port must be 1-65535';
  }
  const pollInterval = raw.pollInterval === undefined ? DEFAULT_POLL_SECONDS : Number(raw.pollInterval);
  if (!Number.isFinite(pollInterval)) {
    return 'pollInterval must be a number of seconds';
  }
  return {
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : undefined,
    host: raw.host.trim(),
    port,
    unitId,
    pollInterval: Math.max(pollInterval, MIN_POLL_SECONDS),
  };
}
