// Chrome oracle via raw Chrome DevTools Protocol — process lifecycle,
// WebSocket transport, the one shared tab every rasterize call reuses, and
// CDP client over Deno's native WebSocket, driving a pinned headless Chrome
// that this package launches and owns. No automation CLI is in the path.
//
// Exports:
//   openOracle({ fonts, deviceScale, shared }) ->
//     Promise<{ send, on, sendBrowser, rasterize, rasterizeDocument, close }>
//
// Every openOracle() call sweeps and kills any orphaned Chrome trees left by
// a prior crashed run (see "Orphan sweep" below — this is load-bearing, not
// defensive fluff: a hard-killed Deno process leaves Chrome's entire
// multi-process tree running, confirmed directly). It then takes a browser
// from the process-level pool (see "Browser pool" below), launching a fresh
// headless Chrome under a predictable --user-data-dir only when no
// equivalently-configured one is already warm, and creates the one Target
// this oracle handle's whole lifetime will reuse.
//
// Each oracle owns its OWN single tab, and a pooled Chrome is only ever
// shared by handles whose configuration is launch-identical — so two test
// files calling openOracle() concurrently still get independent documents
// and cannot see each other's state, avoiding collision by construction
// rather than by locking. `shared: false` opts out of the pool entirely and
// gives the caller a dedicated Chrome process, for the tests that exist to
// exercise the launch/orphan machinery itself.
//
// oracle.rasterize({ css, html, w, h }) pushes a self-contained HTML
// document into the shared tab via Page.setDocumentContent (NOT
// Page.navigate to a data: URL — opaque-origin and payload-size reasons),
// waits for Page.loadEventFired (confirmed to fire reliably on every call,
// not just the first, with no stale state across reused-tab calls), forces
// the requested device scale, captures a PNG screenshot, and returns its
// encoded bytes and dimensions. Pixel decoding belongs to each consumer.
//
// Headless Chrome already defaults to devicePixelRatio 1 regardless of the
// host display — measured on a real 2x display. The explicit
// Emulation.setDeviceMetricsOverride call is defensive intent against a
// version/environment change, not a fix for an observed bug.
//
// Font preloading (`fonts`) is real but NOT a free win — measure before
// assuming. Benchmarked against re-sending @font-face bytes every call:
// 1.09x with a 135KB font over 20 calls (barely above noise), 1.55x with
// this repo's 880KB Inter Variable over 50 calls, and a break-even around
// 65 CALLS — below that, the one-time preload cost (~760-810ms to parse and
// register) makes total time WORSE than just re-sending the bytes. Whether
// to preload is a per-consumer, call-count-dependent judgment.
//
// Why this exists at all, so nobody "simplifies" back toward it: the
// predecessor wrapped CSS+HTML in an SVG <foreignObject>, loaded it as a
// data: URI image, and drawImage()'d it to a canvas. Chrome treats an SVG
// loaded AS AN IMAGE as a sandboxed secure-static document that refuses
// every nested resource fetch, so <img src> and background-image never
// loaded inside it. An <iframe> is not an escape either: drawImage() has no
// iframe-content overload, and there is no browser API to rasterize an
// arbitrary live DOM subtree into a canvas. SVG-as-image was not one option
// among several — it was the only loophole that existed, and the whole
// apparatus only existed because the code had restricted itself to
// same-tab JS. A real external browser has an ordinary screenshot call.
//
// Deliberately not built: a headed/visible mode for oracle runs. Oracle
// rasterization happens dozens of times per test or gallery run and must
// stay fast and parallelizable; watching one render is an interactive
// debugging need, served by this project's separate agent-browser workflow.
//
// COLOUR: screenshots come back sRGB. A HEADED Chrome on a wide-gamut
// display composites GRADIENTS in the display's space instead, so this
// oracle legitimately disagrees with your own browser window on gradient
// pixels while agreeing exactly on flat fills — measured, and true with
// all blending switched off, so it is gradient interpolation and not a
// compositing feature. That makes this oracle the right bar for an sRGB
// engine and the WRONG thing to eyeball against a live window. Full
// numbers belong in the consuming renderer's comparison documentation.

import {
  oracleChromeSpecification,
  resolveOracleChromeExecutable,
} from "./chrome.js";

const ORACLE_DIR_NAME = "sandom-cdp-oracle";

function oracleRootDir() {
  const tmp = (Deno.env.get("TMPDIR") ?? "/tmp").replace(/\/$/, "");
  return `${tmp}/${ORACLE_DIR_NAME}`;
}

// Orphan sweep: find any process whose command line references a
// --user-data-dir under our predictable root, and kill it — EXCEPT
// processes under a --user-data-dir THIS process itself currently owns
// (an oracle instance still open in the SAME process). This cleans up
// leftovers from a PREVIOUS, now-dead process run (confirmed by direct
// testing that a crashed process cannot be relied on to clean up after
// itself) without ever touching a genuinely-concurrent LIVE sibling
// launched by THIS process.
//
// Real bug found and fixed (2026-07-08): the
// original version matched on the shared PARENT directory (not each
// instance's own subdirectory) with no self-exclusion at all. Two
// independently alive oracle instances in the SAME process (e.g.
// test/oracle/chrome-oracle.js's shared singleton + test/layout_pixel_test.js's
// own separate oracle — both legitimate, both concurrently alive once
// multiple consumers share a process, as the test runner's dynamic-import-
// everything-into-one-process design does) both match that same parent-dir
// pattern — so the SECOND openOracle() call's sweep SIGKILLed the FIRST
// oracle's still-running, healthy Chrome process tree mid-flight, silently
// corrupting its WebSocket connection and hanging any later call through
// it. Reproduced directly: running chrome-oracle.js's consumers together
// with layout_pixel_test.js in the shared-process test runner hung the
// whole suite at exit with "Top-level await promise never resolved" —
// traced to exactly this self-inflicted kill.
//
// A first attempt fixed this by sweeping only ONCE per process (module
// load) — WRONG in a different way, caught by directly checking for
// leaked processes after the fact rather than trusting a passing test
// (the crash-safety regression test's own assertion doesn't catch this on
// its own, since it only checks the NEW oracle works, not that the orphan
// was actually reaped — a real trap worth flagging for future changes
// here too): once swept-once, EVERY later openOracle() call in that
// process — including legitimate ones opened after a SEPARATE process's
// crash left orphans mid-suite — stopped sweeping ANYTHING, silently
// leaking real orphans for the rest of that process's lifetime. Fixed
// properly instead: sweep on EVERY call (so it keeps catching every
// process's leftovers, not just the first discovered), but exclude any
// PID whose --user-data-dir matches one this process currently has open
// in `ownedUserDataDirs`.
//
// Third real bug, found 2026-07-25 while pooling: "not mine" was being read
// as "abandoned". `ownedUserDataDirs` only knows about THIS process, so two
// Deno processes using the oracle at the same time DELETE EACH OTHER — each
// one's sweep SIGKILLs the other's perfectly healthy Chrome tree, every
// time, deterministically. Confirmed directly from two sides: a gallery
// server's seven live Chrome PIDs vanished mid-inspection the moment a test
// run started, and a scripted repro (a long-lived deviceScale-2 consumer
// alongside a loop of openOracle() calls in a second process) reproduces it
// on demand — at HEAD as well as here, so it predates the pool. It matters
// far more with a pool, though: a warm browser is alive for the whole run
// rather than for one call, so the window is no longer a sliver.
//
// Fixed by making ownership PROVABLE across processes instead of inferred
// from local memory. Each instance writes the PID of the Deno process that
// launched it into an owner marker inside its own profile directory, before
// Chrome is spawned (so the marker is never younger than the process it
// describes). The sweep then kills a foreign tree only when its owner is
// provably gone:
//
//   * marker names a live `deno` process -> a legitimate concurrent sibling,
//     left strictly alone;
//   * marker names a dead PID, or there is no marker at all -> the crashed
//     run this sweep exists for, reaped as before.
//
// The liveness probe requires the owner to still look like a Deno process,
// so a recycled PID cannot shelter a real orphan indefinitely. Note a
// concurrent process running the PRE-marker version of this file still gets
// swept: it writes no marker and is indistinguishable from a crash. That is
// not hypothetical — a gallery server running from a HEAD worktree was swept
// repeatedly during this work, and the marker cannot help a process that
// does not write one.
//
// The marker is a SIBLING file, `<profile-dir>.owner`, deliberately NOT a
// file inside the profile directory, so that the ownership record can never
// become collateral damage of a directory removal. Chrome recreates profile
// files after its directory is deleted out from under it — measured while
// building the exit hook: a removeSync() right after proc.kill() returns
// successfully and the directory is nonetheless still on disk afterwards.
// A marker living inside would come back missing while Chrome's own files
// came back, leaving a live browser permanently indistinguishable from a
// crash leftover. A sibling file is outside everything Chrome touches.
const OWNER_MARKER_SUFFIX = ".owner";
const ownedUserDataDirs = new Set();

