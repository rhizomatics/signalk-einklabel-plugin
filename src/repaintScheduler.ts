import { createHash } from "crypto";
import { join } from "path";
import { readFileSync, statSync, writeFileSync } from "fs";
import { ServerAPI, Path, SignalKResourceType } from "@signalk/server-api";
import {
  ALL_DEVICES,
  BUNDLED_TEMPLATES_DIR,
  DeviceConfig,
  PluginConfig,
  RENDER_FALLBACK_TEMPLATE_NAME,
  parseDevice,
  readCurrentConfig,
  resolveTemplatePath,
  resolveTemplatesDir,
} from "./config";
import { withDeadline, withRetries } from "./devices/bleDiscovery";
import { bleApiBackend, exclusiveBleManagerAccess } from "./devices/bleBackend";
import { loadDiscoveredDevices, touchDiscoveredDevice } from "./devices/discoveredDevicesStore";
import { ensureScan } from "./devices/discoveryCoordinator";
import { getDriver } from "./devices/registry";
import { DeviceMetadata, VendorDriver } from "./devices/types";
import { SvgRenderer } from "./render/svgRenderer";
import { Binding, buildLabelContext, findBindings, resourceContextKey } from "./render/binding";
import { resolveLocalZoneAbbreviation } from "./render/formatters";
import { findTemplateProvider } from "./render/templateProviders";
import { Bitmap, TemplateContext } from "./render/types";
import { unwrapSignalkTree } from "./render/unwrapSignalkTree";
import { fetchCategoryDisplayUnits } from "./unitCategories";
import { fetchPathMeta } from "./pathMeta";
import { createApiUrlResolver } from "./resolveApiUrl";
import { PLUGIN_NAME, PLUGIN_VERSION } from "./pluginVersion";
import { fetchJson } from "./httpJson";

const INTERVAL_POLL_MS = 60_000;
const SUBSCRIPTION_DEBOUNCE_MS = 2_000;
/** Pause between paint attempts - see `withRetries`' `delayMs`. */
const PAINT_RETRY_DELAY_MS = 5_000;
/**
 * Last-resort limit on one paint attempt, on top of its connect timeout - so an attempt stuck on
 * anything, anywhere, still fails and gets retried instead of blocking this label (and, via
 * `exclusiveBleManagerAccess`, every other label) forever. Longer than every inner limit it backs up,
 * the longest being the 5-minute GATT session watchdog in `bleBackend.ts`.
 */
const PAINT_ATTEMPT_BACKSTOP_MS = 7 * 60_000;
/**
 * How long `stop()` waits for a paint already in progress before resolving anyway. Long enough for a
 * normal transfer to finish (so a config save mid-paint doesn't have the next `start()` connect while
 * the old BLE session is still open), short enough not to hold up server shutdown on a label that's
 * stuck; such a paint is still ended by its own connect timeout and `PAINT_ATTEMPT_BACKSTOP_MS`.
 */
export const STOP_DRAIN_TIMEOUT_MS = 30_000;
/**
 * The drain limit for a server shutdown (signalk-server 2.35.0+ passes `stop()` a `reason`), in place
 * of `STOP_DRAIN_TIMEOUT_MS`. The server gives all plugins' `stop()`s 6s together before it moves on,
 * and exits at 8s - so a 30s drain would be cut off anyway, mid-transfer. Resolving inside that
 * window instead lets the server's own release of this plugin's BLE Manager claims (signalk-server
 * #3093, run once `stop()` returns) close the connection before the process exits. Since 2.35.0 the
 * admin UI's Restart button goes through the same shutdown path; a config save doesn't.
 */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;
const RESOURCES_API_PATH = "/signalk/v2/api/resources";

export interface RepaintScheduler {
  /**
   * Stops every trigger, lets no new paint or retry start, and resolves once any paint already in
   * progress finishes - or after `drainTimeoutMs` (default `STOP_DRAIN_TIMEOUT_MS`), whichever comes first.
   */
  stop(drainTimeoutMs?: number): Promise<void>;
}

