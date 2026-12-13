#!/usr/bin/env node
/**
 * Builds the connector into one file, dist/coroid-connector.mjs: its source
 * and smol-toml, the TOML parser it reads Codex's configuration with (its
 * BSD-3-Clause notice is kept at the end of the file). The adapters it
 * installs on request are not bundled.
 * The public repository's release builds with this script, and CoRoid's own
 * repository builds the same bytes with it.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The connector as one ES module for Node 20 or newer. */
export async function buildConnector() {
  const built = await build({
    absWorkingDir: root,
    entryPoints: ['src/main.ts'],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    write: false,
    legalComments: 'eof',
    banner: { js: '#!/usr/bin/env node' },
  });
  // esbuild names each bundled module in a comment, by its path from here. In
  // CoRoid's repository npm hoists smol-toml two directories up; the comment
  // names it from its node_modules, as the public repository has it, so both
  // build the same bytes wherever the package is installed.
  const text = Buffer.from(built.outputFiles[0].contents)
    .toString('utf8')
    .replace(/^\/\/ (?:[^\n]*\/)?node_modules\//gm, '// node_modules/');
  return Buffer.from(text, 'utf8');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = join(root, 'dist', 'coroid-connector.mjs');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, await buildConnector(), { mode: 0o755 });
  console.info(`Wrote ${file}`);
}
