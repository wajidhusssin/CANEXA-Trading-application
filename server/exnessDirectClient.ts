import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import { maskMt5Login } from './brokerConnections.ts';
import { sanitizeUpstreamErrorMessage } from './marketFeed.ts';
import { formatNyDateTime, formatUtcHms } from '../src/utils/timezone.ts';
import type {
  ExnessDirectApiLimitsSummary,
  ExnessDirectBodyClassification,
  ExnessDirectConfigItem,
  ExnessDirectConnectionState,
  ExnessDirectErrorCode,
  ExnessDirectHttpErrorMetadata,
  ExnessDirectInstrumentSummary,
  ExnessDirectStatusSnapshot,
  ExnessDirectStepResult,
} from '../src/types/cabnexa.ts';

// Standard RFC 8410 PKCS#8 DER prefix for a 32-byte Ed25519 private seed
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

// Empty buffer SHA-256 hash encoded in base64url without padding
export const EMPTY_BODY_SHA256_B64URL = '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU';

export const EXNESS_DIRECT_USER_AGENT = 'CABNEXA-ExnessDirect/1.0';

const SIGN_VERSION = 1;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MIN_RATE_LIMIT_COOLDOWN_MS = 5_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 15 * 60_000;
const MAX_INSTRUMENT_SAMPLE = 25;

// Hostnames explicitly forbidden as hardcoded fallbacks — discovery URL must come from env
const FORBIDDEN_METADATA_HOSTS = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  '169.254.169.254',
]);

export interface ExnessDirectEnvConfig {
  apiKey: string;
  privateKeyHex: string;
  accountId: string;
  discoveryBaseUrl: string;
  allowedAccessPointHostsRaw: string;
}

export interface DnsResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsResolvedAddress[]>;

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

export interface ExnessSignedHeaders {
  'EXN-API-KEY': string;
  'EXN-IDEMPOTENCY-KEY': string;
  'EXN-TIMESTAMP': string;
  'EXN-SIGN-VERSION': string;
  'EXN-DATA': string;
  'EXN-SIGN': string;
}

export interface ExnessSignPayload {
  api_key: string;
  idempotency_key: string;
  timestamp: number;
  sign_version: number;
  method: string;
  path: string;
  body_hash: string;
}

export class ExnessDirectError extends Error {
  readonly code: ExnessDirectErrorCode;
  readonly httpStatus: number | null;
  readonly retryAfterMs: number | null;
  readonly cloudflare1010: boolean;
  readonly errorMetadata: ExnessDirectHttpErrorMetadata | null;

  constructor(params: {
    code: ExnessDirectErrorCode;
    message: string;
    httpStatus?: number | null;
    retryAfterMs?: number | null;
    cloudflare1010?: boolean;
    errorMetadata?: ExnessDirectHttpErrorMetadata | null;
  }) {
    super(params.message);
    this.name = 'ExnessDirectError';
    this.code = params.code;
    this.httpStatus = params.httpStatus ?? null;
    this.retryAfterMs = params.retryAfterMs ?? null;
    this.cloudflare1010 = Boolean(params.cloudflare1010);
    this.errorMetadata = params.errorMetadata ?? null;
  }
}

export function base64UrlEncodeNoPad(input: Buffer | Uint8Array): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function sha256Base64Url(body: Buffer | string | undefined | null): string {
  const bytes =
    body === undefined || body === null
      ? Buffer.alloc(0)
      : typeof body === 'string'
        ? Buffer.from(body, 'utf8')
        : body;
  if (bytes.length === 0) {
    return EMPTY_BODY_SHA256_B64URL;
  }
  const digest = crypto.createHash('sha256').update(bytes).digest();
  return base64UrlEncodeNoPad(digest);
}

/**
 * Parse a 128-character hexadecimal (64-byte) Ed25519 private key in standard
 * libsodium/TweetNaCl `seed (32 bytes) || publicKey (32 bytes)` format.
 * Validates that the derived public key matches the trailing 32 bytes without
 * mutating or logging any key material.
 */
export function parseEd25519PrivateKeyFromHex(hexKey: string): crypto.KeyObject {
  const normalized = hexKey.trim();
  if (!/^[0-9a-fA-F]{128}$/.test(normalized)) {
    throw new ExnessDirectError({
      code: 'INVALID_PRIVATE_KEY',
      message: 'EXN_PRIVATE_KEY must be exactly 128 hexadecimal characters (64-byte Ed25519 key).',
    });
  }

  const raw64 = Buffer.from(normalized, 'hex');
  if (raw64.length !== 64) {
    throw new ExnessDirectError({
      code: 'INVALID_PRIVATE_KEY',
      message: 'EXN_PRIVATE_KEY decoded length must be 64 bytes.',
    });
  }

  const seed = raw64.subarray(0, 32);
  const expectedPub = raw64.subarray(32, 64);

  const pkcs8Der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  let privateKey: crypto.KeyObject;
  try {
    privateKey = crypto.createPrivateKey({
      key: pkcs8Der,
      format: 'der',
      type: 'pkcs8',
    });
  } catch {
    throw new ExnessDirectError({
      code: 'INVALID_PRIVATE_KEY',
      message: 'Failed to initialize Ed25519 signing key from EXN_PRIVATE_KEY.',
    });
  }

  // Verify the embedded 32-byte public key matches the 32-byte seed
  const derivedPubSpki = crypto.createPublicKey(privateKey).export({
    format: 'der',
    type: 'spki',
  });
  // SPKI DER for Ed25519 ends with the exact 32-byte raw public key
  const derivedRawPub = derivedPubSpki.subarray(derivedPubSpki.length - 32);
  if (
    derivedRawPub.length !== expectedPub.length ||
    !crypto.timingSafeEqual(derivedRawPub, expectedPub)
  ) {
    throw new ExnessDirectError({
      code: 'INVALID_PRIVATE_KEY',
      message: 'EXN_PRIVATE_KEY public key bytes do not match the Ed25519 seed.',
    });
  }

  return privateKey;
}

/**
 * Build all 6 documented Exness Trader API authentication headers.
 * Signs the raw decoded EXN-DATA JSON payload bytes (NOT the base64url string).
 */
export function buildExnessSignedHeaders(params: {
  apiKey: string;
  privateKey: crypto.KeyObject;
  method: string;
  pathWithQuery: string;
  body?: Buffer | string | null;
  timestampMs?: number;
  idempotencyKey?: string;
}): ExnessSignedHeaders {
  const method = params.method.trim().toUpperCase();
  const pathWithQuery = params.pathWithQuery;
  if (!pathWithQuery.startsWith('/')) {
    throw new Error('Exness signed pathWithQuery must begin with "/".');
  }

  const timestampMs =
    typeof params.timestampMs === 'number' && Number.isFinite(params.timestampMs)
      ? Math.trunc(params.timestampMs)
      : Date.now();

  // Signed GET requests strictly require an empty idempotency key ("")
  const idempotencyKey = method === 'GET' ? '' : (params.idempotencyKey ?? '');
  const bodyHash = sha256Base64Url(params.body);

  const payload: ExnessSignPayload = {
    api_key: params.apiKey,
    idempotency_key: idempotencyKey,
    timestamp: timestampMs,
    sign_version: SIGN_VERSION,
    method,
    path: pathWithQuery,
    body_hash: bodyHash,
  };

  // Canonical compact UTF-8 bytes of EXN-DATA — this exact buffer is signed
  const decodedPayloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const encodedData = base64UrlEncodeNoPad(decodedPayloadBytes);
  const signatureBytes = crypto.sign(null, decodedPayloadBytes, params.privateKey);
  const encodedSign = base64UrlEncodeNoPad(signatureBytes);

  return {
    'EXN-API-KEY': params.apiKey,
    'EXN-IDEMPOTENCY-KEY': idempotencyKey,
    'EXN-TIMESTAMP': String(timestampMs),
    'EXN-SIGN-VERSION': String(SIGN_VERSION),
    'EXN-DATA': encodedData,
    'EXN-SIGN': encodedSign,
  };
}

export function isNonPublicIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // This-network, RFC1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT RFC6598
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // Deprecated 6to4 relay anycast
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking RFC2544
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast (224-239) & reserved/broadcast (240-255)
  return false;
}

function parseIpv6Hextets(rawIp: string): number[] | null {
  const normalized = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  if (!normalized) return null;

  // Handle trailing dotted IPv4 segment (e.g., ::ffff:127.0.0.1)
  let working = normalized;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split('.').map((n) => Number(n));
    const h1 = ((octets[0] << 8) | octets[1]).toString(16);
    const h2 = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${h1}:${h2}`;
  }

  const dblParts = working.split('::');
  if (dblParts.length > 2) return null;

  const left = dblParts[0] ? dblParts[0].split(':').filter((p) => p.length > 0) : [];
  const right =
    dblParts.length === 2 && dblParts[1] ? dblParts[1].split(':').filter((p) => p.length > 0) : [];

  const fillCount = dblParts.length === 2 ? 8 - (left.length + right.length) : 0;
  if (dblParts.length === 2 && fillCount < 0) return null;
  if (dblParts.length === 1 && left.length !== 8) return null;

  const groups = [...left, ...Array(fillCount).fill('0'), ...right];
  if (groups.length !== 8) return null;

  const hextets: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    hextets.push(parseInt(g, 16));
  }
  return hextets;
}

export function isNonPublicIpv6(ip: string): boolean {
  const h = parseIpv6Hextets(ip);
  if (!h) return true; // Fail closed on unparseable IPv6

  const allZeroPrefix6 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  // Unspecified (::), loopback (::1), and deprecated IPv4-compatible (::/96)
  if (allZeroPrefix6) return true;

  // IPv4-mapped IPv6 (::ffff:0:0/96) — check embedded IPv4 strictly
  const isV4Mapped =
    h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
  if (isV4Mapped) {
    const v4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
    return isNonPublicIpv4(v4);
  }

  // NAT64 well-known (64:ff9b::/96) & local-use (64:ff9b:1::/48)
  if (h[0] === 0x0064 && h[1] === 0xff9b && ((h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) || h[2] === 0x0001)) {
    return true;
  }
  // Discard-only (100::/64)
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  // Teredo (2001::/32)
  if (h[0] === 0x2001 && h[1] === 0x0000) return true;
  // Documentation (2001:db8::/32)
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
  // 6to4 (2002::/16) — can encapsulate private IPv4
  if (h[0] === 0x2002) return true;
  // Unique Local / private (fc00::/7)
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // Link-local (fe80::/10)
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // Deprecated site-local (fec0::/10)
  if ((h[0] & 0xffc0) === 0xfec0) return true;
  // Multicast (ff00::/8)
  if ((h[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isIpv4MappedIpv6(rawIp: string): boolean {
  const h = parseIpv6Hextets(rawIp);
  if (!h) return false;
  return h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
}

function normalizeIpForComparison(rawIp: string): string | null {
  const clean = normalizeHostForChecks(rawIp).split('%')[0] ?? '';
  const version = net.isIP(clean);
  if (version === 4) return clean;
  if (version === 6) {
    const h = parseIpv6Hextets(clean);
    if (!h) return null;
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
      return `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
    }
    return h.map((group) => group.toString(16)).join(':');
  }
  return null;
}

