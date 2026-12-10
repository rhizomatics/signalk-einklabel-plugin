import { existsSync, readdirSync, statSync } from "fs";
import { homedir } from "os";
import { isAbsolute, join } from "path";
import { ServerAPI } from "@signalk/server-api";
import { Colour, CompressionFormat, DiscoveredDevice } from "./devices/types";
import { ReframeMode } from "./render/reframe";
import { MirrorMode } from "./render/mirror";
import { allTemplateProviders } from "./render/templateProviders";
import { SIGNALK_API_URL_OPTIONS } from "./resolveApiUrl";

/**
 * Special `device` value meaning "every currently-known discovered device" instead of one specific
 * BLE address - lets a single `DeviceConfig` entry (one template, one trigger) broadcast to every
 * physical label without picking each one out of the scan dropdown individually, e.g. several
 * identical labels on a boat, or just to skip the scan-then-select step for the common single-label
 * case. Resolved lazily at repaint time (see `resolveTargets` in `repaintScheduler.ts`), triggering
 * an on-demand scan itself if nothing's been discovered yet.
 */
export const ALL_DEVICES = "ALL";

export interface DeviceConfig {
  friendlyName: string;
  /**
   * Either `"<vendor>:<pid>[:<hwVersion>]@<address>"`, picked from a combined enum of recently
   * scanned devices so one selection sets both the model (width/height/colours, known without a
   * live BLE read) and the BLE address, or the special value `ALL_DEVICES` (see above).
   */
  device: string;
  /**
   * Free-text notes about where this label is physically mounted/viewed from, e.g. "chart table,
   * viewed from ~1m in poor light" - purely descriptive. Available to any template via
   * `source=label,path=description` (see `buildLabelContext` in
   * `./render/binding.ts`) if it wants it - e.g. useful to a `TemplateProvider` extension (see
   * `./render/templateProviders.ts`) tailoring content to where the label actually sits.
   */
  description?: string;
  /**
   * Either one specific `.svg` file, or the name of a *template-family* directory holding several
   * same-purpose templates for different panel sizes/colour-sets, named `<width>x<height>-<colours>.svg`
   * (e.g. `templates/tides/416x240-BWRY.svg`) - `pickBestVariant` then picks whichever file inside it
   * best matches this entry's actual device(s), so one `DeviceConfig` (and one `ALL_DEVICES` entry in
   * particular) works across different panel sizes without the user picking a file for each.
   *
   * Can also name an entry a registered `TemplateProvider` offers (see `./render/templateProviders.ts`)
   * instead of a file - e.g. `signalk-einklabel-genai-plugin` contributing `"forecast (GenAI)"` -
   * `considerRepaint` (`./repaintScheduler.ts`) checks the provider registry before falling back to
   * resolving this as a file path.
   */
  templateName?: string;
  repaintTrigger: "subscription" | "interval";
  /** SignalK path to subscribe to when `repaintTrigger` is `subscription` - a repaint is considered on every delta. */
  triggerPath?: string;
  /** When `repaintTrigger` is `interval`: repaint every N hours... */
  intervalHours?: number;
  /** ...at this minute past the hour. */
  intervalMinute?: number;
  /** Settings most labels never need, grouped so the admin UI shows them in their own "Advanced settings" box. */
  advanced?: AdvancedDeviceSettings;
}

export interface AdvancedDeviceSettings {
  /**
   * How to fit the rendered image onto the device's actual panel size when it doesn't match (see
   * `ReframeMode`) - e.g. a template family with no variant sized for this particular label. Left
   * unset, `driver.paint()` defaults to `"crop"` itself (see `VendorDeviceConfig.reframe`'s doc
   * comment) - place from the top-left, truncating or leaving the rest blank - since a live label
   * showing *something*, even off-size, beats a repaint that just fails outright.
   */
  reframe?: ReframeMode;
  /** Compress the upload (zhsunyco, and gicisky's chunked 7.5"/10.2" panels - ignored otherwise). Unset means on; turn off if a device fails to show compressed images. */
  compress?: boolean;
  /** Flip the image before sending - for a panel whose layout is mirrored, or one mounted upside down (`"both"`). Unset means `"none"`. */
  mirror?: MirrorMode;
  /**
   * Experimental opt-in wire format (gicisky only) - `"chunked"` sends a 4.2" BWR (or another plain
   * two-plane panel) QuickLZ-compressed like the 7.5"/10.2". Unset means `"auto"`, the model's own
   * format. See `CompressionFormat`.
   */
  compressionFormat?: CompressionFormat;
  /** Send the image without waiting for each write to be acknowledged (zhsunyco) - see `VendorDeviceConfig.writeWithoutResponse`. Unset means off. */
  writeWithoutResponse?: boolean;
  /** One-shot override to repaint even if the data is unchanged; cleared automatically once that repaint completes. */
  forceRepaint?: boolean;
  /** Per-device override; if omitted, the vendor driver may fall back to a stock/manufacturer-default key. */
  aesKey?: string;
  /** Per-device override of `PluginConfig.paintConnectTimeoutSeconds` - unset uses the plugin-wide value. */
  paintConnectTimeoutSeconds?: number;
  /** Per-device override of `PluginConfig.paintRetries` - unset uses the plugin-wide value. */
  paintRetries?: number;
}