// Which of these PIDs are live Deno processes? `probed` is false only when
// `ps` itself could not be run, in which case the caller must not treat
// "not in the alive set" as proof of death.
async function liveDenoOwners(pids) {
  if (pids.length === 0) return { alive: new Set(), probed: true };
  let out;
  try {
    const ps = new Deno.Command("ps", {
      args: ["-p", pids.join(","), "-o", "pid=,comm="],
      stdout: "piped",
      stderr: "null",
    });
    out = await ps.output();
  } catch {
    return { alive: new Set(), probed: false };
  }
  const alive = new Set();
  // A non-zero exit just means none of those PIDs exist — every owner is
  // dead, which is the ordinary post-crash case, not a probe failure.
  if (!out.success) return { alive, probed: true };
  for (const line of new TextDecoder().decode(out.stdout).split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (match && /deno/i.test(match[2])) alive.add(Number(match[1]));
  }
  return { alive, probed: true };
}

// Which of these profile directories still belong to a live sibling process?
// The authoritative ownership check both sweeps share.
async function dirsWithLiveOwner(dirs) {
  const owners = new Map();
  for (const dir of dirs) {
    const text = await Deno.readTextFile(`${dir}${OWNER_MARKER_SUFFIX}`).catch(
      () => null,
    );
    const pid = text === null ? NaN : Number(text.trim());
    if (Number.isInteger(pid) && pid > 0) owners.set(dir, pid);
  }
  if (owners.size === 0) return new Set();
  const { alive, probed } = await liveDenoOwners([...new Set(owners.values())]);
  const live = new Set();
  // Unprovable death is not death: if `ps` could not be run at all, a marked
  // directory is left alone rather than reaped on a guess.
  for (const [dir, pid] of owners) if (!probed || alive.has(pid)) live.add(dir);
  return live;
}

async function sweepOrphans() {
  const root = oracleRootDir();
  let pgrepOut;
  try {
    const pgrep = new Deno.Command("pgrep", {
      args: ["-fl", `user-data-dir=${root}`],
      stdout: "piped",
      stderr: "null",
    });
    pgrepOut = await pgrep.output();
  } catch {
    return; // pgrep unavailable (non-Unix); nothing we can sweep.
  }
  if (!pgrepOut.success) return; // no matches, pgrep exits non-zero

  // Group every foreign PID under the profile directory it runs out of —
  // Chrome's helper processes carry the same --user-data-dir as their
  // browser process, so one directory normally means a whole tree.
  const foreign = new Map();
  for (
    const line of new TextDecoder().decode(pgrepOut.stdout).trim().split("\n")
      .filter(Boolean)
  ) {
    const spaceIdx = line.indexOf(" ");
    const pid = Number(line.slice(0, spaceIdx));
    const cmd = line.slice(spaceIdx + 1);
    const dirMatch = cmd.match(/--user-data-dir=(\S+)/);
    if (!dirMatch) continue;
    const dir = dirMatch[1];
    if (ownedUserDataDirs.has(dir)) continue; // this process's own live oracle
    if (!foreign.has(dir)) foreign.set(dir, []);
    foreign.get(dir).push(pid);
  }
  if (foreign.size === 0) return;

  const liveOwned = await dirsWithLiveOwner([...foreign.keys()]);
  for (const [dir, pids] of foreign) {
    // Kill only what is provably abandoned. An unmarked directory is a
    // pre-marker or crashed instance; a marked one whose owner is still
    // running belongs to a live sibling and is none of our business.
    if (liveOwned.has(dir)) continue;
    for (const pid of pids) {
      try {
        Deno.kill(pid, "SIGKILL");
      } catch {
        // Already gone (exited between pgrep and kill) — fine.
      }
    }
  }
}

// Stale profile-dir sweep. sweepOrphans() above kills leftover PROCESSES;
// nothing ever removed the leftover --user-data-dir trees they were running
// under, because close() is the only code that removes a directory and a
// crashed (or hard-signalled) run never reaches it. Found while adding the
// pool: $TMPDIR/sandom-cdp-oracle held 138 abandoned profiles totalling
// 4.8 GB. Pooling makes it worse if left alone — a pooled browser is reaped
// by the `unload` hook, which cannot remove its directory (see
// installExitTeardown for the measurement), so every clean run would strand
// one directory per distinct deviceScale.
//
// Bounded on purpose: removing one profile costs ~45 ms measured, so an
// unbounded sweep would have put seconds of rm(2) on the launch path. A few
// per launch drains any backlog over successive runs and then costs nothing,
// since a caught-up root has nothing unowned left to remove. Runs only when
// we are about to CREATE a profile directory, never on the pool-hit path.
//
// Two guards, because deleting a LIVE browser's profile out from under it is
// a far worse outcome than leaving a directory on disk:
//
//   1. Skip any directory a live process is running out of. `ownedUserDataDirs`
//      only knows about THIS process, and other Deno processes in this repo
//      legitimately run their own oracles (a gallery server alongside a test
//      run, and this repo does exactly that).
//   2. Skip anything recently modified. That closes the window between
//      another process's Chrome creating its profile directory and that
//      Chrome becoming visible to pgrep — a directory seconds old is never
//      a crash leftover, and a live browser can never be BOTH invisible to
//      pgrep and untouched for minutes.
const STALE_PROFILE_SWEEP_LIMIT = 4;
const STALE_PROFILE_MIN_AGE_MS = 5 * 60 * 1000;
async function sweepStaleProfileDirs() {
  const root = oracleRootDir();
  const inUse = new Set();
  try {
    const pgrep = new Deno.Command("pgrep", {
      args: ["-fl", `user-data-dir=${root}`],
      stdout: "piped",
      stderr: "null",
    });
    const out = await pgrep.output();
    if (out.success) {
      for (const line of new TextDecoder().decode(out.stdout).split("\n")) {
        const match = line.match(/--user-data-dir=(\S+)/);
        if (match) inUse.add(match[1]);
      }
    }
  } catch {
    return; // pgrep unavailable (non-Unix) — without it we cannot tell live
    // profiles from dead ones, and guessing is not worth a directory.
  }

  const cutoff = Date.now() - STALE_PROFILE_MIN_AGE_MS;
  const stale = [];
  try {
    for await (const entry of Deno.readDir(root)) {
      if (!entry.isDirectory) continue;
      const dir = `${root}/${entry.name}`;
      if (ownedUserDataDirs.has(dir) || inUse.has(dir)) continue;
      const stat = await Deno.stat(dir).catch(() => null);
      if (!stat || (stat.mtime?.getTime() ?? Infinity) > cutoff) continue;
      stale.push(dir);
      if (stale.length >= STALE_PROFILE_SWEEP_LIMIT) break;
    }
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return; // first run in this TMPDIR
    throw err;
  }
  // Ownership is authoritative and outranks both heuristics above: a marked
  // directory whose owner is still running is never touched, however old it
  // looks or however pgrep happened to answer. Deleting a live browser's
  // profile is strictly worse than leaving disk in use, so the cheap
  // heuristics only ever narrow the candidate list; this decides.
  const liveOwned = await dirsWithLiveOwner(stale);
  for (const dir of stale) {
    if (liveOwned.has(dir)) continue;
    // Best-effort disk hygiene, and the only thing a failure can cost is a
    // directory the next run tries again — never correctness, given the
    // guards above. Tolerated rather than thrown because a Chrome tree still
    // shutting down recreates profile files mid-walk (measured — see
    // installExitTeardown).
    await Deno.remove(dir, { recursive: true }).catch(() => {});
    await Deno.remove(`${dir}${OWNER_MARKER_SUFFIX}`).catch(() => {});
  }
}

