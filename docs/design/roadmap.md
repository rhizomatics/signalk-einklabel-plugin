# Design Plans

## Label Support

- More vendors, and more labels for existing vendors
- A model override in the plugin config, so a discovered device whose PID isn't in its driver's table yet can be repainted (the CLI's `paint --colours` already does this)
- Neaps or springs status (e.g. "Springs +1", "Neaps -2") on the tide template, pending upstream signalk-tides support
- Alternatives to SVG templates, perhaps [imagespec](https://pypi.org/project/imagespec/) or [signalk-hmi-designer](https://github.com/dirkwa/signalk-hmi-designer)

## SignalK Platform

- Use the server's `app.convertToDisplayUnits` (SignalK server 2.34.0 and later) for display units, in place of the unit-preference lookups in `src/unitCategories.ts`, which drift from the server's own fixes. Keep today's code as the fallback for older servers

## Done

- Plug-in vendor support, for people's own use or as published plugins: `registerVendorDriver` and the rest of the extension API, in [extending.md](../extending.md)
