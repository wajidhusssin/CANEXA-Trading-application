import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  resolveOwnerCookiePolicy,
  resolveTrustProxySetting,
  validateRequestOrigin,
} from '../server/brokerConnections.ts';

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
      // booting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Isolated test server did not become healthy within ${timeoutMs}ms`);
}

async function spawnServer(params: {
  port: number;
  stateFile: string;
  ownerToken: string;
  bridgeToken: string;
  extraEnv?: Record<string, string>;
}): Promise<ChildProcess> {
  const child = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(params.port),
      NODE_ENV: 'production',
      CABNEXA_STATE_FILE: params.stateFile,
      CABNEXA_OWNER_ACCESS_TOKEN: params.ownerToken,
      EXNESS_MT5_BRIDGE_TOKEN: params.bridgeToken,
      CABNEXA_ALLOWED_ORIGINS: `http://127.0.0.1:${params.port}`,
      CABNEXA_PREVIEW_ORIGINS: '',
      TRUST_PROXY: '',
      APP_URL: '',
      EXNESS_MT5_BRIDGE_URL: '',
      EXNESS_BRIDGE_URL: '',
      OANDA_API_KEY: '',
      OANDA_ACCOUNT_ID: '',
      ...(params.extraEnv ?? {}),
    },
    stdio: 'ignore',
  });
  await waitForHealth(`http://127.0.0.1:${params.port}`);
  return child;
}

async function stopServer(child: ChildProcess | null): Promise<void> {
  if (!child || child.killed) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(undefined);
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });
}

