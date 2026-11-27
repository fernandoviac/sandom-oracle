# Design

## Boundary

The oracle supplies an external browser observation. It owns the browser process and CDP transport. A consumer owns its authored document, screenshot decoding, layout-unit conversion, pixel comparison, tolerances, and expected behavior.

`rasterize()` and `rasterizeDocument()` return encoded PNG bytes with dimensions read from the PNG header. This keeps image-codec and color-runtime dependencies out of the oracle.

## Browser identity

`chrome.json` pins one Chrome-for-Testing product and reviewed archive per supported platform. The installer verifies the archive digest. Every opened browser must report the pinned product before the package returns a handle.

## Pool

A pooled browser is keyed by its launch identity: device scale, because `--force-device-scale-factor` is a launch property, scrollbar style, and editing behavior. Every handle owns one target and one document. Fonts belong to the target and do not enter the pool key.

A handle serializes its own document swaps and screenshots. Separate handles can run concurrently without sharing a document.

## Scrollbar style

The macOS scrollbar style is the AppKit preference `AppleShowScrollBars`. `CFFIXED_USER_HOME` moves the home directory but not the preferences that `cfprefsd` serves, so a preferences file in the profile has no effect. The classic style passes the value in AppKit's argument domain (`-AppleShowScrollBars Always`). Chrome reads the value as its single startup URL; an empty file of that name in the working directory (the profile) makes it a blank local page.

## Editing behavior

Blink selects the caret motion rules of text editing from the setting `editingBehaviorType`. The setting has a launch switch: `--blink-settings=editingBehaviorType=<n>` takes the integer of `mojom::EditingBehavior` (Windows 1, Unix 2). The key bindings do not follow the setting: the word modifier is a compile-time choice (`OPTION_OR_CTRL_KEY` in `editing_behavior.cc`), so the macOS build moves by word with Option under every behavior.

## Frame clock

Every frame, `requestAnimationFrame` callback and `Page.captureScreenshot` waits for a BeginFrame. Chrome on macOS takes BeginFrames from a display link of the display its window is on (viz `ExternalBeginFrameSourceMac`) and uses a timer only when it cannot create the display link. A headless window still sits on the built-in display. While that display sleeps, the display link stops delivering callbacks after about a minute of use; measured with a Chrome trace, no BeginFrame reached the visible page, its `requestAnimationFrame` never fired and the screenshot never returned. The browser launches with `--enable-features=ForceMacVSyncTimerForDebugging`, which drops the display link, so viz runs its 60 Hz timer fallback whatever the display does. A test traces the frame pipeline and requires that no BeginFrame comes from the display link.

## Process cleanup

Every profile has an owner marker with the launching Deno process identifier. An oracle sweep removes a profile only when its owner is absent. This prevents concurrent oracle processes from killing each other's browsers.

Dedicated handles destroy their browser during `close()`. Pooled browsers stay warm until `closeSharedOracles()`. An unload hook kills any browser still owned when the Deno process exits.