/**
 * Every `AdvancedDeviceSettings` key - these all used to sit directly on `DeviceConfig`, so a config
 * saved before they were grouped still has them there. See `migrateDeviceConfig`.
 */
const ADVANCED_DEVICE_KEYS = [
  "reframe",
  "compress",
  "mirror",
  "compressionFormat",
  "forceRepaint",
  "aesKey",
  "paintConnectTimeoutSeconds",
  "paintRetries",
] as const satisfies readonly (keyof AdvancedDeviceSettings)[];

/**
 * Moves any `AdvancedDeviceSettings` key found at the top level of a device entry (the pre-grouping
 * layout) into its `advanced` object, reporting whether anything moved. A value already under
 * `advanced` wins over a legacy top-level one - it can only have got there from the grouped form, so
 * it's the newer of the two.
 */
function migrateDeviceConfig(raw: DeviceConfig): { device: DeviceConfig; migrated: boolean } {
  const legacy: Record<string, unknown> = {};
  const rest: Record<string, unknown> = { ...raw };
  for (const key of ADVANCED_DEVICE_KEYS) {
    if (key in rest) {
      legacy[key] = rest[key];
      delete rest[key];
    }
  }
  if (Object.keys(legacy).length === 0) {
    return { device: raw, migrated: false };
  }
  return { device: { ...(rest as unknown as DeviceConfig), advanced: { ...legacy, ...raw.advanced } }, migrated: true };
}

/** Applies `migrateDeviceConfig` to every device entry - see `healStoredConfig` for persisting the result. */
export function migrateConfig<T extends Partial<PluginConfig>>(config: T): { config: T; migrated: boolean } {
  if (!Array.isArray(config.devices)) {
    return { config, migrated: false };
  }
  const results = config.devices.map(migrateDeviceConfig);
  return results.some((result) => result.migrated)
    ? { config: { ...config, devices: results.map((result) => result.device) }, migrated: true }
    : { config, migrated: false };
}

export interface PluginConfig {
  /**
   * Directory the plugin scans for template files, instead of an upload UI - follows
   * signalk-parquet's convention: empty for the default, a relative path resolved against
   * `~/.signalk`, or an absolute path. Use `resolveTemplatesDir` to turn this into an actual path.
   */
  templatesDir: string;
  /**
   * Run a short BLE scan on plugin start and report discoveries via plugin status, like
   * signalk-bluetti-plugin does. Off by default - a `device: ALL_DEVICES` entry scans on demand the
   * first time it has nothing discovered yet (see `resolveTargets` in `repaintScheduler.ts`), and an
   * explicit device selection only ever needed this to populate the dropdown once at initial setup.
   * Also unnecessary with `useBleApi` on, which discovers continuously in the background instead (see
   * `startBleApiDiscoveryListener` in `discoveryCoordinator.ts`) - kept meaningful mainly for direct
   * BlueZ access, which has no continuous-scan equivalent to piggyback on.
   */
  scanOnStart: boolean;
  /** How long the startup scan runs, in seconds. */
  scanDurationSeconds: number;
  /**
   * Route BLE access through the SignalK server's BLE Manager API (`app.bleApi`, server >= 2.32.0)
   * instead of connecting to BlueZ directly, so this plugin shares the adapter with other BLE plugins
   * instead of contending for it - see `bleBackend.ts`. On by default; a server without `app.bleApi`
   * falls back to direct BlueZ access (see `plugin.ts`), and the option is only ever offered in the
   * config schema when the running server actually has it (see `configSchema` below).
   */
  useBleApi: boolean;
  /** How long to wait for a device to accept a BLE connection before giving up on a repaint attempt, in seconds. */
  paintConnectTimeoutSeconds: number;
  /** How many times to attempt a repaint (including the first try) before giving up and reporting failure. */
  paintRetries: number;
  /**
   * How long after plugin start to hold off on every repaint trigger (startup check, interval, and
   * subscription alike) - the first minute or two of a SignalK server's life is a chaos of plugin
   * dependency sequencing (e.g. `derived-data` may not have published `environment.moon.phaseName`
   * yet), so a repaint attempted immediately at startup can render with missing/wrong data, and hash
   * dedup (see `considerRepaint`) then means it silently stays that way until the underlying data
   * happens to change again. Defaults to 120s - see `startRepaintScheduler`.
   */
  settleSeconds: number;
  /**
   * Base URL of this SignalK server, used for: (1) a `signalk`-sourced numeric value's automatic unit
   * conversion (`GET .../vessels/<context>/meta`, see `../pathMeta.ts`) unless `format=raw`, and (2) an
   * explicit `category=` binding (e.g. `category=depth` on a resource-sourced value with no path
   * metadata of its own, see `../unitCategories.ts`). Neither has an in-process equivalent reachable via
   * the plugin API - confirmed against the signalk-server source, this resolution only happens in its
   * REST layer.
   *
   * Always the local loopback address - the plugin runs on the same host as the server, so it's
   * reachable regardless of any external reverse proxy. Left unset, the plugin probes
   * `SIGNALK_API_URL_OPTIONS` at startup (in likelihood order: 3000 for a bare `npm install`, then
   * 80/443 for container/systemd installs) and uses whichever responds - see `./resolveApiUrl.ts`. Set
   * explicitly only to skip probing or to confirm a specific one is reachable; either way, it must allow
   * anonymous read access - the plugin has no login flow.
   */
  signalkApiUrl?: string;
  /**
   * Accept a self-signed TLS certificate on the plugin's calls to `signalkApiUrl` - see
   * `setAllowSelfSignedCertificates` in `./httpJson.ts`. Off by default, so certificates are verified.
   */
  allowSelfSignedCertificates: boolean;
  devices: DeviceConfig[];
}

