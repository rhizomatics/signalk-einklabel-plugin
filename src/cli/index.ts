#!/usr/bin/env node
import { readFile, writeFile } from "fs/promises";
import { basename, dirname } from "path";
import { Command } from "commander";
import { DOMParser } from "@xmldom/xmldom";
import { allDrivers, getDriver, registerDriver } from "../devices/registry";
import { ZhsunycoDriver } from "../devices/zhsunyco";
import { GiciskyDriver } from "../devices/gicisky";
import {
  connectWithTimeout,
  createBluetooth,
  forEachAdvertisedDevice,
  getManufacturerId,
  getOrDiscoverDevice,
  openNodeBleGattConnection,
  withDiscovery,
  withRetries,
} from "../devices/bleDiscovery";
import { COMPRESSION_FORMATS, Colour, CompressionFormat, DeviceModelOverride } from "../devices/types";
import { ReframeMode } from "../render/reframe";
import { MIRROR_MODES, MirrorMode, mirrorBitmap } from "../render/mirror";
import { SvgRenderer } from "../render/svgRenderer";
import { bitmapToPng } from "../render/png";
import {
  Binding,
  findBindings,
  parseBinding,
  readTemplateDimensions,
  renderBinding,
  resolveBinding,
} from "../render/binding";
import { normalizeAssetKey, resolveAssetPath } from "../render/assets";
import { BUNDLED_TEMPLATES_DIR } from "../config";
import { assembleExampleContext, assembleLiveContext } from "./liveContext";
import { fetchJson } from "../httpJson";
import { logDebug, setLogLevel } from "./log";
import { TemplateContext } from "../render/types";

registerDriver(new ZhsunycoDriver());
registerDriver(new GiciskyDriver());

const VENDOR_IDENTIFY_TIMEOUT_MS = 30_000;

/** Tried in order when -u/--url is omitted (and -e/--example-data isn't given) - first one that answers wins. */
export const DEFAULT_SIGNALK_URLS = ["http://localhost", "http://localhost:3000", "https://localhost"];

const COLOUR_CODES: Record<string, Colour[]> = {
  BW: ["black", "white"],
  BWR: ["black", "white", "red"],
  BWRY: ["black", "white", "red", "yellow"],
};

export function parseColours(code: string): Colour[] {
  const colours = COLOUR_CODES[code.toUpperCase()];
  if (!colours) {
    throw new Error(`unknown --colours value "${code}" - expected one of ${Object.keys(COLOUR_CODES).join(", ")}`);
  }
  return colours;
}

const REFRAME_MODES: ReframeMode[] = ["crop", "scale", "fixed"];

export function parseReframeMode(value: string): ReframeMode {
  if (!(REFRAME_MODES as string[]).includes(value)) {
    throw new Error(`unknown --reframe value "${value}" - expected one of ${REFRAME_MODES.join(", ")}`);
  }
  return value as ReframeMode;
}

export function parseMirrorMode(value: string): MirrorMode {
  if (!(MIRROR_MODES as string[]).includes(value)) {
    throw new Error(`unknown --mirror value "${value}" - expected one of ${MIRROR_MODES.join(", ")}`);
  }
  return value as MirrorMode;
}

export function parseCompressionFormat(value: string): CompressionFormat {
  if (!(COMPRESSION_FORMATS as string[]).includes(value)) {
    throw new Error(
      `unknown --compression-format value "${value}" - expected one of ${COMPRESSION_FORMATS.join(", ")}`,
    );
  }
  return value as CompressionFormat;
}

/** Probes DEFAULT_SIGNALK_URLS in order and returns the first that answers a plain GET - used when -u/--url is omitted. */
async function resolveDefaultUrl(): Promise<string> {
  for (const candidate of DEFAULT_SIGNALK_URLS) {
    try {
      logDebug(`probing ${candidate} as a default SignalK server`);
      await fetchJson(`${candidate}/signalk`);
      return candidate;
    } catch (err) {
      logDebug(`${candidate} did not answer: ${(err as Error).message}`);
    }
  }
  throw new Error(
    `no -u/--url given and none of ${DEFAULT_SIGNALK_URLS.join(", ")} answered - specify the server explicitly with -u/--url`,
  );
}

