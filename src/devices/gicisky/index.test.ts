import test from "node:test";
import assert from "node:assert/strict";
import { GiciskyDriver } from "./index";
import { GattConnection } from "../gattConnection";
import { BleBackend } from "../bleBackend";
import { Bitmap } from "../../render/types";
import { Colour } from "../types";
import { GICISKY_MANUFACTURER_ID, decodeAdvertisedInfo } from "./protocol";

const CMD_SERVICE = "0000fef0-0000-1000-8000-00805f9b34fb";
const CMD_CHAR = "0000fef1-0000-1000-8000-00805f9b34fb";
const IMG_CHAR = "0000fef2-0000-1000-8000-00805f9b34fb";

/**
 * Simulates a gicisky device's ack-per-write protocol: `write()` looks at what was just written and
 * schedules the matching notification on whatever `startNotifications` callback is currently
 * registered - mirrors the real device's behaviour closely enough to exercise `AckChannel`'s
 * single-slot dispatch and the chunked-transfer loop in `paint()` without a real GATT connection.
 */
function fakeGiciskyConnection(
  deviceChunkSize: number,
  /** Answers the image chunk at part index `afterPart` with `ack` instead of the usual "next part" ack. */
  override?: { afterPart: number; ack: Buffer },
): { conn: GattConnection; writes: { charUuid: string; data: Buffer }[] } {
  const writes: { charUuid: string; data: Buffer }[] = [];
  let notify: ((data: Buffer) => void) | undefined;
  let nextPart = 0;

  const conn: GattConnection = {
    discoverServices: async () => [
      {
        uuid: CMD_SERVICE,
        characteristics: [
          { uuid: CMD_CHAR, properties: [] },
          { uuid: IMG_CHAR, properties: [] },
        ],
      },
    ],
    startNotifications: async (_service: string, _char: string, callback: (data: Buffer) => void) => {
      notify = callback;
    },
    stopNotifications: async () => {
      notify = undefined;
    },
    write: async (_service: string, charUuid: string, data: Buffer) => {
      writes.push({ charUuid, data: Buffer.from(data) });
      queueMicrotask(() => {
        if (charUuid === CMD_CHAR && data[0] === 0x01) {
          const ack = Buffer.alloc(3);
          ack[0] = 0x01;
          ack.writeUInt16LE(deviceChunkSize, 1);
          notify?.(ack);
        } else if (charUuid === CMD_CHAR && data[0] === 0x02) {
          notify?.(Buffer.from([0x02, 0x00]));
        } else if (charUuid === CMD_CHAR && data[0] === 0x03) {
          nextPart = 0;
          const ack = Buffer.alloc(6);
          ack[0] = 0x05;
          ack.writeUInt32LE(nextPart, 2);
          notify?.(ack);
        } else if (charUuid === IMG_CHAR && override && data.readUInt32LE(0) === override.afterPart) {
          notify?.(override.ack);
        } else if (charUuid === IMG_CHAR) {
          nextPart += 1;
          const ack = Buffer.alloc(6);
          ack[0] = 0x05;
          ack.writeUInt32LE(nextPart, 2);
          notify?.(ack);
        }
      });
    },
    read: async () => Buffer.from([]),
    disconnect: async () => {},
    connected: true,
    onDisconnect: () => {},
  } as unknown as GattConnection;

  return { conn, writes };
}

function fakeBackend(conn: GattConnection, manufacturerData: Buffer | undefined = undefined): BleBackend {
  return {
    connectGatt: async () => conn,
    waitForManufacturerData: async () => manufacturerData,
  };
}

function tinyBlackBitmap(size: number): Bitmap {
  return {
    width: size,
    height: size,
    data: new Uint8Array(size * size * 4).fill(0).map((_, i) => (i % 4 === 3 ? 255 : 0)),
  };
}