/**
 * The package's own bundled `templates/` directory (ships alongside `dist/`, see
 * package.json's `files`) - templates here are always available, but a same-named template in the
 * user's `templatesDir` takes priority. Exported so `SvgRenderer` can fall back to it when resolving
 * an `assets=` binding's directory (see `resolveAssetPath` in `./render/assets.ts`) - overriding a
 * bundled template shouldn't also require duplicating its bundled asset sets (e.g.
 * `templates/.assets/lunar_phases`) just to keep a binding the override never touched working.
 */
export const BUNDLED_TEMPLATES_DIR = join(__dirname, "..", "templates");

/**
 * Bundled template family pushed instead of a device's real content whenever a repaint fails - a broken
 * hand-authored template, or a registered `TemplateProvider`'s `render()` rejecting (e.g.
 * `@rhizomatics/signalk-einklabel-genai-plugin`'s LLM call failing) - see `considerRepaint` in
 * `./repaintScheduler.ts`. Generic on purpose: it has no idea *why* the render failed, only that it
 * did, and that the previous, possibly now-wrong, content must never be left on screen unmarked.
 *
 * Dot-prefixed like `.assets`/`.blank` so `listTemplateFamilies` excludes it from the "Template"
 * dropdown - it's an internal fallback mechanism, not something a user should ever pick as a device's
 * own template.
 */
export const RENDER_FALLBACK_TEMPLATE_NAME = ".error";

const SIGNALK_HOME_DIR = join(homedir(), ".signalk");
const DEFAULT_TEMPLATES_DIR = join(SIGNALK_HOME_DIR, "einklabel", "templates");

export function defaultConfig(): PluginConfig {
  return {
    templatesDir: "",
    scanOnStart: false,
    scanDurationSeconds: 20,
    useBleApi: true,
    paintConnectTimeoutSeconds: 30,
    paintRetries: 3,
    settleSeconds: 120,
    allowSelfSignedCertificates: false,
    devices: [],
  };
}

const PLUGIN_CONFIG_KEYS = [
  "templatesDir",
  "scanOnStart",
  "scanDurationSeconds",
  "useBleApi",
  "paintConnectTimeoutSeconds",
  "paintRetries",
  "settleSeconds",
  "signalkApiUrl",
  "allowSelfSignedCertificates",
  "devices",
] as const;

/**
 * `app.readPluginOptions()`/`savePluginOptions()` aren't actually symmetric despite what their doc
 * comments imply: signalk-server's `readPluginOptions()` returns the *whole* on-disk file
 * (`{ configuration, enabled, enableDebug, enableLogging }`), not just the `configuration` object
 * `savePluginOptions()` writes into - see signalk-server's `interfaces/plugins.ts`
 * (`appCopy.readPluginOptions = () => getPluginOptions(plugin.id)` vs.
 * `appCopy.savePluginOptions = (configuration, cb) => savePluginOptions(id, { ...getPluginOptions(id), configuration }, cb)`).
 * Spreading that return value straight back into a save call therefore nests the whole file one level
 * deeper inside its own `configuration` key every time (see `support/signalk-einklabel-plugin.json` and
 * `clearForceRepaint` in `./repaintScheduler.ts`). Unwrapping any such nesting and keeping only recognised
 * fields here means every save collapses back down instead of growing, self-healing an already-corrupted file.
 */
