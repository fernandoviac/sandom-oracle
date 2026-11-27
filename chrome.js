import { join, resolve } from "node:path";
// A JSON module import resolves from file and https module URLs alike; a
// filesystem read of a module-relative URL fails when the library is served.
import pin from "./chrome.json" with { type: "json" };

// Executable selection is process configuration, like the oracle's browser pool.
let executableOverride;

export function oracleChromeCacheRoot() {
  const explicit = Deno.env.get("SANDOM_CHROME_CACHE");
  if (explicit) return resolve(explicit);
  const cache = Deno.env.get("XDG_CACHE_HOME");
  if (cache) return resolve(cache, "sandom", "chrome");
  const home = Deno.env.get("HOME");
  if (!home) {
    throw new Error(
      "Set HOME or SANDOM_CHROME_CACHE to provision the Chrome oracle.",
    );
  }
  return resolve(home, ".cache", "sandom", "chrome");
}

export async function oracleChromeSpecification(
  cacheRoot = oracleChromeCacheRoot(),
) {
  const version = /^Chrome\/(\d+\.\d+\.\d+\.\d+)$/.exec(pin.product)?.[1];
  if (!version) {
    throw new Error(
      "The oracle Chrome pin must contain an exact Chrome product version.",
    );
  }
  const platform = {
    "darwin/aarch64": "mac-arm64",
    "darwin/x86_64": "mac-x64",
    "linux/x86_64": "linux64",
  }[`${Deno.build.os}/${Deno.build.arch}`];
  const artifact = pin.artifacts?.[platform];
  if (!artifact) {
    throw new Error(
      `No approved Chrome ${version} artifact for ${
        platform ?? `${Deno.build.os}/${Deno.build.arch}`
      }. Add its official URL and reviewed SHA-256 to test/oracle/pinned-chrome.json.`,
    );
  }
  if (!/^[a-f0-9]{64}$/.test(artifact.sha256)) {
    throw new Error("The Chrome archive requires a pinned SHA-256 checksum.");
  }
  const url = new URL(artifact.url);
  if (url.protocol !== "https:") {
    throw new Error("The Chrome archive URL must use HTTPS.");
  }
  if (
    typeof artifact.executable !== "string" || !artifact.executable ||
    artifact.executable.startsWith("/") || artifact.executable.includes("\\") ||
    artifact.executable.split("/").some((part) =>
      part === ".." || part === "." || part === ""
    )
  ) {
    throw new Error(
      "The Chrome executable must be a relative archive path without traversal.",
    );
  }
  const directory = join(
    resolve(cacheRoot),
    version,
    platform,
    artifact.sha256,
  );
  return {
    product: pin.product,
    version,
    platform,
    url: url.href,
    sha256: artifact.sha256,
    executable: artifact.executable,
    directory,
    executablePath: join(directory, artifact.executable),
  };
}

export async function installedOracleChrome(specification) {
  try {
    const receipt = JSON.parse(
      await Deno.readTextFile(
        join(specification.directory, "installation.json"),
      ),
    );
    if (
      receipt.product !== specification.product ||
      receipt.platform !== specification.platform ||
      receipt.sha256 !== specification.sha256 ||
      receipt.executable !== specification.executable
    ) {
      throw new Error(
        `Chrome cache receipt does not match the pin: ${specification.directory}`,
      );
    }
    if (!(await Deno.stat(specification.executablePath)).isFile) {
      throw new Error(
        `Chrome executable is not a file: ${specification.executablePath}`,
      );
    }
    return specification.executablePath;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

export async function resolveOracleChromeExecutable() {
  executableOverride ??= Deno.env.get("SANDOM_CHROME_EXECUTABLE") ?? "";
  if (executableOverride) {
    const path = resolve(executableOverride);
    if (!(await Deno.stat(path)).isFile) {
      throw new Error(`Chrome executable is not a file: ${path}`);
    }
    return path;
  }
  const specification = await oracleChromeSpecification();
  const executable = await installedOracleChrome(specification);
  if (!executable) {
    throw new Error(
      `Pinned ${specification.product} (${specification.platform}) is not provisioned at ${specification.directory}. Run deno task install. The oracle never falls back to system Chrome.`,
    );
  }
  return executable;
}
