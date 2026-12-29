import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

// The refusal runs before the benchmark server or any tick, so these cases
// never measure anything: a bad count exits 2 with usage instead of
// printing NaN medians and exiting 0.
test("core-timing refuses a tick count that is not a positive integer", async () => {
  const run = (args) =>
    execFileAsync(process.execPath, ["--import", "tsx", join(here, "core-timing.ts"), ...args], { cwd: join(here, "..") });
  for (const args of [["abc"], ["0"], ["-5"], ["1.5"], ["10", "extra"]]) {
    await assert.rejects(run(args), (error) => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /usage: core-timing\.ts \[ticks, a positive integer\]/);
      return true;
    });
  }
});
