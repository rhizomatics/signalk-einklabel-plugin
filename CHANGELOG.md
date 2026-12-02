# 1.3.3

## 🔐 SSL

- New "Allow self-signed certificates" setting, off by default. A SignalK server with SSL enabled redirects its http port to https, usually with a self-signed certificate, which the plugin previously rejected - so templates using the SignalK REST API (`category=` or a resource pinned with `provider=`) failed to render and the label showed the fallback warning. Turn the setting on for a server like this.

## 🐛 Bug fixes

- A render failure that paints the fallback warning on a label is now logged as an error, with its cause, rather than only in debug logging
- When the SignalK API URL can't be reached, the logged error now gives the underlying reason for each address tried, e.g. a self-signed certificate, rather than only suggesting the port or anonymous access; a certificate failure points to the new setting

## BLE Manager

- The "Use the SignalK BLE Manager API" setting is now on by default. Servers without BLE Manager (before v2.31.0) fall back to direct BlueZ access, and existing configs that already saved the setting keep their value
- Recent SignalK versions identify Zhsunyco labels by manufacturer, shown as "WOESL" in the BLE Manager device list

# 1.3.2

## 🐛 Bug fixes

- On a SignalK server shutdown or admin UI restart (server v2.35.0+), the plugin now waits at most 5 seconds for a repaint in progress instead of 30, so it stops inside the server's shutdown deadline and the server can close the label's Bluetooth connection cleanly before exiting

## 📚 Documentation

