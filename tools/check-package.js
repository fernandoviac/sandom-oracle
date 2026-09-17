const expected = new Set([
  "package.json",
  "README.md",
  "DESIGN.md",
  "LICENSE",
  "NOTICE",
  "mod.js",
  "chrome.js",
  "tools/install-chrome.js",
  "chrome.json",
]);

const result = await new Deno.Command("npm", {
  args: ["pack", "--dry-run", "--json", "--ignore-scripts"],
  stdout: "piped",
  stderr: "piped",
}).output();
if (!result.success) {
  throw new Error(new TextDecoder().decode(result.stderr).trim());
}
const report = JSON.parse(new TextDecoder().decode(result.stdout));
const files = new Set(report[0]?.files?.map(({ path }) => path));
for (const path of expected) {
  if (!files.has(path)) throw new Error(`Package is missing ${path}`);
}
for (const path of files) {
  if (!expected.has(path)) throw new Error(`Package contains unexpected ${path}`);
}
console.log(JSON.stringify({ kind: "sandom/oracle-package-check", files: files.size }));