function isStrictLoopbackIp(rawIp: string): boolean {
  const clean = normalizeHostForChecks(rawIp);
  if (net.isIPv4(clean)) {
    return clean.startsWith('127.');
  }
  if (net.isIPv6(clean)) {
    const normalized = normalizeIpForComparison(clean);
    return normalized === '0:0:0:0:0:0:0:1';
  }
  return false;
}

export function isPublicIpAddress(rawIp: string): boolean {
  const clean = normalizeHostForChecks(rawIp);
  const ipVersion = net.isIP(clean);
  if (ipVersion === 4) return !isNonPublicIpv4(clean);
  if (ipVersion === 6) return !isNonPublicIpv6(clean);
  return false;
}

function normalizeHostForChecks(rawHostname: string): string {
  return rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/g, '');
}

function isValidHostnameSyntax(hostname: string): boolean {
  const clean = normalizeHostForChecks(hostname);
  if (!clean || clean.length > 253) return false;
  if (clean.includes('*') || clean.includes('/') || clean.includes(':') || clean.includes(' ')) {
    return false;
  }
  const labels = clean.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return false;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return false;
  }
  return true;
}

/**
 * Parse comma-separated exact hostnames from EXN_ALLOWED_ACCESS_POINT_HOSTS.
 * Strictly forbids wildcards, schemes, paths, ports, and malformed hostnames.
 */
export function parseAllowedAccessPointHosts(rawEnv: string | undefined): {
  allowed: Set<string>;
  rejectedEntries: number;
} {
  const allowed = new Set<string>();
  let rejectedEntries = 0;
  if (!rawEnv || !rawEnv.trim()) {
    return { allowed, rejectedEntries };
  }
  for (const part of rawEnv.split(',')) {
    const trimmed = part.trim().toLowerCase().replace(/\.+$/g, '');
    if (!trimmed) continue;
    // Reject wildcards, schemes, credentials, paths, queries, ports, or invalid hostname syntax
    if (
      trimmed.includes('*') ||
      trimmed.includes('://') ||
      trimmed.includes('/') ||
      trimmed.includes('?') ||
      trimmed.includes('#') ||
      trimmed.includes('@') ||
      trimmed.includes(':')
    ) {
      rejectedEntries += 1;
      continue;
    }
    if (net.isIP(trimmed) !== 0) {
      // Exact literal IP allowlist entry is allowed only if it is public & routable
      if (isPublicIpAddress(trimmed)) {
        allowed.add(trimmed);
      } else {
        rejectedEntries += 1;
      }
      continue;
    }
    if (!isValidHostnameSyntax(trimmed)) {
      rejectedEntries += 1;
      continue;
    }
    allowed.add(trimmed);
  }
  return { allowed, rejectedEntries };
}

export function isAccessPointHostAllowlisted(
  accessPointHostname: string,
  allowedHosts: Set<string>
): boolean {
  const normalized = normalizeHostForChecks(accessPointHostname);
  if (!normalized || allowedHosts.size === 0) return false;
  // Exact match only — zero wildcard, suffix, or substring matching
  return allowedHosts.has(normalized);
}

function isValidAccountId(accountId: string): boolean {
  if (!accountId || accountId.length > 64) return false;
  if (accountId === '.' || accountId === '..') return false;
  return /^[a-zA-Z0-9._-]+$/.test(accountId);
}

