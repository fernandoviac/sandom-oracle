import {
  closeSharedOracles,
  openOracle,
  oracleBrowserLaunchCount,
} from "../mod.js";
import { oracleChromeSpecification } from "../chrome.js";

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
