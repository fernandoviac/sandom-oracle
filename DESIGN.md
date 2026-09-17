# Design

## Boundary

The oracle supplies an external browser observation. It owns the browser process and CDP transport. A consumer owns its authored document, screenshot decoding, layout-unit conversion, pixel comparison, tolerances, and expected behavior.

`rasterize()` and `rasterizeDocument()` return encoded PNG bytes with dimensions read from the PNG header. This keeps image-codec and color-runtime dependencies out of the oracle.

## Browser identity

`chrome.json` pins one Chrome-for-Testing product and reviewed archive per supported platform. The installer verifies the archive digest. Every opened browser must report the pinned product before the package returns a handle.

## Pool

A pooled browser is keyed by device scale because `--force-device-scale-factor` is a launch property. Every handle owns one target and one document. Fonts belong to the target and do not enter the pool key.

A handle serializes its own document swaps and screenshots. Separate handles can run concurrently without sharing a document.

## Process cleanup

Every profile has an owner marker with the launching Deno process identifier. An oracle sweep removes a profile only when its owner is absent. This prevents concurrent oracle processes from killing each other's browsers.

Dedicated handles destroy their browser during `close()`. Pooled browsers stay warm until `closeSharedOracles()`. An unload hook kills any browser still owned when the Deno process exits.
