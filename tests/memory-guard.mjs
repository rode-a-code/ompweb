// Preloaded into every `bun test` process (bunfig.toml). One test run that grew to 29 GB froze the host daemon with
// every session on the machine, so a test process ends itself long before that. The
// check runs in its own thread: a test that never yields would not let a timer of this one fire.
import { Worker } from "node:worker_threads";

const LIMIT_GB = 6;

new Worker(`
  const { writeSync } = require("node:fs");
  setInterval(() => {
    const gb = process.memoryUsage().rss / 2 ** 30;
    if (gb < ${LIMIT_GB}) return;
    writeSync(2, "\\n[memory-guard] this test process uses " + gb.toFixed(1) + " GB: ended. A test or the code it runs loops, or a failed assertion prints something huge.\\n");
    process.kill(process.pid, "SIGKILL");
  }, 250);
`, { eval: true }).unref();