export function validateExnessBaseUrl(
  rawInput: string,
  kind: 'GATEWAY' | 'ACCESS_POINT'
): { origin: string; host: string; hostname: string } {
  const code: ExnessDirectErrorCode =
    kind === 'GATEWAY' ? 'INVALID_GATEWAY_URL' : 'INVALID_ACCESS_POINT';
  const label = kind === 'GATEWAY' ? 'EXN_DISCOVERY_BASE_URL' : 'Access Point URL';
  const trimmed = rawInput.trim();

  if (!trimmed) {
    throw new ExnessDirectError({
      code,
      message: `${label} is empty.`,
    });
  }

  // Strictly require an absolute HTTPS URL for both Gateway and Access Point
  if (!/^https:\/\//i.test(trimmed)) {
    throw new ExnessDirectError({
      code,
      message: `${label} must be an absolute HTTPS URL.`,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ExnessDirectError({
      code,
      message: `${label} is not a valid URL.`,
    });
  }

  if (parsed.protocol !== 'https:') {
    throw new ExnessDirectError({
      code,
      message: `${label} must use HTTPS.`,
    });
  }

  if (parsed.username || parsed.password) {
    throw new ExnessDirectError({
      code,
      message: `${label} must not embed credentials.`,
    });
  }

  if (parsed.search || parsed.hash) {
    throw new ExnessDirectError({
      code,
      message: `${label} must not contain query parameters or fragments.`,
    });
  }

  if (parsed.port && parsed.port !== '443') {
    throw new ExnessDirectError({
      code,
      message: `${label} must use default HTTPS port 443.`,
    });
  }

  const hostLower = normalizeHostForChecks(parsed.hostname);
  if (
    !hostLower ||
    FORBIDDEN_METADATA_HOSTS.has(hostLower) ||
    hostLower.endsWith('.localhost') ||
    hostLower.endsWith('.local') ||
    hostLower.endsWith('.internal')
  ) {
    throw new ExnessDirectError({
      code,
      message: `${label} points to a disallowed local or internal host.`,
    });
  }

  const ipVersion = net.isIP(hostLower);
  if (ipVersion !== 0) {
    if (!isPublicIpAddress(hostLower)) {
      throw new ExnessDirectError({
        code,
        message: `${label} points to a disallowed non-public or reserved IP address.`,
      });
    }
  } else if (!isValidHostnameSyntax(hostLower)) {
    throw new ExnessDirectError({
      code,
      message: `${label} contains a malformed hostname.`,
    });
  }

  // Strip trailing slashes from any base path prefix (typically empty origin)
  const cleanPath = parsed.pathname.replace(/\/+$/g, '');
  const origin = `${parsed.origin}${cleanPath === '/' ? '' : cleanPath}`;
  return { origin, host: parsed.host, hostname: hostLower };
}

/**
 * Resolve hostname immediately before connecting and reject if ANY resolved
 * address is private, loopback, link-local, multicast, reserved, or non-public.
 */
export async function resolveAndPinPublicAddress(
  rawHostname: string,
  dnsLookup: DnsLookupFn
): Promise<DnsResolvedAddress> {
  const clean = normalizeHostForChecks(rawHostname);
  const literalVersion = net.isIP(clean);
  if (literalVersion === 4 || literalVersion === 6) {
    if (!isPublicIpAddress(clean)) {
      throw new ExnessDirectError({
        code: 'DNS_VALIDATION_FAILED',
        message: 'Connection blocked: literal IP address is non-public or reserved.',
      });
    }
    return { address: clean, family: literalVersion };
  }

  if (!isValidHostnameSyntax(clean)) {
    throw new ExnessDirectError({
      code: 'DNS_VALIDATION_FAILED',
      message: 'Connection blocked: hostname failed validation before DNS lookup.',
    });
  }

  let resolved: DnsResolvedAddress[];
  try {
    resolved = await dnsLookup(clean);
  } catch {
    throw new ExnessDirectError({
      code: 'DNS_VALIDATION_FAILED',
      message: `DNS resolution failed for host (${clean}).`,
    });
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new ExnessDirectError({
      code: 'DNS_VALIDATION_FAILED',
      message: `DNS returned no usable addresses for host (${clean}).`,
    });
  }

  for (const entry of resolved) {
    if (!entry || !entry.address || !isPublicIpAddress(entry.address)) {
      throw new ExnessDirectError({
        code: 'DNS_VALIDATION_FAILED',
        message: `Connection blocked: host (${clean}) resolved to a non-public, private, loopback, link-local, multicast, or reserved address.`,
      });
    }
  }

  const first = resolved[0];
  const family: 4 | 6 = net.isIPv6(first.address) ? 6 : 4;
  return { address: normalizeHostForChecks(first.address), family };
}

/**
 * Default OS DNS resolver returning all A/AAAA records without reordering.
 */
export async function defaultDnsLookup(hostname: string): Promise<DnsResolvedAddress[]> {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({
    address: r.address,
    family: r.family === 6 ? 6 : 4,
  }));
}

interface PinnedHttpsGetTestHooks {
  allowLoopbackOnly: true;
  ca?: string | Buffer;
  connectToOverrideIp?: string;
}

function validatePinnedAddressForTransport(
  pinnedAddress: DnsResolvedAddress | null | undefined,
  allowLoopbackOnly: boolean
): { address: string; family: 4 | 6; comparable: string } {
  if (!pinnedAddress || typeof pinnedAddress.address !== 'string') {
    throw new ExnessDirectError({
      code: 'DNS_VALIDATION_FAILED',
      message: 'Connection blocked: pinned address failed security validation.',
    });
  }
  const clean = normalizeHostForChecks(pinnedAddress.address);
  const version = net.isIP(clean);
  if ((version !== 4 && version !== 6) || pinnedAddress.family !== version) {
    throw new ExnessDirectError({
      code: 'DNS_VALIDATION_FAILED',
      message: 'Connection blocked: pinned address failed security validation.',
    });
  }
  // Explicitly prohibit IPv4-mapped IPv6 addresses (::ffff:0:0/96) as pinned destinations
  if (version === 6 && isIpv4MappedIpv6(clean)) {
    throw new ExnessDirectError({
      code: 'DNS_VALIDATION_FAILED',
      message: 'Connection blocked: pinned address failed security validation.',
    });
  }
  const allowed = allowLoopbackOnly ? isStrictLoopbackIp(clean) : isPublicIpAddress(clean);
  if (!allowed) {
    throw new ExnessDirectError({
      code: 'DNS_VALIDATION_FAILED',
      message: 'Connection blocked: pinned address failed security validation.',
    });
  }
  const comparable = normalizeIpForComparison(clean);
  if (!comparable) {
    throw new ExnessDirectError({
      code: 'DNS_VALIDATION_FAILED',
      message: 'Connection blocked: pinned address failed security validation.',
    });
  }
  return { address: clean, family: version, comparable };
}

function makeAbortError(message = 'Request timed out.'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Build outbound HTTP headers for signed Exness REST calls and WebSocket handshakes.
 * Always enforces a non-empty `User-Agent: CABNEXA-ExnessDirect/1.0` that callers
 * cannot overwrite with an empty or conflicting value. Never modifies EXN-DATA.
 */
export function buildExnessTransportHeaders(
  callerHeaders: Record<string, string | undefined> | ExnessSignedHeaders = {},
  extraHeaders: Record<string, string> = {}
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(callerHeaders as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (lower === 'user-agent' || lower === 'host' || lower === 'accept') {
      continue;
    }
    if (typeof value === 'string') {
      sanitized[key] = value.replace(/[\r\n]+/g, ' ');
    }
  }
  for (const [key, value] of Object.entries(extraHeaders)) {
    const lower = key.toLowerCase();
    if (lower === 'user-agent') continue;
    sanitized[key] = value.replace(/[\r\n]+/g, ' ');
  }
  sanitized['User-Agent'] = EXNESS_DIRECT_USER_AGENT;
  return sanitized;
}

async function executePinnedHttpsGetCore(
  params: {
    url: string;
    headers: Record<string, string>;
    pinnedAddress: DnsResolvedAddress;
    timeoutMs: number;
    signal?: AbortSignal;
  },
  testHooks?: PinnedHttpsGetTestHooks
): Promise<{ status: number; headers: Headers; text: string; bodyByteLength: number }> {
  const parsed = new URL(params.url);
  if (parsed.protocol !== 'https:') {
    throw new ExnessDirectError({
      code: 'INVALID_ACCESS_POINT',
      message: 'Refusing non-HTTPS outbound connection.',
    });
  }
  if (!testHooks?.allowLoopbackOnly && parsed.port && parsed.port !== '443') {
    throw new ExnessDirectError({
      code: 'INVALID_ACCESS_POINT',
      message: 'Refusing non-443 outbound port.',
    });
  }

  // Revalidate pinnedAddress inside the transport itself before opening any socket
  const validatedPin = validatePinnedAddressForTransport(
    params.pinnedAddress,
    Boolean(testHooks?.allowLoopbackOnly)
  );

  // If loopback test override is provided, restrict it strictly to loopback as well
  let connectIp = validatedPin.address;
  let connectFamily: 4 | 6 = validatedPin.family;
  if (testHooks?.allowLoopbackOnly && testHooks.connectToOverrideIp) {
    const overrideClean = normalizeHostForChecks(testHooks.connectToOverrideIp);
    const overrideVer = net.isIP(overrideClean);
    if ((overrideVer !== 4 && overrideVer !== 6) || !isStrictLoopbackIp(overrideClean)) {
      throw new ExnessDirectError({
        code: 'DNS_VALIDATION_FAILED',
        message: 'Connection blocked: pinned address failed security validation.',
      });
    }
    connectIp = overrideClean;
    connectFamily = overrideVer;
  }

  if (params.signal?.aborted) {
    throw makeAbortError('Request aborted before connection.');
  }

  const originalHostname = normalizeHostForChecks(parsed.hostname);
  const isLiteralIpHost = net.isIP(originalHostname) !== 0;
  const effectivePort = parsed.port ? Number(parsed.port) : 443;
  const effectiveTimeoutMs =
    Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? Math.trunc(params.timeoutMs)
      : DEFAULT_REQUEST_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeSocket: net.Socket | null = null;
    let wallClockTimer: ReturnType<typeof setTimeout> | null = null;
    let req: ReturnType<typeof https.request> | null = null;

    const cleanup = () => {
      if (wallClockTimer !== null) {
        clearTimeout(wallClockTimer);
        wallClockTimer = null;
      }
      if (params.signal) {
        params.signal.removeEventListener('abort', onAbort);
      }
      if (req) {
        req.setTimeout(0);
        req.removeListener('socket', onSocket);
      }
      if (activeSocket) {
        activeSocket.removeListener('connect', onSocketConnect);
        activeSocket.removeListener('secureConnect', onSocketSecureConnect);
      }
    };

    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    const failTimeout = () => {
      const abortErr = makeAbortError(`Request timed out after ${effectiveTimeoutMs}ms`);
      done(() => reject(abortErr));
      if (req) req.destroy(abortErr);
      if (activeSocket && !activeSocket.destroyed) activeSocket.destroy(abortErr);
    };

    const onAbort = () => {
      failTimeout();
    };

    const verifyRemoteAddress = (socket: net.Socket | null | undefined): boolean => {
      if (settled) return false;
      const remoteAddr = socket?.remoteAddress;
      const normalizedRemote = remoteAddr ? normalizeIpForComparison(remoteAddr) : null;
      if (!normalizedRemote || normalizedRemote !== validatedPin.comparable) {
        const mismatchErr = new ExnessDirectError({
          code: 'DNS_VALIDATION_FAILED',
          message: 'Connection blocked: remote endpoint verification failed.',
        });
        done(() => reject(mismatchErr));
        if (socket && !socket.destroyed) socket.destroy();
        if (req && !req.destroyed) req.destroy();
        return false;
      }
      return true;
    };

    const onSocketConnect = () => {
      verifyRemoteAddress(activeSocket);
    };

    const onSocketSecureConnect = () => {
      verifyRemoteAddress(activeSocket);
    };

    const onSocket = (socket: net.Socket) => {
      if (activeSocket && activeSocket !== socket) {
        activeSocket.removeListener('connect', onSocketConnect);
        activeSocket.removeListener('secureConnect', onSocketSecureConnect);
      }
      activeSocket = socket;
      if (socket.remoteAddress) {
        verifyRemoteAddress(socket);
        if (settled) return;
      }
      socket.once('connect', onSocketConnect);
      socket.once('secureConnect', onSocketSecureConnect);
    };

    const onReqError = (err: Error) => {
      done(() => reject(err));
    };

    // Enforce genuine total wall-clock timeout covering DNS/connect/TLS/response completion
    wallClockTimer = setTimeout(failTimeout, effectiveTimeoutMs);
    if (params.signal) {
      params.signal.addEventListener('abort', onAbort, { once: true });
    }

    const requestOptions: https.RequestOptions & { autoSelectFamily?: boolean } = {
      protocol: 'https:',
      hostname: originalHostname,
      port: effectivePort,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      // RFC 6066: send SNI only for DNS hostnames, never for literal IPv4/IPv6 addresses
      servername: isLiteralIpHost ? '' : originalHostname,
      rejectUnauthorized: true,
      agent: false,
      autoSelectFamily: false,
      ...(testHooks?.allowLoopbackOnly && testHooks.ca ? { ca: testHooks.ca } : {}),
      headers: buildExnessTransportHeaders(params.headers, {
        Host: parsed.host,
        Accept: 'application/json',
      }),
      lookup: (_hostname, options, callback) => {
        if (typeof options === 'object' && options !== null && options.all) {
          callback(null, [{ address: connectIp, family: connectFamily }]);
        } else {
          callback(null, connectIp, connectFamily);
        }
      },
    };

    req = https.request(requestOptions, (res) => {
      if (!verifyRemoteAddress(res.socket)) {
        res.destroy();
        return;
      }

      const statusCode = res.statusCode ?? 0;
      if (statusCode >= 300 && statusCode < 400) {
        const redirectHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) redirectHeaders.append(k, item);
          } else if (typeof v === 'string') {
            redirectHeaders.set(k, v);
          }
        }
        const redirectMetadata = buildSafeHttpErrorMetadata({
          httpStatus: statusCode,
          headers: redirectHeaders,
          rawText: '',
          bodyByteLength: 0,
        });
        res.destroy();
        req?.destroy();
        done(() =>
          reject(
            new ExnessDirectError({
              code: 'INVALID_ACCESS_POINT',
              httpStatus: statusCode,
              errorMetadata: redirectMetadata,
              message: `Exness API returned an unexpected HTTP redirect (${statusCode}); redirects are blocked for security.`,
            })
          )
        );
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          res.destroy();
          req?.destroy();
          done(() =>
            reject(
              new ExnessDirectError({
                code: 'MALFORMED_RESPONSE',
                message: 'Upstream response exceeded maximum allowed size.',
              })
            )
          );
          return;
        }
        chunks.push(buf);
      });

      res.on('end', () => {
        const responseHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) responseHeaders.append(k, item);
          } else if (typeof v === 'string') {
            responseHeaders.set(k, v);
          }
        }
        done(() => {
          const bodyBuffer = Buffer.concat(chunks);
          resolve({
            status: statusCode,
            headers: responseHeaders,
            text: bodyBuffer.toString('utf8'),
            bodyByteLength: bodyBuffer.length,
          });
        });
      });

      res.on('error', (err) => done(() => reject(err)));
    });

    req.on('socket', onSocket);
    req.setTimeout(effectiveTimeoutMs, failTimeout);
    req.on('error', onReqError);
    req.end();
  });
}

/**
 * Strictly read-only HTTPS GET pinned to a single pre-validated public IP address.
 * Revalidates the pinned IP before opening a socket, verifies socket.remoteAddress
 * matches the pinned IP, sends SNI only for DNS hostnames (never literal IPs),
 * always sends User-Agent: CABNEXA-ExnessDirect/1.0,
 * enforces rejectUnauthorized: true, disables socket pooling and autoSelectFamily,
 * enforces a total wall-clock timeout plus inactivity timeout, and never follows redirects.
 */
export async function pinnedHttpsGet(params: {
  url: string;
  headers: Record<string, string>;
  pinnedAddress: DnsResolvedAddress;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ status: number; headers: Headers; text: string; bodyByteLength: number }> {
  return executePinnedHttpsGetCore(params);
}

/**
 * Loopback-only test harness for exercising the exact pinnedHttpsGet() transport core
 * against ephemeral local TLS servers with test-generated CAs. Strictly disabled unless
 * CABNEXA_LOCAL_TLS_TEST=1 and refuses any non-loopback address.
 */
export async function __testOnlyPinnedHttpsGet(params: {
  url: string;
  headers: Record<string, string>;
  pinnedAddress: DnsResolvedAddress;
  timeoutMs: number;
  signal?: AbortSignal;
  ca?: string | Buffer;
  connectToOverrideIp?: string;
}): Promise<{ status: number; headers: Headers; text: string; bodyByteLength: number }> {
  if (process.env.CABNEXA_LOCAL_TLS_TEST !== '1') {
    throw new ExnessDirectError({
      code: 'DNS_VALIDATION_FAILED',
      message: 'Loopback test transport is disabled.',
    });
  }
  return executePinnedHttpsGetCore(
    {
      url: params.url,
      headers: params.headers,
      pinnedAddress: params.pinnedAddress,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
    },
    {
      allowLoopbackOnly: true,
      ca: params.ca,
      connectToOverrideIp: params.connectToOverrideIp,
    }
  );
}

export function isCloudflare1010Response(httpStatus: number, bodyText: string): boolean {
  if (httpStatus !== 403 && httpStatus !== 503) return false;
  const sample = bodyText.slice(0, 4000);
  if (/error\s+code:\s*1010\b/i.test(sample)) return true;
  if (/\b1010\b/.test(sample) && /(cloudflare|browser_signature_banned|access denied)/i.test(sample)) {
    return true;
  }
  return false;
}

export function redactExnessSecrets(
  raw: string,
  extraSecrets: Array<string | undefined | null> = []
): string {
  // Run sanitization and secret replacement BEFORE truncating so secrets cannot be cut in half
  let cleaned = sanitizeUpstreamErrorMessage(raw, '');

  // Strip any EXN header values that might ever echo in upstream error bodies
  cleaned = cleaned.replace(
    /(exn-(?:api-key|sign|data|idempotency-key|timestamp))\s*[:=]\s*[^\s,;'"\}]+/gi,
    '$1=[REDACTED]'
  );

  // Strip long hex strings (such as 64-byte private keys or 32-byte seeds)
  cleaned = cleaned.replace(/\b[0-9a-fA-F]{64,128}\b/g, '[REDACTED_KEY]');

  for (const secret of extraSecrets) {
    if (!secret) continue;
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      cleaned = cleaned.split(trimmed).join('[REDACTED]');
    }
    if (trimmed.length === 128 && /^[0-9a-fA-F]{128}$/.test(trimmed)) {
      const seedHex = trimmed.slice(0, 64);
      cleaned = cleaned.split(seedHex).join('[REDACTED_KEY]');
    }
  }

  return cleaned.trim().slice(0, 360);
}

function redactIpTokens(value: string): string {
  let cleaned = value.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, '[REDACTED_IP]');
  // Strip bracketed or multi-colon IPv6 literals without disturbing short error codes like AUTH:401
  cleaned = cleaned.replace(/\[(?:[0-9a-fA-F:]{2,39}|::1)\](?::\d{1,5})?/g, '[REDACTED_IP]');
  cleaned = cleaned.replace(/(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}/g, '[REDACTED_IP]');
  cleaned = cleaned.replace(/\b(?:authorization|bearer)\s*[:=]?\s*[A-Za-z0-9._~+/-]{8,}=*/gi, '[REDACTED]');
  return cleaned;
}

