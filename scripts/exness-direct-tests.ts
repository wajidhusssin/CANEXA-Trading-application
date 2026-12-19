import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type tls from 'node:tls';
import {
  __testOnlyPinnedHttpsGet,
  base64UrlEncodeNoPad,
  buildExnessSignedHeaders,
  buildExnessTransportHeaders,
  buildSafeHttpErrorMetadata,
  EMPTY_BODY_SHA256_B64URL,
  EXNESS_DIRECT_USER_AGENT,
  ExnessDirectClient,
  ExnessDirectError,
  isAccessPointHostAllowlisted,
  isCloudflare1010Response,
  isIpv4MappedIpv6,
  isPublicIpAddress,
  parseAllowedAccessPointHosts,
  parseEd25519PrivateKeyFromHex,
  parseRetryAfterMs,
  pinnedHttpsGet,
  redactExnessSecrets,
  resolveAndPinPublicAddress,
  sha256Base64Url,
  validateExnessBaseUrl,
} from '../server/exnessDirectClient.ts';
import { createOwnerSession, validateCsrfRequest, verifyOwnerAuth } from '../server/brokerConnections.ts';

function generateEd25519HexPair(): { privateKeyHex128: string; publicKey: crypto.KeyObject } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const seed32 = pkcs8.subarray(pkcs8.length - 32);
  const pub32 = spki.subarray(spki.length - 32);
  const raw64 = Buffer.concat([seed32, pub32]);
  assert.equal(raw64.length, 64);
  return { privateKeyHex128: raw64.toString('hex'), publicKey };
}

function b64UrlDecode(str: string): Buffer {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const rem = padded.length % 4;
  const full = rem === 0 ? padded : padded + '='.repeat(4 - rem);
  return Buffer.from(full, 'base64');
}

function makeMockResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, {
    status,
    headers: {
      'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json',
      ...(headers ?? {}),
    },
  });
}

function saveExnEnv(): Record<string, string | undefined> {
  return {
    EXN_API_KEY: process.env.EXN_API_KEY,
    EXN_PRIVATE_KEY: process.env.EXN_PRIVATE_KEY,
    EXN_ACCOUNT_ID: process.env.EXN_ACCOUNT_ID,
    EXN_DISCOVERY_BASE_URL: process.env.EXN_DISCOVERY_BASE_URL,
    EXN_ALLOWED_ACCESS_POINT_HOSTS: process.env.EXN_ALLOWED_ACCESS_POINT_HOSTS,
    EXN_API_BASE_URL: process.env.EXN_API_BASE_URL,
    CABNEXA_OWNER_ACCESS_TOKEN: process.env.CABNEXA_OWNER_ACCESS_TOKEN,
  };
}