const DEFAULT_RENDER_WIDTH = 416;
const DEFAULT_RENDER_HEIGHT = 240;

/** Shared by every command's -w/--width and --height: an explicit flag always wins; otherwise the first defined value in `sources` (in order); otherwise a generic last-resort default. */
function resolveDimension(explicit: string | undefined, sources: (number | undefined)[], fallback: number): number {
  if (explicit !== undefined) return Number(explicit);
  return sources.find((value) => value !== undefined) ?? fallback;
}

/** Shared by every command that takes -u/--url and -e/--example-data - -e wins when both are present; when neither is given, probes DEFAULT_SIGNALK_URLS for a default. */
export async function assembleContext(
  opts: { url?: string; exampleData?: string },
  bindings: Binding[],
): Promise<TemplateContext> {
  if (opts.exampleData) return assembleExampleContext(opts.exampleData, bindings);
  const url = opts.url ?? (await resolveDefaultUrl());
  return assembleLiveContext(url, bindings);
}

/** Connects long enough to read the advertised name and manufacturer ID, then matches against registered drivers. */
async function identifyVendor(address: string): Promise<string> {
  const { bluetooth, destroy } = createBluetooth();
  try {
    logDebug(`connecting to ${address} to identify its vendor (timeout ${VENDOR_IDENTIFY_TIMEOUT_MS}ms)`);
    const adapter = await bluetooth.defaultAdapter();
    const device = await getOrDiscoverDevice(adapter, address, VENDOR_IDENTIFY_TIMEOUT_MS);
    const name = await device.getName().catch(() => undefined);
    const manufacturerId = await getManufacturerId(device);
    logDebug(`${address}: advertised name="${name ?? ""}" manufacturerId=${manufacturerId ?? "unknown"}`);
    const driver = allDrivers().find((candidate) => candidate.matchesAdvertisement(name, manufacturerId));
    if (!driver) {
      throw new Error(
        `no registered vendor driver recognises device "${name ?? address}" - specify --vendor explicitly`,
      );
    }
    return driver.vendor;
  } finally {
    destroy();
  }
}

/**
 * Values passed via `-r`/`--require` (repeatable, `--require=value` form included), read directly from
 * `process.argv` rather than through commander - see the doc comment below on why.
 */
function scanRequireModules(argv: string[]): string[] {
  const modules: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-r" || arg === "--require") {
      if (argv[i + 1]) modules.push(argv[i + 1]);
    } else if (arg.startsWith("--require=")) {
      modules.push(arg.slice("--require=".length));
    }
  }
  return modules;
}

// `program` is created (and exported) before anything is `require()`'d below, and before any built-in
// `.command(...)` is defined - a `-r`'d extension module commonly `require()`s this same compiled file
// (e.g. `require(".../dist/cli/index.js")`) to get at `program`/`assembleContext`/etc; since that's a
// circular require back into the module currently being loaded, Node hands it back this module's
// *exports object as it exists so far*, not the finished one - so `program` has to already be assigned
// by this point, or the extension would see it as `undefined`.
export const program = new Command();
program.name("esl-cli").description("Local CLI for testing ESL device scan and paint without a SignalK server");

program.option(
  "-r, --require <module>",
  "require a module before running, e.g. an npm package that registers a vendor driver/template provider or contributes its own subcommands (repeatable) - loaded before any command is parsed",
  (value, previous: string[] | undefined = []) => [...previous, value],
);
program.option("-l, --log-level <level>", "log verbosity: info or debug (e.g. trace which URLs are fetched)", "info");

program.hook("preAction", () => {
  setLogLevel(program.opts().logLevel);
});

