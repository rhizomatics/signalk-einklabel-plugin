import { BLEApi } from "@signalk/server-api";
import { GattConnection } from "./gattConnection";
import { PLUGIN_NAME } from "../pluginVersion";
import {
  connectWithTimeout,
  createBluetooth,
  getOrDiscoverDevice,
  openNodeBleGattConnection,
  sleep,
  waitForManufacturerData as waitForManufacturerDataViaBlueZ,
  withDeadline,
} from "./bleDiscovery";

/**
 * Opens a connection to `address` and (for gicisky) re-scans for a fresh advertisement carrying its
 * manufacturer data - the two BLE-hardware-access operations a `paint()` needs beyond the
 * backend-agnostic `GattConnection` a connection itself exposes. `nodeBleBackend()` talks to BlueZ
 * directly; `bleApiBackend()` routes through the SignalK server's BLE Manager API (`app.bleApi`) so
 * this plugin shares the adapter with other BLE plugins instead of contending for it - see
 * `VendorDeviceConfig.gattBackend` in `types.ts` for how a driver picks one.
 */
export interface BleBackend {
  connectGatt(address: string, timeoutMs: number): Promise<GattConnection>;
  waitForManufacturerData(address: string, manufacturerId: number, timeoutMs: number): Promise<Buffer | undefined>;
}

/** How long to wait for BlueZ to have (or acquire) a `Device` object for the target address before giving up - a separate budget from the connect step itself, matching both drivers' previous hardcoded constant. */
const DEVICE_DISCOVERY_TIMEOUT_MS = 30_000;

/**
 * Bounds the whole post-connect GATT session (service discovery, every read/write/notification a
 * driver's `paint()` makes until it calls `disconnect()`), not just the connect step above - unlike
 * `connectWithTimeout`/`bleApiBackend`'s connect race, neither backend's underlying `write()` or
 * `discoverServices()` has any timeout of its own, so a hang there (plausible against a flaky real
 * device) would otherwise sit forever with the connection, and any BLE Manager GATT claim, held open
 * - see `withSessionWatchdog`. Generous relative to any single driver operation's own timeout (e.g.
 * gicisky's 15s per-chunk ack) since it has to cover a whole multi-chunk image transfer, not one step
 * of it; it's a last-resort backstop, not a normal-path budget.
 */
const GATT_SESSION_WATCHDOG_MS = 5 * 60_000;

/**
 * Wraps a connected `GattConnection` so the session as a whole - not just the connect step - can't
 * hang forever. Starts a single timer when the connection opens; if `disconnect()` hasn't been
 * called (i.e. the caller's `paint()` hasn't finished, successfully or not) by the time it fires,
 * treats the session as stuck: calls `forceClose` (which must tear down the connection and, for a
 * shared backend, release any claim on it) and fails every call still outstanding or made afterwards.
 * `Promise.race`ing each call against that same failure - rather than just refusing new calls once
 * killed - is what actually unblocks a caller `await`ing a hung `write()`/`discoverServices()`:
 * forcing the underlying connection closed doesn't guarantee the hung call's own promise ever
 * settles, so the caller needs a second, independent way to move on.
 */
