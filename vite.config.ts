import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { defineConfig } from 'vite';
import pkg from './package.json' with { type: 'json' };

function buildRevision() {
  const revision = process.env.NOOKFRAME_BUILD_REVISION;
  if (revision) return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(revision) ? revision : '';
  if (!existsSync('.git')) return '';
  try {
    return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return ''; }
}

export default defineConfig({
  root: 'web',
  define: { __NOOKFRAME_BUILD__: JSON.stringify({ version: pkg.version, revision: buildRevision() }) },
  build: { outDir: '../dist/web', emptyOutDir: true },
});
