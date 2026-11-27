import {
  closeSharedOracles,
  openOracle,
  oracleBrowserLaunchCount,
} from "../mod.js";
import { oracleChromeSpecification, resolveOracleChromeExecutable } from "../chrome.js";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function browserPid(oracle) {
  const info = await oracle.sendBrowser("SystemInfo.getProcessInfo");
  const browser = info.processInfo.find((entry) => entry.type === "browser");
  assert(browser, "Chrome returned no browser process");
  return browser.id;
}

function assertPng(shot, width, height) {
  assert(shot.width === width && shot.height === height,
    `expected ${width}x${height}, got ${shot.width}x${shot.height}`);
  assert(shot.png instanceof Uint8Array, "screenshot must contain Uint8Array bytes");
  assert(shot.png[0] === 0x89 && shot.png[1] === 0x50 && shot.png[2] === 0x4e && shot.png[3] === 0x47,
    "screenshot must contain a PNG signature");
}

async function profileDirsInUse() {
  const dirs = new Set();
  const result = await new Deno.Command("pgrep", {
    args: ["-fl", "user-data-dir=.*sandom-cdp-oracle"],
    stdout: "piped",
    stderr: "null",
  }).output().catch(() => null);
  if (!result?.success) return dirs;
  for (const line of new TextDecoder().decode(result.stdout).split("\n")) {
    const match = line.match(/--user-data-dir=(\S+)/);
    if (match) dirs.add(match[1]);
  }
  return dirs;
}

async function countProcessesMatching(pattern) {
  const result = await new Deno.Command("pgrep", {
    args: ["-f", pattern],
    stdout: "piped",
    stderr: "null",
  }).output().catch(() => null);
  if (!result?.success) return 0;
  return new TextDecoder().decode(result.stdout).trim().split("\n").filter(Boolean).length;
}

Deno.test("Chrome specification pins an approved artifact", async () => {
  const specification = await oracleChromeSpecification();
  assert(/^Chrome\/\d+\.\d+\.\d+\.\d+$/.test(specification.product), "product pin is not exact");
  assert(/^[a-f0-9]{64}$/.test(specification.sha256), "artifact digest is not SHA-256");
});

Deno.test("dedicated oracle captures PNG bytes and tears down", async () => {
  const oracle = await openOracle();
  try {
    const version = await oracle.sendBrowser("Browser.getVersion");
    assert(version.product === (await oracleChromeSpecification()).product, "browser product differs from pin");
    const shot = await oracle.rasterize({
      css: "#box{width:20px;height:12px;background:red}",
      html: '<div id="box"></div>',
      w: 20,
      h: 12,
    });
    assertPng(shot, 20, 12);
  } finally {
    await oracle.close();
  }
});

Deno.test("pooled handles share a browser but keep isolated targets", async () => {
  const a = await openOracle({ shared: true });
  const b = await openOracle({ shared: true });
  try {
    assert(await browserPid(a) === await browserPid(b), "pooled handles used different browsers");
    const [red, blue] = await Promise.all([
      a.rasterize({ css: "body{background:red}", html: "", w: 17, h: 11 }),
      b.rasterize({ css: "body{background:blue}", html: "", w: 23, h: 19 }),
    ]);
    assertPng(red, 17, 11);
    assertPng(blue, 23, 19);
    const aBody = await a.send("Runtime.evaluate", { expression: "getComputedStyle(document.body).backgroundColor", returnByValue: true });
    const bBody = await b.send("Runtime.evaluate", { expression: "getComputedStyle(document.body).backgroundColor", returnByValue: true });
    assert(aBody.result.value === "rgb(255, 0, 0)", "first target lost its document");
    assert(bBody.result.value === "rgb(0, 0, 255)", "second target lost its document");
  } finally {
    await a.close();
    await b.close();
    await closeSharedOracles();
  }
});

