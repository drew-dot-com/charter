/**
 * Reading a Rattle crate from a folder, for `charter rent --rattle` and charter-mcp. src/rattle-dir.ts and
 * mcp/src/rattle-dir.ts are the same file, since charter-mcp is its own package; a test keeps them equal.
 */
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { crateProblem, MAX_RATTLE_BYTES } from './rattle-crate.js';

const FOLDERS = ['src', 'specs', 'proofs', 'lemmas'];
const CODE = /\.(?:rt|rs|antt)$/;

export interface Crate {
  files: Record<string, string>;
  /** What the folder also holds and the job is not sent: build files, notes and the like. Hidden files are not named. */
  skipped: string[];
}

/**
 * The crate in `dir`, or an error that says what is wrong with it. Only code and proofs in their own folders are read.
 * One of those under a name the job refuses is an error and not left out, as the build would fail without it, after
 * payment. Nothing is read through a symlink, so a crate cannot send a file from elsewhere on this machine.
 */
export function readCrate(dir: string): Crate {
  const top = statSync(dir, { throwIfNoEntry: false });
  if (!top) throw new Error(`there is no folder ${dir}`);
  if (!top.isDirectory()) throw new Error(`${dir} is not a folder: name the crate's own folder, the one with src/ in it`);
  const files: Record<string, string> = {};
  const skipped: string[] = [];
  let total = 0;
  let seen = 0;
  const walk = (path: string): void => {
    for (const name of readdirSync(join(dir, path)).sort()) {
      // A crate is at most 64 files six folders deep; a folder holding far more than that (a vendor tree
      // under src/) is not walked whole or named entry by entry in what was left out.
      if (++seen > 4096) throw new Error(`${dir} holds over 4096 entries: name the crate's own folder`);
      if (name.startsWith('.')) continue;
      const rel = path ? `${path}/${name}` : name;
      if (!path && !FOLDERS.includes(name)) {
        skipped.push(rel);
        continue;
      }
      const at = join(dir, rel);
      const s = lstatSync(at);
      if (s.isSymbolicLink()) throw new Error(`${rel} is a symlink, which is not followed: put the file itself in the crate`);
      if (s.isDirectory()) {
        if (rel.split('/').length > 7) throw new Error(`${rel} is over six folders deep, which is deeper than a Rattle crate goes`);
        walk(rel);
      }
      else if (!path || !s.isFile() || !CODE.test(name)) skipped.push(rel);
      else {
        total += s.size;
        if (total > MAX_RATTLE_BYTES) throw new Error(`the crate is over ${MAX_RATTLE_BYTES} bytes at ${rel}; the most is ${MAX_RATTLE_BYTES}`);
        try {
          files[rel] = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(at));
        } catch (e) {
          if (e instanceof TypeError) throw new Error(`${rel} is not UTF-8 text`);
          throw e;
        }
      }
    }
  };
  walk('');
  const problem = Object.keys(files).length === 0 ? 'the crate needs one root: src/main.rt or src/main.rs' : crateProblem(files);
  if (problem) throw new Error(problem);
  return { files, skipped };
}