function unwrapNestedConfiguration(raw: unknown): { unwrapped: unknown; wasNested: boolean } {
  let levels = 0;
  while (
    raw &&
    typeof raw === "object" &&
    "configuration" in raw &&
    typeof (raw as { configuration: unknown }).configuration === "object"
  ) {
    raw = (raw as { configuration: unknown }).configuration;
    levels++;
  }
  // One level is the normal, expected shape signalk-server itself stores on disk (see the doc
  // comment above) - only a *second* nested `configuration` key onwards is the corruption this
  // guards against.
  return { unwrapped: raw, wasNested: levels > 1 };
}

function pickKnownKeys(raw: unknown): Partial<PluginConfig> {
  const result: Partial<PluginConfig> = {};
  if (raw && typeof raw === "object") {
    for (const key of PLUGIN_CONFIG_KEYS) {
      if (key in raw) {
        (result as Record<string, unknown>)[key] = (raw as Record<string, unknown>)[key];
      }
    }
  }
  return result;
}

export function readCurrentConfig(app: ServerAPI): Partial<PluginConfig> {
  const { unwrapped } = unwrapNestedConfiguration(app.readPluginOptions());
  return migrateConfig(pickKnownKeys(unwrapped)).config;
}

/**
 * Actively rewrites the on-disk file when it's in an outdated shape - `readCurrentConfig` alone only
 * fixes things up in memory for callers that go through it, but the admin UI's config form
 * round-trips whatever raw JSON it was handed verbatim. Two shapes are healed:
 *
 * - A nested file (see `readCurrentConfig`'s doc comment): left alone, the UI keeps re-persisting a
 *   stray nested `configuration` key it never touches (no schema field maps to it) forever (see
 *   `support/signalk-einklabel-plugin.json`).
 * - Advanced device settings saved before they were grouped under `advanced` (see
 *   `migrateDeviceConfig`): left alone, the UI would show that group empty, even though the plugin
 *   itself still honours the old values.
 *
 * Called once at plugin start, which - unlike `clearForceRepaint` - isn't gated on any device having
 * `forceRepaint` set, so an outdated file gets fixed even if nothing ever triggers that path.
 */
export function healStoredConfig(app: ServerAPI): void {
  const { unwrapped, wasNested } = unwrapNestedConfiguration(app.readPluginOptions());
  const { config, migrated } = migrateConfig(pickKnownKeys(unwrapped));
  if (!wasNested && !migrated) return;
  app.savePluginOptions(config, (err) => {
    if (err) app.debug(`failed to update the stored plugin config: ${err.message}`);
    else
      app.debug(
        `updated the stored plugin config (${[wasNested && "flattened nesting", migrated && "grouped advanced device settings"].filter(Boolean).join(", ")})`,
      );
  });
}

/**
 * Resolves a user-facing `<x>Dir` setting to an actual directory, mirroring signalk-parquet's
 * `outputDirectory` convention: empty means `defaultDir`, a relative path is resolved against
 * `~/.signalk` (where SignalK itself stores its config by default), and an absolute path is used as-is.
 */
function resolveDir(dir: string | undefined, defaultDir: string): string {
  const trimmed = dir?.trim();
  if (!trimmed) {
    return defaultDir;
  }
  return isAbsolute(trimmed) ? trimmed : join(SIGNALK_HOME_DIR, trimmed);
}

/** See `resolveDir` - `templatesDir`'s own resolution. */
export function resolveTemplatesDir(templatesDir: string | undefined): string {
  return resolveDir(templatesDir, DEFAULT_TEMPLATES_DIR);
}

/**
 * Enum for the combined "device" field, built from recently scanned devices - including ones a
 * driver identified as its vendor but whose PID isn't in its metadata table yet (clearly labelled,
 * so the user can at least see what was found and report the PID; repainting such a device still
 * does nothing without a model override, since there's no width/height to render with) - plus, as a
 * fallback, whatever's already saved so an existing selection doesn't vanish from the dropdown just
 * because this particular run hasn't re-scanned it yet. `ALL_DEVICES` is always offered first,
 * regardless of what's been scanned - see its own doc comment.
 */
function deviceOptions(discovered: DiscoveredDevice[], current: PluginConfig): { values: string[]; labels: string[] } {
  const values: string[] = [ALL_DEVICES];
  const labels: string[] = ["All discovered devices"];
  const seen = new Set<string>([ALL_DEVICES]);

  for (const found of discovered) {
    if (found.pid === undefined) {
      continue;
    }
    const modelToken = [found.vendor, found.pid, found.hwVersion].filter((part) => part !== undefined).join(":");
    const value = `${modelToken}@${found.address}`;
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    values.push(value);
    const label = found.metadata
      ? `${found.vendor} ${found.metadata.label} (${found.address})`
      : `${found.vendor} unrecognised PID 0x${found.pid.toString(16).padStart(4, "0")} (${found.address})`;
    labels.push(label);
  }

  for (const device of current.devices) {
    if (!seen.has(device.device)) {
      seen.add(device.device);
      values.push(device.device);
      labels.push(`${device.device} (not seen in last scan)`);
    }
  }

  return { values, labels };
}