Deno.test("pool keys device scale and survives handle closure", async () => {
  const before = oracleBrowserLaunchCount();
  const one = await openOracle({ shared: true });
  const onePid = await browserPid(one);
  await one.close();
  const again = await openOracle({ shared: true });
  const two = await openOracle({ shared: true, deviceScale: 2 });
  try {
    assert(await browserPid(again) === onePid, "idle pooled browser was relaunched");
    assert(await browserPid(two) !== onePid, "different device scales shared a browser");
    assert(oracleBrowserLaunchCount() - before === 2, "pool did not launch exactly one browser per scale");
  } finally {
    await again.close();
    await two.close();
    await closeSharedOracles();
  }
});

// clientWidth of a 200x120 element and of the 400x300 viewport, both with
// overflow: scroll, and the PNG of the page. The package decodes no PNG, so
// painted bars show only as different screenshot bytes.
async function scrollerMetrics(oracle, scrollbarWidth) {
  const html = `<!doctype html><html style="overflow:scroll;scrollbar-width:${scrollbarWidth}"><body style="margin:0;background:#fff">
<div id="box" style="width:200px;height:120px;overflow:scroll;scrollbar-width:${scrollbarWidth}"><div style="width:400px;height:400px"></div></div>
<div style="height:2000px"></div></body></html>`;
  const shot = await oracle.rasterizeDocument({ html, w: 400, h: 300 });
  const evaluated = await oracle.send("Runtime.evaluate", {
    expression: "[document.documentElement.clientWidth, document.getElementById('box').clientWidth]",
    returnByValue: true,
  });
  const [viewport, box] = evaluated.result.value;
  return { viewport, box, png: shot.png };
}

Deno.test("scrollbars option launches overlay or classic macOS scrollbars", async () => {
  let rejected = null;
  try {
    await openOracle({ scrollbars: "legacy" });
  } catch (error) {
    rejected = error;
  }
  assert(rejected instanceof RangeError && rejected.message.includes('"legacy"'),
    `an unknown scrollbars value must throw a RangeError naming it, got ${rejected}`);
  const overlay = await openOracle();
  const classic = await openOracle({ scrollbars: "classic" });
  try {
    const overlayAuto = await scrollerMetrics(overlay, "auto");
    assert(overlayAuto.viewport === 400 && overlayAuto.box === 200,
      `overlay scrollbars must take no space, got viewport ${overlayAuto.viewport} and box ${overlayAuto.box}`);
    // Chromium scrollbar_theme_mac.cc: legacy_regular_values track_box_width
    // 15, legacy_small_values 11.
    const classicAuto = await scrollerMetrics(classic, "auto");
    assert(classicAuto.viewport === 385 && classicAuto.box === 185,
      `classic scrollbars must take 15 px, got viewport ${classicAuto.viewport} and box ${classicAuto.box}`);
    const classicThin = await scrollerMetrics(classic, "thin");
    assert(classicThin.viewport === 389 && classicThin.box === 189,
      `thin classic scrollbars must take 11 px, got viewport ${classicThin.viewport} and box ${classicThin.box}`);
    assert(classicAuto.png.length !== overlayAuto.png.length ||
      classicAuto.png.some((byte, index) => byte !== overlayAuto.png[index]),
      "classic and overlay screenshots must differ by the painted bars");
  } finally {
    await overlay.close();
    await classic.close();
  }
});

Deno.test("pool keys the scrollbar style", async () => {
  const overlay = await openOracle({ shared: true });
  const classic = await openOracle({ shared: true, scrollbars: "classic" });
  try {
    assert(await browserPid(overlay) !== await browserPid(classic), "overlay and classic handles shared a browser");
  } finally {
    await overlay.close();
    await classic.close();
    await closeSharedOracles();
  }
});