function sanitizeSafeHeaderValue(
  rawValue: string | null,
  maxLen: number,
  extraSecrets: Array<string | undefined | null>,
  allowPattern?: RegExp
): string | null {
  if (!rawValue) return null;
  const singleLine = rawValue.replace(/[\r\n\t]+/g, ' ').trim();
  if (!singleLine) return null;
  if (net.isIP(singleLine.replace(/^\[|\]$/g, '')) !== 0) {
    return null;
  }
  const stripped = redactIpTokens(redactExnessSecrets(singleLine, extraSecrets)).trim();
  if (!stripped || stripped.includes('[REDACTED')) {
    return null;
  }
  const truncated = stripped.slice(0, maxLen).trim();
  if (!truncated || net.isIP(truncated.replace(/^\[|\]$/g, '')) !== 0) {
    return null;
  }
  if (allowPattern && !allowPattern.test(truncated)) {
    return null;
  }
  return truncated;
}

function extractSanitizedUpstreamErrorCode(
  parsedJson: unknown,
  extraSecrets: Array<string | undefined | null>
): string | null {
  const root = asRecord(parsedJson);
  if (!root) return null;
  const nestedError = asRecord(root.error);
  const nestedData = asRecord(root.data);
  const candidates: unknown[] = [
    root.code,
    root.error_code,
    root.errorCode,
    nestedError?.code,
    nestedError?.error_code,
    nestedError?.errorCode,
    nestedError?.type,
    nestedData?.code,
    nestedData?.error_code,
    typeof root.error === 'string' || typeof root.error === 'number' ? root.error : null,
  ];
  for (const cand of candidates) {
    if (typeof cand !== 'string' && typeof cand !== 'number') continue;
    const rawStr = String(cand).trim();
    if (!rawStr) continue;
    if (net.isIP(rawStr.replace(/^\[|\]$/g, '')) !== 0) continue;
    const cleaned = redactIpTokens(redactExnessSecrets(rawStr, extraSecrets))
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, 64);
    if (!cleaned || cleaned.includes('[REDACTED')) continue;
    if (net.isIP(cleaned.replace(/^\[|\]$/g, '')) !== 0) continue;
    if (/^[a-zA-Z0-9._:-]{1,64}$/.test(cleaned)) {
      return cleaned;
    }
  }
  return null;
}

/**
 * Builds strictly allowlisted, secret-free error metadata from an HTTP response.
 * Never returns raw response bodies, arbitrary headers, credentials, signatures, or IPs.
 */
export function buildSafeHttpErrorMetadata(params: {
  httpStatus: number | null;
  headers: Headers;
  rawText: string;
  bodyByteLength?: number;
  secretsToRedact?: Array<string | undefined | null>;
}): ExnessDirectHttpErrorMetadata {
  const secrets = params.secretsToRedact ?? [];
  const rawText = typeof params.rawText === 'string' ? params.rawText : '';
  const bodyByteLength =
    typeof params.bodyByteLength === 'number' && Number.isFinite(params.bodyByteLength) && params.bodyByteLength >= 0
      ? Math.trunc(params.bodyByteLength)
      : Buffer.byteLength(rawText, 'utf8');

  const contentType = sanitizeSafeHeaderValue(
    params.headers.get('content-type'),
    64,
    secrets,
    /^[a-z0-9.+-]+\/[a-z0-9.+-]+(?:\s*;\s*[a-z0-9._-]+=[a-z0-9._"'-]+)*$/i
  );
  const cfRay = sanitizeSafeHeaderValue(
    params.headers.get('cf-ray'),
    64,
    secrets,
    /^[a-zA-Z0-9._-]+$/
  );
  const server = sanitizeSafeHeaderValue(
    params.headers.get('server'),
    48,
    secrets,
    /^[a-zA-Z0-9._\s/-]+$/
  );

  const trimmed = rawText.trim();
  const isHtmlContentType = Boolean(contentType && /^text\/html\b|^application\/xhtml\+xml\b/i.test(contentType));
  const startsLikeHtml =
    /^\s*(?:<!doctype\s+html|<html|<head|<body|<script|<style|<title|<div|<p|<h[1-6]|<center)\b/i.test(
      trimmed
    ) ||
    (isHtmlContentType && trimmed.startsWith('<'));
  const hasHtmlClosingTag = /<\/(?:html|body|head|div|script|title)>/i.test(trimmed);

  let bodyClassification: ExnessDirectBodyClassification = 'OTHER';
  let upstreamErrorCode: string | null = null;

  if (!trimmed) {
    bodyClassification = 'EMPTY';
  } else if (startsLikeHtml) {
    bodyClassification = 'HTML';
  } else {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        bodyClassification = 'JSON_ERROR';
        upstreamErrorCode = extractSanitizedUpstreamErrorCode(parsed, secrets);
      } else {
        bodyClassification = hasHtmlClosingTag || isHtmlContentType ? 'HTML' : 'OTHER';
      }
    } catch {
      bodyClassification = hasHtmlClosingTag || (isHtmlContentType && /<[a-z!/]/i.test(trimmed)) ? 'HTML' : 'OTHER';
    }
  }

  return {
    httpStatus: params.httpStatus,
    contentType,
    cfRay,
    server,
    bodyByteLength,
    bodyClassification,
    upstreamErrorCode,
  };
}

export function parseRetryAfterMs(headerValue: string | null): number {
  if (!headerValue) return 60_000;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(
      MAX_RATE_LIMIT_COOLDOWN_MS,
      Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, Math.round(seconds * 1000))
    );
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, delta));
  }
  return 60_000;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readFiniteNumber(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const raw = obj[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim() !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function readString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const raw = obj[key];
    if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
  }
  return null;
}

function extractAccessPointCandidate(payload: unknown): string | null {
  if (typeof payload === 'string' && payload.trim()) return payload.trim();
  const obj = asRecord(payload);
  if (!obj) return null;

  const direct = readString(obj, [
    'access_point',
    'accessPoint',
    'api_base_url',
    'base_url',
    'baseUrl',
    'endpoint',
    'url',
    'host',
  ]);
  if (direct) return direct;

  const nestedData = asRecord(obj.data);
  if (nestedData) {
    const nested = readString(nestedData, [
      'access_point',
      'accessPoint',
      'api_base_url',
      'base_url',
      'baseUrl',
      'endpoint',
      'url',
      'host',
    ]);
    if (nested) return nested;
  }

  return null;
}

function extractAccountObject(payload: unknown): Record<string, unknown> | null {
  const obj = asRecord(payload);
  if (!obj) return null;
  if (typeof obj.is_demo === 'boolean' || 'trade_mode' in obj || 'currency' in obj) {
    return obj;
  }
  const nestedData = asRecord(obj.data);
  if (nestedData) return nestedData;
  const nestedAccount = asRecord(obj.account);
  if (nestedAccount) return nestedAccount;
  return obj;
}

function extractInstrumentsList(payload: unknown): ExnessDirectInstrumentSummary[] | null {
  const rawList = Array.isArray(payload)
    ? payload
    : (() => {
        const obj = asRecord(payload);
        if (!obj) return null;
        if (Array.isArray(obj.instruments)) return obj.instruments;
        if (Array.isArray(obj.items)) return obj.items;
        if (Array.isArray(obj.data)) return obj.data;
        const nested = asRecord(obj.data);
        if (nested && Array.isArray(nested.instruments)) return nested.instruments;
        return null;
      })();

  if (!rawList) return null;

  const results: ExnessDirectInstrumentSummary[] = [];
  for (const entry of rawList) {
    if (typeof entry === 'string' && entry.trim()) {
      results.push({ symbol: entry.trim() });
      continue;
    }
    const rec = asRecord(entry);
    if (!rec) continue;
    const symbol = readString(rec, ['symbol', 'instrument', 'name', 'id']);
    if (!symbol) continue;
    results.push({
      symbol,
      description: readString(rec, ['description', 'display_name', 'title']) ?? undefined,
      currencyBase: readString(rec, ['currency_base', 'base_currency']) ?? undefined,
      currencyQuote: readString(rec, ['currency_quote', 'quote_currency', 'profit_currency']) ?? undefined,
      tradeMode: readString(rec, ['trade_mode', 'mode']) ?? undefined,
    });
  }
  return results;
}

function extractLimitsSummary(payload: unknown): ExnessDirectApiLimitsSummary | null {
  const root = asRecord(payload);
  if (!root) return null;
  const obj = asRecord(root.data) ?? root;

  const requestsPerSecond = readFiniteNumber(obj, [
    'requests_per_second',
    'rps',
    'rate_limit_per_second',
  ]);
  const requestsPerMinute = readFiniteNumber(obj, [
    'requests_per_minute',
    'rpm',
    'rate_limit_per_minute',
  ]);

  let rawLimitCount: number | null = null;
  const listCandidate = Array.isArray(obj.limits)
    ? obj.limits
    : Array.isArray(root.limits)
      ? root.limits
      : null;
  if (listCandidate) {
    rawLimitCount = listCandidate.length;
  }

  const parts: string[] = [];
  if (requestsPerSecond !== null) parts.push(`${requestsPerSecond} req/s`);
  if (requestsPerMinute !== null) parts.push(`${requestsPerMinute} req/min`);
  if (parts.length === 0 && rawLimitCount !== null) {
    parts.push(`${rawLimitCount} limit rule(s) reported`);
  }

  return {
    requestsPerSecond,
    requestsPerMinute,
    rawLimitCount,
    summary: parts.length > 0 ? parts.join(' · ') : 'API limits endpoint responded',
  };
}