export function parseDevice(
  device: string,
): { vendor: string; pid: number; hwVersion?: string; address: string } | undefined {
  const [modelToken, address] = device.split("@");
  const [vendor, pidStr, hwVersion] = (modelToken ?? "").split(":");
  const pid = Number(pidStr);
  return vendor && address && Number.isInteger(pid) ? { vendor, pid, hwVersion, address } : undefined;
}

export function listSvgFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(".svg"));
  } catch {
    return [];
  }
}

const VARIANT_COLOUR_LETTERS: Record<string, Colour> = { B: "black", W: "white", R: "red", Y: "yellow" };
const VARIANT_FILENAME = /^(\d+)x(\d+)-([BWRY]+)\.svg$/;

export interface TemplateVariant {
  fileName: string;
  width: number;
  height: number;
  colours: Colour[];
}

/**
 * Parses a template-family file name, e.g. `416x240-BWRY.svg` -> width 416, height 240, colours
 * black/white/red/yellow (one letter per supported colour: B/W/R/Y). `undefined` for anything that
 * doesn't match this convention, e.g. a plain, non-family template file.
 */
function parseTemplateVariant(fileName: string): TemplateVariant | undefined {
  const match = VARIANT_FILENAME.exec(fileName);
  if (!match) return undefined;
  const colours = match[3].split("").map((letter) => VARIANT_COLOUR_LETTERS[letter]);
  return { fileName, width: Number(match[1]), height: Number(match[2]), colours };
}

export function listTemplateVariants(dir: string): TemplateVariant[] {
  return listSvgFiles(dir)
    .map(parseTemplateVariant)
    .filter((variant): variant is TemplateVariant => variant !== undefined);
}

/**
 * A directory only counts as a template-family option if it actually has at least one parseable
 * variant file in it - otherwise it's something else entirely, e.g. `.assets`. Dot-prefixed
 * directories (e.g. `.assets`, `.blank`) are always excluded, even if they happen to contain
 * parseable variant files, since they're reserved for non-template-option use (asset bundles,
 * work-in-progress templates not ready to appear in the dropdown, etc).
 */
export function listTemplateFamilies(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() && !entry.name.startsWith(".") && listTemplateVariants(join(dir, entry.name)).length > 0,
    )
    .map((entry) => entry.name);
}

/**
 * Local templates (files or template-family directories) take priority over a same-named bundled one;
 * both show up as options, followed by every registered `TemplateProvider`'s own entries (e.g.
 * `signalk-einklabel-genai-plugin` contributing `"forecast (GenAI)"` - see `./render/templateProviders.ts`)
 * - so a provider-backed "template" is picked from this exact same dropdown, distinguished only by its
 * `suffix`, with no separate render-mode field at all.
 */
function templateNameOptions(templatesDir: string): string[] {
  const local = [...listSvgFiles(templatesDir), ...listTemplateFamilies(templatesDir)];
  const bundled = [...listSvgFiles(BUNDLED_TEMPLATES_DIR), ...listTemplateFamilies(BUNDLED_TEMPLATES_DIR)].filter(
    (name) => !local.includes(name),
  );
  const provided = allTemplateProviders().flatMap((provider) => provider.listTemplates());
  return [...local, ...bundled, ...provided];
}

