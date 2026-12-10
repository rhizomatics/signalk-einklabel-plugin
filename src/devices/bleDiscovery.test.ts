import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Adapter, Device, GattCharacteristic, GattServer } from "@naugehyde/node-ble";
import {
  connectWithTimeout,
  createBluetooth,
  forEachAdvertisedDevice,
  getManufacturerId,
  getOrDiscoverDevice,
  openNodeBleGattConnection,
  waitForAdapter,
  waitForManufacturerData,
  withDiscovery,
  withDeadline,
  withRetries,
} from "./bleDiscovery";

test("createBluetooth refuses to run on a non-Linux platform", { skip: process.platform === "linux" }, () => {
  assert.throws(() => createBluetooth(), /requires Linux/);
});

test("withDiscovery refuses to run on a non-Linux platform", { skip: process.platform === "linux" }, async () => {
  await assert.rejects(
    withDiscovery(10, async () => "unreachable"),
    /requires Linux/,
  );
});

test("waitForAdapter", async (t) => {
  await t.test(
    "returns false immediately on a non-Linux platform, without retrying",
    { skip: process.platform === "linux" },
    async () => {
      const messages: string[] = [];
      assert.equal(await waitForAdapter((message) => messages.push(message)), false);
      assert.deepEqual(messages, []);
    },
  );

  await t.test("returns false immediately once already cancelled, without attempting a connection", async () => {
    const messages: string[] = [];
    assert.equal(
      await waitForAdapter(
        (message) => messages.push(message),
        () => true,
      ),
      false,
    );
    assert.deepEqual(messages, []);
  });
});

function mockAdapter(overrides: Record<string, unknown> = {}): Adapter {
  return {
    isDiscovering: async () => false,
    startDiscovery: async () => {},
    stopDiscovery: async () => {},
    ...overrides,
  } as unknown as Adapter;
}

test("waitForManufacturerData", async (t) => {
  await t.test("returns cached data immediately, without starting a discovery session", async () => {
    const calls: string[] = [];
    const adapter = mockAdapter({
      startDiscovery: async () => void calls.push("start"),
      stopDiscovery: async () => void calls.push("stop"),
    });
    const device = { getManufacturerData: async () => ({ 0x0157: Buffer.from([1, 2]) }) } as unknown as Device;
    assert.deepEqual(await waitForManufacturerData(adapter, device, 0x0157, 5000), Buffer.from([1, 2]));
    assert.deepEqual(calls, []);
  });

  await t.test("starts discovery and polls until the data arrives", async () => {
    let reads = 0;
    const device = {
      getManufacturerData: async () => {
        reads++;
        return reads < 2 ? {} : { 0x0157: Buffer.from([9]) };
      },
    } as unknown as Device;
    const calls: string[] = [];
    const adapter = mockAdapter({
      startDiscovery: async () => void calls.push("start"),
      stopDiscovery: async () => void calls.push("stop"),
    });
    assert.deepEqual(await waitForManufacturerData(adapter, device, 0x0157, 5000), Buffer.from([9]));
    assert.deepEqual(calls, ["start", "stop"]);
    assert.ok(reads >= 2);
  });

  await t.test("doesn't start/stop discovery if it was already running", async () => {
    const calls: string[] = [];
    const adapter = mockAdapter({
      isDiscovering: async () => true,
      startDiscovery: async () => void calls.push("start"),
      stopDiscovery: async () => void calls.push("stop"),
    });
    const device = { getManufacturerData: async () => ({}) } as unknown as Device;
    assert.equal(await waitForManufacturerData(adapter, device, 0x0157, 200), undefined);
    assert.deepEqual(calls, []);
  });

  await t.test("returns undefined once the timeout elapses with nothing found", async () => {
    const adapter = mockAdapter();
    const device = { getManufacturerData: async () => ({}) } as unknown as Device;
    assert.equal(await waitForManufacturerData(adapter, device, 0x0157, 200), undefined);
  });
});

test("getManufacturerId", async (t) => {
  await t.test("returns the numeric key of the advertised manufacturer data", async () => {
    const device = {
      getManufacturerData: async () => ({ 0x0157: Buffer.from([1, 2]) }),
    } as unknown as Device;
    assert.equal(await getManufacturerId(device), 0x0157);
  });

  await t.test("returns undefined when no manufacturer data is advertised", async () => {
    const device = { getManufacturerData: async () => ({}) } as unknown as Device;
    assert.equal(await getManufacturerId(device), undefined);
  });

  await t.test("returns undefined when reading manufacturer data fails", async () => {
    const device = {
      getManufacturerData: async () => {
        throw new Error("not connected");
      },
    } as unknown as Device;
    assert.equal(await getManufacturerId(device), undefined);
  });
});