/**
 * `templateHash`/`dataHash` tracked separately (rather than one combined hash) so a repaint can
 * report *which* of the two actually changed - e.g. distinguishing "template edited, data
 * unchanged" from "data changed" in the debug log, instead of an opaque single hash flip.
 * `repaintedAt` - epoch ms of the last successful `driver.paint()`, used by the startup catch-up check
 * (see `mostRecentScheduledSlot`) to tell an interval device that's already been painted for its
 * current slot from one that's overdue.
 */
type RepaintState = Record<string, { templateHash: string; dataHash: string; repaintedAt?: number }>;

/**
 * The most recent wall-clock instant at or before `now` that an `interval`-triggered device's own
 * periodic check (below, in `startRepaintScheduler`) would fire at - every `intervalHours` hours,
 * at `intervalMinute` minutes past the hour (e.g. hours=8,minute=0 -> 00:00, 08:00, 16:00 each day).
 * Used only by the deferred startup catch-up check to tell an interval device that's already been
 * painted for its current slot (skip - the regular periodic check will catch the *next* slot in due
 * course) from one that's overdue (e.g. the plugin was down across a scheduled slot - paint now
 * rather than waiting up to `intervalHours` for the next one).
 */
export function mostRecentScheduledSlot(now: Date, intervalHours: number, intervalMinute: number): Date {
  const slot = new Date(now);
  slot.setHours(Math.floor(now.getHours() / intervalHours) * intervalHours, intervalMinute, 0, 0);
  if (slot.getTime() > now.getTime()) {
    slot.setHours(slot.getHours() - intervalHours);
  }
  return slot;
}

function statePath(app: ServerAPI): string {
  return join(app.getDataDirPath(), "repaint-state.json");
}

function loadState(app: ServerAPI): RepaintState {
  try {
    return JSON.parse(readFileSync(statePath(app), "utf-8"));
  } catch {
    return {};
  }
}

function saveState(app: ServerAPI, state: RepaintState): void {
  writeFileSync(statePath(app), JSON.stringify(state));
}

/** Deterministic JSON serialisation (sorted keys) so re-ordered object keys don't change the hash. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Hashes the template's mtime, so editing a template (even with no data change) triggers a repaint. */
function hashTemplate(templateMtimeMs: number): string {
  return createHash("sha1").update(String(templateMtimeMs)).digest("hex");
}

/** Hashes the live data context, so a data change triggers a repaint even with the template untouched. */
function hashData(context: TemplateContext): string {
  return createHash("sha1").update(stableStringify(context)).digest("hex");
}

/** Merges `value` into `target` at the nested location described by a dotted SignalK path. */
function setAtPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".");
  let node = target;
  for (const segment of segments.slice(0, -1)) {
    const next = node[segment];
    node[segment] = typeof next === "object" && next !== null ? next : {};
    node = node[segment] as Record<string, unknown>;
  }
  node[segments[segments.length - 1]] = value;
}

/**
 * Reads live data for exactly what a template's own bindings ask for - no separate config declaring it.
 * `signalk`-sourced bindings are read directly (`self` via `getSelfPath`, anything else via `getPath`
 * against that literal SignalK context) - in-process, no URL needed. Despite their names, neither
 * already returns a bare value for a regular published path - both return the full data-model node
 * (`{ path, value, context, source, $source, timestamp }`); only a handful of vessel-identity fields
 * like `uuid` come back bare. `unwrapSignalkTree` strips that wrapper the same way it does for the
 * CLI's HTTP-fetched equivalent (`assembleLiveContext` in `cli/liveContext.ts`), so a `path=` binding
 * resolves to the same value either way - without it, `resolveBinding` would hand back the whole
 * wrapper object instead of e.g. a plain string, breaking any binding that expects one (a `<image>`'s
 * `assets=`, a `format=` formatter, etc). `resources`-sourced bindings with no `provider=` pin go
 * through `app.resourcesApi` in-process too, with no such wrapper - but a `provider=`-pinned binding
 * goes over HTTP instead (see the resources loop below), since the in-process API doesn't actually
 * honor `providerId` on signalk-server 2.30.0. Per-path unit-conversion metadata (`pathMeta`, for
 * automatic conversion - see `renderBinding`) and an explicit `category=` binding's resolved
 * conversion both have no in-process equivalent (confirmed against the signalk-server source - that
 * resolution only happens in its REST layer), so both need `apiUrl` - fetching `pathMeta` is
 * best-effort (a missing/unreachable server just means no automatic conversion), but a `category=`
 * binding (and now a `provider=`-pinned resource binding) is a declared dependency, so a missing
 * `apiUrl` is a hard error there.
 */