// Resolves with the DevTools WebSocket URL and the stderr text read so far.
async function discoverWebSocketUrl(proc) {
  const reader = proc.stderr.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      // Chrome's own stderr is the only account of WHY it gave up, and
      // dropping it turns every launch failure into the same contentless
      // sentence. Keep it in the message.
      if (done) {
        const said = buf.trim().split("\n").slice(-6).join(" | ");
        throw new Error(
          `Chrome exited before printing its DevTools WebSocket URL${
            said ? `; it said: ${said}` : " and wrote nothing to stderr"
          }`,
        );
      }
      buf += decoder.decode(value, { stream: true });
      const match = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) return { url: match[1], stderr: buf };
    }
  } finally {
    reader.releaseLock();
  }
}

// Characters of Chrome's stderr kept for failure reports.
const CHROME_STDERR_TAIL_CHARACTERS = 4096;
// Lines of that tail that a failure report quotes.
const CHROME_STDERR_REPORT_LINES = 12;
// How long a closed CDP connection waits for Chrome's exit status and the end
// of its output before it reports Chrome as still running.
const CHROME_EXIT_WAIT_MILLISECONDS = 2000;

// Read Chrome's stdout and stderr for its whole life. When nobody reads a
// pipe, its kernel buffer (64 KiB on macOS) fills, the next Chrome write to
// it blocks, and every later CDP call hangs. Measured: Chrome launched with
// --enable-logging=stderr, a page that logs 400 KB of console lines, and the
// next Runtime.evaluate never answered. Chrome also writes ERROR lines to
// stderr without that flag, for example for failed background service
// requests, so a long-lived browser accumulates output. The last
// CHROME_STDERR_TAIL_CHARACTERS of stderr stay available for failure reports.
function drainChromeOutput(proc, stderrBeforeDrain) {
  const output = { stderrTail: "", finished: null, stop: null };
  const decoder = new TextDecoder();
  const keep = (text) => {
    output.stderrTail = (output.stderrTail + text).slice(
      -CHROME_STDERR_TAIL_CHARACTERS,
    );
  };
  keep(stderrBeforeDrain);
  const abort = new AbortController();
  // An aborted pipe rejects; that is the expected end of a stopped drain.
  output.finished = Promise.allSettled([
    proc.stderr.pipeTo(
      new WritableStream({
        write: (chunk) => keep(decoder.decode(chunk, { stream: true })),
      }),
      { signal: abort.signal },
    ),
    proc.stdout.pipeTo(new WritableStream(), { signal: abort.signal }),
  ]);
  // Cancels both pipes, which closes their resources.
  output.stop = async () => {
    abort.abort();
    await output.finished;
  };
  return output;
}

// Resolves with `promise`'s value, or with `fallback` at `deadline` (a
// performance.now() time), whichever comes first.
async function settleBy(promise, deadline, fallback) {
  let timer;
  const expiry = new Promise((resolve) => {
    timer = setTimeout(
      () => resolve(fallback),
      Math.max(0, deadline - performance.now()),
    );
  });
  try {
    return await Promise.race([promise, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

// Why a CDP connection to `browser` closed: Chrome's exit status, or the fact
// that it still runs, and the tail of its stderr.
async function describeChromeExit(browser) {
  const deadline = performance.now() + CHROME_EXIT_WAIT_MILLISECONDS;
  const status = await settleBy(browser.proc.status, deadline, null);
  // Chrome's last lines can reach the pipe after its exit status.
  if (status) await settleBy(browser.output.finished, deadline, null);
  const pid = browser.proc.pid;
  const state = status
    ? `Chrome (pid ${pid}) exited with code ${status.code}${
      status.signal ? ` (signal ${status.signal})` : ""
    }`
    : `Chrome (pid ${pid}) was still running ${CHROME_EXIT_WAIT_MILLISECONDS} ms after the connection closed`;
  const tail = browser.output.stderrTail.trim().split("\n")
    .slice(-CHROME_STDERR_REPORT_LINES).join("\n");
  return `${state}; ${
    tail ? `the tail of its stderr:\n${tail}` : "it wrote nothing to stderr"
  }`;
}

// Minimal CDP JSON-RPC layer over a single WebSocket: send(method, params)
// resolves when a response with the matching id arrives; on(method, handler)
// fires for every unsolicited event of that method. Small and specific to
// what this repo needs — not a general CDP client library.
// `describeClosure` resolves with the reason the socket closed. It runs only
// when a call fails because of the closure. `connectionName` names the
// connection in `pendingOracleOperations()`.
//
// Every connection registers in `openConnections` until its socket closes.
// A test runner that stops a hung test reads the unanswered calls and the
// registered event listeners from there, so a hang names the CDP method,
// the Chrome process and how long the wait has lasted.
function makeRpc(ws, describeClosure, connectionName) {
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  const connection = { connectionName, pending, listeners };
  openConnections.add(connection);

  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined) {
      const resolver = pending.get(message.id);
      if (!resolver) return;
      pending.delete(message.id);
      if (message.error) {
        resolver.reject(
          new Error(
            `CDP error (${message.error.code}): ${message.error.message}`,
          ),
        );
      } else resolver.resolve(message.result);
      return;
    }
    if (message.method) {
      for (const listener of listeners.get(message.method) ?? []) {
        listener.handler(message.params);
      }
    }
  };

  // Chrome dying must surface as a loud rejection, never as a promise that
  // silently never settles. Two distinct cases, and only having the first
  // was worse than having neither: a call already in flight when the socket
  // closed got rejected, but a call issued AFTERWARDS was still parked in
  // `pending` forever, since the close event that would have rejected it had
  // already fired. Measured against a long-lived consumer whose Chrome was
  // SIGKILLed by another process's orphan sweep: the next rasterize() hung
  // the whole process ("Top-level await promise never resolved") instead of
  // reporting anything. At HEAD the same interference failed loudly at the
  // next openOracle(), so a hang here would have been a regression.
  //
  // Both rejections carry Chrome's exit status and the tail of its stderr,
  // because after Chrome exits they are the only record of the cause.
  let socketClosed = false;
  let closureReason = null;
  const reason = () => (closureReason ??= describeClosure());
  ws.addEventListener("close", () => {
    socketClosed = true;
    openConnections.delete(connection);
    if (pending.size === 0) return;
    const callers = [...pending.values()];
    pending.clear();
    reason().then((text) => {
      for (const resolver of callers) {
        resolver.reject(new Error(`CDP connection closed mid-call: ${text}`));
      }
    });
  });

  function send(method, params = {}, sessionId = undefined) {
    if (socketClosed) {
      return reason().then((text) => {
        throw new Error(
          `cannot send ${method}: the CDP connection closed: ${text}`,
        );
      });
    }
    if (ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new Error(
          `cannot send ${method}: the CDP socket is not open (readyState ${ws.readyState})`,
        ),
      );
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, method, sessionId, sentAt: performance.now() });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      ws.send(JSON.stringify(payload));
    });
  }

  function on(method, handler) {
    if (!listeners.has(method)) listeners.set(method, new Set());
    const listener = { handler, registeredAt: performance.now() };
    listeners.get(method).add(listener);
    return () => listeners.get(method)?.delete(listener);
  }

  return { send, on };
}

