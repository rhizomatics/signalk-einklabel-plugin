import {
  Adapter,
  Bluetooth,
  Device,
  GattCharacteristic,
  GattServer,
  createBluetooth as createBluetoothImpl,
} from "@naugehyde/node-ble";
import { GattConnection } from "./gattConnection";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Drop-in replacement for `node-ble`'s `createBluetooth` that fails fast and clearly when
 * BLE isn't available at all, instead of letting `dbus-next` crash the whole process.
 *
 * `node-ble` connects to BlueZ over D-Bus, which only exists on Linux. On any other
 * platform (e.g. a developer's Mac), the underlying `dbus-next` socket connection fails
 * and emits an `'error'` event with no listener attached - Node treats that as an
 * uncaught exception rather than a promise rejection, so no `try`/`catch` around
 * `createBluetooth()` or its callers can see it; it takes the whole process down.
 */
export function createBluetooth(): { bluetooth: Bluetooth; destroy: () => void } {
  if (process.platform !== "linux") {
    throw new Error(
      `BLE support requires Linux (BlueZ over D-Bus); "${process.platform}" is not supported - ` +
        "run this on the target Linux host (e.g. the NanoPi), not on macOS/Windows.",
    );
  }
  return createBluetoothImpl();
}

/** BLE manufacturer ID advertised by the device, if any - the key of its manufacturer data map. */
export async function getManufacturerId(device: Device): Promise<number | undefined> {
  const manufacturerData = await device.getManufacturerData().catch(() => undefined);
  const [key] = Object.keys(manufacturerData ?? {});
  return key === undefined ? undefined : Number(key);
}

export interface AdvertisedDevice {
  address: string;
  device: Device;
  name?: string;
  manufacturerId?: number;
  manufacturerData?: Buffer;
}

/**
 * Reads each nearby device's advertisement exactly once and hands it to `fn` - shared by
 * `plugin.ts`'s startup scan and the CLI's `scan` command so that identifying which vendor (if
 * any) a device belongs to costs one `getName`/`getManufacturerData` read per device total, not
 * one per device per registered driver.
 */
export async function forEachAdvertisedDevice(
  adapter: Adapter,
  fn: (advertised: AdvertisedDevice) => Promise<void>,
): Promise<void> {
  for (const address of await adapter.devices()) {
    // BlueZ can drop a device from its cache between `adapter.devices()` listing it and this
    // lookup (e.g. it went out of range mid-scan) - skip it rather than aborting the whole scan.
    const device = await adapter.getDevice(address).catch(() => undefined);
    if (!device) {
      continue;
    }
    const name = await device.getName().catch(() => undefined);
    const manufacturerData = await device.getManufacturerData().catch(() => undefined);
    const [key] = Object.keys(manufacturerData ?? {});
    const manufacturerId = key === undefined ? undefined : Number(key);
    await fn({
      address,
      device,
      name,
      manufacturerId,
      manufacturerData: key === undefined ? undefined : manufacturerData![key],
    });
  }
}

/**
 * Retries `fn` up to `attempts` times (including the first try), returning on the first success -
 * shared by the repaint scheduler and the CLI's `paint` command so one flaky BLE connection
 * doesn't fail a whole repaint after a single bad attempt. `delayMs` pauses between attempts, giving
 * the adapter (and any BLE Manager claim the failed attempt held) a moment to settle rather than
 * hitting the device again in the same tick. `onError` sees every failed attempt's error, not just the
 * last one that's eventually thrown - an early attempt's error is often the real cause, with later
 * ones just fallout from it.
 */
/**
 * Rejects with `${what} timed out after ${ms}ms` if `promise` hasn't settled by then. The underlying
 * work can't be cancelled - this only lets the caller stop waiting for it.
 */
export async function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  promise.catch(() => {}); // observed here too, so losing the race never surfaces as an unhandled rejection
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer!);
  }
}

/**
 * Runs `fn` up to `attempts` times, `delayMs` apart, rethrowing the last error if every attempt fails.
 * `shouldStop` is checked after each failed attempt and again after the pause, so a plugin `stop()`
 * ends the retry loop instead of opening a fresh BLE session behind the next `start()`.
 */
export async function withRetries<T>(
  attempts: number,
  fn: (attempt: number) => Promise<T>,
  {
    delayMs = 0,
    onError,
    shouldStop = () => false,
  }: { delayMs?: number; onError?: (err: unknown, attempt: number) => void; shouldStop?: () => boolean } = {},
): Promise<T> {
  const total = Math.max(1, attempts);
  let lastErr: unknown;
  for (let attempt = 1; attempt <= total; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      onError?.(err, attempt);
      if (attempt < total && delayMs > 0 && !shouldStop()) {
        await sleep(delayMs);
      }
      if (shouldStop()) break;
    }
  }
  throw lastErr;
}

/**
 * Opens exactly one BLE discovery window and one D-Bus/BlueZ session, then hands the adapter to
 * `fn` - shared by `plugin.ts`'s startup scan and the CLI's `scan` command so scanning across
 * multiple registered vendor drivers costs one discovery window total, not one window per driver.
 */