// The input's selection after Option+Right from offset 0 of "alpha beta",
// and after Option+Shift+Left then Option+Shift+Right from offset 2. Windows
// skips the space after the word (6); macOS collapses an extension that
// crosses back over its anchor (2,2), while Linux and Windows extend across
// it. Measured on the pinned build, 2026-10-08.
async function wordMotion(oracle) {
  const frame = await oracle.send("Page.getFrameTree", {});
  await oracle.send("Page.setDocumentContent", {
    frameId: frame.frameTree.frame.id,
    html: `<!doctype html><input id="i" value="alpha beta">`,
  });
  const select = (offset) => oracle.send("Runtime.evaluate", {
    expression: `document.getElementById("i").focus(); document.getElementById("i").setSelectionRange(${offset}, ${offset})`,
  });
  const press = async (key, modifiers) => {
    for (const type of ["rawKeyDown", "keyUp"]) {
      await oracle.send("Input.dispatchKeyEvent", {
        type, modifiers, key, code: key, windowsVirtualKeyCode: key === "ArrowLeft" ? 37 : 39,
      });
    }
  };
  const read = async () => (await oracle.send("Runtime.evaluate", {
    expression: `document.getElementById("i").selectionStart + "," + document.getElementById("i").selectionEnd`,
    returnByValue: true,
  })).result.value;
  await select(0);
  await press("ArrowRight", 1);
  const right = await read();
  await select(2);
  await press("ArrowLeft", 1 | 8);
  await press("ArrowRight", 1 | 8);
  return `${right} ${await read()}`;
}

Deno.test("editingBehavior option selects Blink's editing rules of a platform", async () => {
  let rejected = null;
  try {
    await openOracle({ editingBehavior: "android" });
  } catch (error) {
    rejected = error;
  }
  assert(rejected instanceof RangeError && rejected.message.includes('"android"'),
    `an unknown editingBehavior value must throw a RangeError naming it, got ${rejected}`);
  const expected = { mac: "5,5 2,2", windows: "6,6 2,6", linux: "5,5 2,5" };
  for (const [editingBehavior, motion] of Object.entries(expected)) {
    const oracle = await openOracle({ editingBehavior });
    try {
      const observed = await wordMotion(oracle);
      assert(observed === motion, `${editingBehavior}: word motion ${observed}, expected ${motion}`);
    } finally {
      await oracle.close();
    }
  }
});

Deno.test("three dedicated browsers do not sweep each other", async () => {
  const a = await openOracle();
  const b = await openOracle();
  const c = await openOracle();
  try {
    const ids = new Set([await browserPid(a), await browserPid(b), await browserPid(c)]);
    assert(ids.size === 3, "dedicated handles did not own three browsers");
    assert((await a.sendBrowser("Browser.getVersion")).product.includes("Chrome"), "first browser died");
    assert((await b.sendBrowser("Browser.getVersion")).product.includes("Chrome"), "second browser died");
  } finally {
    await a.close();
    await b.close();
    await c.close();
  }
});

Deno.test("next open sweeps a browser orphaned by a killed owner", async () => {
  const before = await profileDirsInUse();
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "--allow-all", new URL("./orphan-child.js", import.meta.url).pathname],
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const reader = child.stdout.getReader();
  let output = "";
  while (!output.includes("CHILD_READY")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("orphan child exited before readiness");
    output += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const orphan = [...await profileDirsInUse()].find((dir) => !before.has(dir));
  assert(orphan, "child created no browser profile");
  child.kill("SIGKILL");
  await child.status;
  await child.stdout.cancel();
  await child.stderr.cancel();
  assert(await countProcessesMatching(orphan) > 0, "child left no browser to sweep");

  const oracle = await openOracle();
  try {
    assert(await countProcessesMatching(orphan) === 0, "next open did not sweep orphaned browser");
  } finally {
    await oracle.close();
  }
});

Deno.test("a killed Chrome reports its exit status and the tail of its stderr", async () => {
  const oracle = await openOracle();
  try {
    const pid = await browserPid(oracle);
    Deno.kill(pid, "SIGKILL");
    let failure = null;
    try {
      await oracle.send("Runtime.evaluate", { expression: "1" });
    } catch (error) {
      failure = error;
    }
    assert(failure !== null, "a call to a killed Chrome must throw");
    assert(
      failure.message.includes(`Chrome (pid ${pid}) exited with code 137 (signal SIGKILL)`),
      `the error must name the exit status, got: ${failure.message}`,
    );
    assert(
      failure.message.includes("the tail of its stderr:\nDevTools listening on ws://"),
      `the error must quote Chrome's stderr, got: ${failure.message}`,
    );
  } finally {
    await oracle.close();
  }
});