test("GiciskyDriver.paint", async (t) => {
  await t.test("uploads the encoded image in chunks and completes once the device acks the last part", async () => {
    const { conn, writes } = fakeGiciskyConnection(4 + 4); // header(4) + 4 bytes/chunk
    const driver = new GiciskyDriver();

    await driver.paint(tinyBlackBitmap(8), {
      address: "AA:BB:CC:DD:EE:FF",
      modelOverride: { label: "test", width: 8, height: 8, voffset: 0, colours: ["black", "white"] },
      gattBackend: fakeBackend(conn),
    });

    const requestBlockSize = writes.filter((w) => w.charUuid === CMD_CHAR && w.data[0] === 0x01);
    const writeScreen = writes.filter((w) => w.charUuid === CMD_CHAR && w.data[0] === 0x02);
    const startTransfer = writes.filter((w) => w.charUuid === CMD_CHAR && w.data[0] === 0x03);
    const chunks = writes.filter((w) => w.charUuid === IMG_CHAR);

    assert.equal(requestBlockSize.length, 1);
    assert.equal(writeScreen.length, 1);
    assert.equal(startTransfer.length, 1);
    // An 8x8 BW bitmap packs to 8 bytes (1 bit/pixel, 8 px/row/byte) - at 4 payload bytes/chunk that's 2 chunks.
    assert.equal(chunks.length, 2);
    // Each image-data packet is a 4-byte LE part index followed by its chunk.
    assert.equal(chunks[0].data.readUInt32LE(0), 0);
    assert.equal(chunks[1].data.readUInt32LE(0), 1);
  });

  await t.test("throws when the device stalls, repeatedly re-requesting the same part", async () => {
    const { conn } = fakeGiciskyConnection(4 + 4);
    // Force the fake device to keep re-acking part 0 forever by overriding its write behaviour.
    let notify: ((data: Buffer) => void) | undefined;
    const stallingConn: GattConnection = {
      ...conn,
      startNotifications: async (_service: string, _char: string, callback: (data: Buffer) => void) => {
        notify = callback;
      },
      write: async (_service: string, charUuid: string, data: Buffer) => {
        queueMicrotask(() => {
          if (charUuid === CMD_CHAR && data[0] === 0x01) {
            const ack = Buffer.alloc(3);
            ack[0] = 0x01;
            ack.writeUInt16LE(8, 1);
            notify?.(ack);
          } else if (charUuid === CMD_CHAR && data[0] === 0x03) {
            const ack = Buffer.alloc(6);
            ack[0] = 0x05;
            ack.writeUInt32LE(0, 2);
            notify?.(ack);
          } else {
            const ack = Buffer.alloc(6);
            ack[0] = 0x05;
            ack.writeUInt32LE(0, 2); // always re-requests part 0
            notify?.(ack);
          }
        });
      },
    } as unknown as GattConnection;

    const driver = new GiciskyDriver();
    await assert.rejects(
      driver.paint(tinyBlackBitmap(8), {
        address: "AA:BB:CC:DD:EE:FF",
        modelOverride: { label: "test", width: 8, height: 8, voffset: 0, colours: ["black", "white"] },
        gattBackend: fakeBackend(stallingConn),
      }),
      /image transfer stalled/,
    );
  });

  await t.test(
    "treats a non-zero status in reply to the final chunk as transfer complete (seen on a 2.9in BWRY)",
    async () => {
      // 8x8 BW packs to 8 bytes = 2 chunks of 4 - part 1 is the last one.
      const { conn, writes } = fakeGiciskyConnection(4 + 4, { afterPart: 1, ack: Buffer.from("050800000000", "hex") });
      const driver = new GiciskyDriver();

      await driver.paint(tinyBlackBitmap(8), {
        address: "AA:BB:CC:DD:EE:FF",
        modelOverride: { label: "test", width: 8, height: 8, voffset: 0, colours: ["black", "white"] },
        gattBackend: fakeBackend(conn),
      });

      assert.equal(writes.filter((w) => w.charUuid === IMG_CHAR).length, 2);
    },
  );

  await t.test("still throws on a non-zero status before the final chunk", async () => {
    const { conn } = fakeGiciskyConnection(4 + 4, { afterPart: 0, ack: Buffer.from("050800000000", "hex") });
    const driver = new GiciskyDriver();

    await assert.rejects(
      driver.paint(tinyBlackBitmap(8), {
        address: "AA:BB:CC:DD:EE:FF",
        modelOverride: { label: "test", width: 8, height: 8, voffset: 0, colours: ["black", "white"] },
        gattBackend: fakeBackend(conn),
      }),
      /error transferring image part 0/,
    );
  });

  await t.test("falls back to the configured pid when the device isn't advertising", async () => {
    const { conn, writes } = fakeGiciskyConnection(244);
    const driver = new GiciskyDriver();

    // 0x0028 is the 2.9" BW (296x128) - no advertisement, so only `pid` can identify it.
    await driver.paint(tinyBlackBitmap(8), {
      address: "AA:BB:CC:DD:EE:FF",
      pid: 0x0028,
      gattBackend: fakeBackend(conn, undefined),
    });

    assert.ok(writes.some((w) => w.charUuid === IMG_CHAR));
  });

  await t.test("throws with a helpful message when no advertisement and no modelOverride are available", async () => {
    const { conn } = fakeGiciskyConnection(8);
    const driver = new GiciskyDriver();
    await assert.rejects(
      driver.paint(tinyBlackBitmap(8), { address: "AA:BB:CC:DD:EE:FF", gattBackend: fakeBackend(conn, undefined) }),
      /isn't advertising/,
    );
  });

  // 0x004b is the 4.2" BWR, normally sent plain; a small modelOverride keeps the payload tiny.
  const bwrOverride = {
    label: "test",
    width: 8,
    height: 8,
    voffset: 0,
    colours: ["black", "white", "red"] as Colour[],
  };

  await t.test(
    'compressionFormat "chunked" sends a plain BWR panel with chunk framing and the flagged writeScreen',
    async () => {
      const { conn, writes } = fakeGiciskyConnection(244);
      const driver = new GiciskyDriver();

      await driver.paint(tinyBlackBitmap(8), {
        address: "AA:BB:CC:DD:EE:FF",
        pid: 0x004b,
        modelOverride: bwrOverride,
        compressionFormat: "chunked",
        gattBackend: fakeBackend(conn, undefined),
      });

      const writeScreen = writes.find((w) => w.charUuid === CMD_CHAR && w.data[0] === 0x02)!;
      assert.equal(writeScreen.data.length, 6);
      assert.equal(writeScreen.data[5], 0x01);
      const payload = Buffer.concat(writes.filter((w) => w.charUuid === IMG_CHAR).map((w) => w.data.subarray(4)));
      // [4B LE red-plane length = 8 bytes] then an 8-byte chunk per plane - too short to compress, so raw 0x74.
      assert.equal(payload.readUInt32LE(0), 8);
      assert.deepEqual([...payload.subarray(4, 7)], [0x74, 3 + 8, 8]);
      assert.equal(writeScreen.data.readUInt32LE(1), payload.length);
    },
  );

  await t.test('compressionFormat "auto" keeps a plain BWR panel on the 8-byte writeScreen', async () => {
    const { conn, writes } = fakeGiciskyConnection(244);
    const driver = new GiciskyDriver();

    await driver.paint(tinyBlackBitmap(8), {
      address: "AA:BB:CC:DD:EE:FF",
      pid: 0x004b,
      modelOverride: bwrOverride,
      gattBackend: fakeBackend(conn, undefined),
    });

    const writeScreen = writes.find((w) => w.charUuid === CMD_CHAR && w.data[0] === 0x02)!;
    assert.equal(writeScreen.data.length, 8);
    assert.equal(writeScreen.data.readUInt32LE(1), 16);
  });

  await t.test('compressionFormat "chunked" rejects a black/white-only panel instead of sending it plain', async () => {
    const { conn } = fakeGiciskyConnection(244);
    const driver = new GiciskyDriver();
    await assert.rejects(
      driver.paint(tinyBlackBitmap(8), {
        address: "AA:BB:CC:DD:EE:FF",
        pid: 0x0028,
        compressionFormat: "chunked",
        gattBackend: fakeBackend(conn, undefined),
      }),
      /compressionFormat "chunked" needs/,
    );
  });
});

test("GiciskyDriver.identifyDevice", async (t) => {
  await t.test("decodes advertised manufacturer data without connecting", async () => {
    const driver = new GiciskyDriver();
    // deviceId 0x0028 ("2.9\" BW"): hardware = (data[4]<<8)|data[0], deviceId = hardware & 0x3fff.
    const manufacturerData = Buffer.from([0x28, 50, 0, 0, 0]);
    const info = decodeAdvertisedInfo(manufacturerData);
    assert.equal(info?.deviceId, 0x0028);

    const found = await driver.identifyDevice({
      address: "AA:BB:CC:DD:EE:FF",
      name: "gicisky",
      manufacturerId: GICISKY_MANUFACTURER_ID,
      manufacturerData,
      rssi: -60,
    });

    assert.equal(found.pid, 0x0028);
    assert.equal(found.metadata?.label, '2.9" BW');
    assert.equal(found.batteryMv, 5000);
    assert.equal(found.rssi, -60);
  });
});