export function withSessionWatchdog(
  conn: GattConnection,
  timeoutMs: number,
  forceClose: () => Promise<void>,
): GattConnection {
  let killedError: Error | undefined;
  let resolveKilled: (err: Error) => void;
  const killed = new Promise<Error>((resolve) => {
    resolveKilled = resolve;
  });
  let settled = false;

  // `unref()` so this backstop timer never itself keeps the process alive (e.g. the CLI's `paint`
  // command exiting naturally once its work is done) - it only ever needs to fire while something
  // else is already keeping the event loop running anyway.
  const timer = setTimeout(() => {
    if (settled) return;
    killedError = new Error(`GATT session watchdog fired after ${timeoutMs}ms with no completion - forcing disconnect`);
    console.error(`${PLUGIN_NAME}: ${killedError.message}`);
    resolveKilled(killedError);
    void forceClose().catch(() => {});
  }, timeoutMs).unref();

  function guard<T>(op: () => Promise<T>): Promise<T> {
    if (killedError) return Promise.reject(killedError);
    const result = op();
    result.catch(() => {}); // observed here too, so losing the race below never surfaces as an unhandled rejection
    return Promise.race([result, killed.then((err) => Promise.reject(err))]);
  }

  return {
    read: (serviceUuid, charUuid) => guard(() => conn.read(serviceUuid, charUuid)),
    write: (serviceUuid, charUuid, data, withResponse) =>
      guard(() => conn.write(serviceUuid, charUuid, data, withResponse)),
    startNotifications: (serviceUuid, charUuid, callback) =>
      guard(() => conn.startNotifications(serviceUuid, charUuid, callback)),
    stopNotifications: (serviceUuid, charUuid) => guard(() => conn.stopNotifications(serviceUuid, charUuid)),
    discoverServices: () => guard(() => conn.discoverServices()),
    onDisconnect: conn.onDisconnect.bind(conn),
    get connected() {
      return conn.connected;
    },
    async disconnect() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killedError) return; // already forced closed by the watchdog above
      // The watchdog is off from here, so the disconnect needs its own limit: a disconnect that never
      // finishes (e.g. over a Bluetooth link that's already gone) would otherwise hang the caller - and
      // hide whatever error it was cleaning up after - with the connection and any claim still held.
      try {
        await withDeadline(conn.disconnect(), CLEANUP_TIMEOUT_MS, "disconnecting");
      } catch (err) {
        console.error(`${PLUGIN_NAME}: ${(err as Error).message} - forcing the connection closed`);
        await forceClose().catch(() => {});
      }
    },
  };
}

export function nodeBleBackend(): BleBackend {
  return {
    async connectGatt(address, timeoutMs) {
      const { bluetooth, destroy } = createBluetooth();
      try {
        const adapter = await bluetooth.defaultAdapter();
        const device = await getOrDiscoverDevice(adapter, address, DEVICE_DISCOVERY_TIMEOUT_MS);
        await connectWithTimeout(device, timeoutMs);
        const conn = openNodeBleGattConnection(device);
        let destroyed = false;
        const destroyOnce = () => {
          if (destroyed) return;
          destroyed = true;
          destroy();
        };
        const gatt: GattConnection = {
          read: conn.read.bind(conn),
          write: conn.write.bind(conn),
          startNotifications: conn.startNotifications.bind(conn),
          stopNotifications: conn.stopNotifications.bind(conn),
          discoverServices: conn.discoverServices.bind(conn),
          onDisconnect: conn.onDisconnect.bind(conn),
          get connected() {
            return conn.connected;
          },
          async disconnect() {
            try {
              await conn.disconnect();
            } finally {
              destroyOnce();
            }
          },
        };
        return withSessionWatchdog(gatt, GATT_SESSION_WATCHDOG_MS, async () => {
          // `device.disconnect()` can hang for the same underlying reason the operations
          // `withSessionWatchdog` already guards can (see its doc comment) - race it briefly rather
          // than awaiting it unbounded here too, but tear down the D-Bus connection either way so
          // those resources don't leak even if BlueZ's disconnect itself never completes.
          await Promise.race([gatt.disconnect(), sleep(5_000)]);
          destroyOnce();
        });
      } catch (err) {
        destroy();
        throw err;
      }
    },
    async waitForManufacturerData(address, manufacturerId, timeoutMs) {
      const { bluetooth, destroy } = createBluetooth();
      try {
        const adapter = await bluetooth.defaultAdapter();
        const device = await getOrDiscoverDevice(adapter, address, DEVICE_DISCOVERY_TIMEOUT_MS);
        return await waitForManufacturerDataViaBlueZ(adapter, device, manufacturerId, timeoutMs);
      } finally {
        destroy();
      }
    },
  };
}

/**
 * Waits for the BLE Manager to know about `address` before a GATT connect is attempted against it -
 * mirrors `getOrDiscoverDevice` in `bleDiscovery.ts`, which gives `nodeBleBackend` the same guarantee
 * against BlueZ directly. Without this, a specifically-addressed device that the manager hasn't seen
 * yet (e.g. this plugin's own `scanOnStart` is off and no other BLE plugin happens to be scanning)
 * would sit on `bleApi.connectGATT()` until that call's own `timeoutMs` gives up, rather than the
 * plugin quietly rediscovering it the way the direct-BlueZ backend already does.
 */
