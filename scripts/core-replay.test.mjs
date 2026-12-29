import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const run = (args) =>
  execFileAsync(process.execPath, ["--import", "tsx", join(here, "core-replay.ts"), ...args], { cwd: join(here, "..") });

test("core-replay refuses a missing or extra argument", async () => {
  for (const args of [[], ["a.jsonl", "extra"]]) {
    await assert.rejects(run(args), (error) => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /usage: core-replay\.ts <core-shadow\.jsonl>/);
      return true;
    });
  }
});

// An empty shadow file has no questions to replay: it fails with the count,
// not a JSON.parse crash on the empty string.
test("core-replay reports an empty file as zero questions", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "core-replay-")), "core-shadow.jsonl");
  writeFileSync(file, "\n");
  await assert.rejects(run([file]), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /0 questions/);
    assert.doesNotMatch(error.stderr, /SyntaxError/);
    return true;
  });
});
