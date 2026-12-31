# homebridge-smartone365

Homebridge 2 plugin for Enetec SmartOne365 underfloor-heating thermostats (made by Eurotherm, also sold as SmartComfort365). It talks Modbus TCP to each wall unit on your LAN; there is no cloud.

Each populated room becomes a Thermostat with current temperature, humidity, and target temperature. Each room also gets an optional dewpoint sensor, and each zone gets an optional Away switch.

## Turn on Modbus at the wall

On each unit: **Menu → Network → Home automation → Protocol Modbus TCP/IP**, then set the Modbus ID and write it down. A unit ignores requests addressed to any other ID without replying, so a wrong `unitId` shows up only as timeouts.

## Install

Build a package and install it into your Homebridge storage directory (usually `/var/lib/homebridge`):

```sh
npm install && npm pack
cd /var/lib/homebridge && npm install /path/to/homebridge-smartone365-0.1.0.tgz
```

## Configure

```json
{
  "platform": "SmartOne365",
  "controllers": [
    { "name": "Hallway", "host": "192.168.68.76", "unitId": 2 }
  ]
}
```

| Option | Default | |
| --- | --- | --- |
| `controllers[].name` | serial number | Accessory name; units with several rooms get `Room n` appended |
| `controllers[].host` | required | Unit IP address |
| `controllers[].port` | 502 | |
| `controllers[].unitId` | required | Modbus ID from the wall menu |
| `controllers[].pollInterval` | 20 | Seconds between reads, minimum 5 |
| `dewpointSensor` | true | Dewpoint temperature sensor for rooms with a humidity sensor |
| `awaySwitch` | true | Away switch per zone |
| `readOnly` | false | Never write to the units |

Give each unit a fixed IP (a DHCP reservation). Accessories are keyed by the unit's serial number, so after an IP change you only update `host` and keep your HomeKit rooms and automations.

## How HomeKit maps to the unit

| HomeKit | Unit |
| --- | --- |
| Target state **Off** | Zone mode off. Offered only for a room alone in its zone (every standalone unit), since it switches off the whole zone |
| Target state **Auto** | Room mode automatic (follows the unit's schedule) |
| Target state **Heat** or **Cool** | Room mode manual. Which one is offered follows the zone's heating/cooling season |
| Target temperature | Schedule target in automatic mode, manual temperature in manual mode. Changing it switches the room to manual |
| Current state Heating/Cooling | Estimated: the room is more than 0.3 °C on the wrong side of its target. The unit has no known demand register |
| Away switch | Zone mode away (on) or home (off) |

The unit's room-level off mode is read-only over Modbus, so Off goes through the zone instead. Rooms that share a zone have no Off state, so turning one off can't shut down its neighbours. Off and Away use the same zone register, as on the wall: turning Away on cancels Off. Choosing Heat, Cool, or Auto, or changing the temperature, turns an off zone back on first.

## Writes are untested on real hardware

Writes follow the vendor's protocol document and have only been tested against a simulated unit. Every write is logged at info level with its exact Modbus frame. The first time, watch the wall display while you test: set a target temperature, switch back to Auto, switch Off and back to Auto, then toggle Away. Set `readOnly: true` if anything looks wrong.

## Development

`npm test` builds and runs the tests against a simulated unit (`test/fakeDevice.mjs`) that holds register values read from a real unit.