// More stderr than a pipe buffer holds must not stop Chrome. A wrapper starts
// the pinned Chrome with --enable-logging=stderr, so console lines reach
// stderr; the child floods 400 KB of them and then needs one more answer.
Deno.test("Chrome keeps answering after it writes more stderr than a pipe holds", async () => {
  const wrapperDirectory = await Deno.makeTempDir();
  const wrapper = `${wrapperDirectory}/chrome-with-stderr-logging.sh`;
  await Deno.writeTextFile(
    wrapper,
    `#!/bin/sh\nexec '${await resolveOracleChromeExecutable()}' --enable-logging=stderr "$@"\n`,
  );
  await Deno.chmod(wrapper, 0o755);
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "--allow-all", new URL("./chrome-output-child.js", import.meta.url).pathname],
    env: { SANDOM_CHROME_EXECUTABLE: wrapper },
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const childTimeoutMilliseconds = 30_000;
  const timer = setTimeout(() => child.kill("SIGKILL"), childTimeoutMilliseconds);
  try {
    const result = await child.output();
    const stdout = new TextDecoder().decode(result.stdout);
    const stderr = new TextDecoder().decode(result.stderr);
    assert(
      result.success && stdout.includes("FLOOD flooded") && stdout.includes("ANSWER 2"),
      `the child must finish within ${childTimeoutMilliseconds} ms (exit ${result.code}, signal ${result.signal}); stdout: ${stdout}; stderr: ${stderr.slice(-2000)}`,
    );
  } finally {
    clearTimeout(timer);
    await Deno.remove(wrapperDirectory, { recursive: true });
  }
});

// Frames must not depend on the machine's display (DESIGN.md, "Frame
// clock"). With the display link as the frame source, a sleeping display
// stops every BeginFrame, so rAF and screenshots wait for ever. A trace of the
// frame pipeline tells the two sources apart whether the display is awake or
// asleep: the display link logs ExternalBeginFrameSourceMac::
// OnDisplayLinkCallback for every vsync it delivers; the timer does not.
Deno.test("BeginFrames come from Chrome's timer, not the display's vsync", async () => {
  const oracle = await openOracle();
  try {
    await oracle.rasterizeDocument({
      html: "<!doctype html><style>@keyframes s{to{transform:rotate(1turn)}}" +
        "#a{width:20px;height:20px;background:red;animation:s 1s linear infinite}</style><div id=a></div>",
      w: 40,
      h: 40,
    });
    const events = new Map();
    let complete;
    const completed = new Promise((resolve) => complete = resolve);
    const offData = oracle.on("Tracing.dataCollected", ({ value }) => {
      for (const event of value) events.set(event.name, (events.get(event.name) ?? 0) + 1);
    });
    const offComplete = oracle.on("Tracing.tracingComplete", () => complete());
    await oracle.send("Tracing.start", {
      traceConfig: { includedCategories: ["viz"] },
      transferMode: "ReportEvents",
    });
    // Thirty frames, or as many as arrive in five seconds: a stopped frame
    // source must fail this test, not hang it.
    const frames = await oracle.send("Runtime.evaluate", {
      expression: `new Promise((resolve) => {
        let frames = 0;
        const frame = () => ++frames === 30 ? resolve(frames) : requestAnimationFrame(frame);
        requestAnimationFrame(frame);
        setTimeout(() => resolve(frames), 5000);
      })`,
      awaitPromise: true,
      returnByValue: true,
    });
    await oracle.send("Tracing.end");
    await completed;
    offData();
    offComplete();
    assert(frames.result.value === 30, `the page received ${frames.result.value} of 30 frames in 5 s`);
    assert((events.get("ExternalBeginFrameSource::OnBeginFrame") ?? 0) > 0,
      `the trace must record BeginFrames; viz events: ${JSON.stringify([...events])}`);
    const vsyncs = events.get("ExternalBeginFrameSourceMac::OnDisplayLinkCallback") ?? 0;
    assert(vsyncs === 0, `${vsyncs} BeginFrames came from the display link`);
  } finally {
    await oracle.close();
  }
});