export async function withDiscovery<T>(durationMs: number, fn: (adapter: Adapter) => Promise<T>): Promise<T> {
  const { bluetooth, destroy } = createBluetooth();
  try {
    const adapter = await bluetooth.defaultAdapter();
    const wasDiscovering = await adapter.isDiscovering();
    if (!wasDiscovering) {
      await adapter.startDiscovery();
    }
    await sleep(durationMs);
    if (!wasDiscovering) {
      await adapter.stopDiscovery();
    }
    return await fn(adapter);
  } finally {
    destroy();
  }
}

/**
 * node-ble's `Device#connect()` adds a fresh D-Bus `PropertiesChanged` listener on every call
 * and only removes it via a *successful* `Device#disconnect()` - a connect that times out or
 * rejects (exactly the case this function exists to bound, for a device that's out of range or
 * stuck mid-handshake) never reaches that cleanup, so each failed attempt leaks one listener on
 * the underlying Device object. A flaky device polled on every scan/repaint cycle eventually
 * trips Node's MaxListenersExceededWarning. Reach into node-ble's internal BusHelper (not part
 * of its public API, but the only thing that actually holds the listener) and clear it directly
 * regardless of how the attempt ended, so at most one listener is ever outstanding.
 * (github.com/naugehyde/node-ble — fix proposed upstream, not yet released.)
 */
function clearStaleConnectListener(device: Device): void {
  (device as unknown as { helper?: { removeAllListeners?: (event: string) => void } }).helper?.removeAllListeners?.(
    "PropertiesChanged",
  );
}

/**
 * `device.connect()` has no timeout of its own - BlueZ's underlying D-Bus `Connect` call can hang
 * indefinitely for a device that's out of range or stuck mid-handshake, which would otherwise
 * block a scan (or `paint()`) on that one device forever. Throws once `timeoutMs` elapses; if the
 * connect does eventually resolve afterwards, disconnects in the background so a stray successful
 * connection doesn't itself block the next attempt.
 */
export async function connectWithTimeout(device: Device, timeoutMs: number): Promise<void> {
  const connecting = device.connect();
  let timedOut = false;
  try {
    await Promise.race([connecting, sleep(timeoutMs).then(() => void (timedOut = true))]);
  } finally {
    clearStaleConnectListener(device);
  }
  if (timedOut) {
    connecting.then(() => device.disconnect()).catch(() => {});
    throw new Error(`connecting to device timed out after ${timeoutMs}ms`);
  }
}

/** Uses an already-known device if BlueZ has one cached, otherwise scans until it appears. */
export async function getOrDiscoverDevice(adapter: Adapter, address: string, timeoutMs: number): Promise<Device> {
  try {
    return await adapter.getDevice(address);
  } catch {
    const wasDiscovering = await adapter.isDiscovering();
    if (!wasDiscovering) {
      await adapter.startDiscovery();
    }
    try {
      return await adapter.waitDevice(address, timeoutMs);
    } finally {
      if (!wasDiscovering) {
        await adapter.stopDiscovery();
      }
    }
  }
}

const MANUFACTURER_DATA_POLL_MS = 500;

/**
 * Returns `device`'s manufacturer data under `manufacturerId` if BlueZ already has it cached, else
 * actively (re)scans for it - covers a device BlueZ already knows about (so `getOrDiscoverDevice`'s
 * cheap `adapter.getDevice()` path returns it immediately, never triggering a scan) but whose
 * advertisement cache is empty or stale, e.g. it hasn't actually been seen since `bluetoothd`
 * restarted. BlueZ updates the *same* `Device` object's properties in place as fresh adverts arrive
 * during a discovery window, so this just starts one (unless already running) and polls the existing
 * `device` handle rather than re-resolving it. Bounded by `timeoutMs`; returns undefined rather than
 * throwing if nothing arrives in time, so a caller can fall back to its own error/manual-override path.
 */
export async function waitForManufacturerData(
  adapter: Adapter,
  device: Device,
  manufacturerId: number,
  timeoutMs: number,
): Promise<Buffer | undefined> {
  const key = manufacturerId.toString();
  const existing = await device.getManufacturerData().catch(() => undefined);
  if (existing?.[key]) {
    return existing[key];
  }

  const wasDiscovering = await adapter.isDiscovering();
  if (!wasDiscovering) {
    await adapter.startDiscovery();
  }
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const data = await device.getManufacturerData().catch(() => undefined);
      if (data?.[key]) {
        return data[key];
      }
      await sleep(MANUFACTURER_DATA_POLL_MS);
    }
    return undefined;
  } finally {
    if (!wasDiscovering) {
      await adapter.stopDiscovery();
    }
  }
}

const ADAPTER_WAIT_BASE_DELAY_MS = 2_000;
const ADAPTER_WAIT_MAX_DELAY_MS = 30_000;