function restoreExnEnv(saved: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

interface GeneratedCertFixture {
  tmpDir: string;
  caCert: Buffer;
  serverKey: Buffer;
  serverCert: Buffer;
  ipOnlyKey: Buffer;
  ipOnlyCert: Buffer;
  wrongHostKey: Buffer;
  wrongHostCert: Buffer;
  cleanup: () => void;
}

function generateLocalTlsFixtures(): GeneratedCertFixture {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabnexa-tls-test-'));
  const runOpenssl = (args: string[]) => {
    execFileSync('openssl', args, { cwd: tmpDir, stdio: 'pipe' });
  };

  // Root test CA (local fixture only)
  runOpenssl(['genrsa', '-out', 'ca.key', '2048']);
  runOpenssl([
    'req',
    '-x509',
    '-new',
    '-nodes',
    '-key',
    'ca.key',
    '-sha256',
    '-days',
    '2',
    '-subj',
    '/CN=CABNEXA Local Test CA',
    '-out',
    'ca.crt',
  ]);

  const issueLeaf = (name: string, cn: string, sanValue: string) => {
    const extPath = path.join(tmpDir, `${name}.ext`);
    fs.writeFileSync(
      extPath,
      [
        'basicConstraints=CA:FALSE',
        'keyUsage=digitalSignature,keyEncipherment',
        'extendedKeyUsage=serverAuth',
        `subjectAltName=${sanValue}`,
      ].join('\n'),
      'utf8'
    );
    runOpenssl(['genrsa', '-out', `${name}.key`, '2048']);
    runOpenssl(['req', '-new', '-key', `${name}.key`, '-subj', `/CN=${cn}`, '-out', `${name}.csr`]);
    runOpenssl([
      'x509',
      '-req',
      '-in',
      `${name}.csr`,
      '-CA',
      'ca.crt',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-out',
      `${name}.crt`,
      '-days',
      '2',
      '-sha256',
      '-extfile',
      `${name}.ext`,
    ]);
  };

  // Primary cert matches DNS hostname, unresolvable hostname, and loopback IPs
  issueLeaf(
    'server',
    'pinned-demo.test',
    'DNS:pinned-demo.test,DNS:unresolvable-pin.invalid,IP:127.0.0.1,IP:::1'
  );
  // IP-only cert for literal IP verification & mismatch testing
  issueLeaf('iponly', '127.0.0.1', 'IP:127.0.0.1');
  // Wrong-host cert for mismatch rejection testing
  issueLeaf('wrong', 'other-host.test', 'DNS:other-host.test');

  return {
    tmpDir,
    caCert: fs.readFileSync(path.join(tmpDir, 'ca.crt')),
    serverKey: fs.readFileSync(path.join(tmpDir, 'server.key')),
    serverCert: fs.readFileSync(path.join(tmpDir, 'server.crt')),
    ipOnlyKey: fs.readFileSync(path.join(tmpDir, 'iponly.key')),
    ipOnlyCert: fs.readFileSync(path.join(tmpDir, 'iponly.crt')),
    wrongHostKey: fs.readFileSync(path.join(tmpDir, 'wrong.key')),
    wrongHostCert: fs.readFileSync(path.join(tmpDir, 'wrong.crt')),
    cleanup: () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function listenServer(server: https.Server, host: string, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    const onErr = (err: Error) => reject(err);
    server.once('error', onErr);
    server.listen(port, host, () => {
      server.removeListener('error', onErr);
      const addr = server.address() as AddressInfo | null;
      if (!addr) {
        reject(new Error('Server failed to bind address'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: https.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

async function runTests(): Promise<void> {
  let passed = 0;
  const test = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  };

  const savedEnv = saveExnEnv();

  try {
    // 1. Base64URL without padding & empty SHA-256 body hash
    await test('Base64URL no-padding and empty body SHA-256 hash', () => {
      const sample = Buffer.from([0xfb, 0xff, 0xfe]); // +//+/=
      const enc = base64UrlEncodeNoPad(sample);
      assert.equal(enc.includes('+'), false);
      assert.equal(enc.includes('/'), false);
      assert.equal(enc.includes('='), false);
      assert.equal(sha256Base64Url(null), EMPTY_BODY_SHA256_B64URL);
      assert.equal(sha256Base64Url(''), EMPTY_BODY_SHA256_B64URL);
      assert.equal(sha256Base64Url(Buffer.alloc(0)), EMPTY_BODY_SHA256_B64URL);
    });

    // 2. 128-hex (64-byte) Ed25519 key parsing & corrupted pubkey rejection
    await test('Parses 128-hex 64-byte Ed25519 key and rejects mismatched pubkey or bad length', () => {
      const { privateKeyHex128 } = generateEd25519HexPair();
      const parsed = parseEd25519PrivateKeyFromHex(privateKeyHex128);
      assert.equal(parsed.asymmetricKeyType, 'ed25519');

      // Flip last byte of embedded public key
      const corrupted =
        privateKeyHex128.slice(0, 126) + (privateKeyHex128.endsWith('00') ? 'ff' : '00');
      assert.throws(() => parseEd25519PrivateKeyFromHex(corrupted), /public key bytes do not match/i);

      // Wrong length
      assert.throws(() => parseEd25519PrivateKeyFromHex(privateKeyHex128.slice(0, 64)), /128 hex/i);
    });

    // 3. Signing verification: EXN-SIGN signs DECODED EXN-DATA bytes, NOT base64url string
    await test('Signs decoded EXN-DATA bytes with all 6 EXN-* headers and empty GET idempotency key', () => {
      const { privateKeyHex128, publicKey } = generateEd25519HexPair();
      const privKey = parseEd25519PrivateKeyFromHex(privateKeyHex128);
      const pathWithQuery = '/v1/trading/access-point?b=2&a=1&account_id=demo-123';
      const ts = 1760000000123;

      const headers = buildExnessSignedHeaders({
        apiKey: 'exn-key-test',
        privateKey: privKey,
        method: 'GET',
        pathWithQuery,
        body: null,
        timestampMs: ts,
        idempotencyKey: 'should-be-cleared-for-get',
      });

      assert.equal(headers['EXN-API-KEY'], 'exn-key-test');
      assert.equal(headers['EXN-IDEMPOTENCY-KEY'], '');
      assert.equal(headers['EXN-TIMESTAMP'], String(ts));
      assert.equal(headers['EXN-SIGN-VERSION'], '1');
      assert.equal(headers['EXN-DATA'].includes('='), false);
      assert.equal(headers['EXN-SIGN'].includes('='), false);

      const decodedPayloadBytes = b64UrlDecode(headers['EXN-DATA']);
      const signatureBytes = b64UrlDecode(headers['EXN-SIGN']);

      // Must verify against DECODED bytes
      assert.equal(crypto.verify(null, decodedPayloadBytes, publicKey, signatureBytes), true);
      // Must FAIL against base64url string bytes
      assert.equal(
        crypto.verify(null, Buffer.from(headers['EXN-DATA'], 'utf8'), publicKey, signatureBytes),
        false
      );

      // Exact path+query preserved without reordering
      const payloadJson = JSON.parse(decodedPayloadBytes.toString('utf8'));
      assert.equal(payloadJson.method, 'GET');
      assert.equal(payloadJson.path, pathWithQuery);
      assert.equal(payloadJson.idempotency_key, '');
      assert.equal(payloadJson.timestamp, ts);
      assert.equal(payloadJson.sign_version, 1);
      assert.equal(payloadJson.body_hash, EMPTY_BODY_SHA256_B64URL);
    });

    // 4. URL / SSRF validation
    await test('Validates HTTPS gateway & access point URLs and blocks loopback/private/metadata/HTTP', () => {
      const okGw = validateExnessBaseUrl('https://discovery.example.test/', 'GATEWAY');
      assert.equal(okGw.origin, 'https://discovery.example.test');
      assert.equal(okGw.host, 'discovery.example.test');

      // Bare hostnames must be rejected — Access Point must be an absolute HTTPS URL
      assert.throws(() => validateExnessBaseUrl('ap-demo-1.example.test', 'ACCESS_POINT'));
      const okAp = validateExnessBaseUrl('https://ap-demo-1.example.test', 'ACCESS_POINT');
      assert.equal(okAp.origin, 'https://ap-demo-1.example.test');
      assert.equal(okAp.hostname, 'ap-demo-1.example.test');

      for (const bad of [
        'http://discovery.example.test',
        'https://127.0.0.1',
        'https://localhost',
        'https://169.254.169.254',
        'https://metadata.google.internal',
        'https://10.0.0.5',
        'https://172.16.1.2',
        'https://192.168.1.1',
        'https://user:pass@discovery.example.test',
        'https://discovery.example.test?foo=bar',
      ]) {
        assert.throws(() => validateExnessBaseUrl(bad, 'GATEWAY'));
      }
    });

    // 5. Missing EXN_DISCOVERY_BASE_URL returns Gateway URL Not Configured with ZERO fetch calls
    await test('Missing EXN_DISCOVERY_BASE_URL makes 0 network requests and never assumes a default host', async () => {
      const { privateKeyHex128 } = generateEd25519HexPair();
      process.env.EXN_API_KEY = 'secret-api-key-abc';
      process.env.EXN_PRIVATE_KEY = privateKeyHex128;
      process.env.EXN_ACCOUNT_ID = '99887766';
      delete process.env.EXN_DISCOVERY_BASE_URL;
      delete process.env.EXN_API_BASE_URL;

      let calls = 0;
      const client = new ExnessDirectClient({
        fetchImpl: async () => {
          calls += 1;
          throw new Error('Should never fetch when gateway URL is missing');
        },
      });

      const res = await client.connectAndVerify({ realLocked: true, realTradingAuthorized: false });
      assert.equal(res.ok, false);
      assert.equal(calls, 0);
      assert.equal(res.statusSnapshot.status, 'GATEWAY_NOT_CONFIGURED');
      assert.equal(res.statusSnapshot.statusLabel, 'Gateway URL Not Configured');
      assert.equal(res.statusSnapshot.errorMessage, 'Gateway URL Not Configured');
      assert.equal(res.statusSnapshot.accessPointHost, null);
      assert.equal(res.statusSnapshot.realLocked, true);
      assert.equal(res.statusSnapshot.realTradingAuthorized, false);
    });

    // 6. Full read-only discovery -> access point -> account (is_demo:true) -> limits -> instruments -> conditions -> snapshot
    await test('Full read-only sequence uses discovered Access Point, GET-only, fresh timestamps, and masks secrets', async () => {
      const { privateKeyHex128, publicKey } = generateEd25519HexPair();
      const apiKey = 'exn-super-secret-api-key';
      process.env.EXN_API_KEY = apiKey;
      process.env.EXN_PRIVATE_KEY = privateKeyHex128;
      process.env.EXN_ACCOUNT_ID = '12345678';
      process.env.EXN_DISCOVERY_BASE_URL = 'https://gw-disc.example.test';
      process.env.EXN_ALLOWED_ACCESS_POINT_HOSTS = 'ap-demo.example.test';
      delete process.env.EXN_API_BASE_URL;

      let clock = 1760000100000;
      const requestedUrls: string[] = [];
      const methods: string[] = [];
      const timestamps: string[] = [];

      const client = new ExnessDirectClient({
        nowFn: () => {
          clock += 17;
          return clock;
        },
        fetchImpl: async (input, init) => {
          const url = String(input);
          const method = (init?.method ?? 'GET').toUpperCase();
          requestedUrls.push(url);
          methods.push(method);

          // Verify signature on every outbound request
          const hdrs = (init?.headers ?? {}) as Record<string, string>;
          timestamps.push(hdrs['EXN-TIMESTAMP']);
          assert.equal(hdrs['EXN-IDEMPOTENCY-KEY'], '');
          const decoded = b64UrlDecode(hdrs['EXN-DATA']);
          const sig = b64UrlDecode(hdrs['EXN-SIGN']);
          assert.equal(crypto.verify(null, decoded, publicKey, sig), true);

          if (url === 'https://gw-disc.example.test/v1/trading/access-point?account_id=12345678') {
            return makeMockResponse(200, { access_point: 'https://ap-demo.example.test' });
          }
          if (url === 'https://ap-demo.example.test/v1/configuration/accounts/12345678/account') {
            return makeMockResponse(200, {
              is_demo: true,
              currency: 'USD',
              balance: 10000.5,
              equity: 10025.25,
              used_margin: 150.0,
              trade_mode: 'FULL',
            });
          }
          if (url === 'https://ap-demo.example.test/v1/configuration/accounts/12345678/limits') {
            return makeMockResponse(200, { requests_per_second: 10, requests_per_minute: 300 });
          }
          if (url === 'https://ap-demo.example.test/v1/configuration/accounts/12345678/instruments') {
            return makeMockResponse(200, {
              instruments: [
                { symbol: 'XAUUSDm', description: 'Gold' },
                { symbol: 'EURUSDm', description: 'Euro' },
              ],
            });
          }
          if (
            url ===
            'https://ap-demo.example.test/v1/configuration/accounts/12345678/instruments/XAUUSDm/conditions'
          ) {
            return makeMockResponse(200, { spread: 12 });
          }
          if (url === 'https://ap-demo.example.test/v1/trading/accounts/12345678/snapshot') {
            return makeMockResponse(200, {
              balance: 10000.5,
              equity: 10030.75,
              used_margin: 120.0,
              positions: [{ id: 'p1' }],
              orders: [],
            });
          }
          return makeMockResponse(404, { error: 'unexpected url' });
        },
      });

      const res = await client.connectAndVerify({ realLocked: true, realTradingAuthorized: false });
      assert.equal(res.ok, true);
      assert.equal(methods.every((m) => m === 'GET'), true);
      assert.equal(requestedUrls.length, 6);
      assert.equal(new Set(timestamps).size, 6);
      assert.equal(client.getRuntimeAccessPointUrl(), 'https://ap-demo.example.test');

      const snap = res.statusSnapshot;
      assert.equal(snap.status, 'CONNECTED');
      assert.equal(snap.isDemoVerified, true);
      assert.equal(snap.broker, 'Exness');
      assert.equal(snap.environment, 'DEMO');
      assert.equal(snap.permission, 'READ-ONLY');
      assert.equal(snap.maskedAccountId, '••••5678');
      assert.equal(snap.currency, 'USD');
      assert.equal(snap.balance, 10000.5);
      assert.equal(snap.equity, 10030.75);
      assert.equal(snap.usedMargin, 120);
      assert.equal(snap.availableInstrumentsCount, 2);
      assert.equal(snap.instrumentConditionsChecked, true);
      assert.equal(snap.tradingSnapshotRetrieved, true);
      assert.equal(snap.openPositionsCount, 1);
      assert.equal(snap.pendingOrdersCount, 0);
      assert.equal(snap.realLocked, true);
      assert.equal(snap.realTradingAuthorized, false);

      // Zero secret leakage in serialized snapshot
      const serialized = JSON.stringify(snap);
      assert.equal(serialized.includes(apiKey), false);
      assert.equal(serialized.includes(privateKeyHex128), false);
      assert.equal(serialized.includes(privateKeyHex128.slice(0, 64)), false);
      assert.equal(serialized.includes('12345678'), false);

      // Disconnect clears runtime state
      client.disconnect();
      assert.equal(client.getRuntimeAccessPointUrl(), null);
      assert.equal(client.getStatusSnapshot().balance, null);
    });

    // 7. Non-DEMO account strictly blocked with zero follow-up requests
    await test('Blocks non-DEMO account (is_demo: false or missing) immediately with 0 further requests', async () => {
      const { privateKeyHex128 } = generateEd25519HexPair();
      process.env.EXN_API_KEY = 'exn-key-live-block';
      process.env.EXN_PRIVATE_KEY = privateKeyHex128;
      process.env.EXN_ACCOUNT_ID = '55443322';
      process.env.EXN_DISCOVERY_BASE_URL = 'https://gw-disc.example.test';
      process.env.EXN_ALLOWED_ACCESS_POINT_HOSTS = 'ap-real.example.test';

      for (const accountPayload of [
        { is_demo: false, currency: 'USD', balance: 50000 },
        { currency: 'USD', balance: 50000 },
      ]) {
        const urls: string[] = [];
        const client = new ExnessDirectClient({
          fetchImpl: async (input) => {
            const url = String(input);
            urls.push(url);
            if (url.includes('/access-point')) {
              return makeMockResponse(200, { access_point: 'https://ap-real.example.test' });
            }
            return makeMockResponse(200, accountPayload);
          },
        });
        const res = await client.connectAndVerify({ realLocked: true, realTradingAuthorized: false });
        assert.equal(res.ok, false);
        assert.equal(res.statusSnapshot.status, 'BLOCKED');
        assert.equal(res.statusSnapshot.errorCode, 'NON_DEMO_ACCOUNT_BLOCKED');
        assert.equal(urls.length, 2); // Only discovery + account lookup
        assert.equal(client.getRuntimeAccessPointUrl(), null);
      }
    });

    // 8. trade_mode disabling snapshot skips snapshot cleanly
    await test('Skips trading snapshot when trade_mode is disabled', async () => {
      const { privateKeyHex128 } = generateEd25519HexPair();
      process.env.EXN_API_KEY = 'exn-key-tm';
      process.env.EXN_PRIVATE_KEY = privateKeyHex128;
      process.env.EXN_ACCOUNT_ID = '22334455';
      process.env.EXN_DISCOVERY_BASE_URL = 'https://gw-disc.example.test';
      process.env.EXN_ALLOWED_ACCESS_POINT_HOSTS = 'ap-d.example.test';

      const urls: string[] = [];
      const client = new ExnessDirectClient({
        fetchImpl: async (input) => {
          const url = String(input);
          urls.push(url);
          if (url.includes('/access-point')) return makeMockResponse(200, { access_point: 'https://ap-d.example.test' });
          if (url.endsWith('/account')) return makeMockResponse(200, { is_demo: true, currency: 'USD', trade_mode: 'DISABLED' });
          if (url.endsWith('/limits')) return makeMockResponse(404, { error: 'not found' });
          if (url.endsWith('/instruments')) return makeMockResponse(200, []);
          return makeMockResponse(500, { error: 'unexpected' });
        },
      });
      const res = await client.connectAndVerify();
      assert.equal(res.ok, true);
      assert.equal(urls.some((u) => u.endsWith('/snapshot')), false);
      const snapStep = res.statusSnapshot.steps.find((s) => s.step === 'TRADING_SNAPSHOT');
      assert.equal(snapStep?.status, 'SKIPPED');
    });

    // 9. Cloudflare 1010 detection & non-retryable lockout
    await test('Cloudflare 1010 trips lockout and halts repeated retries', async () => {
      const { privateKeyHex128 } = generateEd25519HexPair();
      process.env.EXN_API_KEY = 'exn-key-cf';
      process.env.EXN_PRIVATE_KEY = privateKeyHex128;
      process.env.EXN_ACCOUNT_ID = '11223344';
      process.env.EXN_DISCOVERY_BASE_URL = 'https://gw-disc.example.test';

      assert.equal(isCloudflare1010Response(403, 'error code: 1010'), true);
      assert.equal(isCloudflare1010Response(403, 'Forbidden by policy'), false);

      let calls = 0;
      const client = new ExnessDirectClient({
        fetchImpl: async () => {
          calls += 1;
          return makeMockResponse(403, '<html><title>Access denied</title>error code: 1010</html>');
        },
      });

      const first = await client.connectAndVerify();
      assert.equal(first.ok, false);
      assert.equal(first.statusSnapshot.cloudflareBlocked, true);
      assert.equal(first.statusSnapshot.errorCode, 'CLOUDFLARE_1010_BLOCKED');
      assert.equal(calls, 1);

      // Second attempt MUST NOT make any network call
      const second = await client.connectAndVerify();
      assert.equal(second.ok, false);
      assert.equal(second.statusSnapshot.errorCode, 'CLOUDFLARE_1010_BLOCKED');
      assert.equal(calls, 1);
    });

    // 10. Rate limiting (429 + Retry-After) & secret redaction in HTML/error responses
    await test('Honors HTTP 429 Retry-After cooldown and redacts secrets/HTML from error messages', async () => {
      const { privateKeyHex128 } = generateEd25519HexPair();
      const apiKey = 'secret-api-key-redact-me';
      process.env.EXN_API_KEY = apiKey;
      process.env.EXN_PRIVATE_KEY = privateKeyHex128;
      process.env.EXN_ACCOUNT_ID = '33445566';
      process.env.EXN_DISCOVERY_BASE_URL = 'https://gw-disc.example.test';

      assert.equal(parseRetryAfterMs('30'), 30_000);
      assert.equal(parseRetryAfterMs('99999'), 15 * 60_000);

      const redacted = redactExnessSecrets(
        `<html><body>EXN-API-KEY=${apiKey} key=${privateKeyHex128}</body></html>`,
        [apiKey, privateKeyHex128]
      );
      assert.equal(redacted.includes(apiKey), false);
      assert.equal(redacted.includes(privateKeyHex128), false);
      assert.equal(redacted.includes('<html>'), false);

      let calls = 0;
      let now = 1760000000000;
      const client = new ExnessDirectClient({
        nowFn: () => now,
        fetchImpl: async () => {
          calls += 1;
          return makeMockResponse(429, { message: 'too many requests' }, { 'Retry-After': '45' });
        },
      });

      const r1 = await client.connectAndVerify();
      assert.equal(r1.ok, false);
      assert.equal(r1.statusSnapshot.errorCode, 'RATE_LIMITED');
      assert.equal(calls, 1);

      // Inside cooldown -> 0 fetch calls
      now += 10_000;
      const r2 = await client.connectAndVerify();
      assert.equal(r2.ok, false);
      assert.equal(calls, 1);
    });

    // 11. Malformed JSON & auth 401/403 handling
    await test('Handles malformed JSON and HTTP 401 cleanly', async () => {
      const { privateKeyHex128 } = generateEd25519HexPair();
      process.env.EXN_API_KEY = 'exn-key-err';
      process.env.EXN_PRIVATE_KEY = privateKeyHex128;
      process.env.EXN_ACCOUNT_ID = '44556677';
      process.env.EXN_DISCOVERY_BASE_URL = 'https://gw-disc.example.test';

      const badJsonClient = new ExnessDirectClient({
        fetchImpl: async () => makeMockResponse(200, '{not-valid-json'),
      });
      const badJsonRes = await badJsonClient.connectAndVerify();
      assert.equal(badJsonRes.ok, false);
      assert.equal(badJsonRes.statusSnapshot.errorCode, 'MALFORMED_RESPONSE');

      const authClient = new ExnessDirectClient({
        fetchImpl: async () => makeMockResponse(401, { error: 'invalid signature' }),
      });
      const authRes = await authClient.connectAndVerify();
      assert.equal(authRes.ok, false);
      assert.equal(authRes.statusSnapshot.errorCode, 'AUTH_FAILED');
    });

    // 12. Owner auth & CSRF guards (fail-closed)
    await test('Owner auth fails closed without token and CSRF blocks untrusted origins', () => {
      delete process.env.CABNEXA_OWNER_ACCESS_TOKEN;
      const uncfg = verifyOwnerAuth(undefined, undefined);
      assert.equal(uncfg.ok, false);
      if (!uncfg.ok) assert.equal(uncfg.status, 503);

      process.env.CABNEXA_OWNER_ACCESS_TOKEN = 'test-owner-secret-token-for-unit-test-1234';
      const unauth = verifyOwnerAuth(undefined, undefined);
      assert.equal(unauth.ok, false);
      if (!unauth.ok) assert.equal(unauth.status, 401);

      const sess = createOwnerSession('test-owner-secret-token-for-unit-test-1234');
      assert.equal(sess.ok, true);

      const csrfFail = validateCsrfRequest({
        originHeader: 'https://evil.example',
        refererHeader: undefined,
        csrfHeader: '1',
        contentTypeHeader: 'application/json',
        trustedOrigins: new Set(['https://cabnexa.example']),
      });
      assert.equal(csrfFail.ok, false);
    });

    // 13. Phase 2.1 Audit: IPv6 bracket, hex-mapped IPv4, trailing dot, and non-443 port blocking
    await test('Blocks IPv6 bracketed loopback, mapped IPv4, trailing-dot localhost, and non-443 ports', () => {
      for (const bad of [
        'https://[::1]',
        'https://[::ffff:127.0.0.1]',
        'https://[::ffff:169.254.169.254]',
        'https://[fc00::1]',
        'https://[fe80::1]',
        'https://localhost.',
        'https://gw.example.test:8443',
      ]) {
        assert.throws(() => validateExnessBaseUrl(bad, 'GATEWAY'), `Expected rejection for ${bad}`);
      }
      assert.equal(validateExnessBaseUrl('https://gw.example.test:443', 'GATEWAY').origin, 'https://gw.example.test');
    });

    // 14. Phase 2.3: Exact EXN_ALLOWED_ACCESS_POINT_HOSTS allowlist & HTTP 3xx redirect blocking
    await test('Enforces exact EXN_ALLOWED_ACCESS_POINT_HOSTS allowlist, allows distinct domain when explicitly allowlisted, re-checks every connection, and refuses HTTP 3xx redirects', async () => {
      const parsed = parseAllowedAccessPointHosts(
        ' AP-Regional.Partner-Cloud.Net , *.exness.com , .example.test , https://ap.example.test , ap.example.test:443 , 127.0.0.1 , bad host '
      );
      assert.equal(parsed.allowed.size, 1);
      assert.equal(parsed.allowed.has('ap-regional.partner-cloud.net'), true);
      assert.equal(parsed.rejectedEntries, 6);
      assert.equal(isAccessPointHostAllowlisted('ap-regional.partner-cloud.net', parsed.allowed), true);
      assert.equal(isAccessPointHostAllowlisted('sub.ap-regional.partner-cloud.net', parsed.allowed), false);
      assert.equal(isAccessPointHostAllowlisted('evil.exness.com', parsed.allowed), false);

      const { privateKeyHex128 } = generateEd25519HexPair();
      process.env.EXN_API_KEY = 'exn-key-allow';
      process.env.EXN_PRIVATE_KEY = privateKeyHex128;
      process.env.EXN_ACCOUNT_ID = '66778899';
      process.env.EXN_DISCOVERY_BASE_URL = 'https://gw-disc.example.test';
      delete process.env.EXN_ALLOWED_ACCESS_POINT_HOSTS;

      // Candidate NOT on allowlist -> BLOCKED with ACCESS_POINT_ALLOWLIST_REQUIRED and 0 account calls
      const unallowlistedUrls: string[] = [];
      const blockedClient = new ExnessDirectClient({
        fetchImpl: async (input) => {
          unallowlistedUrls.push(String(input));
          return makeMockResponse(200, {
            access_point: 'https://ap-1.distinct-infra.net',
            account_id: '66778899',
            secret_token: 'must-not-leak',
          });
        },
      });
      const blockedRes = await blockedClient.connectAndVerify();
      assert.equal(blockedRes.ok, false);
      assert.equal(blockedRes.statusSnapshot.status, 'BLOCKED');
      assert.equal(blockedRes.statusSnapshot.errorCode, 'ACCESS_POINT_ALLOWLIST_REQUIRED');
      assert.equal(blockedRes.statusSnapshot.discoveredAccessPointHost, 'ap-1.distinct-infra.net');
      assert.equal(blockedRes.statusSnapshot.accessPointHost, null);
      assert.equal(unallowlistedUrls.length, 1);
      assert.equal(JSON.stringify(blockedRes.statusSnapshot).includes('must-not-leak'), false);

      // Same DISTINCT domain IS allowed once explicitly placed on EXN_ALLOWED_ACCESS_POINT_HOSTS
      process.env.EXN_ALLOWED_ACCESS_POINT_HOSTS = 'AP-1.Distinct-Infra.Net';
      const allowedClient = new ExnessDirectClient({
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes('/access-point')) {
            return makeMockResponse(200, { access_point: 'https://ap-1.distinct-infra.net' });
          }
          if (url.endsWith('/account')) {
            return makeMockResponse(200, { is_demo: true, currency: 'USD', trade_mode: 'DISABLED' });
          }
          if (url.endsWith('/limits')) return makeMockResponse(404, {});
          if (url.endsWith('/instruments')) return makeMockResponse(200, []);
          return makeMockResponse(404, {});
        },
      });
      const okRes = await allowedClient.connectAndVerify();
      assert.equal(okRes.ok, true);
      assert.equal(okRes.statusSnapshot.accessPointHost, 'ap-1.distinct-infra.net');

      // Re-validated on every connection: removing from allowlist immediately blocks next run
      delete process.env.EXN_ALLOWED_ACCESS_POINT_HOSTS;
      const recheckRes = await allowedClient.connectAndVerify();
      assert.equal(recheckRes.ok, false);
      assert.equal(recheckRes.statusSnapshot.errorCode, 'ACCESS_POINT_ALLOWLIST_REQUIRED');
      assert.equal(allowedClient.getRuntimeAccessPointUrl(), null);

      // HTTP 302 redirect -> manual redirect mode verified & blocked
      let seenRedirectOption: RequestRedirect | undefined;
      const redirectClient = new ExnessDirectClient({
        fetchImpl: async (_input, init) => {
          seenRedirectOption = init?.redirect;
          return new Response('', {
            status: 302,
            headers: { Location: 'https://169.254.169.254/latest/meta-data/' },
          });
        },
      });
      const redirRes = await redirectClient.connectAndVerify();
      assert.equal(seenRedirectOption, 'manual');
      assert.equal(redirRes.ok, false);
      assert.equal(redirRes.statusSnapshot.errorCode, 'INVALID_ACCESS_POINT');
    });

    // 16. Phase 2.3: Comprehensive non-public IPv4/IPv6 + connection-time DNS validation & rebinding protection
    await test('Blocks all non-public IPv4/IPv6 ranges, rejects mixed DNS answers, and blocks DNS rebinding before opening a request', async () => {
      for (const nonPublic of [
        '0.0.0.0',
        '10.0.0.1',
        '100.64.0.1',
        '127.0.0.1',
        '169.254.169.254',
        '172.16.0.1',
        '192.0.0.1',
        '192.0.2.1',
        '192.88.99.1',
        '192.168.1.1',
        '198.18.0.1',
        '198.51.100.1',
        '203.0.113.10',
        '224.0.0.1',
        '240.0.0.1',
        '255.255.255.255',
        '::',
        '::1',
        '0:0:0:0:0:0:0:1',
        '::ffff:127.0.0.1',
        '::ffff:169.254.169.254',
        '64:ff9b::1',
        '100::1',
        '2001::1',
        '2001:db8::1',
        '2002::1',
        'fc00::1',
        'fd00::1',
        'fe80::1',
        'fec0::1',
        'ff00::1',
      ]) {
        assert.equal(isPublicIpAddress(nonPublic), false, `Expected non-public rejection for ${nonPublic}`);
      }
      assert.equal(isPublicIpAddress('93.184.216.34'), true);
      assert.equal(isPublicIpAddress('2606:2800:220:1:248:1893:25c8:1946'), true);

      // Mixed public + private DNS answer MUST be rejected
      await assert.rejects(
        () =>
          resolveAndPinPublicAddress('ap-mixed.example.test', async () => [
            { address: '93.184.216.34', family: 4 },
            { address: '10.0.0.5', family: 4 },
          ]),
        /non-public|private/i
      );

      // Empty DNS result MUST be rejected
      await assert.rejects(
        () => resolveAndPinPublicAddress('ap-empty.example.test', async () => []),
        /no usable addresses/i
      );

      // Simulated DNS rebinding: first run resolves public -> OK; second run resolves 127.0.0.1 -> BLOCKED (0 requests)
      const { privateKeyHex128 } = generateEd25519HexPair();
      process.env.EXN_API_KEY = 'exn-key-dns';
      process.env.EXN_PRIVATE_KEY = privateKeyHex128;
      process.env.EXN_ACCOUNT_ID = '88990011';
      process.env.EXN_DISCOVERY_BASE_URL = 'https://gw-disc.example.test';
      process.env.EXN_ALLOWED_ACCESS_POINT_HOSTS = 'ap-rebind.example.test';

      let rebind = false;
      let httpCalls = 0;
      const dnsClient = new ExnessDirectClient({
        dnsLookupImpl: async () =>
          rebind
            ? [{ address: '127.0.0.1', family: 4 }]
            : [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (input) => {
          httpCalls += 1;
          const url = String(input);
          if (url.includes('/access-point')) {
            return makeMockResponse(200, { access_point: 'https://ap-rebind.example.test' });
          }
          if (url.endsWith('/account')) {
            return makeMockResponse(200, { is_demo: true, currency: 'USD', trade_mode: 'DISABLED' });
          }
          if (url.endsWith('/limits')) return makeMockResponse(404, {});
          if (url.endsWith('/instruments')) return makeMockResponse(200, []);
          return makeMockResponse(404, {});
        },
      });

      const first = await dnsClient.connectAndVerify();
      assert.equal(first.ok, true);
      const callsAfterFirst = httpCalls;
      assert.equal(callsAfterFirst, 4);

      rebind = true;
      const second = await dnsClient.connectAndVerify();
      assert.equal(second.ok, false);
      assert.equal(second.statusSnapshot.errorCode, 'DNS_VALIDATION_FAILED');
      assert.equal(httpCalls, callsAfterFirst); // ZERO outbound HTTP calls on rebind!
    });

    // 15. Phase 2.1 Audit: Base URL prefix signs exact wire path+query & redacts secrets before truncation
    await test('Signs exact transmitted path+query with base prefix, redacts before slicing, preserves 429 cooldown across disconnect, and blocks bad account IDs', async () => {
      const { privateKeyHex128, publicKey } = generateEd25519HexPair();
      const longSecret = 'secret-near-boundary-1234567890';
      const paddedRaw = `${'x'.repeat(350)} ${longSecret} trailing`;
      const redacted = redactExnessSecrets(paddedRaw, [longSecret]);
      assert.equal(redacted.includes('secret-near-boundary'), false);
      assert.equal(redacted.includes(longSecret), false);

      process.env.EXN_API_KEY = 'exn-key-prefix';
      process.env.EXN_PRIVATE_KEY = privateKeyHex128;
      process.env.EXN_ACCOUNT_ID = '../evil';
      process.env.EXN_DISCOVERY_BASE_URL = 'https://gw-disc.example.test/proxy';

      let badIdCalls = 0;
      const badIdClient = new ExnessDirectClient({
        fetchImpl: async () => {
          badIdCalls += 1;
          return makeMockResponse(200, {});
        },
      });
      const badIdRes = await badIdClient.connectAndVerify();
      assert.equal(badIdRes.ok, false);
      assert.equal(badIdCalls, 0);

      process.env.EXN_ACCOUNT_ID = '77889900';
      let signedPathSeen = '';
      let calls = 0;
      let now = 1760000200000;
      const prefixClient = new ExnessDirectClient({
        nowFn: () => now,
        fetchImpl: async (_input, init) => {
          calls += 1;
          const hdrs = (init?.headers ?? {}) as Record<string, string>;
          const decoded = b64UrlDecode(hdrs['EXN-DATA']);
          const sig = b64UrlDecode(hdrs['EXN-SIGN']);
          assert.equal(crypto.verify(null, decoded, publicKey, sig), true);
          signedPathSeen = JSON.parse(decoded.toString('utf8')).path;
          return makeMockResponse(429, { error: 'rate limit' }, { 'Retry-After': '60' });
        },
      });
      const r1 = await prefixClient.connectAndVerify();
      assert.equal(r1.ok, false);
      assert.equal(signedPathSeen, '/proxy/v1/trading/access-point?account_id=77889900');
      assert.equal(calls, 1);

      // Disconnect must NOT bypass active 429 cooldown
      prefixClient.disconnect();
      now += 5_000;
      const r2 = await prefixClient.connectAndVerify();
      assert.equal(r2.ok, false);
      assert.equal(r2.statusSnapshot.errorCode, 'RATE_LIMITED');
      assert.equal(calls, 1);
    });

    // 17. Phase 2.5: Direct pinnedHttpsGet() rejects prohibited pinned addresses & mapped IPv4
    await test('pinnedHttpsGet() directly rejects invalid, private, loopback, reserved, mapped IPv4, family mismatch, and non-443 ports', async () => {
      assert.equal(isIpv4MappedIpv6('::ffff:93.184.216.34'), true);
      assert.equal(isIpv4MappedIpv6('::ffff:127.0.0.1'), true);
      assert.equal(isIpv4MappedIpv6('2606:2800:220:1:248:1893:25c8:1946'), false);

      const badPins: Array<{ address: string; family: 4 | 6 }> = [
        { address: '', family: 4 },
        { address: 'not-an-ip', family: 4 },
        { address: '127.0.0.1', family: 4 },
        { address: '10.0.0.1', family: 4 },
        { address: '169.254.169.254', family: 4 },
        { address: '172.16.0.1', family: 4 },
        { address: '192.168.1.1', family: 4 },
        { address: '224.0.0.1', family: 4 },
        { address: '240.0.0.1', family: 4 },
        { address: '::1', family: 6 },
        { address: 'fc00::1', family: 6 },
        { address: 'fe80::1', family: 6 },
        { address: 'ff00::1', family: 6 },
        { address: '::ffff:127.0.0.1', family: 6 },
        { address: '::ffff:93.184.216.34', family: 6 }, // Mapped public IPv4 must also be blocked!
        { address: '93.184.216.34', family: 6 }, // Family mismatch
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 4 }, // Family mismatch
      ];

      for (const badPin of badPins) {
        await assert.rejects(
          () =>
            pinnedHttpsGet({
              url: 'https://pinned-demo.test/v1/test',
              headers: {},
              pinnedAddress: badPin,
              timeoutMs: 1000,
            }),
          (err: unknown) =>
            err instanceof ExnessDirectError && err.code === 'DNS_VALIDATION_FAILED',
          `Expected DNS_VALIDATION_FAILED for ${JSON.stringify(badPin)}`
        );
      }

      // Non-443 port rejected directly
      await assert.rejects(
        () =>
          pinnedHttpsGet({
            url: 'https://pinned-demo.test:8443/v1/test',
            headers: {},
            pinnedAddress: { address: '93.184.216.34', family: 4 },
            timeoutMs: 1000,
          }),
        (err: unknown) =>
          err instanceof ExnessDirectError && err.code === 'INVALID_ACCESS_POINT'
      );

      // Loopback test harness refuses to run without explicit CABNEXA_LOCAL_TLS_TEST=1
      const prevFlag = process.env.CABNEXA_LOCAL_TLS_TEST;
      delete process.env.CABNEXA_LOCAL_TLS_TEST;
      try {
        await assert.rejects(
          () =>
            __testOnlyPinnedHttpsGet({
              url: 'https://pinned-demo.test/v1/test',
              headers: {},
              pinnedAddress: { address: '127.0.0.1', family: 4 },
              timeoutMs: 1000,
            }),
          (err: unknown) =>
            err instanceof ExnessDirectError && err.code === 'DNS_VALIDATION_FAILED'
        );
      } finally {
        if (prevFlag === undefined) delete process.env.CABNEXA_LOCAL_TLS_TEST;
        else process.env.CABNEXA_LOCAL_TLS_TEST = prevFlag;
      }
    });

    // 18. Phase 2.5: Real loopback HTTPS/TLS transport suite
    await test('Real pinnedHttpsGet core verifies pinning, SNI, cert mismatch, literal IPv4/IPv6, 3xx, size limit, wall-clock timeout, and socket non-reuse', async () => {
      const prevFlag = process.env.CABNEXA_LOCAL_TLS_TEST;
      process.env.CABNEXA_LOCAL_TLS_TEST = '1';
      const fixtures = generateLocalTlsFixtures();

      let observedSni: string | false | null | undefined = undefined;
      const getObservedSni = (): string | false | null | undefined => observedSni;
      let observedRemotePorts: number[] = [];
      let observedSocketSet = new Set<tls.TLSSocket>();
      let serverBRequests = 0;

      const makeHandler =
        (isServerB = false) =>
        (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
          if (isServerB) {
            serverBRequests += 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ wrong: true }));
            return;
          }
          const pathName = req.url ?? '/';
          if (pathName === '/ok') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                host: req.headers.host ?? '',
                userAgent: req.headers['user-agent'] ?? null,
              })
            );
            return;
          }
          if (pathName === '/redirect') {
            res.writeHead(302, { Location: 'https://127.0.0.1/other' });
            res.end('redirecting');
            return;
          }
          if (pathName === '/oversize') {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            const chunk = Buffer.alloc(512 * 1024, 0x41);
            // Send 6 MB (> 5 MB MAX_RESPONSE_BYTES)
            for (let i = 0; i < 12; i += 1) {
              if (!res.writableEnded) res.write(chunk);
            }
            res.end();
            return;
          }
          if (pathName === '/trickle') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.write('x');
            const interval = setInterval(() => {
              if (res.writableEnded || res.destroyed) {
                clearInterval(interval);
                return;
              }
              res.write('x');
            }, 40);
            req.on('close', () => clearInterval(interval));
            return;
          }
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
        };

      const serverA = https.createServer(
        { key: fixtures.serverKey, cert: fixtures.serverCert },
        makeHandler(false)
      );
      serverA.on('secureConnection', (sock: tls.TLSSocket) => {
        observedSni = sock.servername;
        if (typeof sock.remotePort === 'number') observedRemotePorts.push(sock.remotePort);
        observedSocketSet.add(sock);
      });

      const serverB = https.createServer(
        { key: fixtures.serverKey, cert: fixtures.serverCert },
        makeHandler(true)
      );
      const wrongCertServer = https.createServer(
        { key: fixtures.wrongHostKey, cert: fixtures.wrongHostCert },
        makeHandler(false)
      );
      const ipOnlyServer = https.createServer(
        { key: fixtures.ipOnlyKey, cert: fixtures.ipOnlyCert },
        makeHandler(false)
      );
      ipOnlyServer.on('secureConnection', (sock: tls.TLSSocket) => {
        observedSni = sock.servername;
      });

      let serverIpv6: https.Server | null = null;
      let ipv6Status = 'untested';

      try {
        const portA = await listenServer(serverA, '127.0.0.1');
        const portB = await listenServer(serverB, '127.0.0.2', portA);
        const wrongPort = await listenServer(wrongCertServer, '127.0.0.1');
        const ipOnlyPort = await listenServer(ipOnlyServer, '127.0.0.1');

        // 1 & 3 & 12: DNS hostname + unresolvable hostname pinned to 127.0.0.1 + SNI verified
        observedSni = undefined;
        observedRemotePorts = [];
        observedSocketSet = new Set();
        const r1 = await __testOnlyPinnedHttpsGet({
          url: `https://pinned-demo.test:${portA}/ok`,
          headers: {},
          pinnedAddress: { address: '127.0.0.1', family: 4 },
          timeoutMs: 3000,
          ca: fixtures.caCert,
        });
        assert.equal(r1.status, 200);
        const r1Body = JSON.parse(r1.text);
        assert.equal(r1Body.ok, true);
        assert.equal(r1Body.userAgent, EXNESS_DIRECT_USER_AGENT);
        assert.equal(observedSni, 'pinned-demo.test');

        // 11: Second request must NOT reuse socket (agent: false) & empty/custom caller User-Agent cannot override
        const r2 = await __testOnlyPinnedHttpsGet({
          url: `https://unresolvable-pin.invalid:${portA}/ok`,
          headers: { 'User-Agent': '', 'user-agent': '   ', 'uSeR-aGeNt': 'CustomOverride/9.9' },
          pinnedAddress: { address: '127.0.0.1', family: 4 },
          timeoutMs: 3000,
          ca: fixtures.caCert,
        });
        assert.equal(r2.status, 200);
        assert.equal(JSON.parse(r2.text).userAgent, EXNESS_DIRECT_USER_AGENT);
        assert.equal(observedSni, 'unresolvable-pin.invalid'); // Custom lookup connected strictly to 127.0.0.1
        assert.equal(observedSocketSet.size, 2);
        assert.equal(observedRemotePorts.length, 2);
        assert.notEqual(observedRemotePorts[0], observedRemotePorts[1]);

        // 2: Deliberately different socket destination (127.0.0.2 vs pinned 127.0.0.1) MUST fail closed
        serverBRequests = 0;
        await assert.rejects(
          () =>
            __testOnlyPinnedHttpsGet({
              url: `https://pinned-demo.test:${portB}/ok`,
              headers: {},
              pinnedAddress: { address: '127.0.0.1', family: 4 },
              connectToOverrideIp: '127.0.0.2',
              timeoutMs: 3000,
              ca: fixtures.caCert,
            }),
          (err: unknown) =>
            err instanceof ExnessDirectError &&
            err.code === 'DNS_VALIDATION_FAILED' &&
            !err.message.includes('127.0.0.1') &&
            !err.message.includes('127.0.0.2')
        );
        assert.equal(serverBRequests, 0);

        // Loopback test harness rejects non-loopback override & pinned addresses
        await assert.rejects(
          () =>
            __testOnlyPinnedHttpsGet({
              url: `https://pinned-demo.test:${portA}/ok`,
              headers: {},
              pinnedAddress: { address: '10.0.0.1', family: 4 },
              timeoutMs: 1000,
              ca: fixtures.caCert,
            }),
          (err: unknown) => err instanceof ExnessDirectError && err.code === 'DNS_VALIDATION_FAILED'
        );
        await assert.rejects(
          () =>
            __testOnlyPinnedHttpsGet({
              url: `https://pinned-demo.test:${portA}/ok`,
              headers: {},
              pinnedAddress: { address: '127.0.0.1', family: 4 },
              connectToOverrideIp: '10.0.0.1',
              timeoutMs: 1000,
              ca: fixtures.caCert,
            }),
          (err: unknown) => err instanceof ExnessDirectError && err.code === 'DNS_VALIDATION_FAILED'
        );

        // 4: Certificate hostname mismatch MUST fail closed
        await assert.rejects(
          () =>
            __testOnlyPinnedHttpsGet({
              url: `https://pinned-demo.test:${wrongPort}/ok`,
              headers: {},
              pinnedAddress: { address: '127.0.0.1', family: 4 },
              timeoutMs: 3000,
              ca: fixtures.caCert,
            }),
          (err: unknown) =>
            err instanceof Error &&
            /ERR_TLS_CERT_ALTNAME_INVALID|altnames|Hostname\/IP/i.test(
              `${(err as { code?: string }).code ?? ''} ${err.message}`
            )
        );

        // 5: Literal IPv4 URL must NOT send IP literal as SNI and MUST verify IP SAN
        observedSni = 'SENTINEL';
        const ipRes = await __testOnlyPinnedHttpsGet({
          url: `https://127.0.0.1:${ipOnlyPort}/ok`,
          headers: {},
          pinnedAddress: { address: '127.0.0.1', family: 4 },
          timeoutMs: 3000,
          ca: fixtures.caCert,
        });
        assert.equal(ipRes.status, 200);
        const ipv4Sni = getObservedSni();
        assert.ok(
          ipv4Sni === false || ipv4Sni === null || ipv4Sni === undefined,
          `Expected no SNI for literal IPv4, got ${String(ipv4Sni)}`
        );

        // Literal IPv4 against cert WITHOUT matching IP SAN MUST fail closed
        await assert.rejects(
          () =>
            __testOnlyPinnedHttpsGet({
              url: `https://127.0.0.1:${wrongPort}/ok`,
              headers: {},
              pinnedAddress: { address: '127.0.0.1', family: 4 },
              timeoutMs: 3000,
              ca: fixtures.caCert,
            }),
          (err: unknown) =>
            err instanceof Error &&
            /ERR_TLS_CERT_ALTNAME_INVALID|altnames|Hostname\/IP/i.test(
              `${(err as { code?: string }).code ?? ''} ${err.message}`
            )
        );

        // 8: 3xx redirect MUST be rejected directly by transport with sanitized metadata only (never Location)
        await assert.rejects(
          () =>
            __testOnlyPinnedHttpsGet({
              url: `https://pinned-demo.test:${portA}/redirect`,
              headers: {},
              pinnedAddress: { address: '127.0.0.1', family: 4 },
              timeoutMs: 3000,
              ca: fixtures.caCert,
            }),
          (err: unknown) =>
            err instanceof ExnessDirectError &&
            err.code === 'INVALID_ACCESS_POINT' &&
            err.httpStatus === 302 &&
            err.errorMetadata?.httpStatus === 302 &&
            err.errorMetadata?.bodyClassification === 'EMPTY' &&
            !JSON.stringify(err.errorMetadata).includes('127.0.0.1') &&
            !JSON.stringify(err.errorMetadata).includes('/other')
        );

        // 9: MAX_RESPONSE_BYTES MUST be enforced by real transport
        await assert.rejects(
          () =>
            __testOnlyPinnedHttpsGet({
              url: `https://pinned-demo.test:${portA}/oversize`,
              headers: {},
              pinnedAddress: { address: '127.0.0.1', family: 4 },
              timeoutMs: 5000,
              ca: fixtures.caCert,
            }),
          (err: unknown) =>
            err instanceof ExnessDirectError && err.code === 'MALFORMED_RESPONSE'
        );

        // 10: Wall-clock timeout MUST abort a trickle response (bytes arrive every 40ms)
        const startMs = Date.now();
        await assert.rejects(
          () =>
            __testOnlyPinnedHttpsGet({
              url: `https://pinned-demo.test:${portA}/trickle`,
              headers: {},
              pinnedAddress: { address: '127.0.0.1', family: 4 },
              timeoutMs: 220,
              ca: fixtures.caCert,
            }),
          (err: unknown) => err instanceof Error && err.name === 'AbortError'
        );
        const elapsedMs = Date.now() - startMs;
        assert.ok(elapsedMs < 1500, `Expected wall-clock timeout near 220ms, took ${elapsedMs}ms`);

        // AbortSignal pre-wired cancellation MUST abort cleanly
        const abortCtrl = new AbortController();
        setTimeout(() => abortCtrl.abort(), 80);
        await assert.rejects(
          () =>
            __testOnlyPinnedHttpsGet({
              url: `https://pinned-demo.test:${portA}/trickle`,
              headers: {},
              pinnedAddress: { address: '127.0.0.1', family: 4 },
              timeoutMs: 5000,
              signal: abortCtrl.signal,
              ca: fixtures.caCert,
            }),
          (err: unknown) => err instanceof Error && err.name === 'AbortError'
        );

        // 7: IPv6 loopback transport test (explicitly report if runtime disallows ::1)
        serverIpv6 = https.createServer(
          { key: fixtures.serverKey, cert: fixtures.serverCert },
          makeHandler(false)
        );
        serverIpv6.on('secureConnection', (sock: tls.TLSSocket) => {
          observedSni = sock.servername;
        });
        let ipv6Port: number | null = null;
        try {
          ipv6Port = await listenServer(serverIpv6, '::1');
        } catch (err) {
          ipv6Status = `UNSUPPORTED (${err instanceof Error ? err.message : 'bind failed'})`;
        }
        if (ipv6Port !== null) {
          // Literal IPv6 URL: no SNI sent, IP SAN verified
          observedSni = 'SENTINEL';
          const v6IpRes = await __testOnlyPinnedHttpsGet({
            url: `https://[::1]:${ipv6Port}/ok`,
            headers: {},
            pinnedAddress: { address: '::1', family: 6 },
            timeoutMs: 3000,
            ca: fixtures.caCert,
          });
          assert.equal(v6IpRes.status, 200);
          const ipv6Sni = getObservedSni();
          assert.ok(
            ipv6Sni === false || ipv6Sni === null || ipv6Sni === undefined,
            `Expected no SNI for literal IPv6, got ${String(ipv6Sni)}`
          );

          // DNS hostname pinned to IPv6 ::1: SNI sent, cert verified
          observedSni = undefined;
          const v6DnsRes = await __testOnlyPinnedHttpsGet({
            url: `https://pinned-demo.test:${ipv6Port}/ok`,
            headers: {},
            pinnedAddress: { address: '::1', family: 6 },
            timeoutMs: 3000,
            ca: fixtures.caCert,
          });
          assert.equal(v6DnsRes.status, 200);
          assert.equal(observedSni, 'pinned-demo.test');
          ipv6Status = 'PASSED (literal [::1] no-SNI + DNS pinned to ::1)';
        }
        console.log(`  INFO  Local IPv6 loopback transport: ${ipv6Status}`);
      } finally {
        await Promise.all([
          closeServer(serverA),
          closeServer(serverB),
          closeServer(wrongCertServer),
          closeServer(ipOnlyServer),
          serverIpv6 ? closeServer(serverIpv6) : Promise.resolve(),
        ]);
        fixtures.cleanup();
        if (prevFlag === undefined) delete process.env.CABNEXA_LOCAL_TLS_TEST;
        else process.env.CABNEXA_LOCAL_TLS_TEST = prevFlag;
      }
    });

    // 19. Phase 3.5B: User-Agent enforcement, EXN-DATA exclusion, WebSocket header prep, and signing preservation
    await test('Phase 3.5B enforces User-Agent: CABNEXA-ExnessDirect/1.0 across REST & WebSocket prep without modifying EXN-DATA', async () => {
      const { privateKeyHex128, publicKey } = generateEd25519HexPair();
      const privKey = parseEd25519PrivateKeyFromHex(privateKeyHex128);
      const signed = buildExnessSignedHeaders({
        apiKey: 'exn-ua-key',
        privateKey: privKey,
        method: 'GET',
        pathWithQuery: '/v1/trading/access-point?account_id=123456',
        body: null,
        timestampMs: 1760000500000,
        idempotencyKey: '',
      });

      const restHeaders = buildExnessTransportHeaders(
        {
          ...signed,
          'User-Agent': '',
          'user-agent': '   ',
          'uSeR-aGeNt': 'BadAgent/0.1',
          Host: 'spoofed.invalid',
          Accept: 'text/plain',
        },
        { Accept: 'application/json', 'user-agent': '' }
      );
      assert.equal(restHeaders['User-Agent'], 'CABNEXA-ExnessDirect/1.0');
      assert.equal(Object.keys(restHeaders).filter((k) => k.toLowerCase() === 'user-agent').length, 1);
      assert.equal('Host' in restHeaders, false);
      assert.equal(restHeaders['Accept'], 'application/json');
      for (const h of [
        'EXN-API-KEY',
        'EXN-IDEMPOTENCY-KEY',
        'EXN-TIMESTAMP',
        'EXN-SIGN-VERSION',
        'EXN-DATA',
        'EXN-SIGN',
      ] as const) {
        assert.equal(restHeaders[h], signed[h]);
      }

      // Future signed WebSocket handshake shares the same transport header builder
      const wsHeaders = buildExnessTransportHeaders(
        { ...signed, 'user-agent': '' },
        { Upgrade: 'websocket', Connection: 'Upgrade' }
      );
      assert.equal(wsHeaders['User-Agent'], 'CABNEXA-ExnessDirect/1.0');
      assert.equal(wsHeaders['Upgrade'], 'websocket');
      assert.equal(wsHeaders['EXN-SIGN'], signed['EXN-SIGN']);

      // EXN-DATA payload must NEVER contain user_agent / User-Agent
      const decodedPayload = JSON.parse(b64UrlDecode(signed['EXN-DATA']).toString('utf8'));
      assert.deepEqual(Object.keys(decodedPayload).sort(), [
        'api_key',
        'body_hash',
        'idempotency_key',
        'method',
        'path',
        'sign_version',
        'timestamp',
      ]);
      assert.equal(crypto.verify(null, b64UrlDecode(signed['EXN-DATA']), publicKey, b64UrlDecode(signed['EXN-SIGN'])), true);

      // End-to-end client verification sends User-Agent: CABNEXA-ExnessDirect/1.0 on wire
      process.env.EXN_API_KEY = 'exn-ua-client-key';
      process.env.EXN_PRIVATE_KEY = privateKeyHex128;
      process.env.EXN_ACCOUNT_ID = '55667788';
      process.env.EXN_DISCOVERY_BASE_URL = 'https://gw-disc.example.test';
      delete process.env.EXN_ALLOWED_ACCESS_POINT_HOSTS;

      let observedUa = '';
      const client = new ExnessDirectClient({
        fetchImpl: async (_input, init) => {
          const hdrs = (init?.headers ?? {}) as Record<string, string>;
          observedUa = hdrs['User-Agent'] ?? hdrs['user-agent'] ?? '';
          const payload = JSON.parse(b64UrlDecode(hdrs['EXN-DATA']).toString('utf8'));
          assert.equal('user_agent' in payload, false);
          assert.equal(
            crypto.verify(null, b64UrlDecode(hdrs['EXN-DATA']), publicKey, b64UrlDecode(hdrs['EXN-SIGN'])),
            true
          );
          return makeMockResponse(403, '', {
            'Content-Type': 'text/plain',
            'CF-Ray': '9a1b2c3d4e5f0001-EWR',
            Server: 'cloudflare',
          });
        },
      });
      const res = await client.connectAndVerify();
      assert.equal(res.ok, false);
      assert.equal(observedUa, 'CABNEXA-ExnessDirect/1.0');
      assert.equal(res.statusSnapshot.lastErrorMetadata?.httpStatus, 403);
      assert.equal(res.statusSnapshot.lastErrorMetadata?.bodyClassification, 'EMPTY');
    });

    // 20. Phase 3.5B: Allowlisted HTTP error metadata classifications & zero secret/IP/header/body leakage
    await test('Phase 3.5B captures strictly allowlisted HTTP error metadata for EMPTY/HTML/JSON_ERROR/OTHER with zero leaks', async () => {
      const { privateKeyHex128 } = generateEd25519HexPair();
      const apiKey = 'exn-secret-key-999111';
      const accountId = '99112233';
      const sigToken = 'fake-exn-sign-value-abcdef123456';
      const secrets = [apiKey, privateKeyHex128, accountId, sigToken];

      // EMPTY classification
      const emptyMeta = buildSafeHttpErrorMetadata({
        httpStatus: 403,
        headers: new Headers({
          'Content-Type': 'text/html; charset=utf-8',
          'CF-Ray': '8f1234567890abcd-LAX',
          Server: 'cloudflare',
          'Set-Cookie': 'session=supersecretcookie',
          'X-Forwarded-For': '203.0.113.9',
        }),
        rawText: '   \n ',
        bodyByteLength: 0,
        secretsToRedact: secrets,
      });
      assert.deepEqual(Object.keys(emptyMeta).sort(), [
        'bodyByteLength',
        'bodyClassification',
        'cfRay',
        'contentType',
        'httpStatus',
        'server',
        'upstreamErrorCode',
      ]);
      assert.equal(emptyMeta.httpStatus, 403);
      assert.equal(emptyMeta.contentType, 'text/html; charset=utf-8');
      assert.equal(emptyMeta.cfRay, '8f1234567890abcd-LAX');
      assert.equal(emptyMeta.server, 'cloudflare');
      assert.equal(emptyMeta.bodyByteLength, 0);
      assert.equal(emptyMeta.bodyClassification, 'EMPTY');
      assert.equal(emptyMeta.upstreamErrorCode, null);

      // HTML classification
      const htmlBody = `<!doctype html><html><head><title>403 Forbidden</title></head><body><p>Blocked IP 203.0.113.77 key=${apiKey}</p></body></html>`;
      const htmlMeta = buildSafeHttpErrorMetadata({
        httpStatus: 403,
        headers: new Headers({
          'Content-Type': 'text/html',
          'CF-Ray': '8f1234567890abcd-EWR',
          Server: 'cloudflare',
        }),
        rawText: htmlBody,
        secretsToRedact: secrets,
      });
      assert.equal(htmlMeta.bodyClassification, 'HTML');
      assert.equal(htmlMeta.bodyByteLength, Buffer.byteLength(htmlBody, 'utf8'));
      assert.equal(htmlMeta.upstreamErrorCode, null);
      assert.equal(JSON.stringify(htmlMeta).includes('203.0.113.77'), false);
      assert.equal(JSON.stringify(htmlMeta).includes(apiKey), false);
      assert.equal(JSON.stringify(htmlMeta).includes('<html'), false);

      // JSON_ERROR classification (including HTML tags inside a nested message, and secret/IP redaction on code)
      const jsonOkMeta = buildSafeHttpErrorMetadata({
        httpStatus: 403,
        headers: new Headers({
          'Content-Type': 'application/json',
          Server: 'exness-gateway',
        }),
        rawText: JSON.stringify({
          error: {
            code: 'EXN_SCOPE_DENIED',
            message: `<div>Access denied for ${accountId} key ${privateKeyHex128}</div>`,
          },
        }),
        secretsToRedact: secrets,
      });
      assert.equal(jsonOkMeta.bodyClassification, 'JSON_ERROR');
      assert.equal(jsonOkMeta.upstreamErrorCode, 'EXN_SCOPE_DENIED');
      assert.equal(jsonOkMeta.cfRay, null);
      assert.equal(jsonOkMeta.server, 'exness-gateway');

      // Secret or IP placed inside upstream error code / headers MUST be suppressed
      const leakedCodeMeta = buildSafeHttpErrorMetadata({
        httpStatus: 502,
        headers: new Headers({
          'Content-Type': 'application/json',
          'CF-Ray': '2001:db8::42',
          Server: `edge-${apiKey}`,
        }),
        rawText: JSON.stringify({ code: accountId, error_code: '198.51.100.12' }),
        secretsToRedact: secrets,
      });
      assert.equal(leakedCodeMeta.bodyClassification, 'JSON_ERROR');
      assert.equal(leakedCodeMeta.upstreamErrorCode, null);
      assert.equal(leakedCodeMeta.cfRay, null);
      assert.equal(leakedCodeMeta.server, null);

      // OTHER classification (plain text)
      const otherMeta = buildSafeHttpErrorMetadata({
        httpStatus: 500,
        headers: new Headers({ 'Content-Type': 'text/plain' }),
        rawText: 'upstream edge reset by peer',
        secretsToRedact: secrets,
      });
      assert.equal(otherMeta.bodyClassification, 'OTHER');
      assert.equal(otherMeta.upstreamErrorCode, null);
      assert.equal(JSON.stringify(otherMeta).includes('reset by peer'), false);

      // End-to-end ExnessDirectClient test: secret/body/arbitrary headers/IPs NEVER leak into statusSnapshot
      process.env.EXN_API_KEY = apiKey;
      process.env.EXN_PRIVATE_KEY = privateKeyHex128;
      process.env.EXN_ACCOUNT_ID = accountId;
      process.env.EXN_DISCOVERY_BASE_URL = 'https://gw-disc.example.test';
      process.env.EXN_ALLOWED_ACCESS_POINT_HOSTS = '';

      let capturedAuth = '';
      const client = new ExnessDirectClient({
        fetchImpl: async (_input, init) => {
          const hdrs = (init?.headers ?? {}) as Record<string, string>;
          capturedAuth = hdrs['EXN-SIGN'] ?? '';
          return new Response(
            JSON.stringify({
              error_code: 'ERR_FORBIDDEN_SCOPE',
              error_message: `Secret body leak: apiKey=${apiKey} priv=${privateKeyHex128} acct=${accountId} sign=${capturedAuth} ip=203.0.113.55 v6=2001:db8::99`,
            }),
            {
              status: 403,
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'CF-Ray': '99aa11bb22cc33dd-SJC',
                Server: 'cloudflare',
                'Set-Cookie': 'cf_clearance=top-secret-cookie',
                Authorization: 'Bearer super-secret-bearer',
                'X-Client-IP': '198.51.100.88',
              },
            }
          );
        },
      });

      const failRes = await client.connectAndVerify({ realLocked: true, realTradingAuthorized: false });
      assert.equal(failRes.ok, false);
      const snap = failRes.statusSnapshot;
      assert.equal(snap.lastErrorMetadata?.httpStatus, 403);
      assert.equal(snap.lastErrorMetadata?.contentType, 'application/json; charset=utf-8');
      assert.equal(snap.lastErrorMetadata?.cfRay, '99aa11bb22cc33dd-SJC');
      assert.equal(snap.lastErrorMetadata?.server, 'cloudflare');
      assert.equal(snap.lastErrorMetadata?.bodyClassification, 'JSON_ERROR');
      assert.equal(snap.lastErrorMetadata?.upstreamErrorCode, 'ERR_FORBIDDEN_SCOPE');
      assert.ok((snap.lastErrorMetadata?.bodyByteLength ?? 0) > 0);

      const serialized = JSON.stringify(snap);
      for (const forbidden of [
        apiKey,
        privateKeyHex128,
        privateKeyHex128.slice(0, 64),
        accountId,
        capturedAuth,
        'top-secret-cookie',
        'super-secret-bearer',
        '198.51.100.88',
        '203.0.113.55',
        '2001:db8::99',
        'Secret body leak',
      ]) {
        assert.equal(serialized.includes(forbidden), false, `Snapshot unexpectedly leaked: ${forbidden}`);
      }

      // disconnect() clears lastErrorMetadata cleanly
      client.disconnect();
      assert.equal(client.getStatusSnapshot().lastErrorMetadata, null);
    });

    console.log(`\nExness Direct tests complete: ${passed}/${passed} passed.`);
  } finally {
    restoreExnEnv(savedEnv);
  }
}

runTests().catch((err) => {
  console.error('EXNESS DIRECT TEST FAILURE:', err);
  process.exit(1);
});