test("forEachAdvertisedDevice", async (t) => {
  await t.test("reads each device's advertisement once and hands it to fn", async () => {
    const devices: Record<string, Device> = {
      "AA:AA:AA:AA:AA:AA": {
        getName: async () => "Label 1",
        getManufacturerData: async () => ({ 0x0157: Buffer.from([9]) }),
      } as unknown as Device,
      "BB:BB:BB:BB:BB:BB": {
        getName: async () => undefined,
        getManufacturerData: async () => ({}),
      } as unknown as Device,
    };
    const adapter = {
      devices: async () => Object.keys(devices),
      getDevice: async (address: string) => devices[address],
    } as unknown as Adapter;

    const seen: {
      address: string;
      name?: string;
      manufacturerId?: number;
      manufacturerData?: Buffer;
    }[] = [];
    await forEachAdvertisedDevice(adapter, async (advertised) => {
      seen.push({
        address: advertised.address,
        name: advertised.name,
        manufacturerId: advertised.manufacturerId,
        manufacturerData: advertised.manufacturerData,
      });
    });

    assert.deepEqual(seen, [
      {
        address: "AA:AA:AA:AA:AA:AA",
        name: "Label 1",
        manufacturerId: 0x0157,
        manufacturerData: Buffer.from([9]),
      },
      {
        address: "BB:BB:BB:BB:BB:BB",
        name: undefined,
        manufacturerId: undefined,
        manufacturerData: undefined,
      },
    ]);
  });

  await t.test("skips a device BlueZ drops from its cache between listing and lookup", async () => {
    const adapter = {
      devices: async () => ["AA:AA:AA:AA:AA:AA"],
      getDevice: async () => {
        throw new Error("org.bluez.Error.DoesNotExist");
      },
    } as unknown as Adapter;

    let calls = 0;
    await forEachAdvertisedDevice(adapter, async () => {
      calls++;
    });
    assert.equal(calls, 0);
  });
});

test("getOrDiscoverDevice", async (t) => {
  await t.test("returns an already-known device without starting discovery", async () => {
    const device = {} as unknown as Device;
    let startDiscoveryCalls = 0;
    const adapter = {
      getDevice: async () => device,
      isDiscovering: async () => false,
      startDiscovery: async () => {
        startDiscoveryCalls++;
      },
    } as unknown as Adapter;

    assert.equal(await getOrDiscoverDevice(adapter, "AA:AA:AA:AA:AA:AA", 1000), device);
    assert.equal(startDiscoveryCalls, 0);
  });

  await t.test("starts and stops discovery around waitDevice when BlueZ has no cached device", async () => {
    const device = {} as unknown as Device;
    const calls: string[] = [];
    const adapter = {
      getDevice: async () => {
        throw new Error("org.bluez.Error.DoesNotExist");
      },
      isDiscovering: async () => false,
      startDiscovery: async () => {
        calls.push("start");
      },
      stopDiscovery: async () => {
        calls.push("stop");
      },
      waitDevice: async () => {
        calls.push("wait");
        return device;
      },
    } as unknown as Adapter;

    assert.equal(await getOrDiscoverDevice(adapter, "AA:AA:AA:AA:AA:AA", 1000), device);
    assert.deepEqual(calls, ["start", "wait", "stop"]);
  });

  await t.test("does not toggle discovery when it was already running", async () => {
    const device = {} as unknown as Device;
    const calls: string[] = [];
    const adapter = {
      getDevice: async () => {
        throw new Error("org.bluez.Error.DoesNotExist");
      },
      isDiscovering: async () => true,
      startDiscovery: async () => {
        calls.push("start");
      },
      stopDiscovery: async () => {
        calls.push("stop");
      },
      waitDevice: async () => {
        calls.push("wait");
        return device;
      },
    } as unknown as Adapter;

    assert.equal(await getOrDiscoverDevice(adapter, "AA:AA:AA:AA:AA:AA", 1000), device);
    assert.deepEqual(calls, ["wait"]);
  });

  await t.test("stops discovery even when waitDevice rejects (device never showed up)", async () => {
    const calls: string[] = [];
    const adapter = {
      getDevice: async () => {
        throw new Error("org.bluez.Error.DoesNotExist");
      },
      isDiscovering: async () => false,
      startDiscovery: async () => {
        calls.push("start");
      },
      stopDiscovery: async () => {
        calls.push("stop");
      },
      waitDevice: async () => {
        calls.push("wait");
        throw new Error("timed out waiting for device");
      },
    } as unknown as Adapter;

    await assert.rejects(getOrDiscoverDevice(adapter, "AA:AA:AA:AA:AA:AA", 1000), /timed out waiting for device/);
    assert.deepEqual(calls, ["start", "wait", "stop"]);
  });
});