// Loaded here - after `program` exists (see above) but before any built-in `.command(...)` is defined,
// and well before `.parseAsync()` at the bottom of this file - not in a commander `preAction` hook (as
// this used to work), which only runs *after* commander has already resolved which command was invoked
// and parsed its arguments. That timing is fine for a `-r`'d module that only registers a vendor driver
// or template provider (an already-defined command's own action merely consults those registries when
// it runs), but too late for one to contribute a brand-new *subcommand* (e.g. a companion plugin adding
// its own `prompt`/`generate`) to this same invocation - by the time `preAction` fires, commander has
// already decided there's no such command.
for (const mod of scanRequireModules(process.argv)) {
  require(mod);
}

program
  .command("vendors")
  .description("List supported vendors and the device models each has confirmed metadata for")
  .action(() => {
    const header = ["vendor", "pid", "hwid", "label", "size", "colours"];
    const rows: string[][] = [];
    for (const driver of allDrivers()) {
      for (const device of driver.supportedDevices()) {
        rows.push([
          driver.vendor,
          `0x${device.pid.toString(16).padStart(4, "0")}`,
          device.hwVersion ? `0x${device.hwVersion}` : "",
          device.label,
          `${device.width}x${device.height}`,
          device.colours.join(","),
        ]);
      }
    }
    if (rows.length === 0) {
      console.log("(no confirmed devices yet)");
      return;
    }
    const widths = header.map((title, col) => Math.max(title.length, ...rows.map((row) => row[col].length)));
    const printRow = (row: string[]) => console.log(row.map((cell, col) => cell.padEnd(widths[col])).join("  "));
    printRow(header);
    rows.forEach(printRow);
  });

program
  .command("scan")
  .description("Scan for supported BLE ESL devices across all registered vendor drivers")
  .option("-d, --duration <seconds>", "scan duration in seconds", "30")
  .option(
    "-a, --all-devices",
    "list every nearby BLE device, not just ones a registered driver recognised - unmatched devices show address/name/mfr/rssi only, since there's no driver to do a vendor-specific read like battery",
  )
  .action(async (opts) => {
    const durationMs = Number(opts.duration) * 1000;
    const header = ["vendor", "address", "name", "pid", "hwid", "label", "mfr", "battery", "rssi"];
    const rows: string[][] = [];
    let matchedCount = 0;
    const drivers = allDrivers();
    logDebug(`scanning for ${durationMs}ms`);
    await withDiscovery(durationMs, async (adapter) => {
      await forEachAdvertisedDevice(adapter, async ({ device, address, name, manufacturerId, manufacturerData }) => {
        const driver = drivers.find((candidate) => candidate.matchesAdvertisement(name, manufacturerId));
        const mfr = manufacturerId !== undefined ? `0x${manufacturerId.toString(16).padStart(4, "0")}` : "";
        const rssi = await device
          .getRSSI()
          .then((value) => (value === undefined ? undefined : Number(value)))
          .catch(() => undefined);
        if (!driver) {
          if (opts.allDevices) {
            rows.push(["(unmatched)", address, name ?? "", "", "", "", mfr, "", String(rssi ?? "")]);
          }
          return;
        }
        matchedCount++;
        const found = await driver.identifyDevice({ address, name, manufacturerId, manufacturerData, rssi }, () =>
          connectWithTimeout(device, VENDOR_IDENTIFY_TIMEOUT_MS).then(() => openNodeBleGattConnection(device)),
        );
        logDebug(`${driver.vendor}: identified ${found.name ?? found.address}`);
        const pid = found.pid !== undefined ? `0x${found.pid.toString(16).padStart(4, "0")}` : "";
        const hwid = found.hwVersion ? `0x${found.hwVersion}` : "";
        const label = found.metadata?.label ?? "";
        const battery = found.batteryMv !== undefined ? `${found.batteryMv}mV` : "";
        rows.push([
          driver.vendor,
          found.address,
          found.name ?? "",
          pid,
          hwid,
          label,
          mfr,
          battery,
          String(found.rssi ?? ""),
        ]);
      });
    });
    if (matchedCount === 0) {
      console.log(`no devices found in ${opts.duration}s - try a longer scan with -d, e.g. "-d 30"`);
    }
    if (rows.length === 0) {
      return;
    }
    const widths = header.map((title, col) => Math.max(title.length, ...rows.map((row) => row[col].length)));
    const printRow = (row: string[]) => console.log(row.map((cell, col) => cell.padEnd(widths[col])).join("  "));
    printRow(header);
    rows.forEach(printRow);
  });