function isTradeModePermittingSnapshot(tradeMode: string | null): boolean {
  if (!tradeMode) return false;
  const normalized = tradeMode.trim().toLowerCase();
  if (
    normalized === 'disabled' ||
    normalized === 'none' ||
    normalized === 'closed' ||
    normalized === '0'
  ) {
    return false;
  }
  return true;
}

function extractSnapshotCounts(payload: unknown): {
  balance: number | null;
  equity: number | null;
  usedMargin: number | null;
  freeMargin: number | null;
  openPositionsCount: number | null;
  pendingOrdersCount: number | null;
} {
  const root = asRecord(payload);
  const obj = (root && asRecord(root.data)) || root || {};
  const positions = Array.isArray(obj.positions)
    ? obj.positions.length
    : Array.isArray(obj.open_positions)
      ? obj.open_positions.length
      : null;
  const orders = Array.isArray(obj.orders)
    ? obj.orders.length
    : Array.isArray(obj.pending_orders)
      ? obj.pending_orders.length
      : null;

  return {
    balance: readFiniteNumber(obj, ['balance']),
    equity: readFiniteNumber(obj, ['equity']),
    usedMargin: readFiniteNumber(obj, ['margin', 'used_margin', 'margin_used']),
    freeMargin: readFiniteNumber(obj, ['free_margin', 'margin_free']),
    openPositionsCount: positions,
    pendingOrdersCount: orders,
  };
}

function readEnvConfig(): ExnessDirectEnvConfig {
  return {
    apiKey: (process.env.EXN_API_KEY || '').trim(),
    privateKeyHex: (process.env.EXN_PRIVATE_KEY || '').trim(),
    accountId: (process.env.EXN_ACCOUNT_ID || '').trim(),
    discoveryBaseUrl: (process.env.EXN_DISCOVERY_BASE_URL || '').trim(),
    allowedAccessPointHostsRaw: (process.env.EXN_ALLOWED_ACCESS_POINT_HOSTS || '').trim(),
  };
}

function formatStatusLabel(status: ExnessDirectConnectionState): string {
  switch (status) {
    case 'GATEWAY_NOT_CONFIGURED':
      return 'Gateway URL Not Configured';
    case 'NOT_CONFIGURED':
      return 'Not Configured';
    case 'CONNECTING':
      return 'Connecting';
    case 'CONNECTED':
      return 'Connected';
    case 'BLOCKED':
      return 'Blocked';
    case 'ERROR':
      return 'Error';
  }
}

export class ExnessDirectClient {
  private fetchImpl: typeof fetch | null;
  private dnsLookupImpl: DnsLookupFn | null;
  private nowFn: () => number;
  private requestTimeoutMs: number;

  // Strictly runtime-only state — populated only from validated & allowlisted Access Point discovery
  private runtimeAccessPointOrigin: string | null = null;
  private runtimeAccessPointHost: string | null = null;
  private discoveredAccessPointHost: string | null = null;

  private status: ExnessDirectConnectionState = 'NOT_CONFIGURED';
  private connecting = false;
  private lastCheckedAtMs: number | null = null;
  private lastConnectedAtMs: number | null = null;
  private isDemoVerified = false;
  private currency: string | null = null;
  private balance: number | null = null;
  private equity: number | null = null;
  private usedMargin: number | null = null;
  private freeMargin: number | null = null;
  private tradeMode: string | null = null;
  private availableInstrumentsCount: number | null = null;
  private instrumentSample: ExnessDirectInstrumentSummary[] = [];
  private instrumentConditionsChecked = false;
  private instrumentConditionsSampleSymbol: string | null = null;
  private tradingSnapshotRetrieved = false;
  private openPositionsCount: number | null = null;
  private pendingOrdersCount: number | null = null;
  private apiLimits: ExnessDirectApiLimitsSummary | null = null;
  private cloudflareBlocked = false;
  private rateLimitUntilMs: number | null = null;
  private errorCode: ExnessDirectErrorCode | null = null;
  private errorMessage: string | null = null;
  private lastErrorMetadata: ExnessDirectHttpErrorMetadata | null = null;
  private steps: ExnessDirectStepResult[] = [];

