import { join } from "node:path";
import { installOracleChrome } from "../tools/install-chrome.js";
import {
  installedOracleChrome,
  oracleChromeSpecification,
} from "../chrome.js";

Deno.test("corrupt archive cannot publish an installation or leave staging files", async () => {
  const temporary = await Deno.makeTempDir({ prefix: "sandom-oracle-integrity-" });
  try {
    const archivePath = join(temporary, "corrupt.zip");
    const cacheRoot = join(temporary, "cache");
    await Deno.writeTextFile(archivePath, "not the approved Chrome archive");
    const specification = await oracleChromeSpecification(cacheRoot);
    let rejected;
    try {
      await installOracleChrome({ archivePath, cacheRoot });
    } catch (error) {
      rejected = error;
    }
    if (!(rejected instanceof Deno.errors.InvalidData)) {
      throw new Error(`Corrupt archive did not fail integrity verification: ${rejected}`);
    }
    if (await installedOracleChrome(specification) !== null) {
      throw new Error("Rejected archive became a discoverable Chrome installation");
    }
    for await (const entry of Deno.readDir(join(cacheRoot, specification.version, specification.platform))) {
      throw new Error(`Failed installation left a cache entry: ${entry.name}`);
    }
  } finally {
    await Deno.remove(temporary, { recursive: true });
  }
});
