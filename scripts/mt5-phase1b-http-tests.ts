import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`[FAIL] ${name}:`, err instanceof Error ? err.message : err);
  }
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Could not bind ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Isolated test server did not become healthy within ${timeoutMs}ms`);
}

function sendRawHttpRequest(params: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  rawBody?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: params.port,
        path: params.path,
        method: params.method ?? 'POST',
        headers: params.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (params.rawBody !== undefined) {
      req.write(params.rawBody);
    }
    req.end();
  });
}

async function run() {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabnexa-p1b-http-'));
  const tempStateFile = path.join(tempDir, 'state.json');

  // Temporary test-only tokens (never production secrets)
  const testBridgeToken = `test-bridge-${crypto.randomBytes(12).toString('hex')}`;
  const testOwnerToken = `test-owner-${crypto.randomBytes(12).toString('hex')}`;

  // Build isolated production-mode env (skips Vite dev middleware, uses temp state file)
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    NODE_ENV: 'production',
    CABNEXA_STATE_FILE: tempStateFile,
    CABNEXA_ALLOWED_ORIGINS: baseUrl,
    EXNESS_MT5_BRIDGE_TOKEN: testBridgeToken,
    CABNEXA_OWNER_ACCESS_TOKEN: testOwnerToken,
    EXNESS_MT5_BRIDGE_URL: '',
    EXNESS_BRIDGE_URL: '',
    OANDA_API_KEY: '',
    OANDA_ACCOUNT_ID: '',
  };

  let child: ChildProcess | null = null;
  let serverLogs = '';

  try {
    child = spawn('npx', ['tsx', 'server.ts'], {
      cwd: process.cwd(),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d) => {
      serverLogs += String(d);
    });
    child.stderr?.on('data', (d) => {
      serverLogs += String(d);
    });

    await waitForHealth(baseUrl);

    // 1. Owner-only protection on /api/broker-connections*
    await test('1. Owner routes reject missing auth (401), body flags (401), and wrong token (403)', async () => {
      const r1 = await fetch(`${baseUrl}/api/broker-connections`);
      assert.equal(r1.status, 401);

      const r2 = await fetch(`${baseUrl}/api/broker-connections/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          environment: 'DEMO',
          login: '12345678',
          password: 'pw',
          server: 'Exness-MT5Trial',
          ownerConfirmed: true,
          ownerIdentity: 'OWNER',
        }),
      });
      assert.equal(r2.status, 401);

      const r3 = await fetch(`${baseUrl}/api/broker-connections/disconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ environment: 'DEMO', ownerConfirmed: true }),
      });
      assert.equal(r3.status, 401);

      const r4 = await fetch(`${baseUrl}/api/broker-connections`, {
        headers: { Authorization: 'Bearer wrong-owner-token' },
      });
      assert.equal(r4.status, 403);
    });

    // 2. Valid owner Bearer + HttpOnly session cookie login/logout lifecycle (with CSRF headers)
    await test('2. Owner auth accepts valid Bearer token and HttpOnly session cookie, and logout invalidates cookie', async () => {
      const bearerRes = await fetch(`${baseUrl}/api/broker-connections`, {
        headers: { Authorization: `Bearer ${testOwnerToken}` },
      });
      assert.equal(bearerRes.status, 200);
      const bearerJson = (await bearerRes.json()) as { demo: { status: string }; real: { status: string } };
      assert.equal(bearerJson.demo.status, 'DISCONNECTED');
      assert.equal(bearerJson.real.status, 'DISCONNECTED');

      const loginBad = await fetch(`${baseUrl}/api/owner/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: baseUrl,
          'X-CABNEXA-CSRF': '1',
        },
        body: JSON.stringify({ token: 'wrong-token' }),
      });
      assert.equal(loginBad.status, 403);

      const loginOk = await fetch(`${baseUrl}/api/owner/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: baseUrl,
          'X-CABNEXA-CSRF': '1',
        },
        body: JSON.stringify({ token: testOwnerToken }),
      });
      assert.equal(loginOk.status, 200);
      const setCookie = loginOk.headers.get('set-cookie') || '';
      assert.ok(setCookie.includes('cabnexa_owner_session='), 'Expected HttpOnly owner session cookie');
      assert.ok(/httponly/i.test(setCookie), 'Expected HttpOnly attribute');
      assert.ok(/samesite=lax/i.test(setCookie), 'Expected SameSite=Lax on standalone origin');
      const cookiePair = setCookie.split(';')[0];

      const authedGet = await fetch(`${baseUrl}/api/broker-connections`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(authedGet.status, 200);

      // Disconnect works with valid owner cookie + CSRF headers (and keeps REAL locked)
      const discRes = await fetch(`${baseUrl}/api/broker-connections/disconnect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookiePair,
          Origin: baseUrl,
          'X-CABNEXA-CSRF': '1',
        },
        body: JSON.stringify({ environment: 'REAL' }),
      });
      assert.equal(discRes.status, 200);

      // Logout invalidates the session cookie
      const logoutRes = await fetch(`${baseUrl}/api/owner/logout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookiePair,
          Origin: baseUrl,
          'X-CABNEXA-CSRF': '1',
        },
        body: '{}',
      });
      assert.equal(logoutRes.status, 200);

      const afterLogout = await fetch(`${baseUrl}/api/broker-connections`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(afterLogout.status, 401);
    });

    // 3. Bridge ingest-tick: Missing token (401) and Incorrect token (403)
    await test('3. /api/broker/ingest-tick returns 401 for missing token and 403 for wrong token', async () => {
      const noToken = await fetch(`${baseUrl}/api/broker/ingest-tick`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ environment: 'DEMO' }),
      });
      assert.equal(noToken.status, 401);

      const badToken = await fetch(`${baseUrl}/api/broker/ingest-tick`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer wrong-bridge-token',
        },
        body: JSON.stringify({ environment: 'DEMO' }),
      });
      assert.equal(badToken.status, 403);
    });

    // 4. Bridge ingest-tick: Correct token proceeds to validation (missing env 400, REAL 403, invalid session 403)
    await test('4. /api/broker/ingest-tick with valid token enforces env=400, REAL=403, invalid session=403', async () => {
      const missingEnv = await fetch(`${baseUrl}/api/broker/ingest-tick`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${testBridgeToken}`,
        },
        body: JSON.stringify({
          sessionId: 'no-such-session',
          instrumentId: 'inst-gold',
          bid: 2650,
          ask: 2650.2,
          sourceTimestampMs: Date.now(),
        }),
      });
      assert.equal(missingEnv.status, 400);

      const realEnv = await fetch(`${baseUrl}/api/broker/ingest-tick`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${testBridgeToken}`,
        },
        body: JSON.stringify({
          environment: 'REAL',
          sessionId: 'no-such-session',
          instrumentId: 'inst-gold',
          bid: 2650,
          ask: 2650.2,
          sourceTimestampMs: Date.now(),
        }),
      });
      assert.equal(realEnv.status, 403);

      const invalidSession = await fetch(`${baseUrl}/api/broker/ingest-tick`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${testBridgeToken}`,
        },
        body: JSON.stringify({
          environment: 'DEMO',
          sessionId: 'invalid-session-id',
          instrumentId: 'inst-gold',
          bid: 2650,
          ask: 2650.2,
          sourceTimestampMs: Date.now(),
        }),
      });
      assert.equal(invalidSession.status, 403);
    });

    // 5. Malformed JSON (400 JSON, no HTML stack trace)
    await test('5. /api/broker/ingest-tick rejects malformed JSON with clean 400 JSON response', async () => {
      const res = await sendRawHttpRequest({
        port,
        path: '/api/broker/ingest-tick',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${testBridgeToken}`,
          'Content-Length': String(Buffer.byteLength('{invalid json')),
        },
        rawBody: '{invalid json',
      });
      assert.equal(res.status, 400);
      assert.ok((res.headers['content-type'] || '').includes('application/json'));
      const parsed = JSON.parse(res.body) as { error?: string };
      assert.ok(parsed.error && !parsed.error.includes('SyntaxError:'));
    });

    // 6. Payload exceeding 16 KB (413 JSON, no HTML stack trace)
    await test('6. /api/broker/ingest-tick rejects payload > 16 KB with clean 413 JSON response', async () => {
      const oversized = JSON.stringify({ environment: 'DEMO', pad: 'x'.repeat(20_000) });
      const res = await sendRawHttpRequest({
        port,
        path: '/api/broker/ingest-tick',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${testBridgeToken}`,
          'Content-Length': String(Buffer.byteLength(oversized)),
        },
        rawBody: oversized,
      });
      assert.equal(res.status, 413);
      assert.ok((res.headers['content-type'] || '').includes('application/json'));
      const parsed = JSON.parse(res.body) as { error?: string };
      assert.ok(parsed.error);
    });

    // 7. Heartbeat rate limit threshold (429 after 12 requests within 10s)
    await test('7. /api/broker/heartbeat enforces rate limit (429 after 12 requests in 10s)', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 15; i += 1) {
        const res = await fetch(`${baseUrl}/api/broker/heartbeat`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${testBridgeToken}`,
          },
          body: JSON.stringify({
            environment: 'DEMO',
            sessionId: 'rate-test-sess',
            timestampMs: Date.now(),
          }),
        });
        statuses.push(res.status);
      }
      assert.ok(statuses.slice(0, 12).every((s) => s === 403), `Expected first 12 to reach session validation (403), got ${statuses.join(',')}`);
      assert.ok(statuses.slice(12).includes(429), `Expected 429 after limit, got ${statuses.join(',')}`);
    });

    // 8. Bridge heartbeat auth mirrors ingest-tick (401 missing, 403 wrong)
    await test('8. /api/broker/heartbeat returns 401 for missing token and 403 for wrong token', async () => {
      const noTok = await fetch(`${baseUrl}/api/broker/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ environment: 'DEMO' }),
      });
      assert.equal(noTok.status, 401);

      const wrongTok = await fetch(`${baseUrl}/api/broker/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' },
        body: JSON.stringify({ environment: 'DEMO' }),
      });
      assert.equal(wrongTok.status, 403);
    });

    // 9. Malformed percent-encoded owner cookie fails closed with 401 (never 500 URIError)
    await test('9. Malformed percent-encoded owner session cookie returns 401 (not 500)', async () => {
      const res = await fetch(`${baseUrl}/api/broker-connections`, {
        headers: { Cookie: 'cabnexa_owner_session=%E0%A4%A' },
      });
      assert.equal(res.status, 401);
    });

    // 10. Direct /api/broker/ingest-tick rate limit threshold (600 req / 10s -> 429)
    await test('10. /api/broker/ingest-tick enforces rate limit (429 after 600 requests in 10s)', async () => {
      let saw429 = false;
      const bodyStr = JSON.stringify({
        environment: 'DEMO',
        sessionId: 'rate-limit-check',
        instrumentId: 'inst-gold',
        bid: 2650,
        ask: 2650.2,
        sourceTimestampMs: Date.now(),
      });
      // Send in small concurrent batches so all 610 complete well within the 10s window
      const total = 610;
      const batchSize = 25;
      let count403 = 0;
      let count429 = 0;
      for (let i = 0; i < total; i += batchSize) {
        const chunk = Array.from({ length: Math.min(batchSize, total - i) }, () =>
          fetch(`${baseUrl}/api/broker/ingest-tick`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${testBridgeToken}`,
            },
            body: bodyStr,
          }).then((r) => r.status)
        );
        const statuses = await Promise.all(chunk);
        for (const s of statuses) {
          if (s === 403) count403 += 1;
          if (s === 429) {
            count429 += 1;
            saw429 = true;
          }
        }
      }
      assert.ok(count403 >= 595, `Expected ~600 requests to hit session check (403), got ${count403}`);
      assert.ok(saw429 && count429 >= 1, `Expected 429 responses after 600/10s limit, got ${count429}`);
    });
  } finally {
    if (child && !child.killed) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child?.kill('SIGKILL');
          resolve(undefined);
        }, 3000);
        child?.once('exit', () => {
          clearTimeout(timer);
          resolve(undefined);
        });
      });
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }

  console.log(`\nMT5 Phase 1B HTTP Security Tests Summary: ${passed}/${passed + failed} passed.`);
  if (failed > 0) {
    if (serverLogs) console.error('Isolated server logs:\n', serverLogs.slice(-1500));
    process.exit(1);
  }
}

void run();
