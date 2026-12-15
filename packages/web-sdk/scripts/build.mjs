import { execSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

rmSync('dist', { recursive: true, force: true });

const common = { bundle: true, target: 'es2020', legalComments: 'none', logLevel: 'warning' };

// 1) ES module for bundlers (import { init } from '@unified-analytics/web-sdk')
await build({ ...common, entryPoints: ['src/index.ts'], format: 'esm', outfile: 'dist/index.js' });

// 2) One-file <script> build exposing window.UnifiedAnalytics
await build({
  ...common,
  entryPoints: ['src/script.ts'],
  format: 'iife',
  globalName: 'UnifiedAnalytics',
  minify: true,
  outfile: 'dist/ua.min.js',
});

// 3) Type declarations
execSync('npx tsc -p tsconfig.build.json', { stdio: 'inherit' });

const bytes = readFileSync('dist/ua.min.js');
console.log(`dist/ua.min.js: ${bytes.length} bytes, ${gzipSync(bytes).length} bytes gzipped`);