const openConnections = new Set();

// Every CDP call that has no response yet and every registered event
// listener, on every open connection, oldest first. Ages are in
// milliseconds. A test runner calls this when it stops a hung test.
export function pendingOracleOperations() {
  const now = performance.now();
  const operations = [];
  for (const { connectionName, pending, listeners } of openConnections) {
    for (const [id, call] of pending) {
      operations.push({
        connection: connectionName,
        kind: "call",
        method: call.method,
        id,
        sessionId: call.sessionId ?? null,
        ageMs: Math.round(now - call.sentAt),
      });
    }
    for (const [method, registered] of listeners) {
      for (const listener of registered) {
        operations.push({
          connection: connectionName,
          kind: "event listener",
          method,
          ageMs: Math.round(now - listener.registeredAt),
        });
      }
    }
  }
  return operations.sort((left, right) => right.ageMs - left.ageMs);
}

async function waitForOpen(ws) {
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener(
      "error",
      () => reject(new Error("WebSocket connection to Chrome failed")),
      { once: true },
    );
  });
}

// Wait for the NEXT Page.loadEventFired on this rpc, resolving with its
// params. Registers the listener BEFORE issuing the triggering command
// (setDocumentContent) at the call site, so no event can be missed between
// "send the command" and "start listening" — CDP delivers command responses
// and events on the same message stream in send order per connection, but
// there's no guarantee setDocumentContent's OWN response arrives before its
// resulting loadEventFired, so the listener must already be attached.
function nextLoadEvent(rpc) {
  return new Promise((resolve) => {
    const off = rpc.on("Page.loadEventFired", (params) => {
      off();
      resolve(params);
    });
  });
}

function assembleHtml(css, html, w, h) {
  return '<!doctype html><html><head><meta charset="utf8"><style>' +
    "html,body{margin:0;padding:0}" +
    "#stage{width:" + w + "px;height:" + h +
    "px;background:#fff;position:relative;overflow:hidden}" +
    css +
    '</style></head><body><div id="stage">' + html + "</div></body></html>";
}

// Page.loadEventFired fires when the DOCUMENT finishes parsing — it does
// NOT wait for <img>/background-image bitmaps to finish decoding (confirmed
// by direct testing: an <img> right after loadEventFired can still be
// mid-decode). Run in-page via Runtime.evaluate since CDP has no native
// "wait for all images decoded" primitive. Unlike the deleted
// rasterizeChromeLiveDOM, this does NOT hand-paint anything — Chrome's own
// paint (captured via Page.captureScreenshot) already handles <img>,
// object-fit, and multi-layer background-image natively; this only waits
// for bitmaps to be ready before that screenshot is taken.
const WAIT_FOR_RESOURCES_EXPRESSION = `
(async () => {
  const imgDecodes = [...document.images].map((img) => img.decode().catch(() => {}));

  // background-image: no native decode() API, so extract every referenced
  // URL from computed style (getComputedStyle's backgroundImage is a CSS
  // string like 'url("data:...") , url("data:...")' or 'none' per layer)
  // and force each through a real Image() to wait for its bitmap.
  const bgUrls = new Set();
  const urlRe = /url\\((.*?)\\)/g;
  for (const el of document.querySelectorAll('*')) {
    const bgImage = getComputedStyle(el).backgroundImage;
    if (!bgImage || bgImage === 'none') continue;
    for (const m of bgImage.matchAll(urlRe)) {
      const url = m[1].replace(/^["']|["']$/g, '');
      if (url && url !== 'none') bgUrls.add(url);
    }
  }
  const bgDecodes = [...bgUrls].map((url) => new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve();
    img.onerror = () => resolve(); // matches sandom's own missing-image fallback: nothing painted
    img.src = url;
  }));

  await Promise.all([...imgDecodes, ...bgDecodes]);
  // Reading computed styles above triggers any fonts used by this document.
  // The load event and image decoding do not imply that those faces are ready.
  await document.fonts.ready;
  return { imgCount: document.images.length, bgUrlCount: bgUrls.size };
})()
`;

// Font preload (S4): construct FontFace objects from base64 font bytes ONCE
// at openOracle() time and document.fonts.add() them. Confirmed by direct
// spike that document.fonts survives
// Page.setDocumentContent — the SAME window/document objects persist across
// content swaps, so a font added here is available to every later
// rasterize() call's document with NO per-call @font-face rule and NO
// per-call font bytes at all. `fonts`: array of { family, dataUrl, weight?,
// variable? }.
//
// variable: true is REQUIRED for a variable-weight font — an omitted
// weight descriptor defaults to the fixed keyword "normal" (400 400),
// not the font's full variable matching range. Use the same explicit
// '1 1000' range as the catalog's CSS @font-face rules. This also prevents
// synthetic weight selection from hiding missing variable-face matching:
// (2026-07-08): text at font-weight:700 rendered visibly thinner than real
// bold, and document.fonts inspection showed weight:"normal" on the
// registered FontFace. See oracleFontEntries' doc
// comment in examples/font-registry.js for the full investigation.
function fontPreloadExpression(fonts) {
  const entries = JSON.stringify(fonts);
  return `
(async () => {
  const fonts = ${entries};
  await Promise.all(fonts.map(async (f) => {
    const descriptors = f.variable ? { weight: '1 1000' } : (f.weight !== undefined ? { weight: String(f.weight) } : {});
    // A JS-constructed FontFace defaults style to "normal" (same trap as
    // the weight descriptor above) — a real italic face MUST declare
    // style: 'italic' or Chrome matches it as upright.
    if (f.style !== undefined) descriptors.style = f.style;
    const face = new FontFace(f.family, 'url(' + f.dataUrl + ')', descriptors);
    document.fonts.add(face);
    await face.load();
  }));
  await document.fonts.ready;
  return { loaded: fonts.length };
})()
`;
}