program
  .command("paint")
  .description("Render a template against a live SignalK server and send it to a device")
  .option("-v, --vendor <vendor>", "vendor driver to use - if omitted, inferred from the device's advertised name")
  .requiredOption("-a, --address <address>", "BLE address of the device")
  .requiredOption("-t, --template <path>", "path to SVG template")
  .option(
    "-u, --url <url>",
    "SignalK server base URL - resolves the template's source=signalk/resources bindings - if omitted, tries each of " +
      DEFAULT_SIGNALK_URLS.join(", ") +
      " in turn",
  )
  .option(
    "-e, --example-data <dir>",
    "load vessels/resources from local example JSON files in <dir> (e.g. ./examples) instead of a live SignalK server - alternative to -u",
  )
  .option(
    "-k, --aes-key <hex>",
    "AES-128 key for device authentication, as 32 hex characters - defaults to the vendor's stock key if omitted",
  )
  .option(
    "-w, --width <px>",
    "render width - defaults to the template's declared width/viewBox - see --reframe for fitting onto a differently-sized panel",
  )
  .option(
    "--height <px>",
    "render height - defaults to the template's declared height/viewBox - see --reframe for fitting onto a differently-sized panel",
  )
  .option(
    "--voffset <px>",
    "vertical pixel offset of the panel - overrides the looked-up model for unsupported hardware (requires --colours)",
    "0",
  )
  .option(
    "--colours <code>",
    "device colour palette for unsupported hardware: BW, BWR, or BWRY - overrides the looked-up model (uses --width/--height/--voffset)",
  )
  .option(
    "--reframe <mode>",
    "how to fit the rendered image onto the device's actual panel size when it doesn't match: crop (default - place at top-left, truncating or leaving the rest blank), scale (stretch the template to the panel), fixed (reject the mismatch instead)",
    "crop",
  )
  .option(
    "--mirror <mode>",
    "flip the image before sending: none (default), horizontal, vertical, or both (rotate 180°)",
    "none",
  )
  .option(
    "--no-compress",
    'send the image uncompressed (zhsunyco; gicisky 7.5"/10.2" or --compression-format chunked - compression is on by default)',
  )
  .option(
    "--compression-format <format>",
    'gicisky wire format: auto (default - the model\'s usual format) or chunked (experimental - send a 4.2" BWR compressed like the 7.5"/10.2")',
    "auto",
  )
  .option("--connect-timeout <seconds>", "BLE connect timeout before giving up on an attempt", "30")
  .option("--retries <n>", "number of paint attempts (including the first) before giving up", "3")
  .action(async (opts) => {
    const vendor = opts.vendor ?? (await identifyVendor(opts.address));
    const driver = getDriver(vendor);
    if (!driver) {
      throw new Error(`no driver registered for vendor "${vendor}"`);
    }
    const svgSource = await readFile(opts.template, "utf-8");
    // Defaults from the template's own declared size, same as `render` - not from the device's real
    // panel size, which would need its own identify connect ahead of driver.paint()'s own connect;
    // two back-to-back BLE connects on the same device is exactly the kind of churn that trips BlueZ
    // (confirmed: identifyDevice() does a full connect+disconnect for zhsunyco, to read its PID off a
    // GATT characteristic - immediately followed by paint()'s own connect crashed with a raw D-Bus
    // "recipient disconnected from message bus without replying" on real hardware). --reframe below
    // covers a mismatch against the real panel size within paint()'s own single connect instead.
    const declared = readTemplateDimensions(svgSource);
    const width = resolveDimension(opts.width, [declared.width], DEFAULT_RENDER_WIDTH);
    const height = resolveDimension(opts.height, [declared.height], DEFAULT_RENDER_HEIGHT);
    const modelOverride: DeviceModelOverride | undefined = opts.colours
      ? {
          label: "manual override",
          width,
          height,
          voffset: Number(opts.voffset),
          colours: parseColours(opts.colours),
        }
      : undefined;
    const bindings = findBindings(svgSource);
    const context = await assembleContext(opts, bindings);
    const renderer = new SvgRenderer();
    const bitmap = await renderer.render(
      opts.template,
      context,
      width,
      height,
      dirname(opts.template),
      BUNDLED_TEMPLATES_DIR,
    );
    const connectTimeoutMs = Number(opts.connectTimeout) * 1000;
    await withRetries(Number(opts.retries), async (attempt) => {
      if (attempt > 1) {
        logDebug(`Attempting paint ${attempt}/${opts.retries}`);
      }
      await driver.paint(bitmap, {
        address: opts.address,
        aesKey: opts.aesKey,
        modelOverride,
        connectTimeoutMs,
        reframe: parseReframeMode(opts.reframe),
        mirror: parseMirrorMode(opts.mirror),
        compress: opts.compress,
        compressionFormat: parseCompressionFormat(opts.compressionFormat),
        log: logDebug,
      });
    });
    console.log(`painted ${opts.address} (${bitmap.width}x${bitmap.height}) ${opts.colours}`);
  });

