// Run after npm run build: node tests/auth-routing.cjs
// Uses only a local synthetic Trainer API. No production accounts or data.
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');

const cwd = path.resolve(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const close = server => new Promise(resolve => server.close(resolve));

async function main() {
  const calls = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      calls.push({ method: req.method, path: req.url, body: Buffer.concat(chunks).toString(), cookie: req.headers.cookie });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/auth/me') {
        res.statusCode = req.headers.cookie ? 200 : 401;
        res.end(JSON.stringify(req.headers.cookie ? { email: 'qa@example.invalid' } : { detail: 'NOT_AUTHENTICATED' }));
      } else if (req.url === '/auth/login') {
        res.setHeader('set-cookie', 'trainer_auth=synthetic; Path=/; HttpOnly');
        res.end('{"status":"ok"}');
      } else if (req.url === '/classes') {
        res.end('[{"id":"synthetic","name":"Synthetic"}]');
      } else if (req.url === '/dam/collection-code?collection_name=synthetic-check') {
        res.end('{"code":"synthetic"}');
      } else if (req.url === '/auth/register') {
        res.end('{"status":"pending"}');
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });

  const upstreamPort = await listen(upstream);
  const reservation = http.createServer();
  const frontendPort = await listen(reservation);
  await close(reservation);
  const next = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-p', String(frontendPort), '-H', '127.0.0.1'], {
    cwd,
    env: { ...process.env, TRAINER_API_BASE: 'http://127.0.0.1:' + upstreamPort, NEXT_TELEMETRY_DISABLED: '1' },
    stdio: 'ignore',
  });

  try {
    const base = 'http://127.0.0.1:' + frontendPort;
    let res;
    for (let i = 0; i < 60; i++) {
      try { res = await fetch(base + '/'); if (res.ok) break; } catch {}
      if (next.exitCode !== null) break;
      await delay(250);
    }
    assert.ok(res?.ok, 'built Dashboard responds');
    const html = await res.text();
    assert.match(html, /Checking access/);
    const scripts = [...html.matchAll(/src="([^" ]+\.js)"/g)].map(match => match[1]).filter(p => p.startsWith('/_next/'));
    const bundles = await Promise.all(scripts.map(async p => (await fetch(base + p)).text()));
    const gate = bundles.find(s => s.includes('Sign-in service is not reachable.'));
    assert.ok(gate, 'AccessGate is in the production client bundle');
    assert.ok(gate.includes('/hub/trainer'), 'AccessGate uses the hub proxy');
    assert.ok(!gate.includes('/api/trainer/auth/me'), 'AccessGate does not use the inference API route');

    res = await fetch(base + '/scanner');
    assert.equal(res.status, 200);
    const scannerHtml = await res.text();
    const scannerScripts = [...scannerHtml.matchAll(/src="([^" ]+\.js)"/g)].map(match => match[1]).filter(p => p.startsWith('/_next/'));
    const scannerBundles = await Promise.all(scannerScripts.map(async p => (await fetch(base + p)).text()));
    const scanner = scannerBundles.find(s => s.includes('trainer_classes_load_failed'));
    assert.ok(scanner, 'Scanner is in the production client bundle');
    assert.ok(scanner.includes('HUB_TRAINER_API_PREFIX') && scanner.includes('/dam/collection-code') && scannerBundles.some(s => s.includes('/hub/trainer')), 'Scanner uses the shared hub proxy');
    assert.ok(!scanner.includes('/api/trainer/classes') && !scanner.includes('/api/trainer/dam/collection-code'), 'Scanner avoids inference API route');

    res = await fetch(base + '/hub/trainer/auth/me');
    assert.equal(res.status, 401);
    const credentials = { email: 'qa@example.invalid', password: 'synthetic-only' };
    const post = (route, body) => fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    res = await post('/hub/trainer/auth/login', credentials);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('set-cookie'), /trainer_auth=synthetic/);
    res = await fetch(base + '/hub/trainer/auth/me', { headers: { cookie: 'trainer_auth=synthetic' } });
    assert.equal(res.status, 200);
    res = await post('/hub/trainer/auth/register', { ...credentials, username: 'qa' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'pending');
    res = await fetch(base + '/hub/trainer/classes');
    assert.equal(res.status, 200);
    res = await fetch(base + '/hub/trainer/dam/collection-code?collection_name=synthetic-check');
    assert.equal(res.status, 200);
    assert.deepEqual(calls.map(c => [c.method, c.path]), [
      ['GET', '/auth/me'], ['POST', '/auth/login'], ['GET', '/auth/me'], ['POST', '/auth/register'],
      ['GET', '/classes'], ['GET', '/dam/collection-code?collection_name=synthetic-check'],
    ]);
    assert.deepEqual(JSON.parse(calls[1].body), credentials);
    assert.equal(calls[2].cookie, 'trainer_auth=synthetic');
    console.log('PASS: production Dashboard uses the hub proxy; session, login cookies, and pending registration work; Scanner lookups reach Trainer.');
  } finally {
    next.kill();
    await close(upstream);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