// ============================================================================
// Browser pool
// ============================================================================
//
// A full `deno task test` sweep used to launch headless Chrome once per
// openOracle() call — dozens of times, ~600 ms of spawn + DevTools discovery
// each plus teardown on the way out. That cost was never rendering; it was
// pure process churn.
//
// The original design's stated reason for not sharing (see this file's
// header) was collision avoidance BY CONSTRUCTION rather than by locking.
// That property is kept exactly. The pool only moves the isolation boundary
// from "one Chrome PROCESS per oracle" to "one Chrome TARGET per oracle":
//
//   * Every handle gets its OWN target via /json/new and its own WebSocket
//     to it. Page.setDocumentContent, Runtime.evaluate and
//     Emulation.setDeviceMetricsOverride are all per-target, so two handles
//     cannot see or clobber each other's document. Measured, not assumed:
//     six handles on one browser each rasterizing a different color at a
//     different viewport size CONCURRENTLY all came back correct, a global
//     set in one tab was invisible in the next, and closing one tab left
//     the others rendering fine.
//   * This is what keeps the raw `send`/`on` escape hatch safe, and it is
//     the reason the boundary is the target rather than a lock around
//     rasterize(). rasterize() is not the only way callers swap documents:
//     test/oracle/chrome-oracle.js and test/oracle/dom-oracle.js both drive
//     multi-step setDeviceMetricsOverride -> getFrameTree ->
//     setDocumentContent -> Runtime.evaluate sequences through raw send().
//     A promise queue around rasterize() alone would NOT have protected
//     them — a chromeBoxes() measurement and a rasterize() screenshot would
//     have swapped documents underneath each other and silently returned
//     each other's results. Per-target isolation covers every caller,
//     including the ones that never call rasterize() at all.
//
// Pool key: the launch identity, deviceScale, scrollbars and
// editingBehavior, and nothing else.
//
//   * deviceScale MUST be in the key: --force-device-scale-factor is a
//     LAUNCH flag, and Emulation.setDeviceMetricsOverride does not
//     reproduce it (see openOracle's doc comment), so a 2x caller genuinely
//     cannot reuse a 1x browser.
//   * scrollbars MUST be in the key: the macOS scrollbar style is read from
//     the profile's preferences when Chrome starts, and classic scrollbars
//     take layout space that overlay ones do not.
//   * editingBehavior MUST be in the key: --blink-settings is a LAUNCH flag
//     that every renderer of the browser reads.
//   * `fonts` deliberately is NOT in the key. document.fonts is a
//     per-DOCUMENT FontFaceSet and every handle owns its own tab, so a font
//     preloaded by one handle is invisible to every other one. Verified
//     directly rather than argued: with a face added to tab 0 only, tab 1's
//     document.fonts was empty and the same string measured 48px in tab 0
//     against 48.171875px in tab 1 (tab 1 fell back). So neither obvious
//     option was needed — not putting the font set in the key (which would
//     have split the pool per font set, stranding the one font-heavy test
//     file on its own Chrome) and not unioning everyone's fonts (which
//     would have let one caller's family name shadow another's, and would
//     have mutated a browser other handles were already using).
const sharedBrowsers = new Map();
function browserPoolKey(deviceScale, scrollbars, editingBehavior) {
  return `${deviceScale}/${scrollbars}/${editingBehavior}`;
}

// Every browser this process launched, pooled or not — the set the
// process-exit teardown reaps. Kept separate from `sharedBrowsers` so a
// `shared: false` instance whose owner forgot to close it is reaped too.
const liveBrowsers = new Set();
let browserLaunchCount = 0;

export function oracleBrowserLaunchCount() {
  return browserLaunchCount;
}

// Process-exit teardown. A pooled browser deliberately OUTLIVES the handle
// that opened it — that is the entire point, since test files open and close
// an oracle per test — so nothing in close() can be responsible for reaping
// it. `unload` is, because it is the one hook that runs on BOTH a normal
// exit and Deno.exit(), and scripts/test-runner.js ends with a hard
// Deno.exit(). Every claim here was measured, not assumed:
//
//   * Deno.exit() DOES dispatch `unload`, and a synchronous proc.kill()
//     (SIGTERM) inside it reaps Chrome's entire multi-process tree: zero
//     processes left matching the profile root a second later.
//   * `unload` handlers cannot await, so this does synchronous work only.
//   * Deno.addSignalListener was deliberately NOT used. It does not observe
//     a signal, it REPLACES the default action — Ctrl-C would stop
//     terminating anything that imports this module unless the handler also
//     called Deno.exit(), which would preempt consumers that install their
//     own (examples/layout-gallery.js closes its oracle in exactly such a
//     handler). A hard signal kill therefore still leaks its Chrome tree,
//     exactly as it does today, and is still caught by the next run's
//     sweepOrphans() — which is the precise reason that sweep exists.
//   * The profile directory is deliberately NOT removed here. Measured:
//     Deno.removeSync(dir, {recursive:true}) immediately after proc.kill()
//     RETURNS SUCCESSFULLY and the directory is still on disk afterwards,
//     on every attempt — the Chrome tree recreates profile files while it
//     shuts down. Reaping directories is sweepStaleProfileDirs()' job on a
//     later run, which is also what finally cleans up crashed runs.
let exitTeardownInstalled = false;
function installExitTeardown() {
  if (exitTeardownInstalled) return;
  exitTeardownInstalled = true;
  globalThis.addEventListener("unload", () => {
    for (const browser of liveBrowsers) {
      try {
        browser.proc.kill();
      } catch {
        // Only reachable when this process already exited. Throwing out of
        // an unload handler would strand every browser after it in the set,
        // which is the exact leak this hook exists to prevent.
      }
    }
  });
}

// macOS scrollbar style of the launched browser, as the AppKit preference
// AppleShowScrollBars. "Automatic" (the default) gives overlay scrollbars
// that take no layout space; "Always" gives classic scrollbars. The value
// cannot come from a preferences file: CFFIXED_USER_HOME moves the home
// directory, but cfprefsd still serves the real user's global domain
// (measured on macOS 26 with `defaults read -g`). It comes from the launch
// arguments instead (AppKit's argument domain, `-AppleShowScrollBars
// Always`). Chrome sees the value as its single startup URL and opens it as
// a file relative to its working directory, so an empty file of that name in
// the profile directory gives a blank local page and no network request.
// Headless Chrome refuses a second startup URL ("Multiple targets are not
// supported in headless mode"), so the value replaces about:blank.
const SCROLLBAR_PREFERENCES = Object.freeze({ overlay: null, classic: "Always" });

// Blink's text editing behavior of the launched browser, as the
// editingBehaviorType setting (--blink-settings takes the integer of the
// mojom::EditingBehavior enum). It selects the caret motion rules of a
// platform, for example whether word-right skips the space after the word
// (Windows). The key bindings stay those of the macOS build: Option, not
// Ctrl, is the word modifier. null keeps the build's own behavior (macOS).
const EDITING_BEHAVIORS = Object.freeze({ mac: null, windows: 1, linux: 2 });

// The browser's frame clock: BeginFrames from Chrome's own timer, not from
// the vsync of a physical display. Every frame, every requestAnimationFrame
// callback and every Page.captureScreenshot waits for a BeginFrame. Chrome on
// macOS takes them from a CVDisplayLink of the display its window is on
// (viz ExternalBeginFrameSourceMac) and falls back to a timer only when the
// display link cannot be created. A headless window still sits on the
// built-in display, so the oracle inherited that display's power state.
//
// Measured 2026-10-12 with the display asleep (pmset: "Display is turned
// off"), a pooled browser and a new tab per round with an idle second
// between screenshots: a Chrome trace over a second CDP connection counted
// 137 CVDisplayLinkCallback events in the first second after launch and none
// in two seconds once a screenshot had been open for four. The page was
// visible, its requestAnimationFrame never fired, and the screenshot never
// returned. Three runs stopped at the same round, about 65 s after launch.
// With the display held on (caffeinate -u -d), and with this feature and the
// display asleep, 40 rounds passed. Long test runs met it as screenshots or
// rAF-waiting evaluations that never answered once the machine's display had
// gone to sleep.
//
// ForceMacVSyncTimerForDebugging drops the display link, so viz runs the
// timer fallback (BeginFrameArgs::DefaultInterval, 60 Hz) whatever the
// display does. Frame timing then no longer depends on the machine's screen.
const FRAME_CLOCK_FEATURE = "ForceMacVSyncTimerForDebugging";