program
  .command("render")
  .description("Render a template against a live SignalK server and write a PNG, without needing a device")
  .requiredOption("-t, --template <path>", "path to SVG template")
  .requiredOption("-o, --output <path>", "output PNG path")
  .option(
    "-u, --url <url>",
    "SignalK server base URL - resolves the template's source=signalk/resources bindings - if omitted, tries each of " +
      DEFAULT_SIGNALK_URLS.join(", ") +
      " in turn",
  )
  .option(
    "-e, --example-data <dir>",
    "load vessels/resources from local example JSON files in <dir> (e.g. ./examples) instead of a live SignalK server - alternative to -u",
  )
  .option("-w, --width <px>", "render width - defaults to the template's declared width/viewBox")
  .option("--height <px>", "render height - defaults to the template's declared height/viewBox")
  .option(
    "-f, --font <path>",
    "override a bundled font with this file (repeatable) - defaults to the bundled monospace/sans-serif/serif trio",
    // See the -r/--require option above for why `| undefined` is needed here despite commander's typings.
    (value, previous: string[] | undefined = []) => [...previous, value],
  )
  .option(
    "--mirror <mode>",
    "flip the PNG the same way paint --mirror would: none (default), horizontal, vertical, or both",
    "none",
  )
  .action(async (opts) => {
    const mirror = parseMirrorMode(opts.mirror);
    const svgSource = await readFile(opts.template, "utf-8");
    const declared = readTemplateDimensions(svgSource);
    const width = resolveDimension(opts.width, [declared.width], DEFAULT_RENDER_WIDTH);
    const height = resolveDimension(opts.height, [declared.height], DEFAULT_RENDER_HEIGHT);
    const bindings = findBindings(svgSource);
    const context = await assembleContext(opts, bindings);
    const renderer = opts.font ? new SvgRenderer(opts.font) : new SvgRenderer();
    const bitmap = mirrorBitmap(
      await renderer.render(opts.template, context, width, height, dirname(opts.template), BUNDLED_TEMPLATES_DIR),
      mirror,
    );
    await writeFile(opts.output, bitmapToPng(bitmap));
    console.log(`wrote ${opts.output} (${bitmap.width}x${bitmap.height})`);
  });

