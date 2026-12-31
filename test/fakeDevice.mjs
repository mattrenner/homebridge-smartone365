// A stand-in SmartOne365 for tests and local runs: modbus-serial's TCP server holding the
// register values read from the real test unit on 31 Dec 2026. Like the real unit it
// answers only its own unit ID, stays silent for any other, and refuses reads over 125.
import net from 'node:net';

import modbus from 'modbus-serial';

const LIVE_REGISTERS = {
  50: [2416, 347, 20, 58, 31, 12, 2026, 1024, 0, 1, 1, 10, 2, 0, 0, 0, 1],
  99: [2],
  100: [0, 0, 0, 0, 1, 1],
  1200: [0, 0, 0, 2, 0, 240, 58, 162, 195, 1, 200, 65535, 65535, 0, 0, 1024, 1024, 0, 30, 1, 100, 350],
};

/**
 * Starts a fake unit on a free localhost port. `registers` overrides or extends the live
 * values, keyed by start address. Every write is recorded in `writes` as
 * { address, values }.
 */
export async function startFakeDevice({ unitId = 2, registers = {}, port = 0 } = {}) {
  const store = new Map();
  for (const [start, values] of Object.entries({ ...LIVE_REGISTERS, ...registers })) {
    values.forEach((value, i) => store.set(Number(start) + i, value));
  }
  const writes = [];
  let silent = false;

  const vector = {
    getMultipleHoldingRegisters(address, length) {
      if (length > 125) {
        throw { modbusErrorCode: 3 };
      }
      return Array.from({ length }, (_, i) => store.get(address + i) ?? 0);
    },
    setRegister(address, value) {
      writes.push({ address, values: [value] });
      store.set(address, value);
    },
    setRegisterArray(address, values) {
      writes.push({ address, values: [...values] });
      values.forEach((value, i) => store.set(address + i, value));
    },
  };
  // modbus-serial only reaches the vector when the unit ID matches; when `silent` is set,
  // hang like an unreachable unit by never invoking the callback.
  const guarded = Object.fromEntries(
    Object.entries(vector).map(([name, fn]) => [
      name,
      (...args) => (silent ? new Promise(() => undefined) : fn(...args)),
    ]),
  );

  // ServerTCP turns port 0 into 502, so find a free port first.
  const listenPort = port || (await freePort());
  const server = new modbus.ServerTCP(guarded, { host: '127.0.0.1', port: listenPort, unitID: unitId });
  await new Promise((resolve, reject) => {
    server.on('initialized', resolve);
    server.on('serverError', reject);
  });

  return {
    port: listenPort,
    writes,
    read: address => store.get(address) ?? 0,
    set: (address, value) => store.set(address, value),
    /** Stop answering requests while keeping connections open. */
    setSilent: value => {
      silent = value;
    },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}