test("withRetries", async (t) => {
  await t.test("returns the first successful result without retrying", async () => {
    let calls = 0;
    const result = await withRetries(3, async () => {
      calls++;
      return "ok";
    });
    assert.equal(result, "ok");
    assert.equal(calls, 1);
  });

  await t.test("retries after a failure and returns the eventual success", async () => {
    let calls = 0;
    const result = await withRetries(3, async (attempt) => {
      calls++;
      if (attempt < 2) throw new Error("not yet");
      return "ok";
    });
    assert.equal(result, "ok");
    assert.equal(calls, 2);
  });

  await t.test("throws the last error once attempts are exhausted", async () => {
    let calls = 0;
    await assert.rejects(
      withRetries(3, async () => {
        calls++;
        throw new Error(`fail ${calls}`);
      }),
      /fail 3/,
    );
    assert.equal(calls, 3);
  });

  await t.test("reports every failed attempt to onError and pauses between attempts", async () => {
    const errors: string[] = [];
    const startedAt: number[] = [];
    await assert.rejects(
      withRetries(
        3,
        async (attempt) => {
          startedAt.push(Date.now());
          throw new Error(`fail ${attempt}`);
        },
        { delayMs: 20, onError: (err, attempt) => errors.push(`${attempt}:${(err as Error).message}`) },
      ),
      /fail 3/,
    );
    assert.deepEqual(errors, ["1:fail 1", "2:fail 2", "3:fail 3"]);
    // setTimeout can fire a millisecond early, so allow a little slack under the nominal 20ms.
    assert.ok(
      startedAt[1] - startedAt[0] >= 18,
      `expected a pause before attempt 2, got ${startedAt[1] - startedAt[0]}ms`,
    );
    assert.ok(
      startedAt[2] - startedAt[1] >= 18,
      `expected a pause before attempt 3, got ${startedAt[2] - startedAt[1]}ms`,
    );
  });

  await t.test("stops retrying once shouldStop is true, rethrowing the last error", async () => {
    let calls = 0;
    let stopping = false;
    await assert.rejects(
      withRetries(
        5,
        async () => {
          calls++;
          stopping = true;
          throw new Error(`fail ${calls}`);
        },
        { delayMs: 1_000, shouldStop: () => stopping },
      ),
      /fail 1/,
    );
    assert.equal(calls, 1);
  });

  await t.test("stops retrying when stop arrives during the pause between attempts", async () => {
    let calls = 0;
    let stopping = false;
    await assert.rejects(
      withRetries(
        5,
        async () => {
          calls++;
          setTimeout(() => (stopping = true), 5);
          throw new Error(`fail ${calls}`);
        },
        { delayMs: 20, shouldStop: () => stopping },
      ),
      /fail 1/,
    );
    assert.equal(calls, 1);
  });

  await t.test("treats anything less than 1 as a single attempt", async () => {
    let calls = 0;
    await assert.rejects(
      withRetries(0, async () => {
        calls++;
        throw new Error("fail");
      }),
    );
    assert.equal(calls, 1);
  });
});

test("connectWithTimeout", async (t) => {
  await t.test("resolves when connect() resolves before the timeout", async () => {
    const device = { connect: async () => {}, disconnect: async () => {} } as unknown as Device;
    await connectWithTimeout(device, 1000);
  });

  await t.test("rejects when connect() never settles within the timeout", async () => {
    const device = {
      connect: () => new Promise<void>(() => {}),
      disconnect: async () => {},
    } as unknown as Device;
    await assert.rejects(connectWithTimeout(device, 20), /timed out after 20ms/);
  });

  await t.test("propagates a connect() rejection that happens before the timeout", async () => {
    const device = {
      connect: async () => {
        throw new Error("no route to device");
      },
      disconnect: async () => {},
    } as unknown as Device;
    await assert.rejects(connectWithTimeout(device, 1000), /no route to device/);
  });
});

function fakeCharacteristic(overrides: Record<string, unknown> = {}): GattCharacteristic {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    readValue: async () => Buffer.from([]),
    writeValueWithResponse: async () => {},
    writeValueWithoutResponse: async () => {},
    startNotifications: async () => {},
    stopNotifications: async () => {},
    getFlags: async () => [],
    ...overrides,
  }) as unknown as GattCharacteristic;
}

function fakeDevice(services: Record<string, Record<string, GattCharacteristic>>): { device: Device; calls: string[] } {
  const calls: string[] = [];
  const emitter = new EventEmitter();
  const gattServer: GattServer = {
    services: async () => Object.keys(services),
    getPrimaryService: async (serviceUuid: string) => {
      calls.push(`getPrimaryService:${serviceUuid}`);
      return {
        isPrimary: async () => true,
        getUUID: async () => serviceUuid,
        toString: async () => serviceUuid,
        characteristics: async () => Object.keys(services[serviceUuid]),
        getCharacteristic: async (charUuid: string) => {
          calls.push(`getCharacteristic:${serviceUuid}:${charUuid}`);
          return services[serviceUuid][charUuid];
        },
      };
    },
  } as unknown as GattServer;
  const device = Object.assign(emitter, {
    gatt: async () => gattServer,
    disconnect: async () => {
      calls.push("disconnect");
      emitter.emit("disconnect", { connected: false });
    },
  }) as unknown as Device;
  return { device, calls };
}

