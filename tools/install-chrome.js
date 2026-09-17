import { dirname, join, resolve } from "node:path";
import {
  installedOracleChrome,
  oracleChromeSpecification,
} from "../chrome.js";

async function verifyVersion(executable, version) {
  const result = await new Deno.Command(executable, {
    args: ["--version"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  const output = new TextDecoder().decode(result.stdout).trim();
  if (
    !result.success ||
    !new RegExp(`(?:^|\\s)${version.replaceAll(".", "\\.")}(?:\\s|$)`).test(
      output,
    )
  ) {
    throw new Error(
      `Provisioned Chrome did not report version ${version}: ${
        output || new TextDecoder().decode(result.stderr).trim()
      }`,
    );
  }
}

export async function installOracleChrome({ archivePath, cacheRoot } = {}) {
  const specification = await oracleChromeSpecification(cacheRoot);
  const existing = await installedOracleChrome(specification);
  if (existing) {
    await verifyVersion(existing, specification.version);
    return {
      executable: existing,
      product: specification.product,
      reused: true,
    };
  }

  const parent = dirname(specification.directory);
  await Deno.mkdir(parent, { recursive: true });
  const staging = await Deno.makeTempDir({ dir: parent, prefix: ".install-" });
  try {
    let archive = archivePath ? resolve(archivePath) : undefined;
    if (!archive) {
      archive = join(staging, "chrome.zip");
      const response = await fetch(specification.url);
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(
          `Chrome ${specification.version} archive download failed (${response.status}): ${specification.url}. No other version will be substituted.`,
        );
      }
      const file = await Deno.open(archive, { createNew: true, write: true });
      await response.body.pipeTo(file.writable);
    }
    const digest = await crypto.subtle.digest(
      "SHA-256",
      await Deno.readFile(archive),
    );
    const sha256 = Array.from(
      new Uint8Array(digest),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    if (sha256 !== specification.sha256) {
      throw new Deno.errors.InvalidData(
        `Chrome archive SHA-256 mismatch: expected ${specification.sha256}, got ${sha256}. Nothing was installed.`,
      );
    }

    const extracted = join(staging, "browser");
    await Deno.mkdir(extracted);
    // Only a hash-verified, repository-approved archive reaches extraction.
    const unpacked = await new Deno.Command("unzip", {
      args: ["-q", archive, "-d", extracted],
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!unpacked.success) {
      throw new Error(
        `Chrome archive extraction failed: ${
          new TextDecoder().decode(unpacked.stderr).trim()
        }`,
      );
    }
    await verifyVersion(
      join(extracted, specification.executable),
      specification.version,
    );
    await Deno.writeTextFile(
      join(extracted, "installation.json"),
      JSON.stringify({
        product: specification.product,
        platform: specification.platform,
        sha256: specification.sha256,
        executable: specification.executable,
      }) + "\n",
    );

    let reused = false;
    try {
      await Deno.rename(extracted, specification.directory);
    } catch (error) {
      // Another installer may have published the same verified artifact first.
      if (!await installedOracleChrome(specification)) throw error;
      await verifyVersion(specification.executablePath, specification.version);
      reused = true;
    }
    return {
      executable: specification.executablePath,
      product: specification.product,
      reused,
    };
  } finally {
    await Deno.remove(staging, { recursive: true });
  }
}

if (import.meta.main) {
  try {
    let archivePath;
    if (Deno.args.length) {
      if (Deno.args.length !== 2 || Deno.args[0] !== "--archive") {
        throw new Error("Usage: deno task oracle:install [--archive PATH]");
      }
      archivePath = Deno.args[1];
    }
    console.log(
      JSON.stringify({
        kind: "sandom/chrome-install",
        ...await installOracleChrome({ archivePath }),
      }),
    );
  } catch (error) {
    console.error(error.message);
    Deno.exitCode = 1;
  }
}
