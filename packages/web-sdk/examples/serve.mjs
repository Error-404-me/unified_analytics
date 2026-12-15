// Tiny static server for trying the SDK in a real browser. No dependencies.
//   npm run build:sdk            (once, from the project root)
//   node packages/web-sdk/examples/serve.mjs
// then open http://localhost:5173
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const files = {
  '/': [join(here, 'index.html'), 'text/html; charset=utf-8'],
  '/pricing': [join(here, 'index.html'), 'text/html; charset=utf-8'],
  '/about': [join(here, 'index.html'), 'text/html; charset=utf-8'],
  '/ua.min.js': [join(here, '..', 'dist', 'ua.min.js'), 'text/javascript; charset=utf-8'],
};

createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  const entry = files[path];
  if (!entry) {
    res.writeHead(404).end('Not found');
    return;
  }
  try {
    res.writeHead(200, { 'content-type': entry[1], 'cache-control': 'no-store' }).end(await readFile(entry[0]));
  } catch {
    res.writeHead(500).end('Missing file. Did you run "npm run build:sdk"?');
  }
}).listen(5173, () => console.log('Demo site on http://localhost:5173 (Ctrl+C to stop)'));
