// Child process for the Chrome output test. The parent points
// SANDOM_CHROME_EXECUTABLE at a wrapper that starts the pinned Chrome with
// --enable-logging=stderr, so every console message becomes a stderr line.
import { openOracle } from "../mod.js";

const oracle = await openOracle();
const flood = await oracle.send("Runtime.evaluate", {
  expression: "for (let line = 0; line < 4000; line++) console.log('x'.repeat(100)); 'flooded'",
  returnByValue: true,
});
console.log(`FLOOD ${flood.result.value}`);
const answer = await oracle.send("Runtime.evaluate", {
  expression: "1 + 1",
  returnByValue: true,
});
console.log(`ANSWER ${answer.result.value}`);
await oracle.close();