program
  .command("fields")
  .description("List every <desc> binding in a template by element id, with its source spec and resolved value")
  .requiredOption("-t, --template <path>", "path to SVG template")
  .option(
    "-u, --url <url>",
    "SignalK server base URL - resolves the template's source=signalk/resources bindings - if omitted, tries each of " +
      DEFAULT_SIGNALK_URLS.join(", ") +
      " in turn",
  )
  .option(
    "-e, --example-data <dir>",
    "load vessels/resources from local example JSON files in <dir> (e.g. ./examples) instead of a live SignalK server - alternative to -u",
  )
  .action(async (opts) => {
    const doc = new DOMParser().parseFromString(await readFile(opts.template, "utf-8"), "image/svg+xml");
    const rows: { id: string; tag: string; desc: string; binding?: Binding; error?: string }[] = [];
    for (const tag of ["text", "image"]) {
      const elements = doc.getElementsByTagName(tag);
      for (let i = 0; i < elements.length; i++) {
        const element = elements.item(i);
        if (!element) continue;
        const id = element.getAttribute("id") ?? `${tag}#${i}`;
        const desc = element.getElementsByTagName("desc").item(0);
        if (!desc?.textContent) continue;
        try {
          rows.push({ id, tag, desc: desc.textContent, binding: parseBinding(desc.textContent) });
        } catch (err) {
          rows.push({ id, tag, desc: desc.textContent, error: (err as Error).message });
        }
      }
    }
    const header = ["id", "spec", "value"];
    const table = await Promise.all(
      rows.map(async (row) => {
        if (row.error || !row.binding) return [row.id, row.desc, row.error ?? ""];
        try {
          const context = await assembleContext(opts, [row.binding]);
          if (row.tag !== "image") {
            return [row.id, row.desc, renderBinding(row.binding, context)];
          }
          // `<image>` bindings don't substitute text - they pick a `.svg` file (see SvgRenderer) -
          // so show what asset that resolves to instead of running it through renderBinding's
          // text formatting, otherwise this row would silently show nothing useful to test against.
          if (!row.binding.assets) {
            return [row.id, row.desc, 'ERROR: an <image> binding requires an "assets" key'];
          }
          const key = normalizeAssetKey(resolveBinding(row.binding, context));
          if (!key) return [row.id, row.desc, "(no usable value - image would be omitted)"];
          const assetPath = resolveAssetPath(dirname(opts.template), BUNDLED_TEMPLATES_DIR, row.binding.assets, key);
          return [
            row.id,
            row.desc,
            assetPath
              ? `"${key}" -> ${basename(assetPath)}`
              : `"${key}" -> no matching asset file (image would be omitted)`,
          ];
        } catch (err) {
          return [row.id, row.desc, `ERROR: ${(err as Error).message}`];
        }
      }),
    );
    const widths = header.map((title, col) => Math.max(title.length, ...table.map((cells) => cells[col].length)));
    const printRow = (cells: string[]) => console.log(cells.map((cell, col) => cell.padEnd(widths[col])).join("  "));
    printRow(header);
    table.forEach(printRow);
  });

program
  .command("field")
  .description("Resolve a single binding spec directly against a live SignalK server, with no template")
  .argument("<spec>", 'binding spec, e.g. "source=resources,resource=tides,path=station.name" or a bare SignalK path')
  .option(
    "-u, --url <url>",
    "SignalK server base URL - resolves the spec's source=signalk/resources binding - if omitted, tries each of " +
      DEFAULT_SIGNALK_URLS.join(", ") +
      " in turn",
  )
  .option(
    "-e, --example-data <dir>",
    "load vessels/resources from local example JSON files in <dir> (e.g. ./examples) instead of a live SignalK server - alternative to -u",
  )
  .action(async (spec, opts) => {
    const binding = parseBinding(spec);
    const context = await assembleContext(opts, [binding]);
    console.log(renderBinding(binding, context));
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