async function run() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabnexa-p1c-'));
  const ownerToken = `test-owner-${crypto.randomBytes(12).toString('hex')}`;
  const bridgeToken = `test-bridge-${crypto.randomBytes(12).toString('hex')}`;

  // Unit tests for proxy setting, cookie policy, and origin helper
  await test('1. resolveTrustProxySetting defaults false, rejects wildcard true, accepts exact hops or IP/CIDR list', () => {
    assert.equal(resolveTrustProxySetting(undefined), false);
    assert.equal(resolveTrustProxySetting(''), false);
    assert.equal(resolveTrustProxySetting('false'), false);
    assert.equal(resolveTrustProxySetting('0'), false);
    assert.equal(resolveTrustProxySetting('true'), false);
    assert.equal(resolveTrustProxySetting('1'), 1);
    assert.equal(resolveTrustProxySetting('2'), 2);
    assert.deepEqual(resolveTrustProxySetting('127.0.0.1, 10.0.0.0/8'), ['127.0.0.1', '10.0.0.0/8']);
  });

  await test('2. resolveOwnerCookiePolicy defaults SameSite=Lax and allows SameSite=None ONLY for explicit HTTPS preview origins', () => {
    const prev = process.env.CABNEXA_PREVIEW_ORIGINS;
    try {
      process.env.CABNEXA_PREVIEW_ORIGINS = 'https://ais-preview.example.run.app,http://insecure.example.com';
      assert.deepEqual(
        resolveOwnerCookiePolicy({ isSecure: true, matchedOrigin: 'https://standalone.example.com' }),
        { secure: true, sameSite: 'Lax' }
      );
      assert.deepEqual(
        resolveOwnerCookiePolicy({ isSecure: true, matchedOrigin: 'https://ais-preview.example.run.app' }),
        { secure: true, sameSite: 'None' }
      );
      // HTTP preview origin is ignored (never gets SameSite=None)
      assert.deepEqual(
        resolveOwnerCookiePolicy({ isSecure: false, matchedOrigin: 'http://insecure.example.com' }),
        { secure: false, sameSite: 'Lax' }
      );
      // Untrusted HTTPS preview origin over insecure transport stays Lax
      assert.deepEqual(
        resolveOwnerCookiePolicy({ isSecure: false, matchedOrigin: 'https://ais-preview.example.run.app' }),
        { secure: false, sameSite: 'Lax' }
      );
    } finally {
      if (prev === undefined) delete process.env.CABNEXA_PREVIEW_ORIGINS;
      else process.env.CABNEXA_PREVIEW_ORIGINS = prev;
    }
  });

  await test('3. validateRequestOrigin accepts trusted Origin/Referer and rejects hostile, null, or spoofed Origin+Referer combos', () => {
    const trusted = new Set(['https://app.example.com']);
    assert.equal(
      validateRequestOrigin({ originHeader: 'https://app.example.com', refererHeader: undefined, trustedOrigins: trusted }).ok,
      true
    );
    assert.equal(
      validateRequestOrigin({ originHeader: undefined, refererHeader: 'https://app.example.com/broker-connections', trustedOrigins: trusted }).ok,
      true
    );
    // Hostile Origin MUST fail even if Referer looks trusted
    assert.equal(
      validateRequestOrigin({ originHeader: 'https://evil.example', refererHeader: 'https://app.example.com/', trustedOrigins: trusted }).ok,
      false
    );
    assert.equal(
      validateRequestOrigin({ originHeader: 'null', refererHeader: undefined, trustedOrigins: trusted }).ok,
      false
    );
    assert.equal(
      validateRequestOrigin({ originHeader: undefined, refererHeader: undefined, trustedOrigins: trusted }).ok,
      false
    );
  });

  // Live Server A: TRUST_PROXY unset (false — local/direct default)
  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const stateA = path.join(tempDir, 'stateA.json');
  let childA: ChildProcess | null = null;

  try {
    childA = await spawnServer({ port: portA, stateFile: stateA, ownerToken, bridgeToken });

    // Legit login to get valid owner cookie
    const loginRes = await fetch(`${baseA}/api/owner/session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseA,
        'X-CABNEXA-CSRF': '1',
      },
      body: JSON.stringify({ token: ownerToken }),
    });
    assert.equal(loginRes.status, 200);
    const loginSetCookie = loginRes.headers.get('set-cookie') || '';
    const cookieA = loginSetCookie.split(';')[0];

    await test('4. Spoofed X-Forwarded-Proto over direct HTTP is ignored (no Secure flag, stays SameSite=Lax)', async () => {
      const r = await fetch(`${baseA}/api/owner/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: baseA,
          'X-CABNEXA-CSRF': '1',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ token: ownerToken }),
      });
      assert.equal(r.status, 200);
      const sc = r.headers.get('set-cookie') || '';
      assert.ok(/httponly/i.test(sc), `Expected HttpOnly, got: ${sc}`);
      assert.ok(/samesite=lax/i.test(sc), `Expected SameSite=Lax, got: ${sc}`);
      assert.ok(!/;\s*secure\b/i.test(sc), `Spoofed X-Forwarded-Proto must NOT set Secure flag: ${sc}`);
    });

    await test('5. Hostile cross-origin logout (JSON & HTML form) is rejected with 403 and session stays active', async () => {
      const rJson = await fetch(`${baseA}/api/owner/logout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieA,
          Origin: 'https://evil.example',
          'X-CABNEXA-CSRF': '1',
        },
        body: '{}',
      });
      assert.equal(rJson.status, 403);

      const rForm = await fetch(`${baseA}/api/owner/logout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: cookieA,
          Origin: 'https://evil.example',
        },
        body: '',
      });
      assert.equal(rForm.status, 403);

      // Owner session MUST remain active
      const stillAuthed = await fetch(`${baseA}/api/broker-connections`, { headers: { Cookie: cookieA } });
      assert.equal(stillAuthed.status, 200);
    });

    await test('6. Hostile cross-origin connect, disconnect, and owner session requests are rejected (403)', async () => {
      const badConnect = await fetch(`${baseA}/api/broker-connections/connect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieA,
          Origin: 'https://evil.example',
          'X-CABNEXA-CSRF': '1',
        },
        body: JSON.stringify({ environment: 'DEMO', login: '123456', password: 'pw', server: 'Exness-MT5Trial' }),
      });
      assert.equal(badConnect.status, 403);

      const badDisconnect = await fetch(`${baseA}/api/broker-connections/disconnect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieA,
          Origin: 'https://evil.example',
          'X-CABNEXA-CSRF': '1',
        },
        body: JSON.stringify({ environment: 'REAL' }),
      });
      assert.equal(badDisconnect.status, 403);

      // Host / X-Forwarded-Host header spoofing cannot whitelist evil.example
      const badHostSpoof = await fetch(`${baseA}/api/owner/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Host: 'evil.example',
          'X-Forwarded-Host': 'evil.example',
          Origin: 'https://evil.example',
          'X-CABNEXA-CSRF': '1',
        },
        body: JSON.stringify({ token: ownerToken }),
      });
      assert.equal(badHostSpoof.status, 403);

      // Missing Origin AND Referer rejected
      const missingOrigin = await fetch(`${baseA}/api/broker-connections/disconnect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieA,
          'X-CABNEXA-CSRF': '1',
        },
        body: JSON.stringify({ environment: 'REAL' }),
      });
      assert.equal(missingOrigin.status, 403);

      // Missing X-CABNEXA-CSRF rejected even with trusted Origin
      const missingCsrf = await fetch(`${baseA}/api/broker-connections/disconnect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieA,
          Origin: baseA,
        },
        body: JSON.stringify({ environment: 'REAL' }),
      });
      assert.equal(missingCsrf.status, 403);

      // Form-encoded request rejected even with trusted Origin & CSRF header
      const formAttempt = await fetch(`${baseA}/api/broker-connections/disconnect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: cookieA,
          Origin: baseA,
          'X-CABNEXA-CSRF': '1',
        },
        body: 'environment=REAL',
      });
      assert.equal(formAttempt.status, 403);
    });

    await test('7. Legitimate trusted-origin Referer fallback and server-to-server Bearer flow succeed; REAL stays LOCKED', async () => {
      // Referer fallback when Origin omitted
      const refOk = await fetch(`${baseA}/api/broker-connections/disconnect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieA,
          Referer: `${baseA}/broker-connections`,
          'X-CABNEXA-CSRF': '1',
        },
        body: JSON.stringify({ environment: 'REAL' }),
      });
      assert.equal(refOk.status, 200);

      // Non-browser server-to-server Bearer auth skips browser CSRF headers safely
      const bearerOk = await fetch(`${baseA}/api/broker-connections/disconnect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({ environment: 'REAL' }),
      });
      assert.equal(bearerOk.status, 200);

      // Confirm REAL remains LOCKED and trading authorization DISABLED
      const stRes = await fetch(`${baseA}/api/state`);
      const stJson = (await stRes.json()) as {
        environmentControls: { realStatus: string; realTradingAuthorized: boolean };
      };
      assert.equal(stJson.environmentControls.realStatus, 'LOCKED');
      assert.equal(stJson.environmentControls.realTradingAuthorized, false);
    });

    await test('8. With TRUST_PROXY disabled, spoofed X-Forwarded-For cannot bypass per-IP owner login limit (429 at req #11)', async () => {
      const statuses: number[] = [];
      for (let i = 1; i <= 12; i += 1) {
        const r = await fetch(`${baseA}/api/owner/session`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: baseA,
            'X-CABNEXA-CSRF': '1',
            'X-Forwarded-For': `203.0.113.${i}`,
          },
          body: JSON.stringify({ token: 'wrong-token' }),
        });
        statuses.push(r.status);
      }
      assert.ok(statuses.includes(429), `Expected 429 despite rotating X-Forwarded-For, got: ${statuses.join(',')}`);
    });
  } finally {
    await stopServer(childA);
  }

  // Live Server B: TRUST_PROXY=1 + explicit preview origin (tests verified GFE proxy hop + global login ceiling + preview SameSite=None; Secure)
  const portB = await getFreePort();
  const baseB = `http://127.0.0.1:${portB}`;
  const previewOrigin = 'https://ais-preview-test.europe-west3.run.app';
  const stateB = path.join(tempDir, 'stateB.json');
  let childB: ChildProcess | null = null;

  try {
    childB = await spawnServer({
      port: portB,
      stateFile: stateB,
      ownerToken,
      bridgeToken,
      extraEnv: {
        TRUST_PROXY: '1',
        CABNEXA_PREVIEW_ORIGINS: previewOrigin,
      },
    });

    await test('9. With TRUST_PROXY=1, explicit HTTPS preview origin receives SameSite=None; Secure while standalone origin stays SameSite=Lax', async () => {
      const standalone = await fetch(`${baseB}/api/owner/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: baseB,
          'X-CABNEXA-CSRF': '1',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ token: ownerToken }),
      });
      assert.equal(standalone.status, 200);
      const scStandalone = standalone.headers.get('set-cookie') || '';
      assert.ok(/samesite=lax/i.test(scStandalone), `Standalone origin must stay SameSite=Lax: ${scStandalone}`);
      assert.ok(/;\s*secure\b/i.test(scStandalone), `Trusted 1-hop req.secure should set Secure: ${scStandalone}`);

      const preview = await fetch(`${baseB}/api/owner/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: previewOrigin,
          'X-CABNEXA-CSRF': '1',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ token: ownerToken }),
      });
      assert.equal(preview.status, 200);
      const scPreview = preview.headers.get('set-cookie') || '';
      assert.ok(/samesite=none/i.test(scPreview), `Explicit preview origin should get SameSite=None: ${scPreview}`);
      assert.ok(/;\s*secure\b/i.test(scPreview), `Explicit preview origin must have Secure: ${scPreview}`);
    });

    await test('10. Global owner-login rate-limit ceiling (25/60s) blocks rotating X-Forwarded-For even when TRUST_PROXY=1', async () => {
      const statuses: number[] = [];
      for (let i = 1; i <= 28; i += 1) {
        const r = await fetch(`${baseB}/api/owner/session`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: baseB,
            'X-CABNEXA-CSRF': '1',
            'X-Forwarded-For': `198.51.100.${i}`,
          },
          body: JSON.stringify({ token: 'wrong-token' }),
        });
        statuses.push(r.status);
      }
      const count429 = statuses.filter((s) => s === 429).length;
      assert.ok(count429 >= 3, `Expected global 429 ceiling to trigger after 25 requests across rotating IPs, got: ${statuses.join(',')}`);
    });
  } finally {
    await stopServer(childB);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }

  console.log(`\nMT5 Phase 1C CSRF & Proxy Security Tests Summary: ${passed}/${passed + failed} passed.`);
  if (failed > 0) process.exit(1);
}

void run();