test("openNodeBleGattConnection", async (t) => {
  await t.test("read resolves the characteristic once and reads its value", async () => {
    const char = fakeCharacteristic({ readValue: async () => Buffer.from([1, 2, 3]) });
    const { device, calls } = fakeDevice({ "svc-1": { "char-1": char } });
    const conn = openNodeBleGattConnection(device);

    assert.deepEqual(await conn.read("svc-1", "char-1"), Buffer.from([1, 2, 3]));
    await conn.read("svc-1", "char-1");
    assert.deepEqual(
      calls.filter((c) => c.startsWith("get")),
      ["getPrimaryService:svc-1", "getCharacteristic:svc-1:char-1"],
    );
  });

  await t.test("write withResponse=false uses writeValueWithoutResponse", async () => {
    const writes: string[] = [];
    const char = fakeCharacteristic({
      writeValueWithoutResponse: async (data: Buffer) => void writes.push(`withoutResponse:${data.toString("hex")}`),
      writeValueWithResponse: async (data: Buffer) => void writes.push(`withResponse:${data.toString("hex")}`),
    });
    const { device } = fakeDevice({ "svc-1": { "char-1": char } });
    const conn = openNodeBleGattConnection(device);

    await conn.write("svc-1", "char-1", Buffer.from([0xaa]), false);
    await conn.write("svc-1", "char-1", Buffer.from([0xbb]));
    assert.deepEqual(writes, ["withoutResponse:aa", "withResponse:bb"]);
  });

  await t.test(
    "startNotifications registers a listener and enables notifications, delivering values to the callback",
    async () => {
      const char = fakeCharacteristic();
      const { device } = fakeDevice({ "svc-1": { "char-1": char } });
      const conn = openNodeBleGattConnection(device);

      const received: Buffer[] = [];
      await conn.startNotifications("svc-1", "char-1", (data) => received.push(data));
      (char as unknown as EventEmitter).emit("valuechanged", Buffer.from([9]));
      assert.deepEqual(received, [Buffer.from([9])]);
    },
  );

  await t.test("stopNotifications removes the listener so later events are ignored", async () => {
    const char = fakeCharacteristic();
    const { device } = fakeDevice({ "svc-1": { "char-1": char } });
    const conn = openNodeBleGattConnection(device);

    const received: Buffer[] = [];
    await conn.startNotifications("svc-1", "char-1", (data) => received.push(data));
    await conn.stopNotifications("svc-1", "char-1");
    (char as unknown as EventEmitter).emit("valuechanged", Buffer.from([9]));
    assert.deepEqual(received, []);
  });

  await t.test("discoverServices walks every service and characteristic", async () => {
    const { device } = fakeDevice({
      "svc-1": { "char-1": fakeCharacteristic({ getFlags: async () => ["read", "write"] }) },
      "svc-2": { "char-2": fakeCharacteristic(), "char-3": fakeCharacteristic() },
    });
    const conn = openNodeBleGattConnection(device);

    assert.deepEqual(await conn.discoverServices(), [
      { uuid: "svc-1", characteristics: [{ uuid: "char-1", properties: ["read", "write"] }] },
      {
        uuid: "svc-2",
        characteristics: [
          { uuid: "char-2", properties: [] },
          { uuid: "char-3", properties: [] },
        ],
      },
    ]);
  });

  await t.test("disconnect calls through to the device and connected reflects the disconnect event", async () => {
    const { device, calls } = fakeDevice({});
    const conn = openNodeBleGattConnection(device);

    assert.equal(conn.connected, true);
    await conn.disconnect();
    assert.deepEqual(calls, ["disconnect"]);
    assert.equal(conn.connected, false);
  });
});

test("withDeadline", async (t) => {
  await t.test("resolves with the result when the promise settles in time", async () => {
    assert.equal(await withDeadline(Promise.resolve(42), 1000, "work"), 42);
  });

  await t.test("passes through the promise's own rejection", async () => {
    await assert.rejects(withDeadline(Promise.reject(new Error("boom")), 1000, "work"), /boom/);
  });

  await t.test("rejects naming the work once the deadline passes, even if the promise never settles", async () => {
    await assert.rejects(
      withDeadline(new Promise(() => {}), 20, "paint attempt 1/3"),
      /paint attempt 1\/3 timed out after 20ms/,
    );
  });
});