async function assembleRawContext(
  app: ServerAPI,
  apiUrl: string | undefined,
  bindings: Binding[],
): Promise<TemplateContext> {
  const signalk: Record<string, unknown> = {};
  const seenSignalk = new Set<string>();
  for (const binding of bindings) {
    if (binding.source !== "signalk") continue;
    const key = `${binding.context} ${binding.path}`;
    if (seenSignalk.has(key)) continue;
    seenSignalk.add(key);
    const rawValue =
      binding.context === "self" ? app.getSelfPath(binding.path) : app.getPath(`${binding.context}.${binding.path}`);
    const value = unwrapSignalkTree(rawValue);
    const namespace = (signalk[binding.context] ??= {}) as Record<string, unknown>;
    setAtPath(namespace, binding.path, value);
  }
  signalk.self ??= {};

  const pathMeta: Record<string, unknown> = {};
  const signalkContexts = new Set(
    bindings.filter((binding) => binding.source === "signalk").map((binding) => binding.context),
  );
  if (apiUrl) {
    for (const ctx of signalkContexts) {
      try {
        pathMeta[ctx] = await fetchPathMeta(apiUrl, ctx);
      } catch (err) {
        app.debug(
          `could not fetch path metadata for context "${ctx}" (${(err as Error).message}) - automatic unit conversion will show raw values`,
        );
      }
    }
  }

  const resources: Record<string, unknown> = {};
  const resourceBindings = new Map<string, Binding>();
  for (const binding of bindings) {
    if (binding.source !== "resources") continue;
    resourceBindings.set(resourceContextKey(binding), binding);
  }
  for (const [key, binding] of resourceBindings) {
    if (binding.provider) {
      // `app.resourcesApi.listResources(resType, params, providerId)` validates providerId against the
      // registered providers but then - confirmed against signalk-server 2.30.0's own source - ignores
      // it and merges every registered provider's results together (its internal `listFromAll`), so a
      // second provider for the same resource type can silently clobber the one a binding pinned. The
      // REST API's own `?provider=` query param doesn't have this bug (it queries only that provider),
      // so a pinned binding goes over HTTP instead of the in-process API to actually get what it asked for.
      if (!apiUrl) {
        throw new Error(
          `binding pins resource "${binding.resource}" to provider "${binding.provider}" but the SignalK API base URL could not be resolved (see the earlier error)`,
        );
      }
      resources[key] = await fetchJson(
        `${apiUrl}${RESOURCES_API_PATH}/${binding.resource}?provider=${encodeURIComponent(binding.provider)}`,
      );
    } else {
      // `listResources`'s type only allows the standard SignalKResourceType union, but the underlying
      // Resources API (and a custom provider like signalk-tides, registered under the non-standard
      // "tides" type) accepts any registered resource type string - this cast matches `getResource`'s
      // wider, accurate signature. No `provider=` pin here, so the in-process call's default-provider
      // behavior (whichever the server picks) is fine - and cheaper than a redundant HTTP round trip.
      resources[key] = await app.resourcesApi.listResources(binding.resource as SignalKResourceType, {}, undefined);
    }
  }

  const categoryNames = new Set(
    bindings.filter((binding) => binding.category).map((binding) => binding.category as string),
  );
  if (categoryNames.size > 0 && !apiUrl) {
    throw new Error(
      `binding references categor${categoryNames.size > 1 ? "ies" : "y"} "${[...categoryNames].join(", ")}" but the SignalK API base URL could not be resolved (see the earlier error)`,
    );
  }
  const categories = apiUrl ? await fetchCategoryDisplayUnits(apiUrl, categoryNames) : {};

  return { signalk, resources, pathMeta, categories };
}

function clearForceRepaint(app: ServerAPI, friendlyName: string): void {
  const current = readCurrentConfig(app);
  const devices = (current.devices ?? []).map((device) =>
    device.friendlyName === friendlyName
      ? { ...device, advanced: { ...device.advanced, forceRepaint: false } }
      : device,
  );
  app.savePluginOptions({ ...current, devices }, (err) => {
    if (err) app.debug(`failed to clear forceRepaint for "${friendlyName}": ${err.message}`);
  });
}

