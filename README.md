# @sandom/oracle

Pinned-Chrome reference rendering over the Chrome DevTools Protocol.

The package owns Chrome provisioning, process cleanup, browser pooling, isolated targets, document readiness, and PNG screenshot capture. It does not own a renderer, pixel comparison policy, or PNG decoding. Consumers decide how to decode and compare screenshots.

```js
import { closeSharedOracles, openOracle } from "@sandom/oracle";

const oracle = await openOracle({ shared: true });
try {
  const shot = await oracle.rasterize({
    css: "#box { width: 20px; height: 20px; background: red; }",
    html: '<div id="box"></div>',
    w: 20,
    h: 20,
  });
  // shot: { width, height, png: Uint8Array }
} finally {
  await oracle.close();
  await closeSharedOracles();
}
```

`shared: false` is the default. It gives one handle a dedicated Chrome process that `close()` fully tears down. A process-wide harness can use `shared: true`; each handle still receives an isolated target, and the harness must call `closeSharedOracles()` before exit.

`scrollbars: "classic"` launches Chrome with macOS classic scrollbars: every bar is painted and takes its thickness from the scroller's content box. The default, `"overlay"`, gives overlay scrollbars that take no layout space and are not painted in a document at rest.

`editingBehavior: "windows"` or `"linux"` launches Chrome with Blink's text editing rules of that platform: for example, word-right skips the space after the word on Windows. The default, `"mac"`, keeps the rules of the macOS build. The key bindings stay those of macOS in every case: Option, not Ctrl, moves by word.

Install the approved Chrome-for-Testing build with `deno task install`. The package never falls back to a system browser.
