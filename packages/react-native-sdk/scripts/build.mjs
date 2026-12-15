import { execSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

rmSync('dist', { recursive: true, force: true });

// One CommonJS file for Metro. The shared core is bundled in; react-native and AsyncStorage stay external.
await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  conditions: ['default'],
  target: 'es2020',
  legalComments: 'none',
  logLevel: 'warning',
  external: ['react-native', '@react-native-async-storage/async-storage'],
  outfile: 'dist/index.js',
});

// Type declarations (they refer to the web SDK core types; see README "Publishing").
writeFileSync('tsconfig.build.json', JSON.stringify({
  extends: './tsconfig.json',
  compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true, outDir: 'dist', rootDir: 'src', sourceMap: false },
  include: ['src/**/*.ts'],
}, null, 2));
try {
  execSync('npx tsc -p tsconfig.build.json', { stdio: 'inherit' });
} finally {
  rmSync('tsconfig.build.json', { force: true });
}
const bytes = readFileSync('dist/index.js');
console.log(`dist/index.js: ${bytes.length} bytes, ${gzipSync(bytes).length} bytes gzipped`);
