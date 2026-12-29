// Builds the /rattle page. Its readers are mostly agents that run no JavaScript, so the whole list is written into
// the HTML here: the rows from docs/rattle-checks.json and the binary's commit from core/bin/built.json.
// The same rows are copied beside it, to be served at /v1/rattle-checks.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

export async function buildRattlePage(root, out) {
  const rowsFile = join(root, 'docs', 'rattle-checks.json');
  const built = JSON.parse(readFileSync(join(root, 'core', 'bin', 'built.json'), 'utf8'));
  if (!/^[0-9a-f]{40}$/.test(built.rattle)) throw new Error('core/bin/built.json: rattle is not a commit hash');
  // web/rattle.ts is TypeScript and this script runs under plain node: bundle it in memory and import that.
  const bundle = await build({ entryPoints: [join(root, 'web', 'rattle.ts')], bundle: true, write: false, format: 'esm', platform: 'node' });
  const { renderChecks } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
  const shell = readFileSync(join(root, 'web', 'rattle.html'), 'utf8');
  if (!shell.includes('<!--checks-->')) throw new Error('web/rattle.html: no <!--checks--> to fill');
  const checks = renderChecks(JSON.parse(readFileSync(rowsFile, 'utf8')), built.rattle);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'rattle.html'), shell.replace('<!--checks-->', () => checks));
  copyFileSync(rowsFile, join(out, 'rattle-checks.json'));
}