/** One physical device to paint - either the one `device.device` names, or (for `ALL_DEVICES`) one of possibly several. */
interface RepaintTarget {
  address: string;
  vendor: string;
  pid: number;
  hwVersion?: string;
  metadata: DeviceMetadata;
  driver: VendorDriver;
}

/** `RepaintState` key for one physical device under a given `DeviceConfig` entry - see `RepaintState`'s doc comment on why address is part of the key. */
function stateKeyFor(friendlyName: string, address: string): string {
  return `${friendlyName}:${address}`;
}

function resolveTarget(
  vendor: string,
  pid: number | undefined,
  hwVersion: string | undefined,
  address: string,
): RepaintTarget | undefined {
  const driver = getDriver(vendor);
  const metadata = pid !== undefined ? driver?.metadataForPid(pid, hwVersion) : undefined;
  return driver && pid !== undefined && metadata ? { address, vendor, pid, hwVersion, metadata, driver } : undefined;
}

/**
 * Resolves a `DeviceConfig` entry to the physical device(s) it should paint. A specific
 * `"<vendor>:<pid>[:<hwVersion>]@<address>"` resolves to exactly that one device (or none, if its
 * driver/model can't be found). `ALL_DEVICES` resolves to every currently-known discovered device
 * (see `discoveredDevicesStore.ts`) - if none are known yet, it triggers an on-demand scan first
 * (bounded by `config.scanDurationSeconds`, same as the startup scan), so a first-time "ALL" setup
 * doesn't require `scanOnStart` or a manual `esl-cli scan`.
 */
async function resolveTargets(app: ServerAPI, config: PluginConfig, device: DeviceConfig): Promise<RepaintTarget[]> {
  if (device.device === ALL_DEVICES) {
    let records = loadDiscoveredDevices(app);
    if (Object.keys(records).length === 0) {
      app.debug(
        `"${device.friendlyName}": device is "${ALL_DEVICES}" and nothing discovered yet - scanning for ${config.scanDurationSeconds}s`,
      );
      records = (await ensureScan(app, config.scanDurationSeconds, config.useBleApi && !!app.bleApi)).merged;
    }
    const targets: RepaintTarget[] = [];
    for (const record of Object.values(records)) {
      const target = resolveTarget(record.vendor, record.pid, record.hwVersion, record.address);
      if (target) targets.push(target);
    }
    return targets;
  }

  const model = parseDevice(device.device);
  const target = model && resolveTarget(model.vendor, model.pid, model.hwVersion, model.address);
  if (!target) {
    app.debug(`"${device.friendlyName}": no driver/metadata for device "${device.device}", skipping`);
    return [];
  }
  return [target];
}

/**
 * Renders and paints one device. `device.templateName` is resolved two ways: first against the
 * `TemplateProvider` registry (`./render/templateProviders.ts`) - an extension like
 * `signalk-einklabel-genai-plugin` contributing e.g. `"forecast (GenAI)"` - and only if no provider
 * matches, as an ordinary `.svg` file/family (`resolveTemplatePath`), exactly as before this registry
 * existed. Either way, the resolved content is rendered and pushed through the same paint step.
 *
 * `context.label` (`buildLabelContext`, `./render/binding.ts`) is now built for *every* device, not
 * just provider-rendered ones - a plain SVG template can use `source=label,path=width` etc too. Its
 * `position` is pre-rounded there, so folding it into every device's dedup hash below doesn't
 * reintroduce GPS-jitter-driven repaints for a template that never even references it.
 *
 * On any failure - a broken hand-authored template, a missing template file, or a `TemplateProvider`'s
 * `render()` rejecting (e.g. an LLM call failing) - pushes the bundled `RENDER_FALLBACK_TEMPLATE_NAME`
 * warning instead, and deliberately does *not* persist a success hash: content that can't be generated
 * must never leave the previous, possibly now-wrong, content on screen unmarked (e.g. a stale weather
 * prompt showing "gentle breezes" through an actual storm), and not persisting a hash means the very
 * next scheduled tick retries for real rather than being suppressed by dedup.
 */
