import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

// The refusal runs before any folder is read or server asked, so these cases
// never connect: an extra argument or a port no server can listen on exits 2
// with usage instead of being ignored or failing as if a server were down.
test("compare-pages refuses an extra argument or an impossible port", async () => {
  const run = (args) =>
    execFileAsync(process.execPath, ["--import", "tsx", join(here, "compare-pages.ts"), ...args], { cwd: join(here, "..") });
  for (const args of [
    ["a:1", "b:2", "web/dist", "extra"],
    ["--other-file-times", "a:1", "b:2", "web/dist", "extra"],
    ["a:0", "b:2"],
    ["a:1", "b:99999"],
  ]) {
    await assert.rejects(run(args), (error) => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /usage: compare-pages\.ts/);
      return true;
    });
  }
});
