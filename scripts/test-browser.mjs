// SPDX-License-Identifier: MPL-2.0
// Browser integration checks against the actual SVG walker and HarfBuzz bridge.
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, extname } from 'node:path';
import { spawn } from 'node:child_process';
import config from '../vite.config.ts';

const dir = await mkdtemp(join(tmpdir(), 'lolly-browser-test-'));
const fontPath = resolve(process.env.LOLLY_DIR ?? '../lolly', 'brands/lolly-demo/catalog/fonts/SUSE-Variable.ttf');
const profilePath = resolve(process.env.LOLLY_DIR ?? '../lolly', 'packages/node-shell/icc/craft-coated-fogra39.icc');
const html = '<!doctype html><meta charset="utf-8"><pre id="result">PENDING</pre><script type="module" src="/bundle.js"></script>';
const mime = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.ttf': 'font/ttf' };
let server;
let child;
let report;
const reportPromise = new Promise((ok) => { report = ok; });
try {
  await build({
    entryPoints: ['tests/browser-entry.ts'], outdir: dir, entryNames: 'bundle',
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022',
    alias: config.resolve.alias, loader: { '.wasm': 'file' }, external: ['module'], logLevel: 'warning',
  });
  server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (path === '/result' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        res.writeHead(204); res.end();
        report(body);
        return;
      }
      if (path === '/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(html); return; }
      const fixture = resolve('tests/fixtures/DejaVuSansMono.ttf');
      const harfbuzz = resolve('node_modules/harfbuzzjs/dist/harfbuzz.wasm');
      const file = path === '/test-font/SUSE-Variable.ttf' ? fontPath
        : path === '/test-font/DejaVuSansMono.ttf' ? fixture
        : path === '/test-profile/example.icc' ? profilePath
        : path === '/harfbuzz.wasm' ? harfbuzz : join(dir, path.replace(/^\/+/, ''));
      if (file !== fontPath && file !== fixture && file !== profilePath && file !== harfbuzz && !file.startsWith(`${dir}/`)) throw new Error('Bad path');
      const bytes = await readFile(file);
      res.writeHead(200, { 'content-type': mime[extname(file)] ?? 'application/octet-stream' });
      res.end(bytes);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
  const port = server.address().port;
  const browser = process.env.CHROME_BIN || 'google-chrome';
  const browserFailure = new Promise((_, fail) => {
    child = spawn(browser, [
      '--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
      `--user-data-dir=${join(dir, 'chrome-profile')}`, `http://127.0.0.1:${port}/`,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stdout.resume();
    child.stderr.on('data', (b) => { stderr += b; });
    child.on('error', fail);
    child.on('close', (code) => fail(new Error(`Chrome exited before reporting tests (${code}): ${stderr.slice(-1000)}`)));
  });
  let timer;
  const timeout = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('Browser test timed out')), 120000); });
  const result = await Promise.race([reportPromise, browserFailure, timeout]).finally(() => clearTimeout(timer));
  if (result !== 'PASS browser regressions') throw new Error(`Browser checks failed: ${result}`);
  console.log('Browser regressions passed.');
} finally {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await new Promise((ok) => child.once('close', ok));
  }
  if (server) { server.closeAllConnections(); await new Promise((ok) => server.close(ok)); }
  await rm(dir, { recursive: true, force: true });
}