function sameColours(a: Colour[], b: Colour[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((colour) => setA.has(colour));
}

/**
 * Picks the best-fitting file within a template-family directory (see `parseTemplateVariant`) for a
 * device's actual panel, trying each of these in turn: (1) an exact width/height/colour-set match,
 * (2) width/height alone (ignoring colour-set) next, and (3) failing either, the nearest width -
 * tie-broken by whichever candidate's own height/width ratio is closest to the target's, so a
 * differently-proportioned panel doesn't just get an arbitrarily stretched/cropped near-width match.
 */
function pickBestVariant(
  variants: TemplateVariant[],
  target: { width: number; height: number; colours: Colour[] },
): TemplateVariant | undefined {
  if (variants.length === 0) return undefined;

  const exact = variants.find(
    (v) => v.width === target.width && v.height === target.height && sameColours(v.colours, target.colours),
  );
  if (exact) return exact;

  const sizeMatch = variants.find((v) => v.width === target.width && v.height === target.height);
  if (sizeMatch) return sizeMatch;

  const targetRatio = target.height / target.width;
  const nearestWidth = Math.min(...variants.map((v) => Math.abs(v.width - target.width)));
  const nearestWidthCandidates = variants.filter((v) => Math.abs(v.width - target.width) === nearestWidth);
  return nearestWidthCandidates.reduce((best, candidate) =>
    Math.abs(candidate.height / candidate.width - targetRatio) < Math.abs(best.height / best.width - targetRatio)
      ? candidate
      : best,
  );
}

/**
 * Resolves a template name to an actual file path - a local template overrides the bundled one of the
 * same name. `templateName` can also name a template-family *directory* (see `pickBestVariant`), in
 * which case `target` (the device's actual width/height/colours) picks the best file inside it. A
 * `target`-less call, or one where `templateName` just isn't a directory, falls through to the plain
 * flat-file behaviour - the only kind the CLI (which always names an exact file) ever uses.
 */
export function resolveTemplatePath(
  templatesDir: string,
  templateName: string,
  target?: { width: number; height: number; colours: Colour[] },
): string {
  if (target) {
    const dir = [join(templatesDir, templateName), join(BUNDLED_TEMPLATES_DIR, templateName)].find(
      (candidate) => existsSync(candidate) && statSync(candidate).isDirectory(),
    );
    if (dir) {
      const best = pickBestVariant(listTemplateVariants(dir), target);
      if (!best) {
        throw new Error(`template directory "${templateName}" has no valid "<width>x<height>-<colours>.svg" files`);
      }
      return join(dir, best.fileName);
    }
  }
  const localPath = join(templatesDir, templateName);
  return existsSync(localPath) ? localPath : join(BUNDLED_TEMPLATES_DIR, templateName);
}

/**
 * Restricts a string field to `values`, shown as `names` where given - as `oneOf` with `const`/`title`,
 * the form RJSF 5 (the admin UI's form library) supports going forward, rather than the deprecated
 * `enumNames`. JSON Schema forbids an empty `enum`/`oneOf` array, so neither is attached without at
 * least one option - otherwise the whole config schema fails validation.
 */
function withEnum<T extends object>(
  schema: T,
  values: string[],
  names?: string[],
): T & { enum?: string[]; oneOf?: object[] } {
  if (values.length === 0) return schema;
  return names
    ? { ...schema, oneOf: values.map((value, i) => ({ const: value, title: names[i] ?? value })) }
    : { ...schema, enum: values };
}

/** The plugin's documentation site - its sections' anchors are the README's own headings (see `site/scripts/sync-readme.mjs`). */
const DOCS_URL = "https://signalk-einklabel.rhizomatics.org.uk/";

/** A Markdown link to a docs page (and optional section, e.g. `templates/#reframing`), for a field description rendered with `ui:enableMarkdownInDescription` (see `configUiSchema`). */
function docsLink(page: string, text = "More in the docs"): string {
  return `[${text}](${DOCS_URL}${page})`;
}

/**
 * An enum-like string field whose options show explanatory labels rather than their raw stored values
 * - `oneOf` with `const`/`title`, which RJSF 5 (the admin UI's form library) renders as each option's
 * label while still saving the bare value, so existing configs are unaffected.
 *
 * Each label is prefixed with an en space: the admin UI renders RJSF's default-theme radio markup under
 * Bootstrap 5, which has no styling for it, so the label otherwise butts straight up against its
 * button - and a plugin can't ship its own CSS. An en space, unlike a plain one, isn't collapsed away
 * by HTML whitespace handling.
 */
function choiceField(
  title: string,
  options: [value: string, label: string][],
  extra: { description?: string; default?: string } = {},
): object {
  return {
    type: "string",
    title,
    ...extra,
    oneOf: options.map(([value, label]) => ({ const: value, title: `\u2002${label}` })),
  };
}

export function configSchema(app: ServerAPI, discovered: DiscoveredDevice[] = []): object {
  const defaults = defaultConfig();
  const current = { ...defaults, ...readCurrentConfig(app) };
  const { values: deviceValues, labels: deviceLabels } = deviceOptions(discovered, current);

  return {
    type: "object",
    properties: {
      ...(app.bleApi
        ? {
            useBleApi: {
              type: "boolean",
              title: "Use the SignalK BLE Manager API",
              description:
                "Route Bluetooth access through SignalK server's BLE Manager API (server >= 2.32.0) instead of connecting to " +
                "BlueZ directly, so this plugin shares the adapter with other BLE plugins instead of contending for it. Requires " +
                "the server to have a local Bluetooth adapter or BLE gateway available (Server → Settings → Bluetooth).",
              default: defaults.useBleApi,
            },
          }
        : {}),
      templatesDir: {
        type: "string",
        title: "Templates directory",
        description:
          `Relative path from ~/.signalk (e.g., "esl/templates" becomes ~/.signalk/esl/templates). ` +
          `Leave empty for default (${DEFAULT_TEMPLATES_DIR}). Absolute paths also supported. A template here ` +
          "with the same name as a bundled one takes priority. Also used to override SVG assets, like the bundled lunar_phases.",
        default: defaults.templatesDir,
      },
      scanOnStart: {
        type: "boolean",
        title: "Scan for devices on plugin start",
        description:
          'Runs a short BLE scan so discovered devices show up in a device\'s "Device" picker below. ' +
          'Not needed if every device uses "All discovered devices" (that scans on demand instead), or if ' +
          '"Use BLE Manager" below is on (that discovers continuously in the background instead of needing a scan).',
        default: defaults.scanOnStart,
      },
      scanDurationSeconds: {
        type: "number",
        title: "Scan duration (seconds)",
        description: 'How long the startup scan runs - increase if devices are missing from the "Device" picker below.',
        minimum: 1,
        default: defaults.scanDurationSeconds,
      },
      paintConnectTimeoutSeconds: {
        type: "number",
        title: "Paint connect timeout (seconds)",
        description:
          "How long to wait for a device to accept a BLE connection before giving up on a repaint attempt. " +
          "The default for every device - each device can override it in its own settings below.",
        minimum: 1,
        default: defaults.paintConnectTimeoutSeconds,
      },
      paintRetries: {
        type: "number",
        title: "Paint retries",
        description:
          "How many times to attempt a repaint (including the first try) before giving up and reporting failure. " +
          "The default for every device - each device can override it in its own settings below.",
        minimum: 1,
        default: defaults.paintRetries,
      },
      settleSeconds: {
        type: "number",
        title: "Settle time after plugin start (seconds)",
        description:
          "Holds off every repaint (startup check, interval, and subscription alike) until this long after the plugin starts - " +
          "the first minute or two of SignalK startup often has many errors as plugins start before the paths they depend on are ready, so data a template needs " +
          "(e.g. from the derived-data plugin) may not be published yet.",
        minimum: 0,
        default: defaults.settleSeconds,
      },
      signalkApiUrl: {
        type: "string",
        title: "SignalK API base URL (leave blank to auto-detect)",
        description:
          "Used for plugin access to SignalK REST APIs not yet integrated for direct plugin access. Left blank, the plugin probes the likely options at startup (3000, 80, 443) - " +
          "only set this to skip probing, or for a server on another port or host, e.g. http://localhost:3001. Anonymous read access is required.",
        // Free text with the probed options as suggestions - `examples` renders as the input's
        // autocomplete list in the admin UI's form library (RJSF 5), where `enum` would forbid anything else.
        examples: SIGNALK_API_URL_OPTIONS,
        pattern: "^(\\s*|\\s*https?://\\S+\\s*)$",
      },
      allowSelfSignedCertificates: {
        type: "boolean",
        title: "Allow self-signed certificates",
        description:
          "Accept a self-signed certificate when calling the SignalK API above. Needed when the server has SSL enabled with its own " +
          "generated certificate - its http port then redirects to https, which otherwise fails certificate checks. Leave off unless needed.",
        default: defaults.allowSelfSignedCertificates,
      },
      devices: {
        type: "array",
        title: "Devices",
        items: {
          type: "object",
          required: ["friendlyName", "device", "templateName", "repaintTrigger"],
          properties: {
            friendlyName: { type: "string", title: "Friendly name" },
            device: withEnum(
              {
                type: "string",
                title: "Device",
                description:
                  "Either a specific device found by a scan (plugin start, or `esl-cli scan`), setting both the model and BLE " +
                  'address, or "All discovered devices" to paint this same template/trigger to every device the plugin currently ' +
                  "knows about - simplest for a single label, and also covers several identical labels without listing each one.",
              },
              deviceValues,
              deviceLabels,
            ),

            description: {
              type: "string",
              title: "Location/description (optional)",
              description:
                'Free-text notes about where this label is physically mounted/viewed from, e.g. "chart table, viewed from ~1m ' +
                'in poor light" - available to any template as `source=label,path=description`. ' +
                docsLink("templates/#label-details"),
            },
            templateName: withEnum(
              {
                type: "string",
                title: "Template",
                description: `A bundled template, or one from your templates directory. ${docsLink("examples/")}`,
              },
              templateNameOptions(resolveTemplatesDir(current.templatesDir)),
            ),
            repaintTrigger: choiceField("Repaint trigger", [
              ["subscription", "When a SignalK path changes"],
              ["interval", "On a timed schedule"],
            ]),
            advanced: {
              type: "object",
              title: "Advanced settings",
              description: "Most labels never need these.",
              properties: {
                reframe: choiceField(
                  "If the render doesn't match the panel size",
                  [
                    ["crop", "Crop - place at the top-left, cutting off anything too big or leaving the rest blank"],
                    ["scale", "Scale - stretch to fit exactly (may distort)"],
                    ["fixed", "Fixed - fail the repaint rather than show an off-size image"],
                  ],
                  { description: docsLink("templates/#reframing"), default: "crop" },
                ),
                compress: {
                  type: "boolean",
                  title: 'Compress upload (Zhsunyco, Gicisky 7.5"/10.2")',
                  description: `Sends far less data over BLE, so repaints are quicker. Turn off if a label stops updating. ${docsLink("templates/#other-image-options")}`,
                  default: true,
                },
                mirror: choiceField(
                  "Mirror",
                  [
                    ["none", "No flip"],
                    ["horizontal", "Flip left to right"],
                    ["vertical", "Flip top to bottom"],
                    ["both", "Rotate 180° - for a label mounted upside down"],
                  ] satisfies [MirrorMode, string][],
                  {
                    description: `Only needed if the image shows up mirrored or upside down on the label. ${docsLink("templates/#other-image-options")}`,
                    default: "none",
                  },
                ),
                compressionFormat: choiceField(
                  "Wire format (Gicisky, experimental)",
                  [
                    ["auto", "Auto - the model's usual format"],
                    [
                      "chunked",
                      'Chunked - send compressed like the 7.5"/10.2" panels, e.g. to speed up a 4.2" BWR (untested on current firmware)',
                    ],
                  ] satisfies [CompressionFormat, string][],
                  {
                    description: `Chunked needs Compress upload on. Switch back to Auto if the label stops updating. ${docsLink("templates/#other-image-options")}`,
                    default: "auto",
                  },
                ),
                writeWithoutResponse: {
                  type: "boolean",
                  title: "Send image without waiting for each write (Zhsunyco)",
                  description:
                    "Turn on if a Zhsunyco label fails with ATT error 0x0e when using the SignalK BLE Manager - its writes that " +
                    `wait for acknowledgement are rejected by these labels (SignalK 2.33 and earlier). ${docsLink("bluetooth/#zhsunyco-labels-and-the-ble-manager")}`,
                  default: false,
                },
                forceRepaint: {
                  type: "boolean",
                  title: "Force repaint",
                  description:
                    "Repaint even if the data is unchanged - clears itself automatically once that repaint completes",
                  default: false,
                },
                aesKey: {
                  type: "string",
                  title: "BLE AES key (Zhsunyco)",
                  description: "32 hex characters. Leave blank to use the default key, which works for most labels.",
                  pattern: "^([0-9a-fA-F]{32})?$",
                },
                paintConnectTimeoutSeconds: {
                  type: "number",
                  title: "Paint connect timeout for this device (seconds)",
                  description: `Leave blank to use the plugin-wide setting (currently ${current.paintConnectTimeoutSeconds}s).`,
                  minimum: 1,
                },
                paintRetries: {
                  type: "number",
                  title: "Paint retries for this device",
                  description: `Leave blank to use the plugin-wide setting (currently ${current.paintRetries}).`,
                  minimum: 1,
                },
              },
            },
          },
          // Shows only the fields for the chosen trigger. RJSF keeps a hidden field's value, so switching
          // trigger and back doesn't lose it - and the scheduler only reads the ones matching the trigger.
          dependencies: {
            repaintTrigger: {
              oneOf: [
                {
                  properties: {
                    repaintTrigger: { const: "subscription" },
                    triggerPath: {
                      type: "string",
                      title: "Trigger SignalK path",
                      description: "Repaints whenever this path's value changes.",
                    },
                  },
                },
                {
                  properties: {
                    repaintTrigger: { const: "interval" },
                    intervalHours: {
                      type: "number",
                      title: "Repaint every N hours",
                      minimum: 1,
                    },
                    intervalMinute: {
                      type: "number",
                      title: "Minutes past the hour",
                      minimum: 0,
                      maximum: 59,
                      default: 0,
                    },
                  },
                },
              ],
            },
          },
        },
      },
    },
  };
}

/** Lets a field's `description` include Markdown - used for its `docsLink`. */
const MARKDOWN = { "ui:enableMarkdownInDescription": true };

export function configUiSchema(): object {
  return {
    signalkApiUrl: { "ui:placeholder": "Auto-detect, or e.g. http://localhost:3001" },
    devices: {
      items: {
        // Keeps the trigger's own fields (added by the schema's `dependencies`) next to it, rather than
        // after every other field, and Advanced settings last.
        "ui:order": [
          "friendlyName",
          "device",
          "description",
          "templateName",
          "repaintTrigger",
          "triggerPath",
          "intervalHours",
          "intervalMinute",
          "*",
          "advanced",
        ],
        friendlyName: { "ui:placeholder": "e.g. Tide clock" },
        description: { "ui:widget": "textarea", "ui:placeholder": "e.g. at companionway", ...MARKDOWN },
        templateName: MARKDOWN,
        repaintTrigger: { "ui:widget": "radio" },
        triggerPath: { "ui:placeholder": "e.g. environment.tide.state" },
        advanced: {
          reframe: { "ui:widget": "radio", ...MARKDOWN },
          compress: MARKDOWN,
          mirror: { "ui:widget": "radio", ...MARKDOWN },
          compressionFormat: { "ui:widget": "radio", ...MARKDOWN },
          writeWithoutResponse: MARKDOWN,
          aesKey: { "ui:placeholder": "e.g. 00112233445566778899aabbccddeeff" },
        },
      },
    },
  };
}