async function considerRepaint(
  app: ServerAPI,
  config: PluginConfig,
  device: DeviceConfig,
  target: RepaintTarget,
  state: RepaintState,
  getApiUrl: () => Promise<string>,
  isStopping: () => boolean = () => false,
): Promise<void> {
  const { address, metadata, driver } = target;
  const label = `"${device.friendlyName}" [${address}]`;
  if (!device.templateName) {
    app.debug(`${label}: no template configured, skipping`);
    return;
  }

  const width = metadata.width;
  const height = metadata.height - metadata.voffset;
  const provider = findTemplateProvider(device.templateName);
  const templatesDir = resolveTemplatesDir(config.templatesDir);
  const stateKey = stateKeyFor(device.friendlyName, address);
  const previous = state[stateKey];

  const renderer = new SvgRenderer();
  let bitmap: Bitmap;
  let succeeded = false;
  let templateHash = "";
  let dataHash = "";
  let paintDurationMs = 0;
  let repaintReason = "render failed";
  let renderError = "";

  // Built up front, outside the try below, so the fallback warning render gets it too - it's all local
  // facts (no network or template involved), so there's nothing here that can fail a render.
  const rawPosition = unwrapSignalkTree(app.getSelfPath("navigation.position")) as
    | { latitude?: number; longitude?: number }
    | undefined;
  const position =
    typeof rawPosition?.latitude === "number" && typeof rawPosition?.longitude === "number"
      ? { latitude: rawPosition.latitude, longitude: rawPosition.longitude }
      : undefined;
  const labelContext = buildLabelContext({
    // Falls back to the driver's own internal vendor key (e.g. "zhsunyco") when a device model has no
    // explicit `manufacturer` of its own - see `DeviceMetadata.manufacturer`'s doc comment.
    manufacturer: metadata.manufacturer ?? target.vendor,
    label: metadata.label,
    width,
    height,
    colours: metadata.colours,
    description: device.description,
    position,
  });

  try {
    const apiUrl = await getApiUrl().catch((err) => {
      // An error, not debug - templates that need the API (pinned resources, `category=`) fail to render
      // without it, and this is the only place the underlying reason is reported.
      app.error(`${label}: ${err.message}`);
      return undefined;
    });

    let bindings: Binding[] = [];
    let templatePath = "";
    if (provider) {
      templateHash = createHash("sha1").update(device.templateName).digest("hex");
      bindings = provider.describeBindings(device.templateName);
    } else {
      templatePath = resolveTemplatePath(templatesDir, device.templateName, {
        width: metadata.width,
        height: metadata.height,
        colours: metadata.colours,
      });
      templateHash = hashTemplate(statSync(templatePath).mtimeMs);
      bindings = findBindings(readFileSync(templatePath, "utf-8"));
    }

    const rawContext = await assembleRawContext(app, apiUrl, bindings);

    // Hashed before `meta` is merged in below, deliberately, so a template merely *displaying* the
    // repaint timestamp doesn't perpetually invalidate its own dedup and force a repaint every check. A
    // full paint flashes the whole panel several times, and there's no confirmed partial-refresh path
    // on these devices - so a bound value simply being unchanged is worth trusting over any staleness
    // in a displayed clock.
    dataHash = hashData({ ...rawContext, label: labelContext });
    const templateChanged = previous?.templateHash !== templateHash;
    const dataChanged = previous?.dataHash !== dataHash;
    // A provider-rendered template always attempts a fresh render when triggered, bypassing dedup
    // entirely - core can't know whether the provider's output would differ, and "fresh content each
    // scheduled tick" (e.g. a regenerated forecast) is the whole point of one - which is exactly why a
    // provider-backed device should use `repaintTrigger: "interval"`, not `subscription`, for
    // cost/battery reasons (each repaint may be a paid API call on the provider's side).
    if (!provider && !templateChanged && !dataChanged && !device.advanced?.forceRepaint) {
      app.debug(`${label}: data unchanged, skipping repaint`);
      return;
    }

    const renderContext: TemplateContext = {
      ...rawContext,
      label: labelContext,
      meta: {
        repainted: new Date().toISOString(),
        local_zone: resolveLocalZoneAbbreviation(rawContext),
        plugin_version: PLUGIN_VERSION,
        // Undocumented legacy alias of `label.description` - kept so templates already using it keep working.
        description: device.description ?? "",
      },
    };

    const providerRequest = {
      templateName: device.templateName,
      context: renderContext,
      width,
      height,
      colours: metadata.colours,
    };
    if (provider?.describeContent) {
      try {
        app.debug(`${label}: provider content:\n${provider.describeContent(providerRequest)}`);
      } catch (err) {
        app.debug(`${label}: describeContent failed (${(err as Error).message})`);
      }
    }
    bitmap = provider
      ? await provider.render(providerRequest)
      : await renderer.render(templatePath, renderContext, width, height, templatesDir, BUNDLED_TEMPLATES_DIR);
    succeeded = true;
    repaintReason = device.advanced?.forceRepaint
      ? "forced"
      : provider
        ? "provider-rendered"
        : templateChanged && dataChanged
          ? "template and data changed"
          : templateChanged
            ? "template changed"
            : "data changed";
  } catch (err) {
    // An error, not debug - the label shows only a generic warning, so the server log is the one place
    // the actual cause is visible, and it must be there without the plugin's debug logging enabled.
    renderError = (err as Error).message;
    app.error(`${label}: render failed (${renderError}) - showing fallback warning`);
    const fallbackPath = resolveTemplatePath(templatesDir, RENDER_FALLBACK_TEMPLATE_NAME, {
      width: metadata.width,
      height: metadata.height,
      colours: metadata.colours,
    });
    bitmap = await renderer.render(
      fallbackPath,
      {
        label: labelContext,
        meta: {
          repainted: new Date().toISOString(),
          plugin_version: PLUGIN_VERSION,
          description: device.description ?? "",
        },
      },
      width,
      height,
      templatesDir,
      BUNDLED_TEMPLATES_DIR,
    );
  }

  const connectTimeoutMs = (device.advanced?.paintConnectTimeoutSeconds ?? config.paintConnectTimeoutSeconds) * 1000;
  const gattBackend = config.useBleApi && app.bleApi ? bleApiBackend(app.bleApi, PLUGIN_NAME) : undefined;
  const attempts = Math.max(1, device.advanced?.paintRetries ?? config.paintRetries);
  const paintWithRetries = () => {
    // Rendering (or waiting for `exclusiveBleManagerAccess`) can outlast a `stop()` - don't open a
    // BLE session for a plugin that's already stopping.
    if (isStopping()) throw new Error("plugin stopping - paint skipped");
    return withRetries(
      attempts,
      async (attempt) => {
        app.debug(`${label}: attempting paint ${attempt}/${attempts}`);
        const startedAt = Date.now();
        const paint = driver.paint(bitmap, {
          address,
          pid: target.pid,
          aesKey: device.advanced?.aesKey,
          connectTimeoutMs,
          reframe: device.advanced?.reframe,
          mirror: device.advanced?.mirror,
          compress: device.advanced?.compress,
          compressionFormat: device.advanced?.compressionFormat,
          writeWithoutResponse: device.advanced?.writeWithoutResponse,
          gattBackend,
          log: (message) => app.debug(`${label}: ${message}`),
        });
        await withDeadline(paint, connectTimeoutMs + PAINT_ATTEMPT_BACKSTOP_MS, `paint attempt ${attempt}/${attempts}`);
        paintDurationMs = Date.now() - startedAt;
      },
      {
        delayMs: PAINT_RETRY_DELAY_MS,
        onError: (err, attempt) =>
          app.debug(`${label}: paint attempt ${attempt}/${attempts} failed: ${(err as Error).message}`),
        shouldStop: isStopping,
      },
    );
  };
  await (gattBackend ? exclusiveBleManagerAccess(paintWithRetries) : paintWithRetries());

  touchDiscoveredDevice(app, {
    address,
    vendor: target.vendor,
    pid: target.pid,
    hwVersion: target.hwVersion,
    metadata,
  });
  // Only a successful render counts as "repainted" for dedup/catch-up purposes - a failure must not be
  // recorded here (see this function's doc comment on why).
  if (succeeded) {
    state[stateKey] = { templateHash, dataHash, repaintedAt: Date.now() };
    saveState(app, state);
  }
  app.debug(
    succeeded
      ? `${label}: repainted (${repaintReason}, paint took ${paintDurationMs}ms)`
      : `${label}: repainted fallback warning (render failed: ${renderError})`,
  );
}

