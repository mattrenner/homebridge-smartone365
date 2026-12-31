import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { SmartOneController } from './controller.js';
import type { AccessoryContext, SmartOnePlatform } from './platform.js';
import { effectiveTarget, OperativeMode, RoomMode, type RoomState, SensorType, ZoneMode } from './registers.js';

const TARGET_MIN = 5;
const TARGET_MAX = 30;
const TARGET_STEP = 0.5;
/** How far from target the room must be before we report it as actively heating or cooling. */
const DEMAND_HYSTERESIS = 0.3;

/**
 * One populated room as a HomeKit Thermostat, with humidity when the sensor has it and an
 * optional dewpoint temperature sensor. Target states are AUTO (room mode 1) and HEAT or
 * COOL (room mode 2, following the zone's operative mode); there is no OFF.
 */
export class RoomAccessory {
  private readonly thermostat: Service;
  private dewpoint?: Service;
  private servicesSynced = false;
  private manualState?: number;
  private readonly onUpdate = () => this.refresh();

  constructor(
    private readonly platform: SmartOnePlatform,
    private readonly accessory: PlatformAccessory<AccessoryContext>,
    readonly controller: SmartOneController,
  ) {
    const { Service, Characteristic } = platform.api.hap;
    const { serial, baseId = 0, roomId = 0 } = accessory.context;

    accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Enetec')
      .setCharacteristic(Characteristic.Model, 'SmartOne365')
      .setCharacteristic(Characteristic.SerialNumber, `${serial}-${baseId}-${roomId}`);

    this.thermostat = accessory.getService(Service.Thermostat) ?? accessory.addService(Service.Thermostat, accessory.displayName);

    this.thermostat
      .getCharacteristic(Characteristic.CurrentTemperature)
      .setProps({ minValue: -40, maxValue: 100 })
      .onGet(() => this.require().temperature);

    this.thermostat
      .getCharacteristic(Characteristic.TargetTemperature)
      .setProps({ minValue: TARGET_MIN, maxValue: TARGET_MAX, minStep: TARGET_STEP })
      .onGet(() => clampTarget(effectiveTarget(this.require())))
      .onSet(value => this.setTargetTemperature(value));

    this.thermostat
      .getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .onGet(() => this.targetState(this.require()))
      .onSet(value => this.setTargetState(value));

    this.thermostat
      .getCharacteristic(Characteristic.CurrentHeatingCoolingState)
      .onGet(() => this.currentState(this.require()));

    this.thermostat
      .getCharacteristic(Characteristic.TemperatureDisplayUnits)
      .setProps({ validValues: [Characteristic.TemperatureDisplayUnits.CELSIUS] })
      .updateValue(Characteristic.TemperatureDisplayUnits.CELSIUS);

    controller.on('update', this.onUpdate);
    this.refresh();
  }

  dispose(): void {
    this.controller.off('update', this.onUpdate);
  }

  private get hap() {
    return this.platform.api.hap;
  }

  private room(): RoomState | undefined {
    const { baseId = 0, roomId = 0 } = this.accessory.context;
    return this.controller.online ? this.controller.room(baseId, roomId) : undefined;
  }

