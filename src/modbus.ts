import modbus from 'modbus-serial';

// modbus-serial is CommonJS; its class is module.exports and also module.exports.default.
const ModbusRTU = modbus.default;
type ModbusRTU = InstanceType<typeof ModbusRTU>;

export interface ConnectionOptions {
  host: string;
  port: number;
  unitId: number;
  timeoutMs: number;
}

const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
/** Consecutive request timeouts before the socket is presumed dead and reopened. */
const TIMEOUTS_BEFORE_RECONNECT = 3;

export class ModbusTimeoutError extends Error {}

/**
 * One persistent Modbus TCP connection to a single unit. Requests run strictly one at a
 * time; the connection opens on first use and reopens with exponential backoff after it
 * drops.
 */
export class ModbusConnection {
  /** Increments on every successful connect, so callers can tell a reconnect happened. */
  generation = 0;

  private client?: ModbusRTU;
  private queue: Promise<unknown> = Promise.resolve();
  private backoffMs = 0;
  private nextAttemptAt = 0;
  private consecutiveTimeouts = 0;
  private closed = false;

  constructor(private readonly options: ConnectionOptions) {}

  get label(): string {
    return `${this.options.host}:${this.options.port} unit ${this.options.unitId}`;
  }

  readHoldingRegisters(address: number, count: number): Promise<number[]> {
    return this.run(async client => (await client.readHoldingRegisters(address, count)).data);
  }

  /** FC06. */
  writeRegister(address: number, value: number): Promise<void> {
    return this.run(async client => {
      await client.writeRegister(address, value);
    });
  }

  /** FC16. */
  writeRegisters(address: number, values: number[]): Promise<void> {
    return this.run(async client => {
      await client.writeRegisters(address, values);
    });
  }

  close(): void {
    this.closed = true;
    this.drop();
  }

  private run<T>(operation: (client: ModbusRTU) => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      const client = await this.connect();
      try {
        const value = await operation(client);
        this.consecutiveTimeouts = 0;
        return value;
      } catch (error) {
        throw this.handleRequestError(error);
      }
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async connect(): Promise<ModbusRTU> {
    if (this.closed) {
      throw new Error('connection closed');
    }
    if (this.client?.isOpen) {
      return this.client;
    }
    this.drop();
    const wait = this.nextAttemptAt - Date.now();
    if (wait > 0) {
      throw new Error(`not connected, next attempt in ${Math.ceil(wait / 1000)}s`);
    }

    const client = new ModbusRTU();
    // ModbusRTU emits 'error' for socket failures; without a listener Node would throw.
    client.on('error', () => undefined);
    client.on('close', () => {
      if (this.client === client) {
        this.client = undefined;
      }
    });
    try {
      await client.connectTCP(this.options.host, { port: this.options.port, timeout: this.options.timeoutMs });
    } catch (error) {
      destroy(client);
      this.backoffMs = Math.min(Math.max(this.backoffMs * 2, MIN_BACKOFF_MS), MAX_BACKOFF_MS);
      this.nextAttemptAt = Date.now() + this.backoffMs;
      throw new Error(`cannot connect to ${this.label}: ${describe(error)}`);
    }
    // The device ignores frames for any other unit ID, and modbus-serial defaults to 1.
    client.setID(this.options.unitId);
    client.setTimeout(this.options.timeoutMs);
    this.client = client;
    this.backoffMs = 0;
    this.nextAttemptAt = 0;
    this.consecutiveTimeouts = 0;
    this.generation++;
    return client;
  }

  private handleRequestError(error: unknown): Error {
    if (isTimeout(error)) {
      this.consecutiveTimeouts++;
      if (this.consecutiveTimeouts >= TIMEOUTS_BEFORE_RECONNECT) {
        this.drop();
      }
      return new ModbusTimeoutError(
        `no reply from ${this.label} within ${this.options.timeoutMs}ms ` +
          '(the unit stays silent when the unit ID is wrong, so check it matches the wall menu)',
      );
    }
    if (!this.client?.isOpen) {
      this.drop();
    }
    return new Error(`request to ${this.label} failed: ${describe(error)}`);
  }

  private drop(): void {
    if (this.client) {
      destroy(this.client);
      this.client = undefined;
    }
  }
}

function destroy(client: ModbusRTU): void {
  try {
    client.destroy(() => undefined);
  } catch {
    // Already closed.
  }
}

function isTimeout(error: unknown): boolean {
  const e = error as { errno?: string; name?: string } | undefined;
  return e?.errno === 'ETIMEDOUT' || e?.name === 'TransactionTimedOutError';
}

function describe(error: unknown): string {
  if (error && typeof error === 'object') {
    const e = error as { message?: unknown; errno?: unknown; code?: unknown };
    const text = typeof e.message === 'string' ? e.message : '';
    const code = e.code ?? e.errno;
    if (typeof code === 'string' && !text.includes(code)) {
      return text ? `${text} (${code})` : code;
    }
    if (text) {
      return text;
    }
  }
  return String(error);
}