- [Bluetooth](https://signalk-einklabel.rhizomatics.org.uk/bluetooth/) docs updated for the BLE Manager fixes in SignalK v2.34.0 and v2.35.0. v2.34.0 is now the practical minimum for BLE Manager, with v2.35.0 recommended. The BLE Manager setting stays off by default, since Zhsunyco labels not yet proven with it.

# 1.3.1

## 🐛 Bug fixes

- Stopping the plugin mid-paint (saving its config, disabling it, or shutting down the server) now waits up to 30 seconds for that paint to finish, and starts no new paint or retry, so the restarted plugin no longer connects while the old Bluetooth session is still open

## 📚 Documentation

- Docs site made friendlier to AI coding agents: an [llms.txt](https://signalk-einklabel.rhizomatics.org.uk/llms.txt) index plus the whole documentation as Markdown in `llms-full.txt` and `llms-small.txt`, and every page available as Markdown by replacing its trailing `/` with `.md` (e.g. [getting-started.md](https://signalk-einklabel.rhizomatics.org.uk/getting-started.md))

# 1.3.0

## BLE Manager

First implementation of using new SignalK BLE Manager rather than directly using the `bluez` services.

- Off by default until longer term stability demonstrated.
- It may be less reliable for some devices that can be reached with direct bluez access - try it and fall back to the direct mode if so.
  - Issues with Zhsunyco are detailed in the [Bluetooth](https://signalk-einklabel.rhizomatics.org.uk/bluetooth/) docs, with a list of the fixes awaited upstream in SignalK. A Gicisky label has worked with it.
- BLE Manager use reduces interference between plugins competing for same BLE devices
- Recommend using SignalK at least release v2.33.0.

## Compression

Images are now compressed before sending - no change to what's displayed, but send time is massively reduced for labels with lots of empty space, so less battery is used and sends are less likely to fail.

- On by default for Zhsunyco labels and Gicisky 7.5"/10.2" labels; can be turned off per label, or with `--no-compress` on the CLI
- Experimental opt-in _Wire format_ `chunked` sends a Gicisky 4.2" BWR compressed too (`--compression-format chunked` on the CLI)

## Templates

- Simplified use of `label` and `einklabel` as a source of template fields, now only `label` needed, though `einklabel` won't break existing templates

## Advanced Options

Connect timeout and retries can now be defined per label.

SignalK Base URL now accepts a free-text value

Some labels may need images flipped, so a per-label _Mirror_ option can flip the image horizontally, vertically, or both (rotate 180°, for a label mounted upside down). Also available as `--mirror` on the CLI `paint` and `render` commands.

Different 'chunking' options to help with new label models.

All the advanced options now grouped together to make the config clearer. Note that if you roll back to a previous version you may have to re-enter these values (they are automatically moved to the new section when upgrading).

## Dependencies

- `xmldom` updated to fix security issue with markup injection

# 1.2.3

- Improved example tide template for 2.9" Gicisky, and added blank and error templates

# 1.2.2

- Fully implemented the backoff and retry logic on failed paint, by default after 30s
- Auto reframe now happens in main plugin as well as CLI
- Auto reframe now defaults to `crop` for CLI, can be overridden back to `fixed`
- Handle Gicisky stale cache paint failures by prompting a re-scan when necessary
- Improve background default for `crop` reframing

# 1.2.1

- Additional tide template for 296x128

# 1.2.0

- Added support for Gicisky labels (also known by other brands), tested with a 2.9" BWRY model
- CLI render command use template height and width as defaults, can still be overridden by arguments to preview particular size of label
- CLI paint commands use label height and width as defaults, overridden by arguments if needed
- CLI paint command now has a `--reframe` option for labels that don't match template size, so can quickly test a label without having perfect template right away

# 1.1.0

- Label images can now optionally be emailed to an address every time they change, including a table of fields and values used to complete the template, or the prompt if genai based

# 1.0.0

## Full Release

- The `1.0.0` reflects that this plugin has been working in real environment for months, and has been refactored for better extensibility

## Extension Support

- Custom templates and CLI commands can now be provided by a different plugin
- Initially this is to support `signalk-einklabel-genai-plugin` which can use a prompt to make an image using a GenAI service like Anthropic or local Ollama

# 0.10.1

- Test fixes
- Moved blank templates to `.blank` directory and suppressed from drop down selection
- Added recommendations for `signalk-tides` and `signalk-watch-schedule` plugins

# 0.10.0

## Watch Schedule Example

- New template to show current and next crew watch, using `signalk-watch-schedule` plugin

## CLI / Debugging

- `fields` command now reports where text field definitions can't be interpreted
- Epoch style timestamps now automatically handled as if proper date time for format options

# 0.9.1

- Fix for upstream EventEmitter leak in `@naugehyde/node-ble`

# 0.9.0

## Tide Clock Example

- Rename `third_quarter` to `last_quarter` for moon phase icons in `templates/.assets/lunar_phases` to match Derived Data plugin
- `tide.svg` renamed to `tides\416x240-BWRY.svg`. Original maintained but labelled as deprecated
- Added a simpler _250x128_ version of tide clock for 2.13" labels

## Fixes

- Fix configuration JSON holding older versions of itself as subentries and data changes
- Fix most cases of scanned devices not appearing in device dropdown choice

## Improvements

- Repaint state used to track which labels to repaint separately tracks the template
- `nearestColour` algorithm in Zhsunyco driver supports ESLs that only have BWR or BW

## Device Selection

- New 'ALL' as device option, and by default disable initial scan, to optimize support for single devices, so can configure and go without waiting for scan
  - Scan and explicit device selection only required for boats with multiple ESL devices

## Templating

- Now support a directory of templates, where each is named like `416-240-BWRY.svg` to support same functions on different devices.
- Picks the template within the directory that most closely matches the tide clock height/width/colour-set, if not matched then height/width, and then best h/w ratio for nearest width
- `template/assets` is now `template/.assets`

# 0.8.2

- Work around a SignalK bug in Server API where `ResourcesApi.listResources()` merges provider values in undetermined order and ignores specified provider.

# 0.8.1

- A preferred `provider` can now be set for `resources`.
  - The example `tide.svg` sets this to `provider=tides` to ignore other providers, (such as `mareas-ihm`)
- Devices will repaint at startup even if no schedule slot has been missed prior to startup, if the template itself has subsequently changed

# 0.8.0

- New `settle` time, configurable and defaulting to 120 seconds, to wait after plugin startup before attempting to access paths
  - First few minutes of a SignalK server startup can be a mess of plugins missing their dependencies and logging errors.
- Schedule correctly picks up on previous schedule at startup, only repainting if the last scheduled time was overdue
- Path based subscriptions ignore temporarily missing paths, so displays don't waste their tiny batteries on flapping values
- Documentation now has a FAQ plus lots of other ESL/eInk hacking links.

# 0.7.1

- Fix path value retrieved for Image Fields when running in live plugin

# 0.7.0

## Logging

- Standardize all log output to show a `signalk-einklabel-plugin` prefix

## Image Fields

- Include image fields on CLI `fields` command output
- Better logging diagnostics if asset image resolution fails or directory not found
- Replace separate fixed `resources/svg` directory for images with user overridable `templates/assets`
  - Means that the bundled lunar phase icons can be easily replaced without touching the template - use the same file names in `templates/assets/lunar_phases` directory.
  - Added attribution to the Lunar Phases icons

## Build

- Added `pre-commit`, `oxlint` and `oxfmt` for code quality, retired `prettier`

# 0.6.4

- Log improvements for device paint requests
- CLI scan now shows `hwid`, and adds reason for failing to retrieve `battery` level

# 0.6.3

- Improve logging if an image cannot be found in an `assets` directory to match a SignalK path value
- Expose `plugin_version` as a path for the `einklabel` source

# 0.6.2

- Auto default SignalK URL if `-u` or `-e` not passed as CLI arguments
- Default timeout for painting a device screen is now 60 seconds
- Code now prettified, and prettier check added to CI
- Test coverage improved and now reported

# 0.6.1

- Corrected tide lunar phase path from `environment.moonPhase.name` to `environment.moon.phaseName`

# 0.6.0

- Added ability to select images for inclusion in SVG templates based on SignalK path value
  - Pass a directory of assets, and it will pick the SVG file matching the SignalK value
  - Matching will cope with "Waning Gibbous" -> `waning_gibbous.svg`
  - If no match, image will be blank
- New image selection used to add lunar phase to tide clock example
  - Requires a source for `environment.moon.phaseName`, for example the `dervived-data` plugin
- New `resources` directory for composable SVG assets

# 0.5.1

- Work around `resvg-wasm` font limitations by overriding generic font family with matching font name prior to rendering

# 0.5.0

## Font Handling

- Update set of built-in fonts for consistent Roboto monospace and serif
- Update `tide.svg` template to use explicit font names to work around `resvg-wasm` limitations

## Offline Design

- Offline template development now possible using example data,
  - Pass `-e` or `--example-data` as a CLI argument, pointing to a set of example JSON files
  - Examples of example data provided in plugin and at https://github.com/rhizomatics/signalk-einklabel-plugin/blob/main/examples
  - Works with `render`,`paint`,`field` and `fields`

# 0.4.7

- Fix node-ble imports

# 0.4.6

- Correct `node-ble` dependency to `@naugehyde/node-ble`

# 0.4.5

- Updated `tide.svg` layout
- Added SignalK standard Github Actions workflow

# 0.4.4

- Update `node-ble` to new packaging

# 0.4.3

- Fixed datetime values when running from plugin were blank while CLI was fine
- Added an example Resources API output from signalk-tides plugin
- Relaid out the example tide clock, adding the tidal range (LAT to HAT) and the source of tide data
- Alternative source of time zone info, `source=einklabel,path=local_zone`

# 0.4.2

- Fix High/Low display for tide clock template
- Fix last repaint time for display being hour out
- Change default name of template directory to 'einklabel/templates'

# 0.4.1

- Packaging fixes

# 0.4.0

- Added `einklabel` as a `source` for template fields, and `repainted` as path
- Added `local_datetime_short` as a datetime format option, for `27 Jun 26 18:05` style output
- Add Last Repainted field to the Tide Clock example

# 0.3.2

- Renamed to signalk-einklabel-plugin
- Added core test suite

# 0.3.1

- Correct name, and include changelog

# 0.3.0

- First published beta release
- Tested publishing Tide Clock on interval to a Zhunyco 3.7" display