/**
 * Blocks until `bluetooth.defaultAdapter()` actually succeeds, retrying with exponential backoff
 * (2s, doubling, capped at 30s) rather than failing once and giving up - covers the boot-time race
 * where SignalK starts before bluetoothd/D-Bus is up (see the README's "SignalK starts before the
 * Bluetooth daemon" FAQ), and equally a later transient loss (e.g. `bluetoothd` restarting) if a
 * caller invokes this again rather than just once at startup.
 *
 * A non-Linux platform is `createBluetooth`'s own hard incompatibility, not a transient readiness
 * race, so it returns `false` immediately there instead of retrying forever - preserves this
 * plugin's "everything except scan/paint still works" story for template development off a real
 * device (see README's Pre-requisites). `cancelled` is polled between backoff waits so a caller
 * with its own lifecycle (e.g. the plugin's own `stop()`) can abandon an in-progress wait instead of
 * leaving it to retry forever in the background after the thing it was waiting to unblock is gone.
 */
export async function waitForAdapter(
  logDebug: (message: string) => void,
  cancelled: () => boolean = () => false,
): Promise<boolean> {
  if (process.platform !== "linux") return false;
  let delayMs = ADAPTER_WAIT_BASE_DELAY_MS;
  while (!cancelled()) {
    let destroy: (() => void) | undefined;
    try {
      const created = createBluetooth();
      destroy = created.destroy;
      await created.bluetooth.defaultAdapter();
      return true;
    } catch (err) {
      logDebug(`BLE adapter not ready (${(err as Error).message}) - retrying in ${delayMs / 1000}s...`);
      await sleep(delayMs);
      delayMs = Math.min(delayMs * 2, ADAPTER_WAIT_MAX_DELAY_MS);
    } finally {
      destroy?.();
    }
  }
  return false;
}

/**
 * Adapts an already-connected node-ble `Device` to the `GattConnection` facade device drivers
 * (`zhsunyco`/`gicisky`) talk to - the same shape `app.bleApi.connectGATT()` returns natively (see
 * `gattConnection.ts`), so a driver's GATT logic runs unchanged under either backend. node-ble
 * resolves one `GattCharacteristic` object per (service, characteristic) pair and expects callers to
 * hold onto it for reads/writes/notifications - this caches that resolution keyed by
 * `"<serviceUuid>:<charUuid>"` so repeated calls (e.g. one `write` per image chunk) don't re-walk
 * `device.gatt()` every time.
 */
export function openNodeBleGattConnection(device: Device): GattConnection {
  const characteristics = new Map<string, GattCharacteristic>();
  const notificationListeners = new Map<string, (data: Buffer) => void>();
  let gattServer: Promise<GattServer> | undefined;
  let connected = true;

  const key = (serviceUuid: string, charUuid: string) => `${serviceUuid}:${charUuid}`;

  async function resolveCharacteristic(serviceUuid: string, charUuid: string): Promise<GattCharacteristic> {
    const cacheKey = key(serviceUuid, charUuid);
    const cached = characteristics.get(cacheKey);
    if (cached) {
      return cached;
    }
    gattServer ??= device.gatt();
    const service = await (await gattServer).getPrimaryService(serviceUuid);
    const characteristic = await service.getCharacteristic(charUuid);
    characteristics.set(cacheKey, characteristic);
    return characteristic;
  }

  device.on("disconnect", () => {
    connected = false;
  });

  return {
    async read(serviceUuid, charUuid) {
      const characteristic = await resolveCharacteristic(serviceUuid, charUuid);
      return characteristic.readValue();
    },
    async write(serviceUuid, charUuid, data, withResponse = true) {
      const characteristic = await resolveCharacteristic(serviceUuid, charUuid);
      if (withResponse === false) {
        await characteristic.writeValueWithoutResponse(data);
      } else {
        await characteristic.writeValueWithResponse(data);
      }
    },
    async startNotifications(serviceUuid, charUuid, callback) {
      const characteristic = await resolveCharacteristic(serviceUuid, charUuid);
      notificationListeners.set(key(serviceUuid, charUuid), callback);
      characteristic.on("valuechanged", callback);
      await characteristic.startNotifications();
    },
    async stopNotifications(serviceUuid, charUuid) {
      const cacheKey = key(serviceUuid, charUuid);
      const characteristic = characteristics.get(cacheKey);
      const listener = notificationListeners.get(cacheKey);
      if (characteristic && listener) {
        characteristic.removeListener("valuechanged", listener);
        notificationListeners.delete(cacheKey);
        await characteristic.stopNotifications().catch(() => {});
      }
    },
    async discoverServices() {
      gattServer ??= device.gatt();
      const server = await gattServer;
      const services = [];
      for (const serviceUuid of await server.services()) {
        const service = await server.getPrimaryService(serviceUuid);
        const characteristicInfos = [];
        for (const charUuid of await service.characteristics()) {
          const characteristic = await service.getCharacteristic(charUuid);
          characteristics.set(key(serviceUuid, charUuid), characteristic);
          const properties = await characteristic.getFlags().catch(() => []);
          characteristicInfos.push({ uuid: charUuid, properties });
        }
        services.push({ uuid: serviceUuid, characteristics: characteristicInfos });
      }
      return services;
    },
    async disconnect() {
      await device.disconnect();
    },
    get connected() {
      return connected;
    },
    onDisconnect(callback) {
      device.on("disconnect", () => callback());
    },
  };
}