/**
 * Wraps `run` so only one call per key is in progress at a time. A call made while that key is busy
 * is folded into a single follow-up (with the latest arguments), run once the current one finishes -
 * but only if it succeeded (`run` resolved `true`). For repaints: newer data still gets shown promptly,
 * but a label that's failing isn't hammered with a fresh round of retries straight after the last
 * one gave up - the next scheduled trigger tries again instead.
 *
 * `close()` makes every later call a no-op and drops pending follow-ups; `idle()` resolves once no
 * `run` is in progress. Together they let the scheduler's `stop()` wait for a paint already under way
 * without starting another.
 */
export interface OneAtATimePerKey<T> {
  (arg: T): Promise<void>;
  close(): void;
  idle(): Promise<void>;
}

export function oneAtATimePerKey<T>(
  keyOf: (arg: T) => string,
  run: (arg: T) => Promise<boolean>,
  onBusy: (arg: T) => void = () => {},
): OneAtATimePerKey<T> {
  const inProgress = new Map<string, Promise<boolean>>();
  const followUps = new Map<string, T>();
  let closed = false;
  const call = async (arg: T): Promise<void> => {
    if (closed) return;
    const key = keyOf(arg);
    if (inProgress.has(key)) {
      followUps.set(key, arg);
      onBusy(arg);
      return;
    }
    const running = run(arg);
    inProgress.set(key, running);
    let succeeded = false;
    try {
      succeeded = await running;
    } finally {
      inProgress.delete(key);
    }
    const followUp = followUps.get(key);
    followUps.delete(key);
    if (followUp !== undefined && succeeded) {
      await call(followUp);
    }
  };
  return Object.assign(call, {
    close() {
      closed = true;
      followUps.clear();
    },
    async idle() {
      // A follow-up can start as an earlier run settles (unless closed), so loop until nothing is left.
      while (inProgress.size > 0) {
        await Promise.allSettled(inProgress.values());
      }
    },
  });
}

