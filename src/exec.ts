import { execFile } from 'node:child_process';

export interface ExecOpts {
  /** Kill the child (SIGKILL) and resolve non-zero if it does not exit within this many ms. */
  timeoutMs?: number;
}

export type Exec = (
  args: string[],
  env: Record<string, string>,
  opts?: ExecOpts,
) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * Run `bin` with the given argv. Never throws on a non-zero exit; the code is
 * returned. A spawn failure (binary missing) comes back as code 127; a timeout
 * kills the child and comes back as code 124.
 */
export function execFileExec(bin: string): Exec {
  return (args, env, opts) =>
    new Promise((resolve) => {
      const timeoutMs = opts?.timeoutMs;
      const timed = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
      execFile(
        bin,
        args,
        {
          env: { ...process.env, ...env },
          maxBuffer: 64 * 1024 * 1024,
          ...(timed ? { timeout: timeoutMs, killSignal: 'SIGKILL' } : {}),
        },
        (err, stdout, stderr) => {
          if (!err) return resolve({ code: 0, stdout, stderr });
          if (timed && err.killed) {
            const msg = stderr ? `${stderr.trimEnd()} (timed out after ${timeoutMs}ms)` : `timed out after ${timeoutMs}ms`;
            return resolve({ code: 124, stdout, stderr: msg });
          }
          const code = typeof err.code === 'number' ? err.code : 127;
          resolve({ code, stdout, stderr: stderr || err.message });
        },
      );
    });
}
