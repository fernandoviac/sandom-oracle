import { openOracle } from "../mod.js";

await openOracle();
console.log("CHILD_READY");
await new Promise(() => {});