async function launchBrowser(deviceScale, scrollbars, editingBehavior, pooled) {
  const chromePath = await resolveOracleChromeExecutable();
  await sweepStaleProfileDirs();

  const root = oracleRootDir();
  const userDataDir = `${root}/${crypto.randomUUID()}`;
  // Registered BEFORE launch so a LATER openOracle() call in this same
  // process (whose sweepOrphans() runs concurrently or after) never
  // matches and kills this instance — see sweepOrphans' doc comment. A
  // POOLED browser stays registered until it is discarded or the process
  // exits, not until some handle closes, since it outlives its handles.
  ownedUserDataDirs.add(userDataDir);

  // ...and the same claim written where OTHER processes can read it, since
  // ownedUserDataDirs is invisible outside this one. Written BEFORE the
  // spawn, so no process of ours can ever be found without its owner being
  // findable too, and as a SIBLING of the profile directory rather than a
  // file inside it — see OWNER_MARKER_SUFFIX for the live server this
  // detail cost before it was moved out of Chrome's reach.
  await Deno.mkdir(root, { recursive: true });
  await Deno.writeTextFile(
    `${userDataDir}${OWNER_MARKER_SUFFIX}`,
    `${Deno.pid}\n`,
  );
  await Deno.mkdir(userDataDir, { recursive: true });
  const showScrollBars = SCROLLBAR_PREFERENCES[scrollbars];
  if (showScrollBars) {
    await Deno.writeTextFile(`${userDataDir}/${showScrollBars}`, "");
  }

  const proc = new Deno.Command(chromePath, {
    args: [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      `--enable-features=${FRAME_CLOCK_FEATURE}`,
      ...(deviceScale !== 1
        ? [`--force-device-scale-factor=${deviceScale}`]
        : []),
      ...(EDITING_BEHAVIORS[editingBehavior] !== null
        ? [`--blink-settings=editingBehaviorType=${EDITING_BEHAVIORS[editingBehavior]}`]
        : []),
      // No page goes into the back/forward cache: the oracle never
      // navigates through history, and a cached page's frame host swap is
      // the suspected cause of a navigation Chrome leaves uncommitted (the
      // tab stays bound to a frame host that never becomes active). If an
      // uncommitted navigation appears again, this did not cure it.
      "--disable-back-forward-cache",
      ...(showScrollBars
        ? ["-AppleShowScrollBars", showScrollBars]
        : ["about:blank"]),
    ],
    cwd: userDataDir,
    stdout: "piped",
    stderr: "piped",
    env: { CFFIXED_USER_HOME: userDataDir },
  }).spawn();
  browserLaunchCount++;

  let discovery;
  try {
    discovery = await discoverWebSocketUrl(proc);
  } catch (err) {
    // Teardown must never REPLACE the failure that caused it. The common way
    // to land here is Chrome having been SIGKILLed mid-launch by another
    // process's orphan sweep — in which case proc.kill() throws "Child
    // process has already terminated", and letting that escape reports the
    // cleanup instead of the actual launch failure.
    try {
      proc.kill();
    } catch {
      // Already exited, which is usually exactly why we are in this catch.
    }
    await proc.status.catch(() => {});
    ownedUserDataDirs.delete(userDataDir);
    throw err;
  }

  // A live Deno.Command child pins the event loop. Without unref() a plain
  // `deno run examples/foo.js` would never exit once the pool started
  // keeping Chrome warm past oracle.close() — measured: hangs indefinitely,
  // and with unref() the same script exits in ~0.4 s with the `unload` hook
  // reaping Chrome on the way out. Only pooled browsers need it; an
  // unpooled one is killed and awaited by its own close().
  if (pooled) proc.unref();

  const browserWsUrl = discovery.url;
  const browser = {
    deviceScale,
    scrollbars,
    editingBehavior,
    poolKey: browserPoolKey(deviceScale, scrollbars, editingBehavior),
    pooled,
    proc,
    output: drainChromeOutput(proc, discovery.stderr),
    userDataDir,
    browserWsUrl,
    port: browserWsUrl.match(/:(\d+)\//)[1],
    browserWs: null,
    browserRpc: null,
    connecting: null,
    refs: 0,
    dead: false,
    intentionalDisconnect: false,
    // Set by acquireSharedBrowser once this browser is the pool's entry for
    // its launch identity, so eviction can tell it apart from a replacement.
    poolEntry: null,
  };
  liveBrowsers.add(browser);
  installExitTeardown();
  return browser;
}

async function openBrowserSocket(browser) {
  const ws = new WebSocket(browser.browserWsUrl);
  await waitForOpen(ws); // rejects loudly when Chrome is already gone
  browser.intentionalDisconnect = false;
  ws.addEventListener("close", () => {
    if (browser.intentionalDisconnect) return;
    // Chrome died under us. Marking the entry is what stops the next
    // acquire from handing out a corpse — it relaunches instead.
    browser.dead = true;
  });
  browser.browserWs = ws;
  browser.browserRpc = makeRpc(
    ws,
    () => describeChromeExit(browser),
    `browser connection to Chrome process ${browser.proc.pid}`,
  );
}

// Single-flight: two concurrent acquires of the same idle pooled browser
// must not each open their own browser-level socket.
async function connectBrowser(browser) {
  if (browser.browserRpc) return;
  if (!browser.connecting) browser.connecting = openBrowserSocket(browser);
  try {
    await browser.connecting;
  } finally {
    browser.connecting = null;
  }
}

async function acquireSharedBrowser(deviceScale, scrollbars, editingBehavior) {
  const key = browserPoolKey(deviceScale, scrollbars, editingBehavior);
  for (let attempt = 0;; attempt++) {
    let pending = sharedBrowsers.get(key);
    if (!pending) {
      pending = launchBrowser(deviceScale, scrollbars, editingBehavior, true);
      sharedBrowsers.set(key, pending);
      // A failed launch must not poison the pool for every later caller.
      pending.catch(() => {
        if (sharedBrowsers.get(key) === pending) {
          sharedBrowsers.delete(key);
        }
      });
    }
    const browser = await pending; // a launch failure propagates, loudly
    browser.poolEntry = pending;
    try {
      if (browser.dead) throw new Error("the pooled Chrome process has exited");
      await connectBrowser(browser);
      browser.refs++;
      return browser;
    } catch (err) {
      evictSharedBrowser(browser);
      if (attempt > 0) {
        throw new Error(
          `pooled Chrome (deviceScale ${deviceScale}, scrollbars ${scrollbars}, editingBehavior ${editingBehavior}) is gone and relaunching it failed: ${err.message}`,
          { cause: err },
        );
      }
      // Relaunch exactly once, deliberately. The alternative — returning the
      // handle anyway — is the one outcome this must never produce.
    }
  }
}

// Take a dead browser out of the pool, but only if it is still the entry the
// pool holds — a concurrent caller may already have installed a replacement,
// and evicting that one would drop a perfectly good browser.
function evictSharedBrowser(browser) {
  if (
    browser.poolEntry &&
    sharedBrowsers.get(browser.poolKey) === browser.poolEntry
  ) {
    sharedBrowsers.delete(browser.poolKey);
  }
  discardDeadBrowser(browser);
}

function releaseSharedBrowser(browser) {
  browser.refs--;
  if (browser.refs > 0 || !browser.browserWs) return;
  // Chrome stays WARM for the next caller — that is the whole point of the
  // pool, and why this is not a teardown. Only the WebSocket goes, because
  // an open WebSocket pins Deno's event loop (measured) and would stop a
  // plain `deno run script.js` from ever exiting; unref() has no WebSocket
  // equivalent. Reconnecting on the next acquire costs ~1 ms.
  browser.intentionalDisconnect = true;
  browser.browserWs.close();
  browser.browserWs = null;
  browser.browserRpc = null;
}

// Drop a browser we can no longer talk to. Un-owning the profile directory
// is deliberate: it re-arms sweepOrphans() against any part of the tree that
// somehow survived, and lets sweepStaleProfileDirs() reclaim the disk.
function discardDeadBrowser(browser) {
  browser.dead = true;
  browser.intentionalDisconnect = true;
  liveBrowsers.delete(browser);
  ownedUserDataDirs.delete(browser.userDataDir);
  // Drop the PUBLIC claim too. The marker names THIS process, which is very
  // much alive, so leaving it behind would make both sweeps treat a dead
  // browser's profile as a live sibling's and protect it forever.
  try {
    Deno.removeSync(`${browser.userDataDir}${OWNER_MARKER_SUFFIX}`);
  } catch {
    // Never written, or already reclaimed. Either way the claim is gone.
  }
  browser.browserWs?.close();
  browser.browserWs = null;
  browser.browserRpc = null;
  try {
    browser.proc.kill();
  } catch {
    // Already exited — which is the situation this function exists for.
    // Same idiom as sweepOrphans' kill.
  }
}

async function destroyBrowser(browser) {
  liveBrowsers.delete(browser);
  ownedUserDataDirs.delete(browser.userDataDir);
  browser.intentionalDisconnect = true;
  browser.browserWs?.close();
  browser.browserWs = null;
  browser.browserRpc = null;
  if (browser.pooled) browser.proc.ref();
  // SIGKILL: the browser and its profile are discarded, so a graceful
  // shutdown only spends time. Measured 2026-10-09 under load: after SIGTERM
  // Chrome took 2.7 s and more to exit, the whole of a test runner's 3000 ms
  // cleanup budget.
  try {
    browser.proc.kill("SIGKILL");
  } catch {
    // Chrome already exited (it can be SIGKILLed by another process's orphan
    // sweep at any time). This is a teardown, and throwing here would surface
    // from close() — typically inside a test's finally, where it would mask
    // the real assertion failure that sent us there.
  }
  await browser.proc.status.catch(() => {});
  await browser.output.stop();
  await Deno.remove(browser.userDataDir, { recursive: true }).catch(() => {});
  await Deno.remove(`${browser.userDataDir}${OWNER_MARKER_SUFFIX}`).catch(
    () => {},
  );
}

async function openTab(browser) {
  const res = await fetch(
    `http://localhost:${browser.port}/json/new?about:blank`,
    { method: "PUT" },
  );
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Failed to create Chrome target: HTTP ${res.status}`);
  }
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await waitForOpen(ws);
  const rpc = makeRpc(
    ws,
    () => describeChromeExit(browser),
    `page ${target.id} in Chrome process ${browser.proc.pid}`,
  );
  await rpc.send("Page.enable");
  await rpc.send("Runtime.enable");
  const frameTree = await rpc.send("Page.getFrameTree");
  return {
    targetId: target.id,
    ws,
    rpc,
    frameId: frameTree.frameTree.frame.id,
  };
}

async function closeTab(browser, tab) {
  tab.ws.close();
  // If Chrome is already gone the target went with it, and asking a dead
  // socket would hang rather than fail. browser.dead is set by the browser
  // WebSocket's own close event, so this is a fact, not a guess.
  if (browser.dead || !browser.browserRpc) return;
  await browser.browserRpc.send("Target.closeTarget", {
    targetId: tab.targetId,
  });
}

// deviceScale: launches Chrome with --force-device-scale-factor=N, making
// this oracle instance "a browser on an N-x display" — a PER-BROWSER
// property, deliberately not a per-rasterize() parameter, and for the same
// reason the pool's only key. This is the ONLY mechanism that reproduces
// what Chrome actually does on a real dpr-N display (verified 2026-07-16
// against a headed Chrome on a physical Retina screen, bit-identical Range
// rects): Blink lays out at LayoutZoomFactor N in PHYSICAL LU, so e.g. Inter
// 18px line-height:normal is 22 CSS px (font ascender/descender rounded to
// whole PHYSICAL px: 35+9=44 physical), NOT the 21 CSS px an LZF-1 layout
// produces — and inline fragment x positions shift sub-pixel (quantized to
// 1/128 CSS px). Emulation.setDeviceMetricsOverride's deviceScaleFactor does
// NOT do this — measured directly: with dsf=2 override the LZF probe still
// reads 1 and layout is byte-identical to dsf=1 (paint-only upscale) — a 2x
// "Chrome pane" built that way shows text geometry no real 2x display would
// ever paint. See design/text-rendering.md's deviceScale-2 section and
// test/oracle/README.md for the full model.
//
export async function closeSharedOracles() {
  const browsers = (await Promise.all([...sharedBrowsers.values()]))
    .filter((browser) => !browser.dead);
  sharedBrowsers.clear();
  await Promise.all(browsers.map(async (browser) => {
    browser.poolEntry = null;
    await destroyBrowser(browser);
  }));
}

// shared: `false` launches a dedicated Chrome that close() fully tears down;
// `true` gives each handle an isolated tab in the process-wide browser pool.
// The dedicated default is safe for standalone Deno tests, whose resource
// sanitizer must see no warm child process after a test finishes. A harness
// that owns process-wide cleanup can opt into pooling and call
// closeSharedOracles() before exit.
//
// Oracle comparisons are meaningful only against the package's pinned browser
// build. A mismatch refuses before returning a handle.
let pinnedProduct;
async function assertPinnedBrowserVersion(browser) {
  if (browser.pinnedVersionChecked) return;
  pinnedProduct ??= (await oracleChromeSpecification()).product;
  const version = await browser.browserRpc.send("Browser.getVersion");
  if (version.product !== pinnedProduct) {
    throw new Error(
      `Pinned oracle browser mismatch: expected ${pinnedProduct}, ` +
        `got ${version.product}. Update chrome.json and recalibrate consumers.`,
    );
  }
  browser.pinnedVersionChecked = true;
}

// rasterScale: the RASTER-SCALE analog of a density change — the browser
// stays a deviceScale-1 (LZF-1) instance, and rasterize() asks the
// compositor to re-raster the SAME CSS-pixel layout at N× via the
// screenshot clip scale. This is sandom's own density model after the
// raster-scale density cutover (plans/PLAN-raster-scale-density.md,
// decided 2026-08-24): layout and pixel snapping happen once in CSS
// pixels, and density only multiplies the raster. Density-N pixel-parity
// tests MUST compare sandom's deviceScale-N render against a
// rasterScale-N oracle, not against a deviceScale-N oracle: a real
// dpr-N Chrome lays out with metrics rounded on the DEVICE grid
// (round(46.5)=47 physical px for Inter 24 at N=2) while sandom's
// density-free layout rounds on the CSS grid (round(23.25)x2=46), so
// the two models legitimately differ by one device pixel wherever the
// rounding boundaries disagree. The LZF-N oracle stays available for
// contracts that deliberately certify real-display behavior.
// deviceScale and rasterScale are mutually exclusive.
//
// scrollbars: "overlay" (the default) or "classic", the macOS scrollbar
// style of the launched browser (see SCROLLBAR_PREFERENCES). Overlay bars are
// hidden at rest and take no layout space; classic bars are always painted
// and take their thickness from the scroller's content box.
//
// editingBehavior: "mac" (the default), "windows" or "linux", the caret
// motion rules of Blink's text editing (see EDITING_BEHAVIORS). The pinned
// browser is the macOS build, so its key bindings stay those of macOS.
export async function openOracle(
  {
    fonts,
    deviceScale = 1,
    rasterScale = 1,
    scrollbars = "overlay",
    editingBehavior = "mac",
    shared = false,
  } = {},
) {
  if (rasterScale !== 1 && deviceScale !== 1) {
    throw new Error(
      "openOracle: deviceScale and rasterScale are mutually exclusive — " +
        "an oracle is either a real dpr-N display (deviceScale) or a " +
        "CSS-pixel layout re-rastered at Nx (rasterScale)",
    );
  }
  if (!Number.isFinite(rasterScale) || rasterScale <= 0) {
    throw new Error(`openOracle: invalid rasterScale ${rasterScale}`);
  }
  if (!Object.hasOwn(SCROLLBAR_PREFERENCES, scrollbars)) {
    throw new RangeError(
      `openOracle: scrollbars must be "overlay" or "classic", got ${JSON.stringify(scrollbars)}`,
    );
  }
  if (!Object.hasOwn(EDITING_BEHAVIORS, editingBehavior)) {
    throw new RangeError(
      `openOracle: editingBehavior must be "mac", "windows" or "linux", got ${JSON.stringify(editingBehavior)}`,
    );
  }
  await sweepOrphans();

  let browser;
  let tab;
  for (let attempt = 0;; attempt++) {
    tab = null;
    if (shared) {
      browser = await acquireSharedBrowser(deviceScale, scrollbars, editingBehavior);
    } else {
      browser = await launchBrowser(deviceScale, scrollbars, editingBehavior, false);
    }
    try {
      // The pooled path already connected during acquire (reconnecting a
      // browser it had let go idle); a dedicated one has nobody else to do
      // it. sendBrowser() and Target.closeTarget both ride this socket.
      if (!shared) await connectBrowser(browser);

      await assertPinnedBrowserVersion(browser);
      tab = await openTab(browser);

      // Fonts are preloaded into THIS handle's own document — see the pool's
      // doc comment for why document.fonts being per-tab is what keeps
      // `fonts` out of the pool key.
      if (fonts && fonts.length > 0) {
        const loadEvent = nextLoadEvent(tab.rpc);
        await tab.rpc.send("Page.setDocumentContent", {
          frameId: tab.frameId,
          html: "<!doctype html><html><head></head><body></body></html>",
        });
        await loadEvent;
        const result = await tab.rpc.send("Runtime.evaluate", {
          expression: fontPreloadExpression(fonts),
          awaitPromise: true,
        });
        if (result.exceptionDetails) {
          throw new Error(
            `Chrome font preload failed: ${result.exceptionDetails.text} ${
              JSON.stringify(result.exceptionDetails.exception ?? {})
            }`,
          );
        }
      }
      break;
    } catch (err) {
      // Teardown must not replace the failure that caused it.
      if (tab) await closeTab(browser, tab).catch(() => {});
      if (!shared) {
        await destroyBrowser(browser);
        throw err;
      }
      // Whether the BROWSER died decides what this failure means. A pooled
      // Chrome can be SIGKILLed by a different process's orphan sweep at any
      // moment (see sweepOrphans — it cannot tell another live process's
      // browser from a crashed run's leftovers), and that says nothing about
      // whether this caller's request was valid. That one case is worth a
      // deliberate relaunch. Everything else — a bad font entry, a CDP
      // error — must surface on the first try rather than be retried into a
      // confusing second failure.
      const browserDied = browser.dead;
      if (browserDied) evictSharedBrowser(browser);
      else releaseSharedBrowser(browser);
      if (!browserDied || attempt > 0) throw err;
    }
  }

  const { rpc, frameId } = tab;

  // One tab, one document at a time. rasterize() is a four-step sequence
  // (swap the document, wait for load, wait for image decode, screenshot)
  // against a single frame, so two overlapping calls on the SAME tab would
  // screenshot each other's content. Different handles cannot collide —
  // they hold different targets — but nothing stops one caller from firing
  // two rasterize() calls without awaiting the first, and that used to be
  // silently wrong. The chain is rebuilt from a swallowed copy so one
  // rejected rasterize does not wedge every later call on this tab; the
  // real rejection still reaches its own caller.
  let tabQueue = Promise.resolve();
  function serializeOnTab(work) {
    const result = tabQueue.then(work);
    tabQueue = result.then(() => {}, () => {});
    return result;
  }

  // w/h are the document's CSS size. On a deviceScale-N oracle the returned
  // bitmap is (w·N) × (h·N) physical pixels (confirmed empirically: a
  // 220×150 CSS clip on a --force-device-scale-factor=2 browser decodes to
  // 440×300) — the true analog of sandom's own deviceScale render
  // (renderScenePixels(scene, 2)): the LZF-N layout real dpr-N Chrome
  // produces, at physical density. Density is a property of the ORACLE
  // (the launch flag — see openOracle's doc comment for why the
  // setDeviceMetricsOverride deviceScaleFactor emulation is NOT equivalent),
  // so there is deliberately no per-call scale parameter. On a
  // rasterScale-N oracle the browser is a deviceScale-1 instance and the
  // clip scale below re-rasters the LZF-1 layout at N× through the
  // compositor — sandom's own raster-scale density model (see openOracle's
  // doc comment). Note deviceScale-N is also not the same as rasterizing a
  // scaleNode()-scaled scene at 1x — for TEXT that changes the layout
  // itself (font-optical-sizing:auto derives opsz from the CSS font-size —
  // Inter's opsz axis spans 14–32 — and LZF-1 metric rounding differs from
  // LZF-2; see design/text-rendering.md). Scene-scaling remains valid for
  // pure-geometry scenes.
  function rasterize({ css, html, w, h }) {
    return rasterizePage(assembleHtml(css, html, w, h), w, h);
  }

  // Complete-document variant: the caller supplies the ENTIRE HTML
  // document (doctype, head, styles, body). No #stage wrapper, no reset —
  // the document's own body styles apply exactly as they do in sandom's
  // document pipeline. Built for document-level parity work
  // (examples/documents/*): a wrapped fragment cannot carry body-level
  // padding/background without distorting the layout under comparison.
  function rasterizeDocument({ html, w, h }) {
    return rasterizePage(html, w, h);
  }

  function rasterizePage(pageHtml, w, h) {
    return serializeOnTab(async () => {
      const loadEvent = nextLoadEvent(rpc);
      await rpc.send("Page.setDocumentContent", { frameId, html: pageHtml });
      await loadEvent;

      // deviceScaleFactor 0 = "no override": keep the browser's own scale
      // (the launch flag's, or 1). Overriding it here would NOT change layout
      // anyway (measured: LZF stays at the launched value) but could distort
      // the screenshot density; the viewport SIZE override is the only part
      // this needs.
      await rpc.send("Emulation.setDeviceMetricsOverride", {
        width: w,
        height: h,
        deviceScaleFactor: 0,
        mobile: false,
      });

      const resources = await rpc.send("Runtime.evaluate", {
        expression: WAIT_FOR_RESOURCES_EXPRESSION,
        awaitPromise: true,
      });
      if (resources.exceptionDetails) {
        throw new Error(
          `Chrome resource readiness failed: ${resources.exceptionDetails.text} ${
            JSON.stringify(resources.exceptionDetails.exception ?? {})
          }`,
        );
      }

      const shot = await rpc.send("Page.captureScreenshot", {
        format: "png",
        clip: { x: 0, y: 0, width: w, height: h, scale: rasterScale },
      });
      const png = Uint8Array.from(atob(shot.data), (c) => c.charCodeAt(0));
      if (
        png.length < 24 ||
        png[12] !== 0x49 || png[13] !== 0x48 ||
        png[14] !== 0x44 || png[15] !== 0x52
      ) {
        throw new Error("Chrome returned a malformed PNG screenshot");
      }
      const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
      return {
        width: view.getUint32(16),
        height: view.getUint32(20),
        png,
      };
    });
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    if (!shared) {
      tab.ws.close();
      await destroyBrowser(browser);
      return;
    }
    // Give the tab back. The refcount must drop even if reclaiming the
    // target fails, or one bad close would keep the browser's socket pinned
    // open for the rest of the process.
    try {
      await closeTab(browser, tab);
    } finally {
      releaseSharedBrowser(browser);
    }
  }

  return {
    send: rpc.send,
    on: rpc.on,
    // Resolved per call rather than captured, since an idle pooled browser
    // drops its browser-level socket and reconnects with a fresh rpc.
    sendBrowser: (method, params, sessionId) => {
      if (!browser.browserRpc) {
        throw new Error(
          "the oracle handle is closed; its browser connection is gone",
        );
      }
      return browser.browserRpc.send(method, params, sessionId);
    },
    rasterize,
    rasterizeDocument,
    close,
  };
}
