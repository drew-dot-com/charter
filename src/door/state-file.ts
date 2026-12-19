import { copyFileSync, readFileSync, renameSync } from 'node:fs';

/**
 * The door's small state files (residents.json, web-blocks.json) are read on every use, so a torn
 * write, a disk error or a hand edit meets every reader at once. A file that exists but does not
 * parse, or parses to the wrong shape, follows the rule the social and resident state files already
 * keep: it is never silently read as empty and never surfaces as a raw parse error. It is set aside
 * as `<file>.corrupt-<ms>` for the operator and named in the error or the log, and the store takes
 * the safe side for what empty would do — start empty only where the contents can be made again,
 * refuse where empty would lift a protection.
 */

/** A state file that exists but cannot be trusted; the message names the file. */
export class CorruptStateFile extends Error {
  constructor(
    readonly file: string,
    why: string,
  ) {
    super(`${file} is corrupt (${why}); fix or remove it — a copy is kept beside it as ${file}.corrupt-<ms>`);
    this.name = 'CorruptStateFile';
  }
}

/** The file's text, or undefined when it does not exist. Any other read error propagates. */
export function readStateText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/** The file parsed as JSON, or CorruptStateFile naming the file instead of a raw SyntaxError. */
export function parseStateJson(file: string, raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (e) {
    throw new CorruptStateFile(file, e instanceof Error ? e.message : String(e));
  }
}

/** Move the corrupt file aside as `<file>.corrupt-<ms>` (best effort): the aside path, or undefined. */
export function setAsideCorrupt(file: string, now = Date.now()): string | undefined {
  const aside = `${file}.corrupt-${now}`;
  try {
    renameSync(file, aside);
    return aside;
  } catch {
    return undefined;
  }
}

/**
 * Copy the corrupt file aside as `<file>.corrupt-<ms>` (best effort), leaving it in place so a
 * restart re-detects it instead of starting from an empty file.
 */
export function copyAsideCorrupt(file: string, now = Date.now()): string | undefined {
  const aside = `${file}.corrupt-${now}`;
  try {
    copyFileSync(file, aside);
    return aside;
  } catch {
    return undefined;
  }
}