export async function ensureDeviceVisible(
  bleApi: BLEApi,
  pluginId: string,
  address: string,
  timeoutMs: number,
): Promise<void> {
  const known = await bleApi.getDevice(address).catch(() => null);
  if (known) return;
  const seen = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      unsubscribe();
      resolve(false);
    }, timeoutMs);
    const unsubscribe = bleApi.onAdvertisement(pluginId, (adv) => {
      if (adv.mac !== address) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(true);
    });
  });
  if (!seen) {
    throw new Error(
      `device ${address} isn't visible to the SignalK BLE Manager yet (out of range, asleep, or never seen) after waiting ${timeoutMs}ms`,
    );
  }
}

/**
 * Upper bound on each BLE Manager release/disconnect call this plugin waits on. Neither has a timeout
 * of its own, and a release has to disconnect the device, which can wait on a Bluetooth link that's
 * already gone - left unbounded, one stuck release wedges every later paint behind it (see
 * `exclusiveBleManagerAccess`).
 */
const CLEANUP_TIMEOUT_MS = 10_000;

/** Waits for a cleanup call for at most `CLEANUP_TIMEOUT_MS`, ignoring its outcome - cleanup is best-effort. */
async function boundedCleanup(...calls: Promise<unknown>[]): Promise<void> {
  await withDeadline(Promise.allSettled(calls), CLEANUP_TIMEOUT_MS, "BLE Manager cleanup").catch((err: Error) =>
    console.error(`${PLUGIN_NAME}: ${err.message} - carrying on`),
  );
}

/** Upper bound on how long a timed-out `bleApi.connectGATT()` is given to settle server-side before a retry - see `bleApiBackend`. */
const CONNECT_SETTLE_GRACE_MS = 30_000;

let bleManagerQueue: Promise<unknown> = Promise.resolve();

/**
 * Runs `fn` only once every earlier caller has finished, so paints to different devices never hold
 * BLE Manager GATT slots at the same time. The server's local provider defaults to just a couple of
 * slots shared with every other BLE plugin (e.g. Bluetti), so two concurrent connects can leave the
 * second with none free - which the server reports as the misleading "No provider with GATT support
 * can see <mac>".
 */
export function exclusiveBleManagerAccess<T>(fn: () => Promise<T>): Promise<T> {
  const run = bleManagerQueue.then(fn, fn);
  bleManagerQueue = run.catch(() => {});
  return run;
}

/**
 * `bleApi.connectGATT()` has no timeout of its own, same story as node-ble's `Device#connect()` (see
 * `connectWithTimeout` in `bleDiscovery.ts`) - races it against `timeoutMs`.
 */