export function startRepaintScheduler(app: ServerAPI, config: PluginConfig): RepaintScheduler {
  const state = loadState(app);
  const unsubscribes: Array<() => void> = [];
  const getApiUrl = createApiUrlResolver(config.signalkApiUrl);
  let stopping = false;
  const isStopping = () => stopping;

  // The first minute or two of a SignalK server's life is a chaos of plugin dependency sequencing -
  // a repaint attempted before other plugins (e.g. derived-data) have published the data a template
  // needs renders with missing/wrong values, and hash dedup (see `considerRepaint`) then means it
  // silently stays that way until the underlying data happens to change again. So every trigger
  // (startup check, interval, subscription alike) funnels through this one gate.
  const startedAt = Date.now();
  const settleMs = (config.settleSeconds ?? 120) * 1000;

  const repaint = oneAtATimePerKey(
    (device: DeviceConfig) => device.friendlyName,
    (device) => repaintOnce(device),
    (device) => app.debug(`"${device.friendlyName}": already repainting - will check again once it's done`),
  );

  /** Returns whether every target was repainted (or was already up to date). */
  const repaintOnce = async (device: DeviceConfig): Promise<boolean> => {
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs < settleMs) {
      app.debug(
        `"${device.friendlyName}": still settling (${Math.round(elapsedMs / 1000)}s/${Math.round(settleMs / 1000)}s) - skipping repaint`,
      );
      return false;
    }
    const targets = await resolveTargets(app, config, device);
    if (targets.length === 0) {
      return false;
    }
    const results = await Promise.allSettled(
      targets.map((target) => considerRepaint(app, config, device, target, state, getApiUrl, isStopping)),
    );
    results.forEach((result, i) => {
      if (result.status === "rejected") {
        app.debug(
          `"${device.friendlyName}" [${targets[i].address}]: repaint failed: ${(result.reason as Error).message}`,
        );
      }
    });
    // A single `forceRepaint` flag covers every target under `ALL_DEVICES` too - only clear it once
    // every target has actually succeeded, so a target that failed still gets forced again next time
    // instead of quietly reverting to ordinary hash-based dedup.
    const allSucceeded = results.every((result) => result.status === "fulfilled");
    if (device.advanced?.forceRepaint && allSucceeded) {
      clearForceRepaint(app, device.friendlyName);
    }
    return allSucceeded;
  };

  const intervalDevices = config.devices.filter((device) => device.repaintTrigger === "interval");
  if (intervalDevices.length > 0) {
    const timer = setInterval(() => {
      const now = new Date();
      for (const device of intervalDevices) {
        const hours = device.intervalHours ?? 1;
        const minute = device.intervalMinute ?? 0;
        if (now.getHours() % hours === 0 && now.getMinutes() === minute) {
          void repaint(device);
        }
      }
    }, INTERVAL_POLL_MS);
    unsubscribes.push(() => clearInterval(timer));
  }

  for (const device of config.devices) {
    if (device.repaintTrigger === "subscription" && device.triggerPath) {
      const stream = app.streambundle.getSelfStream(device.triggerPath as Path).debounce(SUBSCRIPTION_DEBOUNCE_MS);
      // A path can report a transient `null`/missing value (e.g. a sensor briefly drops out) then go
      // right back to what it was before - e.g. 1111, then missing, then 1111 again. Ignoring the
      // missing emission entirely (rather than repainting for it) means it's never actually painted,
      // so when the value comes back the same as before, `considerRepaint`'s hash dedup sees nothing
      // changed since the last real paint and skips too - net effect: no repaint at all for this
      // blip, instead of one flickering the display blank/wrong and a second restoring it.
      const unsub = stream.onValue((value) => {
        if (value !== null && value !== undefined) void repaint(device);
      });
      unsubscribes.push(unsub);
    }
  }

  // Check every device once, after the settle window. Deferred (rather than run immediately) so a
  // subscription-triggered device whose path is slow-changing (e.g. tide/moon data that might not
  // change again for hours) still gets its first real paint promptly once settled, instead of
  // waiting on that path's next unrelated update - it's then left alone until the path changes
  // again, same as always. An interval-triggered device, though, only gets this catch-up paint if
  // it's actually overdue - already painted for the current scheduled slot (e.g. plugin restarted
  // mid-way through its interval) just waits for the regular periodic check above to hit the *next*
  // slot, rather than jumping the gun with an extra unscheduled paint every time the plugin restarts.
  // `ALL_DEVICES` can't be cheaply pre-checked this way without resolving targets first (which may
  // itself trigger a scan) - it always falls through to `repaint()`, whose own per-target hash dedup
  // still avoids a redundant paint once targets are resolved.
  const startupCheckTimer = setTimeout(() => {
    for (const device of config.devices) {
      if (device.repaintTrigger === "interval" && !device.advanced?.forceRepaint && device.device !== ALL_DEVICES) {
        const hours = device.intervalHours ?? 1;
        const minute = device.intervalMinute ?? 0;
        const dueSlot = mostRecentScheduledSlot(new Date(), hours, minute);
        const address = parseDevice(device.device)?.address;
        const repaintedAt =
          address !== undefined ? state[stateKeyFor(device.friendlyName, address)]?.repaintedAt : undefined;
        if (repaintedAt !== undefined && repaintedAt >= dueSlot.getTime()) {
          app.debug(
            `"${device.friendlyName}": already painted for the current ${hours}h schedule slot - skipping startup catch-up`,
          );
          continue;
        }
      }
      void repaint(device);
    }
  }, settleMs);
  unsubscribes.push(() => clearTimeout(startupCheckTimer));

  return {
    async stop(drainTimeoutMs = STOP_DRAIN_TIMEOUT_MS) {
      stopping = true;
      for (const unsubscribe of unsubscribes) unsubscribe();
      repaint.close();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const drained = await Promise.race([
        repaint.idle().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), drainTimeoutMs);
        }),
      ]);
      clearTimeout(timer);
      if (!drained) {
        app.debug(`a repaint was still running ${drainTimeoutMs / 1000}s after stop - not waiting any longer`);
      }
    },
  };
}