  constructor(options?: {
    fetchImpl?: typeof fetch;
    dnsLookupImpl?: DnsLookupFn;
    nowFn?: () => number;
    requestTimeoutMs?: number;
  }) {
    this.fetchImpl = options?.fetchImpl ?? null;
    this.dnsLookupImpl = options?.dnsLookupImpl ?? (options?.fetchImpl ? null : defaultDnsLookup);
    this.nowFn = options?.nowFn ?? Date.now;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private clearDiscoveredSession(): void {
    this.runtimeAccessPointOrigin = null;
    this.runtimeAccessPointHost = null;
    this.discoveredAccessPointHost = null;
    this.isDemoVerified = false;
    this.currency = null;
    this.balance = null;
    this.equity = null;
    this.usedMargin = null;
    this.freeMargin = null;
    this.tradeMode = null;
    this.availableInstrumentsCount = null;
    this.instrumentSample = [];
    this.instrumentConditionsChecked = false;
    this.instrumentConditionsSampleSymbol = null;
    this.tradingSnapshotRetrieved = false;
    this.openPositionsCount = null;
    this.pendingOrdersCount = null;
    this.apiLimits = null;
  }

  /**
   * Disconnect clears runtime Access Point and cached account data.
   * Never mutates environment variables or broker authorization controls.
   */
  public disconnect(): void {
    this.clearDiscoveredSession();
    this.errorCode = null;
    this.errorMessage = null;
    this.lastErrorMetadata = null;
    this.steps = [];
    // Preserve active upstream 429 rate-limit cooldown so Disconnect->Verify cannot bypass it.
    // Explicit owner Disconnect clears the Cloudflare 1010 pause after gateway rules are fixed.
    this.cloudflareBlocked = false;
    if (this.rateLimitUntilMs !== null && this.rateLimitUntilMs <= this.nowFn()) {
      this.rateLimitUntilMs = null;
    }

    const cfg = readEnvConfig();
    if (!cfg.discoveryBaseUrl) {
      this.status = 'GATEWAY_NOT_CONFIGURED';
    } else if (!cfg.apiKey || !cfg.privateKeyHex || !cfg.accountId) {
      this.status = 'NOT_CONFIGURED';
    } else {
      this.status = 'NOT_CONFIGURED';
    }
  }

  public getRuntimeAccessPointUrl(): string | null {
    return this.runtimeAccessPointOrigin;
  }

  private buildConfigItems(cfg: ExnessDirectEnvConfig): ExnessDirectConfigItem[] {
    let gatewayHost: string | null = null;
    if (cfg.discoveryBaseUrl) {
      try {
        gatewayHost = validateExnessBaseUrl(cfg.discoveryBaseUrl, 'GATEWAY').host;
      } catch {
        gatewayHost = null;
      }
    }

    const privateKeyValidFormat = /^[0-9a-fA-F]{128}$/.test(cfg.privateKeyHex);

    return [
      {
        envVar: 'EXN_DISCOVERY_BASE_URL',
        configured: Boolean(cfg.discoveryBaseUrl),
        required: true,
        detail: !cfg.discoveryBaseUrl
          ? 'Gateway URL Not Configured — no requests will be sent.'
          : gatewayHost
            ? `Configured (${gatewayHost}).`
            : 'Set, but invalid or disallowed URL.',
      },
      {
        envVar: 'EXN_API_KEY',
        configured: Boolean(cfg.apiKey),
        required: true,
        detail: cfg.apiKey ? 'Configured server-side (masked).' : 'Missing server-side secret.',
      },
      {
        envVar: 'EXN_PRIVATE_KEY',
        configured: Boolean(cfg.privateKeyHex) && privateKeyValidFormat,
        required: true,
        detail: !cfg.privateKeyHex
          ? 'Missing 128-hex Ed25519 private key.'
          : privateKeyValidFormat
            ? 'Configured server-side (128-hex Ed25519, never exposed).'
            : 'Present, but must be 128 hexadecimal characters (64-byte Ed25519 key).',
      },
      {
        envVar: 'EXN_ACCOUNT_ID',
        configured: Boolean(cfg.accountId),
        required: true,
        detail: cfg.accountId
          ? `Configured (${maskMt5Login(cfg.accountId)}).`
          : 'Missing Exness DEMO account ID.',
      },
      {
        envVar: 'EXN_ALLOWED_ACCESS_POINT_HOSTS',
        configured: parseAllowedAccessPointHosts(cfg.allowedAccessPointHostsRaw).allowed.size > 0,
        required: true,
        detail: (() => {
          const parsed = parseAllowedAccessPointHosts(cfg.allowedAccessPointHostsRaw);
          if (parsed.allowed.size === 0) {
            return parsed.rejectedEntries > 0
              ? 'Entries ignored (exact hostnames only — no wildcards/URLs/ports).'
              : 'Not configured — discovered Access Point will be paused for explicit allowlisting.';
          }
          const suffix =
            parsed.rejectedEntries > 0
              ? ` (${parsed.rejectedEntries} invalid entry/entries ignored)`
              : '';
          return `${parsed.allowed.size} exact hostname(s) allowlisted${suffix}.`;
        })(),
      },
      {
        envVar: 'EXN_API_BASE_URL',
        configured: Boolean(this.runtimeAccessPointOrigin),
        required: false,
        detail: this.runtimeAccessPointHost
          ? `Populated from allowlisted host discovery (${this.runtimeAccessPointHost}).`
          : 'Populated automatically only after allowlisted host discovery.',
      },
    ];
  }

  public getStatusSnapshot(safety?: {
    realLocked?: boolean;
    realTradingAuthorized?: boolean;
  }): ExnessDirectStatusSnapshot {
    const cfg = readEnvConfig();
    let gatewayHost: string | null = null;
    if (cfg.discoveryBaseUrl) {
      try {
        gatewayHost = validateExnessBaseUrl(cfg.discoveryBaseUrl, 'GATEWAY').host;
      } catch {
        gatewayHost = null;
      }
    }

    const effectiveStatus: ExnessDirectConnectionState = this.connecting
      ? 'CONNECTING'
      : !cfg.discoveryBaseUrl && this.status !== 'CONNECTED'
        ? 'GATEWAY_NOT_CONFIGURED'
        : this.status;

    const lastCheckedIso =
      this.lastCheckedAtMs !== null ? new Date(this.lastCheckedAtMs).toISOString() : null;
    const lastConnectedIso =
      this.lastConnectedAtMs !== null ? new Date(this.lastConnectedAtMs).toISOString() : null;

    const nowMs = this.nowFn();
    const rateLimitUntilIso =
      this.rateLimitUntilMs !== null && this.rateLimitUntilMs > nowMs
        ? new Date(this.rateLimitUntilMs).toISOString()
        : null;

    return {
      broker: 'Exness',
      environment: 'DEMO',
      permission: 'READ-ONLY',
      status: effectiveStatus,
      statusLabel: formatStatusLabel(effectiveStatus),
      gatewayConfigured: Boolean(cfg.discoveryBaseUrl),
      gatewayHost,
      accessPointHost: this.runtimeAccessPointHost,
      discoveredAccessPointHost: this.discoveredAccessPointHost,
      maskedAccountId: cfg.accountId ? maskMt5Login(cfg.accountId) : null,
      configItems: this.buildConfigItems(cfg),
      lastCheckedAtIso: lastCheckedIso,
      lastCheckedNy: lastCheckedIso ? formatNyDateTime(lastCheckedIso) : null,
      lastCheckedUtc: lastCheckedIso ? formatUtcHms(lastCheckedIso) : null,
      lastConnectedAtIso: lastConnectedIso,
      lastConnectedNy: lastConnectedIso ? formatNyDateTime(lastConnectedIso) : null,
      lastConnectedUtc: lastConnectedIso ? formatUtcHms(lastConnectedIso) : null,
      isDemoVerified: this.isDemoVerified,
      currency: this.currency,
      balance: this.balance,
      equity: this.equity,
      usedMargin: this.usedMargin,
      freeMargin: this.freeMargin,
      tradeMode: this.tradeMode,
      availableInstrumentsCount: this.availableInstrumentsCount,
      instrumentSample: this.instrumentSample,
      instrumentConditionsChecked: this.instrumentConditionsChecked,
      instrumentConditionsSampleSymbol: this.instrumentConditionsSampleSymbol,
      tradingSnapshotRetrieved: this.tradingSnapshotRetrieved,
      openPositionsCount: this.openPositionsCount,
      pendingOrdersCount: this.pendingOrdersCount,
      apiLimits: this.apiLimits,
      cloudflareBlocked: this.cloudflareBlocked,
      rateLimitUntilIso,
      errorCode: this.errorCode,
      errorMessage:
        effectiveStatus === 'GATEWAY_NOT_CONFIGURED' && !this.errorMessage
          ? 'Gateway URL Not Configured. Set EXN_DISCOVERY_BASE_URL on the server before connecting.'
          : this.errorMessage,
      lastErrorMetadata: this.lastErrorMetadata,
      steps: this.steps,
      realLocked: safety?.realLocked ?? true,
      realTradingAuthorized: safety?.realTradingAuthorized ?? false,
    };
  }

  private async signedGetJson(params: {
    baseUrl: string;
    pathWithQuery: string;
    apiKey: string;
    privateKey: crypto.KeyObject;
    secretsToRedact: string[];
  }): Promise<{ ok: true; status: number; data: unknown } | { ok: false; error: ExnessDirectError }> {
    // Hard read-only guard: this client strictly issues GET requests only
    const method = 'GET';
    const fullUrl = `${params.baseUrl}${params.pathWithQuery}`;
    // Sign the exact pathname + query string transmitted on the wire (handles base URL prefixes)
    const transmittedUrl = new URL(fullUrl);
    const signedPathWithQuery = `${transmittedUrl.pathname}${transmittedUrl.search}`;
    const headers = buildExnessSignedHeaders({
      apiKey: params.apiKey,
      privateKey: params.privateKey,
      method,
      pathWithQuery: signedPathWithQuery,
      body: null,
      timestampMs: this.nowFn(),
      idempotencyKey: '',
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);

    try {
      // Connection-time DNS validation & IP pinning (no TOCTOU DNS rebinding)
      let pinnedAddress: DnsResolvedAddress | null = null;
      if (this.dnsLookupImpl) {
        try {
          pinnedAddress = await resolveAndPinPublicAddress(
            transmittedUrl.hostname,
            this.dnsLookupImpl
          );
        } catch (dnsErr) {
          const exnErr =
            dnsErr instanceof ExnessDirectError
              ? dnsErr
              : new ExnessDirectError({
                  code: 'DNS_VALIDATION_FAILED',
                  message: 'DNS validation blocked outbound connection.',
                });
          return { ok: false, error: exnErr };
        }
      }

      const outgoingHeaders = buildExnessTransportHeaders(headers, {
        Accept: 'application/json',
      });

      let status = 0;
      let responseHeaders: Headers;
      let rawText = '';
      let bodyByteLength = 0;

      if (this.fetchImpl) {
        const response = await this.fetchImpl(fullUrl, {
          method,
          redirect: 'manual',
          headers: outgoingHeaders,
          signal: controller.signal,
        });
        status = response.status;
        responseHeaders = response.headers;
        rawText = await response.text();
        bodyByteLength = Buffer.byteLength(rawText, 'utf8');
      } else {
        if (!pinnedAddress) {
          return {
            ok: false,
            error: new ExnessDirectError({
              code: 'DNS_VALIDATION_FAILED',
              message: 'DNS IP pinning is required for outbound HTTPS connections.',
            }),
          };
        }
        const pinnedRes = await pinnedHttpsGet({
          url: fullUrl,
          headers: outgoingHeaders,
          pinnedAddress,
          timeoutMs: this.requestTimeoutMs,
          signal: controller.signal,
        });
        status = pinnedRes.status;
        responseHeaders = pinnedRes.headers;
        rawText = pinnedRes.text;
        bodyByteLength = pinnedRes.bodyByteLength;
      }

      const response = { status, headers: responseHeaders, ok: status >= 200 && status < 300 };
      const metadataSecrets = [...params.secretsToRedact, headers['EXN-SIGN'], headers['EXN-DATA']];
      const buildMeta = () =>
        buildSafeHttpErrorMetadata({
          httpStatus: response.status,
          headers: responseHeaders,
          rawText,
          bodyByteLength,
          secretsToRedact: metadataSecrets,
        });

      // Refuse HTTP redirects so signed EXN-* headers can never be forwarded to an unvalidated host
      if (response.status >= 300 && response.status < 400) {
        return {
          ok: false,
          error: new ExnessDirectError({
            code: 'INVALID_ACCESS_POINT',
            httpStatus: response.status,
            errorMetadata: buildMeta(),
            message: `Exness API returned an unexpected HTTP redirect (${response.status}); redirects are blocked for security.`,
          }),
        };
      }

      if (isCloudflare1010Response(response.status, rawText)) {
        this.cloudflareBlocked = true;
        return {
          ok: false,
          error: new ExnessDirectError({
            code: 'CLOUDFLARE_1010_BLOCKED',
            httpStatus: response.status,
            cloudflare1010: true,
            errorMetadata: buildMeta(),
            message:
              'Upstream blocked this request with Cloudflare Error 1010. Repeated retries are halted to avoid escalation; verify gateway access rules and client allowlisting.',
          }),
        };
      }

      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
        this.rateLimitUntilMs = this.nowFn() + retryAfterMs;
        return {
          ok: false,
          error: new ExnessDirectError({
            code: 'RATE_LIMITED',
            httpStatus: 429,
            retryAfterMs,
            errorMetadata: buildMeta(),
            message: `Exness API rate limit reached (HTTP 429). Retry after ${Math.ceil(retryAfterMs / 1000)}s.`,
          }),
        };
      }

      if (response.status === 401) {
        return {
          ok: false,
          error: new ExnessDirectError({
            code: 'AUTH_FAILED',
            httpStatus: 401,
            errorMetadata: buildMeta(),
            message: 'Exness API authentication failed (HTTP 401). Verify EXN_API_KEY, EXN_PRIVATE_KEY, clock sync, and signing permissions.',
          }),
        };
      }

      if (response.status === 403) {
        const sanitized = redactExnessSecrets(rawText, params.secretsToRedact);
        return {
          ok: false,
          error: new ExnessDirectError({
            code: 'FORBIDDEN',
            httpStatus: 403,
            errorMetadata: buildMeta(),
            message: sanitized
              ? `Exness API denied access (HTTP 403): ${sanitized}`
              : 'Exness API denied access (HTTP 403). Check API key scopes and account permissions.',
          }),
        };
      }

      if (!response.ok) {
        const sanitized = redactExnessSecrets(rawText, params.secretsToRedact);
        return {
          ok: false,
          error: new ExnessDirectError({
            code: 'UPSTREAM_ERROR',
            httpStatus: response.status,
            errorMetadata: buildMeta(),
            message: sanitized
              ? `Exness API request failed (HTTP ${response.status}): ${sanitized}`
              : `Exness API request failed (HTTP ${response.status}).`,
          }),
        };
      }

      if (!rawText.trim()) {
        return {
          ok: false,
          error: new ExnessDirectError({
            code: 'MALFORMED_RESPONSE',
            httpStatus: response.status,
            errorMetadata: buildMeta(),
            message: 'Exness API returned an empty response body.',
          }),
        };
      }

      try {
        const parsed = JSON.parse(rawText) as unknown;
        return { ok: true, status: response.status, data: parsed };
      } catch {
        return {
          ok: false,
          error: new ExnessDirectError({
            code: 'MALFORMED_RESPONSE',
            httpStatus: response.status,
            errorMetadata: buildMeta(),
            message: 'Exness API returned malformed non-JSON data.',
          }),
        };
      }
    } catch (err) {
      if (err instanceof ExnessDirectError) {
        return { ok: false, error: err };
      }
      if (err instanceof Error && err.name === 'AbortError') {
        return {
          ok: false,
          error: new ExnessDirectError({
            code: 'TIMEOUT',
            message: `Exness API request timed out after ${Math.round(this.requestTimeoutMs / 1000)}s.`,
          }),
        };
      }
      const msg = err instanceof Error ? err.message : 'Network error';
      return {
        ok: false,
        error: new ExnessDirectError({
          code: 'NETWORK_ERROR',
          message: `Exness API network error: ${redactExnessSecrets(msg, params.secretsToRedact)}`,
        }),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Executes the strictly read-only Exness Trader API connection & verification sequence.
   * Never issues POST requests, never assumes a default gateway URL, and strictly blocks
   * any non-DEMO account before requesting further account data.
   */
  public async connectAndVerify(safety?: {
    realLocked?: boolean;
    realTradingAuthorized?: boolean;
  }): Promise<{ ok: boolean; statusSnapshot: ExnessDirectStatusSnapshot }> {
    if (this.connecting) {
      return { ok: false, statusSnapshot: this.getStatusSnapshot(safety) };
    }

    const nowMs = this.nowFn();
    this.lastCheckedAtMs = nowMs;
    this.steps = [];

    // Do not retry after a confirmed Cloudflare 1010 block
    if (this.cloudflareBlocked) {
      this.status = 'BLOCKED';
      this.errorCode = 'CLOUDFLARE_1010_BLOCKED';
      this.errorMessage =
        'Connection check paused because upstream returned Cloudflare Error 1010. Resolve gateway access rules before disconnecting to reset and retry.';
      return { ok: false, statusSnapshot: this.getStatusSnapshot(safety) };
    }

    // Honor active rate-limit cooldown
    if (this.rateLimitUntilMs !== null && this.rateLimitUntilMs > nowMs) {
      const remainingSec = Math.ceil((this.rateLimitUntilMs - nowMs) / 1000);
      this.status = 'ERROR';
      this.errorCode = 'RATE_LIMITED';
      this.errorMessage = `Rate limit cooldown active. Retry in ${remainingSec}s.`;
      return { ok: false, statusSnapshot: this.getStatusSnapshot(safety) };
    }

    const cfg = readEnvConfig();
    const secretsToRedact = [cfg.apiKey, cfg.privateKeyHex, cfg.accountId];

    // Step 0: Never assume api.exness.com or api.exness-api.com; zero network calls if missing
    if (!cfg.discoveryBaseUrl) {
      this.clearDiscoveredSession();
      this.lastErrorMetadata = null;
      this.status = 'GATEWAY_NOT_CONFIGURED';
      this.errorCode = 'GATEWAY_NOT_CONFIGURED';
      this.errorMessage = 'Gateway URL Not Configured';
      this.steps.push({
        step: 'CONFIG_CHECK',
        label: 'Gateway & credential configuration',
        status: 'BLOCKED',
        httpStatus: null,
        detail: 'EXN_DISCOVERY_BASE_URL is missing. No network request was made.',
      });
      return { ok: false, statusSnapshot: this.getStatusSnapshot(safety) };
    }

    let gateway: { origin: string; host: string };
    try {
      gateway = validateExnessBaseUrl(cfg.discoveryBaseUrl, 'GATEWAY');
    } catch (err) {
      this.clearDiscoveredSession();
      this.lastErrorMetadata = null;
      const exnErr =
        err instanceof ExnessDirectError
          ? err
          : new ExnessDirectError({
              code: 'INVALID_GATEWAY_URL',
              message: 'EXN_DISCOVERY_BASE_URL is invalid.',
            });
      this.status = 'ERROR';
      this.errorCode = exnErr.code;
      this.errorMessage = exnErr.message;
      this.steps.push({
        step: 'CONFIG_CHECK',
        label: 'Gateway & credential configuration',
        status: 'FAILED',
        httpStatus: null,
        detail: exnErr.message,
      });
      return { ok: false, statusSnapshot: this.getStatusSnapshot(safety) };
    }

    if (!cfg.apiKey || !cfg.privateKeyHex || !cfg.accountId) {
      this.clearDiscoveredSession();
      this.lastErrorMetadata = null;
      this.status = 'NOT_CONFIGURED';
      this.errorCode = 'MISSING_CREDENTIALS';
      this.errorMessage =
        'Missing required Exness credentials (EXN_API_KEY, EXN_PRIVATE_KEY, or EXN_ACCOUNT_ID).';
      this.steps.push({
        step: 'CONFIG_CHECK',
        label: 'Gateway & credential configuration',
        status: 'FAILED',
        httpStatus: null,
        detail: this.errorMessage,
      });
      return { ok: false, statusSnapshot: this.getStatusSnapshot(safety) };
    }

    if (!isValidAccountId(cfg.accountId)) {
      this.clearDiscoveredSession();
      this.lastErrorMetadata = null;
      this.status = 'ERROR';
      this.errorCode = 'MISSING_CREDENTIALS';
      this.errorMessage = 'EXN_ACCOUNT_ID contains disallowed characters or invalid format.';
      this.steps.push({
        step: 'CONFIG_CHECK',
        label: 'Gateway & credential configuration',
        status: 'FAILED',
        httpStatus: null,
        detail: this.errorMessage,
      });
      return { ok: false, statusSnapshot: this.getStatusSnapshot(safety) };
    }

    let privateKey: crypto.KeyObject;
    try {
      privateKey = parseEd25519PrivateKeyFromHex(cfg.privateKeyHex);
    } catch (err) {
      this.clearDiscoveredSession();
      this.lastErrorMetadata = null;
      const exnErr =
        err instanceof ExnessDirectError
          ? err
          : new ExnessDirectError({
              code: 'INVALID_PRIVATE_KEY',
              message: 'Invalid EXN_PRIVATE_KEY format.',
            });
      this.status = 'ERROR';
      this.errorCode = exnErr.code;
      this.errorMessage = exnErr.message;
      this.steps.push({
        step: 'CONFIG_CHECK',
        label: 'Gateway & credential configuration',
        status: 'FAILED',
        httpStatus: null,
        detail: exnErr.message,
      });
      return { ok: false, statusSnapshot: this.getStatusSnapshot(safety) };
    }

    this.steps.push({
      step: 'CONFIG_CHECK',
      label: 'Gateway & credential configuration',
      status: 'PASSED',
      httpStatus: null,
      detail: `Gateway host validated (${gateway.host}); Ed25519 key loaded server-side.`,
    });

    this.connecting = true;
    this.errorCode = null;
    this.errorMessage = null;
    this.lastErrorMetadata = null;
    this.clearDiscoveredSession();

    const finish = (ok: boolean) => {
      this.connecting = false;
      return { ok, statusSnapshot: this.getStatusSnapshot(safety) };
    };

    try {
      const encodedAccountId = encodeURIComponent(cfg.accountId);

      // Step 1: Signed Access Point discovery (exact path+query signed, never reordered)
      const discoveryPath = `/v1/trading/access-point?account_id=${encodedAccountId}`;
      const discoveryRes = await this.signedGetJson({
        baseUrl: gateway.origin,
        pathWithQuery: discoveryPath,
        apiKey: cfg.apiKey,
        privateKey,
        secretsToRedact,
      });

      if (!discoveryRes.ok) {
        this.status = discoveryRes.error.cloudflare1010 ? 'BLOCKED' : 'ERROR';
        this.errorCode = discoveryRes.error.code;
        this.errorMessage = discoveryRes.error.message;
        this.lastErrorMetadata = discoveryRes.error.errorMetadata;
        this.steps.push({
          step: 'ACCESS_POINT_DISCOVERY',
          label: 'Access point discovery',
          status: discoveryRes.error.cloudflare1010 ? 'BLOCKED' : 'FAILED',
          httpStatus: discoveryRes.error.httpStatus,
          detail: discoveryRes.error.message,
        });
        return finish(false);
      }

      const rawAccessPoint = extractAccessPointCandidate(discoveryRes.data);
      if (!rawAccessPoint) {
        this.status = 'ERROR';
        this.errorCode = 'MALFORMED_RESPONSE';
        this.errorMessage = 'Access point discovery response did not contain a valid access point URL.';
        this.steps.push({
          step: 'ACCESS_POINT_DISCOVERY',
          label: 'Access point discovery',
          status: 'FAILED',
          httpStatus: discoveryRes.status,
          detail: this.errorMessage,
        });
        return finish(false);
      }

      let accessPoint: { origin: string; host: string; hostname: string };
      try {
        accessPoint = validateExnessBaseUrl(rawAccessPoint, 'ACCESS_POINT');
      } catch (err) {
        const exnErr =
          err instanceof ExnessDirectError
            ? err
            : new ExnessDirectError({
                code: 'INVALID_ACCESS_POINT',
                message: 'Discovered Access Point URL failed safety validation.',
              });
        this.status = 'ERROR';
        this.errorCode = exnErr.code;
        this.errorMessage = exnErr.message;
        this.steps.push({
          step: 'ACCESS_POINT_DISCOVERY',
          label: 'Access point discovery',
          status: 'FAILED',
          httpStatus: discoveryRes.status,
          detail: exnErr.message,
        });
        return finish(false);
      }

      this.steps.push({
        step: 'ACCESS_POINT_DISCOVERY',
        label: 'Access point discovery',
        status: 'PASSED',
        httpStatus: discoveryRes.status,
        detail: `Discovered HTTPS candidate host ${accessPoint.hostname}.`,
      });

      // Exact server-only allowlist check (re-evaluated on every connection; no wildcards/suffixes)
      const { allowed: allowedAccessPointHosts } = parseAllowedAccessPointHosts(
        cfg.allowedAccessPointHostsRaw
      );
      if (!isAccessPointHostAllowlisted(accessPoint.hostname, allowedAccessPointHosts)) {
        this.runtimeAccessPointOrigin = null;
        this.runtimeAccessPointHost = null;
        this.discoveredAccessPointHost = accessPoint.hostname;
        this.status = 'BLOCKED';
        this.errorCode = 'ACCESS_POINT_ALLOWLIST_REQUIRED';
        this.errorMessage = `Discovered Access Point host "${accessPoint.hostname}" is not in EXN_ALLOWED_ACCESS_POINT_HOSTS. No account-scoped requests were sent.`;
        this.steps.push({
          step: 'ACCESS_POINT_ALLOWLIST',
          label: 'Exact Access Point allowlist',
          status: 'BLOCKED',
          httpStatus: discoveryRes.status,
          detail: `ACCESS_POINT_ALLOWLIST_REQUIRED — add exact host "${accessPoint.hostname}" to server env EXN_ALLOWED_ACCESS_POINT_HOSTS and verify again.`,
        });
        return finish(false);
      }

      // Populate runtime Access Point ONLY after passing URL + exact allowlist checks
      this.runtimeAccessPointOrigin = accessPoint.origin;
      this.runtimeAccessPointHost = accessPoint.hostname;
      this.discoveredAccessPointHost = accessPoint.hostname;
      this.steps.push({
        step: 'ACCESS_POINT_ALLOWLIST',
        label: 'Exact Access Point allowlist',
        status: 'PASSED',
        httpStatus: null,
        detail: `Verified exact allowlisted host ${accessPoint.hostname}.`,
      });

      // Step 2: Account info on the discovered Access Point
      const accountPath = `/v1/configuration/accounts/${encodedAccountId}/account`;
      const accountRes = await this.signedGetJson({
        baseUrl: accessPoint.origin,
        pathWithQuery: accountPath,
        apiKey: cfg.apiKey,
        privateKey,
        secretsToRedact,
      });

      if (!accountRes.ok) {
        this.clearDiscoveredSession();
        this.status = accountRes.error.cloudflare1010 ? 'BLOCKED' : 'ERROR';
        this.errorCode = accountRes.error.code;
        this.errorMessage = accountRes.error.message;
        this.lastErrorMetadata = accountRes.error.errorMetadata;
        this.steps.push({
          step: 'ACCOUNT_INFO',
          label: 'Account configuration lookup',
          status: accountRes.error.cloudflare1010 ? 'BLOCKED' : 'FAILED',
          httpStatus: accountRes.error.httpStatus,
          detail: accountRes.error.message,
        });
        return finish(false);
      }

      const accountObj = extractAccountObject(accountRes.data);
      if (!accountObj) {
        this.clearDiscoveredSession();
        this.status = 'ERROR';
        this.errorCode = 'MALFORMED_RESPONSE';
        this.errorMessage = 'Account endpoint returned an unrecognized response shape.';
        this.steps.push({
          step: 'ACCOUNT_INFO',
          label: 'Account configuration lookup',
          status: 'FAILED',
          httpStatus: accountRes.status,
          detail: this.errorMessage,
        });
        return finish(false);
      }

      this.steps.push({
        step: 'ACCOUNT_INFO',
        label: 'Account configuration lookup',
        status: 'PASSED',
        httpStatus: accountRes.status,
        detail: 'Account metadata retrieved.',
      });

      // Step 3: STRICT DEMO-ONLY verification (must be explicit boolean true)
      if (accountObj.is_demo !== true) {
        this.clearDiscoveredSession();
        this.status = 'BLOCKED';
        this.errorCode = 'NON_DEMO_ACCOUNT_BLOCKED';
        this.errorMessage =
          'Connection blocked: account did not verify is_demo === true. Phase 2 strictly permits DEMO accounts only.';
        this.steps.push({
          step: 'DEMO_VERIFICATION',
          label: 'Strict DEMO account verification',
          status: 'BLOCKED',
          httpStatus: accountRes.status,
          detail: 'Blocked immediately because is_demo is not strictly true. No further requests were made.',
        });
        return finish(false);
      }

      this.isDemoVerified = true;
      this.currency = readString(accountObj, ['currency', 'account_currency']);
      this.balance = readFiniteNumber(accountObj, ['balance']);
      this.equity = readFiniteNumber(accountObj, ['equity']);
      this.usedMargin = readFiniteNumber(accountObj, ['margin', 'used_margin', 'margin_used']);
      this.freeMargin = readFiniteNumber(accountObj, ['free_margin', 'margin_free']);
      this.tradeMode =
        readString(accountObj, ['trade_mode', 'mode']) ??
        (typeof accountObj.trade_mode === 'number' ? String(accountObj.trade_mode) : null);

      this.steps.push({
        step: 'DEMO_VERIFICATION',
        label: 'Strict DEMO account verification',
        status: 'PASSED',
        httpStatus: accountRes.status,
        detail: 'Verified is_demo === true.',
      });

      // Step 4: Retrieve API limits (graceful degradation if unsupported on endpoint path)
      const limitsPath = `/v1/configuration/accounts/${encodedAccountId}/limits`;
      const limitsRes = await this.signedGetJson({
        baseUrl: accessPoint.origin,
        pathWithQuery: limitsPath,
        apiKey: cfg.apiKey,
        privateKey,
        secretsToRedact,
      });

      if (limitsRes.ok) {
        this.apiLimits = extractLimitsSummary(limitsRes.data);
        this.steps.push({
          step: 'API_LIMITS',
          label: 'API limits lookup',
          status: 'PASSED',
          httpStatus: limitsRes.status,
          detail: this.apiLimits?.summary ?? 'API limits retrieved.',
        });
      } else if (limitsRes.error.cloudflare1010 || limitsRes.error.code === 'RATE_LIMITED') {
        this.status = limitsRes.error.cloudflare1010 ? 'BLOCKED' : 'ERROR';
        this.errorCode = limitsRes.error.code;
        this.errorMessage = limitsRes.error.message;
        this.lastErrorMetadata = limitsRes.error.errorMetadata;
        this.steps.push({
          step: 'API_LIMITS',
          label: 'API limits lookup',
          status: limitsRes.error.cloudflare1010 ? 'BLOCKED' : 'FAILED',
          httpStatus: limitsRes.error.httpStatus,
          detail: limitsRes.error.message,
        });
        return finish(false);
      } else {
        this.steps.push({
          step: 'API_LIMITS',
          label: 'API limits lookup',
          status: 'SKIPPED',
          httpStatus: limitsRes.error.httpStatus,
          detail: `Limits endpoint unavailable (${limitsRes.error.httpStatus ?? limitsRes.error.code}).`,
        });
      }

      // Step 5: Retrieve available instruments
      const instrumentsPath = `/v1/configuration/accounts/${encodedAccountId}/instruments`;
      const instrumentsRes = await this.signedGetJson({
        baseUrl: accessPoint.origin,
        pathWithQuery: instrumentsPath,
        apiKey: cfg.apiKey,
        privateKey,
        secretsToRedact,
      });

      if (instrumentsRes.ok) {
        const list = extractInstrumentsList(instrumentsRes.data);
        if (list) {
          this.availableInstrumentsCount = list.length;
          this.instrumentSample = list.slice(0, MAX_INSTRUMENT_SAMPLE);
          this.steps.push({
            step: 'INSTRUMENTS',
            label: 'Available instruments',
            status: 'PASSED',
            httpStatus: instrumentsRes.status,
            detail: `${list.length} available instrument(s) reported.`,
          });
        } else {
          this.steps.push({
            step: 'INSTRUMENTS',
            label: 'Available instruments',
            status: 'SKIPPED',
            httpStatus: instrumentsRes.status,
            detail: 'Instruments response format unrecognized; count left unavailable.',
          });
        }
      } else if (
        instrumentsRes.error.cloudflare1010 ||
        instrumentsRes.error.code === 'RATE_LIMITED'
      ) {
        this.status = instrumentsRes.error.cloudflare1010 ? 'BLOCKED' : 'ERROR';
        this.errorCode = instrumentsRes.error.code;
        this.errorMessage = instrumentsRes.error.message;
        this.lastErrorMetadata = instrumentsRes.error.errorMetadata;
        this.steps.push({
          step: 'INSTRUMENTS',
          label: 'Available instruments',
          status: instrumentsRes.error.cloudflare1010 ? 'BLOCKED' : 'FAILED',
          httpStatus: instrumentsRes.error.httpStatus,
          detail: instrumentsRes.error.message,
        });
        return finish(false);
      } else {
        this.steps.push({
          step: 'INSTRUMENTS',
          label: 'Available instruments',
          status: 'SKIPPED',
          httpStatus: instrumentsRes.error.httpStatus,
          detail: `Instruments endpoint unavailable (${instrumentsRes.error.httpStatus ?? instrumentsRes.error.code}).`,
        });
      }

      // Step 6: Retrieve instrument conditions when available (single bounded probe)
      const firstInstrument = this.instrumentSample[0]?.symbol;
      if (firstInstrument) {
        const conditionsPath = `/v1/configuration/accounts/${encodedAccountId}/instruments/${encodeURIComponent(firstInstrument)}/conditions`;
        const condRes = await this.signedGetJson({
          baseUrl: accessPoint.origin,
          pathWithQuery: conditionsPath,
          apiKey: cfg.apiKey,
          privateKey,
          secretsToRedact,
        });
        if (condRes.ok) {
          this.instrumentConditionsChecked = true;
          this.instrumentConditionsSampleSymbol = firstInstrument;
          this.steps.push({
            step: 'INSTRUMENT_CONDITIONS',
            label: 'Instrument conditions',
            status: 'PASSED',
            httpStatus: condRes.status,
            detail: `Checked conditions for ${firstInstrument}.`,
          });
        } else if (condRes.error.cloudflare1010 || condRes.error.code === 'RATE_LIMITED') {
          this.status = condRes.error.cloudflare1010 ? 'BLOCKED' : 'ERROR';
          this.errorCode = condRes.error.code;
          this.errorMessage = condRes.error.message;
          this.lastErrorMetadata = condRes.error.errorMetadata;
          this.steps.push({
            step: 'INSTRUMENT_CONDITIONS',
            label: 'Instrument conditions',
            status: condRes.error.cloudflare1010 ? 'BLOCKED' : 'FAILED',
            httpStatus: condRes.error.httpStatus,
            detail: condRes.error.message,
          });
          return finish(false);
        } else {
          this.steps.push({
            step: 'INSTRUMENT_CONDITIONS',
            label: 'Instrument conditions',
            status: 'SKIPPED',
            httpStatus: condRes.error.httpStatus,
            detail: `Conditions unavailable for ${firstInstrument} (${condRes.error.httpStatus ?? condRes.error.code}).`,
          });
        }
      } else {
        this.steps.push({
          step: 'INSTRUMENT_CONDITIONS',
          label: 'Instrument conditions',
          status: 'SKIPPED',
          httpStatus: null,
          detail: 'Skipped because no instruments were returned.',
        });
      }

      // Step 7: Trading snapshot ONLY when account trade_mode permits it
      if (!isTradeModePermittingSnapshot(this.tradeMode)) {
        this.steps.push({
          step: 'TRADING_SNAPSHOT',
          label: 'Read-only trading snapshot',
          status: 'SKIPPED',
          httpStatus: null,
          detail: this.tradeMode
            ? `Skipped because trade_mode="${this.tradeMode}" does not permit snapshot retrieval.`
            : 'Skipped because trade_mode was not reported by account endpoint.',
        });
      } else {
        const snapshotPath = `/v1/trading/accounts/${encodedAccountId}/snapshot`;
        const snapRes = await this.signedGetJson({
          baseUrl: accessPoint.origin,
          pathWithQuery: snapshotPath,
          apiKey: cfg.apiKey,
          privateKey,
          secretsToRedact,
        });
        if (snapRes.ok) {
          this.tradingSnapshotRetrieved = true;
          const counts = extractSnapshotCounts(snapRes.data);
          if (counts.balance !== null) this.balance = counts.balance;
          if (counts.equity !== null) this.equity = counts.equity;
          if (counts.usedMargin !== null) this.usedMargin = counts.usedMargin;
          if (counts.freeMargin !== null) this.freeMargin = counts.freeMargin;
          this.openPositionsCount = counts.openPositionsCount;
          this.pendingOrdersCount = counts.pendingOrdersCount;
          this.steps.push({
            step: 'TRADING_SNAPSHOT',
            label: 'Read-only trading snapshot',
            status: 'PASSED',
            httpStatus: snapRes.status,
            detail: 'Read-only snapshot retrieved.',
          });
        } else if (snapRes.error.cloudflare1010 || snapRes.error.code === 'RATE_LIMITED') {
          this.status = snapRes.error.cloudflare1010 ? 'BLOCKED' : 'ERROR';
          this.errorCode = snapRes.error.code;
          this.errorMessage = snapRes.error.message;
          this.lastErrorMetadata = snapRes.error.errorMetadata;
          this.steps.push({
            step: 'TRADING_SNAPSHOT',
            label: 'Read-only trading snapshot',
            status: snapRes.error.cloudflare1010 ? 'BLOCKED' : 'FAILED',
            httpStatus: snapRes.error.httpStatus,
            detail: snapRes.error.message,
          });
          return finish(false);
        } else {
          this.steps.push({
            step: 'TRADING_SNAPSHOT',
            label: 'Read-only trading snapshot',
            status: 'SKIPPED',
            httpStatus: snapRes.error.httpStatus,
            detail: `Snapshot endpoint unavailable (${snapRes.error.httpStatus ?? snapRes.error.code}).`,
          });
        }
      }

      this.status = 'CONNECTED';
      this.lastConnectedAtMs = this.nowFn();
      this.errorCode = null;
      this.errorMessage = null;
      this.lastErrorMetadata = null;
      return finish(true);
    } finally {
      this.connecting = false;
    }
  }
}

export const exnessDirectClient = new ExnessDirectClient();
