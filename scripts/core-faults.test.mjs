import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

// The refusal runs before the fault server or any door starts, so these
// cases never kill anything: a bad duration exits 2 with usage instead of
// running zero rounds and crashing on a core-state.json nobody wrote.
test("core-faults refuses a duration that is not a positive number", async () => {
  const run = (args) =>
    execFileAsync(process.execPath, ["--import", "tsx", join(here, "core-faults.ts"), ...args], { cwd: join(here, "..") });
  for (const args of [["abc"], ["0"], ["-5"], ["10", "extra"]]) {
    await assert.rejects(run(args), (error) => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /usage: core-faults\.ts \[seconds, a positive number\]/);
      return true;
    });
  }
});