  private require(): RoomState {
    const room = this.room();
    if (!room) {
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return room;
  }

  private operativeMode(room: RoomState): number {
    return this.controller.zones.get(room.zoneId)?.operativeMode ?? OperativeMode.Heating;
  }

  /** HEAT or COOL, whichever the zone is doing; manual mode is shown as this state. */
  private manualStateFor(room: RoomState): number {
    const { TargetHeatingCoolingState } = this.hap.Characteristic;
    return this.operativeMode(room) === OperativeMode.Cooling ? TargetHeatingCoolingState.COOL : TargetHeatingCoolingState.HEAT;
  }

  private targetState(room: RoomState): number {
    const manual = room.mode === RoomMode.Manual || room.mode === RoomMode.ManualTemporary;
    return manual ? this.manualStateFor(room) : this.hap.Characteristic.TargetHeatingCoolingState.AUTO;
  }

  private currentState(room: RoomState): number {
    const { CurrentHeatingCoolingState } = this.hap.Characteristic;
    const zone = this.controller.zones.get(room.zoneId);
    if (room.mode === RoomMode.Off || zone?.zoneMode === ZoneMode.Off) {
      return CurrentHeatingCoolingState.OFF;
    }
    const target = effectiveTarget(room);
    if (this.operativeMode(room) === OperativeMode.Heating) {
      return room.temperature < target - DEMAND_HYSTERESIS ? CurrentHeatingCoolingState.HEAT : CurrentHeatingCoolingState.OFF;
    }
    return room.temperature > target + DEMAND_HYSTERESIS ? CurrentHeatingCoolingState.COOL : CurrentHeatingCoolingState.OFF;
  }

  private async setTargetTemperature(value: CharacteristicValue): Promise<void> {
    const room = this.require();
    const celsius = Number(value);
    if (room.mode === RoomMode.Manual && room.manualTarget === celsius) {
      return;
    }
    await this.guardWrite(() => this.controller.setRoomManual(room, celsius));
  }

  private async setTargetState(value: CharacteristicValue): Promise<void> {
    const room = this.require();
    if (value === this.hap.Characteristic.TargetHeatingCoolingState.AUTO) {
      if (room.mode !== RoomMode.Automatic) {
        await this.guardWrite(() => this.controller.setRoomAutomatic(room));
      }
    } else if (room.mode !== RoomMode.Manual) {
      // Hold whatever the room is aiming for now, so switching to manual doesn't jump.
      await this.guardWrite(() => this.controller.setRoomManual(room, clampTarget(effectiveTarget(room))));
    }
  }

  private async guardWrite(write: () => Promise<void>): Promise<void> {
    const { HapStatusError, HAPStatus } = this.hap;
    if (this.controller.readOnly) {
      this.platform.log.warn(`${this.accessory.displayName}: ignoring change, the plugin is in read-only mode`);
      throw new HapStatusError(HAPStatus.READ_ONLY_CHARACTERISTIC);
    }
    try {
      await write();
    } catch {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  private refresh(): void {
    const { Characteristic, HapStatusError, HAPStatus } = this.hap;
    const room = this.room();
    if (!room) {
      this.thermostat.updateCharacteristic(Characteristic.CurrentTemperature, new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
      return;
    }
    this.syncServices(room);

    const targetState = this.thermostat.getCharacteristic(Characteristic.TargetHeatingCoolingState);
    const manualState = this.manualStateFor(room);
    if (manualState !== this.manualState) {
      // setProps validates the current value, which may be the old manual state or the
      // default OFF, so allow everything while the value moves to the new state.
      const { OFF, HEAT, COOL, AUTO } = Characteristic.TargetHeatingCoolingState;
      this.manualState = manualState;
      targetState.setProps({ validValues: [OFF, HEAT, COOL, AUTO] });
      targetState.updateValue(this.targetState(room));
      targetState.setProps({ validValues: [manualState, AUTO] });
    }

    this.thermostat.updateCharacteristic(Characteristic.CurrentTemperature, room.temperature);
    this.thermostat.updateCharacteristic(Characteristic.TargetTemperature, clampTarget(effectiveTarget(room)));
    targetState.updateValue(this.targetState(room));
    this.thermostat.updateCharacteristic(Characteristic.CurrentHeatingCoolingState, this.currentState(room));
    if (room.sensorType === SensorType.TemperatureHumidity) {
      this.thermostat.updateCharacteristic(Characteristic.CurrentRelativeHumidity, room.humidity);
    }
    this.dewpoint?.updateCharacteristic(Characteristic.CurrentTemperature, room.dewpoint);
  }

  /** Adds or removes the humidity and dewpoint parts once the sensor type is known. */
  private syncServices(room: RoomState): void {
    if (this.servicesSynced) {
      return;
    }
    this.servicesSynced = true;
    const { Service, Characteristic } = this.hap;
    const hasHumidity = room.sensorType === SensorType.TemperatureHumidity;

    if (hasHumidity) {
      this.thermostat.getCharacteristic(Characteristic.CurrentRelativeHumidity).onGet(() => this.require().humidity);
    } else if (this.thermostat.testCharacteristic(Characteristic.CurrentRelativeHumidity)) {
      this.thermostat.removeCharacteristic(this.thermostat.getCharacteristic(Characteristic.CurrentRelativeHumidity));
    }

    const existing = this.accessory.getServiceById(Service.TemperatureSensor, 'dewpoint');
    if (this.platform.options.dewpointSensor && hasHumidity) {
      const name = `${this.accessory.displayName} Dewpoint`;
      this.dewpoint = existing ?? this.accessory.addService(Service.TemperatureSensor, name, 'dewpoint');
      this.dewpoint.setCharacteristic(Characteristic.Name, name);
      this.dewpoint
        .getCharacteristic(Characteristic.CurrentTemperature)
        .setProps({ minValue: -40, maxValue: 100 })
        .onGet(() => this.require().dewpoint);
    } else if (existing) {
      this.accessory.removeService(existing);
    }
  }
}

function clampTarget(celsius: number): number {
  return Math.min(Math.max(celsius, TARGET_MIN), TARGET_MAX);
}