export function bleApiBackend(bleApi: BLEApi, pluginId: string): BleBackend {
  return {
    async connectGatt(address, timeoutMs) {
      // A previous ungraceful stop (crash, plugin reload mid-paint) can leave a stale GATT claim
      // registered under our own pluginId, which would otherwise block this connect with
      // "already claimed" until the server restarts - see signalk-bluetti-plugin's BleManagerDevice
      // for the same defensive call. A no-op if we don't currently hold the claim. Servers from 2.34.0
      // release a stopped plugin's claims themselves (signalk-server#3093), so this only matters on
      // older ones - kept for them.
      await boundedCleanup(bleApi.releaseGATTDevice(address, pluginId));
      await ensureDeviceVisible(bleApi, pluginId, address, DEVICE_DISCOVERY_TIMEOUT_MS);

      const connecting = bleApi.connectGATT(address, pluginId);
      let timedOut = false;
      const conn = await Promise.race([connecting, sleep(timeoutMs).then(() => void (timedOut = true))]);
      if (timedOut || !conn) {
        // The server registers the claim as soon as `connectGATT()` is called, not once it succeeds -
        // giving up here without releasing it would leave the claim (and, once/if the connect attempt
        // does eventually land server-side, a live connection) orphaned indefinitely, since this
        // plugin never gets a handle back to disconnect it itself. `releaseGATTDevice` tears down
        // whatever the claim currently is, connected or still connecting, regardless of how the
        // original `connectGATT()` promise eventually settles - disconnecting it too if it does still
        // resolve afterwards, harmlessly, since a connection the server already released is a no-op to
        // disconnect again. The release is awaited (only the late disconnect is left in the
        // background) so a caller retrying straight away - `withRetries` - can't race it with a new
        // `connectGATT()` and get rejected with "has a GATT claim in progress" for its trouble.
        await boundedCleanup(bleApi.releaseGATTDevice(address, pluginId));
        // ...except a claim still *connecting* isn't in the server's claim table yet, only its pending
        // set. Before 2.34.0 `releaseGATTDevice` didn't touch that at all; since then
        // (signalk-server#3092) it marks the pending claim released, so the server closes the
        // connection itself when it arrives - but the device stays reserved until the server's own
        // connect returns (bounded at 60s since signalk-server#3082), and until then a retry's
        // `connectGATT()` is rejected outright with "has a GATT claim in progress". Either way, give
        // that connect a bounded chance to settle first, so the retry gets a clean slate.
        const late = await Promise.race([
          connecting.catch(() => undefined),
          sleep(Math.min(timeoutMs, CONNECT_SETTLE_GRACE_MS)).then(() => undefined),
        ]);
        if (late) {
          await boundedCleanup(bleApi.releaseGATTDevice(address, pluginId), late.disconnect());
        } else {
          void connecting.then((c) => c.disconnect()).catch(() => {});
        }
        throw new Error(`connecting to device timed out after ${timeoutMs}ms`);
      }
      // Disconnecting alone doesn't always drop the server's claim - it only clears that itself once it
      // sees the link close, which a half-dead link may never report - so every disconnect releases the
      // claim explicitly too, leaving the device free for the next paint (or another plugin).
      const released: GattConnection = {
        read: conn.read.bind(conn),
        write: conn.write.bind(conn),
        startNotifications: conn.startNotifications.bind(conn),
        stopNotifications: conn.stopNotifications.bind(conn),
        discoverServices: conn.discoverServices.bind(conn),
        onDisconnect: conn.onDisconnect.bind(conn),
        get connected() {
          return conn.connected;
        },
        async disconnect() {
          await Promise.allSettled([conn.disconnect(), bleApi.releaseGATTDevice(address, pluginId)]);
        },
      };
      return withSessionWatchdog(released, GATT_SESSION_WATCHDOG_MS, async () => {
        // Belt-and-suspenders, matching the timeout-cleanup above: `releaseGATTDevice` is the
        // authoritative claim release, `disconnect()` a secondary teardown of this specific handle -
        // do both regardless of which (if either) itself hangs or rejects.
        await boundedCleanup(bleApi.releaseGATTDevice(address, pluginId), conn.disconnect());
      });
    },
    async waitForManufacturerData(address, manufacturerId, timeoutMs) {
      // Unlike node-ble's `device.getManufacturerData()`, there's no cached-instant-read path here -
      // `BLEDeviceInfo` (from `getDevices()`/`getDevice()`) carries mac/name/rssi/seenBy but not
      // manufacturer data (see `BLEDeviceInfoSchema` in `@signalk/server-api`'s `ble-schemas.ts`) -
      // only the streamed `BLEAdvertisement` does. So this always actively waits on the stream.
      //
      // Same defensive release as `connectGatt`, and just as necessary here: a device the BLE Manager
      // still thinks *we* hold a GATT claim on (e.g. from a crash/reload mid-paint, before this call
      // ever reaches `connectGatt` below) stops advertising while claimed - which would otherwise wedge
      // this wait forever, since nothing else in this path ever calls `connectGatt` (and so never gets a
      // chance to release the stale claim) unless a fresh advertisement shows up first. A no-op if we
      // don't currently hold the claim; only needed before server 2.34.0, as in `connectGatt`.
      await boundedCleanup(bleApi.releaseGATTDevice(address, pluginId));
      return new Promise<Buffer | undefined>((resolve) => {
        const timer = setTimeout(() => {
          unsubscribe();
          resolve(undefined);
        }, timeoutMs);
        const unsubscribe = bleApi.onAdvertisement(pluginId, (adv) => {
          if (adv.mac !== address) return;
          const hex = adv.manufacturerData?.[manufacturerId];
          if (hex === undefined) return;
          clearTimeout(timer);
          unsubscribe();
          resolve(Buffer.from(hex, "hex"));
        });
      });
    },
  };
}
