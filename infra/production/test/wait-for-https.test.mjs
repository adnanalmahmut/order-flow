import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../deploy/wait-for-https.sh', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'orderflow-wait-https-'));
const host = 'api.example.test';
const openssl = (...args) => {
  const result = spawnSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  assert.equal(result.status, 0, result.stderr?.toString());
};

// A trusted CA with a leaf for the host, and a second CA nobody trusts.
for (const name of ['trusted', 'untrusted']) {
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${name} CA`,
    '-keyout', join(dir, `${name}-ca.key`), '-out', join(dir, `${name}-ca.crt`));
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${host}`,
    '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.csr`));
  writeFileSync(join(dir, 'san.ext'), `subjectAltName=DNS:${host}\n`);
  openssl('x509', '-req', '-in', join(dir, `${name}.csr`), '-days', '1',
    '-CA', join(dir, `${name}-ca.crt`), '-CAkey', join(dir, `${name}-ca.key`), '-CAcreateserial',
    '-extfile', join(dir, 'san.ext'), '-out', join(dir, `${name}.crt`));
}

async function freePort() {
  const server = createNetServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  return port;
}

function serve(name, port) {
  const server = createServer(
    { key: readFileSync(join(dir, `${name}.key`)), cert: readFileSync(join(dir, `${name}.crt`)) },
    (_request, response) => response.end('ok'),
  );
  server.listen(port, '127.0.0.1');
  return server;
}

function wait(port, timeout, ...rest) {
  const child = spawn('bash', [script, host, String(port), '127.0.0.1', String(timeout), ...rest]);
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  return once(child, 'exit').then(([code]) => ({ code, stderr }));
}

test('waits for HTTPS that becomes available after a delay', async () => {
  const port = await freePort();
  const pending = wait(port, 30, '/api/health/ready', join(dir, 'trusted-ca.crt'));
  let server;
  const late = setTimeout(() => { server = serve('trusted', port); }, 3000);
  const { code, stderr } = await pending;
  clearTimeout(late);
  server?.close();
  assert.equal(code, 0, stderr);
  assert.match(stderr, /ready after \d+s/);
});

test('never accepts an untrusted certificate and reports the TLS error at the bound', async () => {
  const port = await freePort();
  const server = serve('untrusted', port);
  const { code, stderr } = await wait(port, 4, '/api/health/ready', join(dir, 'trusted-ca.crt'));
  server.close();
  assert.equal(code, 1);
  assert.match(stderr, /not ready within 4s/);
  assert.match(stderr, /certificate/i);
});

test('fails at the bound when nothing listens', async () => {
  const port = await freePort();
  const { code, stderr } = await wait(port, 3, '/api/health/ready');
  assert.equal(code, 1);
  assert.match(stderr, /not ready within 3s after \d+ attempts; last error: curl/);
});

test('rejects invalid arguments', async () => {
  for (const args of [['bad host', '443', '127.0.0.1', '5', '/'], [host, '443', '127.0.0.1', '0', '/'],
    [host, '443', '127.0.0.1', '5', 'no-slash']]) {
    const result = spawnSync('bash', [script, ...args]);
    assert.equal(result.status, 2);
  }
});
