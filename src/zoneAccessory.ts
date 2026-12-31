import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { SmartOneController } from './controller.js';
import type { AccessoryContext, SmartOnePlatform } from './platform.js';
import { ZoneMode, type ZoneState } from './registers.js';

/** A zone's away mode as a Switch: on writes zone mode 2 (away), off writes 0 (home). */
export class ZoneAccessory {
  private readonly switchService: Service;
  private readonly onUpdate = () => this.refresh();

  constructor(
    private readonly platform: SmartOnePlatform,
    private readonly accessory: PlatformAccessory<AccessoryContext>,
    readonly controller: SmartOneController,
  ) {
    const { Service, Characteristic } = platform.api.hap;
    const { serial, zoneId = 0 } = accessory.context;

    accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Enetec')
      .setCharacteristic(Characteristic.Model, 'SmartOne365 zone')
      .setCharacteristic(Characteristic.SerialNumber, `${serial}-zone-${zoneId}`);

    this.switchService = accessory.getService(Service.Switch) ?? accessory.addService(Service.Switch, accessory.displayName);
    this.switchService
      .getCharacteristic(Characteristic.On)
      .onGet(() => this.require().zoneMode === ZoneMode.Away)
      .onSet(value => this.setAway(value));

    controller.on('update', this.onUpdate);
    this.refresh();
  }

  dispose(): void {
    this.controller.off('update', this.onUpdate);
  }

  private zone(): ZoneState | undefined {
    return this.controller.online ? this.controller.zones.get(this.accessory.context.zoneId ?? 0) : undefined;
  }

  private require(): ZoneState {
    const zone = this.zone();
    if (!zone) {
      const { HapStatusError, HAPStatus } = this.platform.api.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return zone;
  }

  private async setAway(value: CharacteristicValue): Promise<void> {
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    const zone = this.require();
    const away = zone.zoneMode === ZoneMode.Away;
    if (Boolean(value) === away) {
      return;
    }
    if (this.controller.readOnly) {
      this.platform.log.warn(`${this.accessory.displayName}: ignoring change, the plugin is in read-only mode`);
      throw new HapStatusError(HAPStatus.READ_ONLY_CHARACTERISTIC);
    }
    try {
      await this.controller.setZoneMode(zone, value ? ZoneMode.Away : ZoneMode.Home);
    } catch {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  private refresh(): void {
    const { Characteristic, HapStatusError, HAPStatus } = this.platform.api.hap;
    const zone = this.zone();
    if (zone) {
      this.switchService.updateCharacteristic(Characteristic.On, zone.zoneMode === ZoneMode.Away);
    } else {
      this.switchService.updateCharacteristic(Characteristic.On, new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
    }
  }
}
