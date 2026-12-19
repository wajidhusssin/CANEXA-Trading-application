import crypto from 'node:crypto';
import { formatNyDateTime, formatUtcHms } from '../src/utils/timezone.ts';
import type {
  BrokerBridgeRequirement,
  BrokerConnectionSnapshot,
  BrokerConnectionState,
  BrokerConnectionsResponse,
  BrokerReportedInstrumentSpec,
  EnvironmentMode,
  FeedStatus,
  InstrumentSpec,
} from '../src/types/cabnexa.ts';

interface InternalConnectionRuntime {
  status: BrokerConnectionState;
  maskedLogin: string | null;
  server: string | null;
  authenticated: boolean;
  lastConnectedAt: string | null;
  lastAttemptAt: string | null;
  lastGenuineTickAtMs: number | null;
  lastHeartbeatAtMs: number | null;
  balance: number | null;
  equity: number | null;
  currency: string | null;
  errorMessage: string | null;
  missingInfrastructure: string[];
  // Strictly server-side in-memory bridge session token/id; never persisted or returned to browser
  sessionRef: string | null;
}

const runtime: Record<EnvironmentMode, InternalConnectionRuntime> = {
  DEMO: {
    status: 'DISCONNECTED',
    maskedLogin: null,
    server: null,
    authenticated: false,
    lastConnectedAt: null,
    lastAttemptAt: null,
    lastGenuineTickAtMs: null,
    lastHeartbeatAtMs: null,
    balance: null,
    equity: null,
    currency: null,
    errorMessage: null,
    missingInfrastructure: [],
    sessionRef: null,
  },
  REAL: {
    status: 'DISCONNECTED',
    maskedLogin: null,
    server: null,
    authenticated: false,
    lastConnectedAt: null,
    lastAttemptAt: null,
    lastGenuineTickAtMs: null,
    lastHeartbeatAtMs: null,
    balance: null,
    equity: null,
    currency: null,
    errorMessage: null,
    missingInfrastructure: [],
    sessionRef: null,
  },
};

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export const OWNER_SESSION_COOKIE = 'cabnexa_owner_session';
const OWNER_SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours
const MAX_OWNER_SESSIONS = 32;
const ownerSessions = new Map<string, { createdAtMs: number; expiresAtMs: number }>();

function getConfiguredOwnerToken(): string {
  return (process.env.CABNEXA_OWNER_ACCESS_TOKEN || '').trim();
}

export function isOwnerAuthConfigured(): boolean {
  return Boolean(getConfiguredOwnerToken());
}

export function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader || typeof cookieHeader !== 'string') return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function pruneExpiredOwnerSessions(nowMs = Date.now()): void {
  for (const [token, meta] of ownerSessions.entries()) {
    if (meta.expiresAtMs <= nowMs) {
      ownerSessions.delete(token);
    }
  }
}

export function createOwnerSession(providedToken: unknown):
  | { ok: true; sessionToken: string; expiresAtMs: number }
  | { ok: false; status: 400 | 403 | 503; error: string } {
  const expected = getConfiguredOwnerToken();
  if (!expected) {
    return {
      ok: false,
      status: 503,
      error: 'Owner authentication secret (CABNEXA_OWNER_ACCESS_TOKEN) is not configured on this server.',
    };
  }
  if (typeof providedToken !== 'string' || !providedToken.trim()) {
    return { ok: false, status: 400, error: 'Owner access token is required.' };
  }
  if (!constantTimeEquals(providedToken.trim(), expected)) {
    return { ok: false, status: 403, error: 'Invalid owner access token.' };
  }

  const nowMs = Date.now();
  pruneExpiredOwnerSessions(nowMs);
  if (ownerSessions.size >= MAX_OWNER_SESSIONS) {
    const oldestKey = ownerSessions.keys().next().value;
    if (oldestKey) ownerSessions.delete(oldestKey);
  }
  const sessionToken = crypto.randomBytes(32).toString('hex');
  const expiresAtMs = nowMs + OWNER_SESSION_TTL_MS;
  ownerSessions.set(sessionToken, { createdAtMs: nowMs, expiresAtMs });
  return { ok: true, sessionToken, expiresAtMs };
}

export function revokeOwnerSession(cookieHeader: string | undefined): void {
  const token = parseCookieValue(cookieHeader, OWNER_SESSION_COOKIE);
  if (token) {
    ownerSessions.delete(token);
  }
}

export function verifyOwnerAuth(
  authHeader: string | undefined,
  cookieHeader: string | undefined
): { ok: true; method: 'COOKIE' | 'BEARER' } | { ok: false; status: 401 | 403 | 503; error: string } {
  const expected = getConfiguredOwnerToken();
  if (!expected) {
    return {
      ok: false,
      status: 503,
      error: 'Owner authentication is not configured. Set CABNEXA_OWNER_ACCESS_TOKEN in backend Secrets.',
    };
  }

  // 1. Check Authorization: Bearer <token>
  if (typeof authHeader === 'string' && authHeader.trim()) {
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    if (!match || !match[1]) {
      return {
        ok: false,
        status: 401,
        error: 'Malformed Authorization header. Expected "Bearer <owner-token>".',
      };
    }
    if (!constantTimeEquals(match[1], expected)) {
      return { ok: false, status: 403, error: 'Invalid owner authorization token.' };
    }
    return { ok: true, method: 'BEARER' };
  }

  // 2. Check HttpOnly server-issued owner session cookie
  const cookieToken = parseCookieValue(cookieHeader, OWNER_SESSION_COOKIE);
  if (!cookieToken) {
    return {
      ok: false,
      status: 401,
      error: 'Owner authentication required.',
    };
  }
  const nowMs = Date.now();
  pruneExpiredOwnerSessions(nowMs);
  for (const [storedToken, meta] of ownerSessions.entries()) {
    if (meta.expiresAtMs > nowMs && constantTimeEquals(cookieToken, storedToken)) {
      return { ok: true, method: 'COOKIE' };
    }
  }
  return {
    ok: false,
    status: 401,
    error: 'Owner session expired or invalid. Please sign in again.',
  };
}

export const CSRF_HEADER_NAME = 'x-cabnexa-csrf';
export const CSRF_HEADER_VALUE = '1';

/**
 * Safely resolves Express `trust proxy` configuration from TRUST_PROXY env var.
 * - Unset / empty / "false" / "0" -> false (local/direct development default)
 * - Non-negative integer (e.g., "1" for verified direct Cloud Run GFE ingress) -> hop count
 * - Explicit "loopback" or comma-separated IP/CIDR list -> string[]
 * - Wildcard "true" is rejected and fails safe to false.
 */
export function resolveTrustProxySetting(raw = process.env.TRUST_PROXY): boolean | number | string[] {
  const val = (raw ?? '').trim();
  if (!val || val.toLowerCase() === 'false' || val === '0') return false;
  if (val.toLowerCase() === 'true') {
    console.warn('[SECURITY] Ignoring unsafe TRUST_PROXY="true". Specify an exact hop count (e.g., "1") or explicit proxy IP/CIDR list.');
    return false;
  }
  if (/^\d+$/.test(val)) {
    const hops = Number(val);
    if (Number.isSafeInteger(hops) && hops >= 1 && hops <= 10) return hops;
    return false;
  }
  const entries = val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return entries.length > 0 ? entries : false;
}

function parseHttpOrigin(raw: string, requireHttps = false): string | null {
  const cleaned = raw.trim();
  if (!cleaned || cleaned.toLowerCase() === 'null') return null;
  try {
    const parsed = new URL(cleaned);
    if (requireHttps) {
      if (parsed.protocol !== 'https:') return null;
    } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function getPreviewOrigins(): Set<string> {
  const origins = new Set<string>();
  const rawList = process.env.CABNEXA_PREVIEW_ORIGINS || '';
  for (const part of rawList.split(',')) {
    const normalized = parseHttpOrigin(part, true);
    if (normalized) origins.add(normalized);
  }
  return origins;
}

/**
 * Returns explicit trusted browser origins from env vars (NEVER from Host / X-Forwarded-Host headers).
 * In non-production mode (or when CABNEXA_ALLOW_LOCALHOST_ORIGINS="true"), includes exact loopback origins for `port`.
 */
export function getTrustedOrigins(port: number): Set<string> {
  const origins = new Set<string>();

  const appUrlOrigin = parseHttpOrigin(process.env.APP_URL || '', false);
  if (appUrlOrigin) origins.add(appUrlOrigin);

  const configuredList = process.env.CABNEXA_ALLOWED_ORIGINS || '';
  for (const part of configuredList.split(',')) {
    const normalized = parseHttpOrigin(part, false);
    if (normalized) origins.add(normalized);
  }

  for (const previewOrigin of getPreviewOrigins()) {
    origins.add(previewOrigin);
  }

  if (process.env.NODE_ENV !== 'production' || process.env.CABNEXA_ALLOW_LOCALHOST_ORIGINS === 'true') {
    origins.add(`http://127.0.0.1:${port}`);
    origins.add(`http://localhost:${port}`);
  }

  return origins;
}

export function validateRequestOrigin(params: {
  originHeader: string | undefined;
  refererHeader: string | undefined;
  trustedOrigins: Set<string>;
}): { ok: true; matchedOrigin: string } | { ok: false; reason: string } {
  const rawOrigin = typeof params.originHeader === 'string' ? params.originHeader.trim() : '';
  if (rawOrigin) {
    const parsedOrigin = parseHttpOrigin(rawOrigin, false);
    if (!parsedOrigin || !params.trustedOrigins.has(parsedOrigin)) {
      return { ok: false, reason: 'Request Origin is not in the trusted allowlist.' };
    }
    return { ok: true, matchedOrigin: parsedOrigin };
  }

  const rawReferer = typeof params.refererHeader === 'string' ? params.refererHeader.trim() : '';
  if (rawReferer) {
    const parsedRefererOrigin = parseHttpOrigin(rawReferer, false);
    if (!parsedRefererOrigin || !params.trustedOrigins.has(parsedRefererOrigin)) {
      return { ok: false, reason: 'Request Referer origin is not in the trusted allowlist.' };
    }
    return { ok: true, matchedOrigin: parsedRefererOrigin };
  }

  return { ok: false, reason: 'Missing Origin and Referer headers.' };
}

export function validateCsrfRequest(params: {
  originHeader: string | undefined;
  refererHeader: string | undefined;
  csrfHeader: string | string[] | undefined;
  contentTypeHeader: string | undefined;
  trustedOrigins: Set<string>;
}): { ok: true; matchedOrigin: string } | { ok: false; status: 403; error: string } {
  const ct = (params.contentTypeHeader || '').split(';')[0].trim().toLowerCase();
  if (ct === 'application/x-www-form-urlencoded' || ct === 'multipart/form-data' || ct === 'text/plain') {
    return { ok: false, status: 403, error: 'CSRF check failed: disallowed simple form/text Content-Type.' };
  }

  const csrfVal = Array.isArray(params.csrfHeader) ? params.csrfHeader[0] : params.csrfHeader;
  if (typeof csrfVal !== 'string' || csrfVal.trim() !== CSRF_HEADER_VALUE) {
    return { ok: false, status: 403, error: 'CSRF check failed: missing or invalid X-CABNEXA-CSRF header.' };
  }

  const originCheck = validateRequestOrigin({
    originHeader: params.originHeader,
    refererHeader: params.refererHeader,
    trustedOrigins: params.trustedOrigins,
  });
  if (!originCheck.ok) {
    return { ok: false, status: 403, error: `CSRF check failed: ${originCheck.reason}` };
  }

  return { ok: true, matchedOrigin: originCheck.matchedOrigin };
}

export function resolveOwnerCookiePolicy(params: {
  isSecure: boolean;
  matchedOrigin: string | null;
}): { secure: boolean; sameSite: 'Lax' | 'None' } {
  const secure = Boolean(params.isSecure);
  if (secure && params.matchedOrigin && getPreviewOrigins().has(params.matchedOrigin)) {
    return { secure: true, sameSite: 'None' };
  }
  return { secure, sameSite: 'Lax' };
}

export function maskMt5Login(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return '••••';
  if (cleaned.length <= 4) return `••••${cleaned.slice(-1)}`;
  return `••••${cleaned.slice(-4)}`;
}

function getConfiguredBridgeUrl(): string {
  // Primary env var: EXNESS_MT5_BRIDGE_URL; legacy alias: EXNESS_BRIDGE_URL
  const raw = (process.env.EXNESS_MT5_BRIDGE_URL || process.env.EXNESS_BRIDGE_URL || '').trim();
  return raw.replace(/\/+$/, '');
}

function getConfiguredBridgeToken(): string {
  return (process.env.EXNESS_MT5_BRIDGE_TOKEN || '').trim();
}

export function verifyBridgeBearerToken(authHeader: string | undefined):
  | { ok: true }
  | { ok: false; status: 401 | 403 | 503; error: string } {
  const expectedToken = getConfiguredBridgeToken();
  if (!expectedToken) {
    return {
      ok: false,
      status: 503,
      error: 'Bridge authentication token is not configured on this server.',
    };
  }
  if (typeof authHeader !== 'string' || !authHeader.trim()) {
    return {
      ok: false,
      status: 401,
      error: 'Missing Authorization Bearer header.',
    };
  }
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match || !match[1]) {
    return {
      ok: false,
      status: 401,
      error: 'Malformed Authorization header. Expected "Bearer <token>".',
    };
  }
  if (!constantTimeEquals(match[1], expectedToken)) {
    return {
      ok: false,
      status: 403,
      error: 'Invalid bridge authentication token.',
    };
  }
  return { ok: true };
}

export function createLocalDemoTerminalSession(): { sessionId: string } {
  const rec = runtime.DEMO;
  const sessionId = crypto.randomBytes(32).toString('hex');
  rec.status = 'CONNECTING';
  rec.maskedLogin = null;
  rec.server = 'Exness MT5 DEMO terminal';
  rec.authenticated = true;
  rec.lastConnectedAt = null;
  rec.lastAttemptAt = new Date().toISOString();
  rec.lastGenuineTickAtMs = null;
  rec.lastHeartbeatAtMs = null;
  rec.balance = null;
  rec.equity = null;
  rec.currency = null;
  rec.errorMessage = null;
  rec.missingInfrastructure = [];
  rec.sessionRef = sessionId;
  return { sessionId };
}

export function markLocalDemoTerminalConnected(sessionId: string, timestampMs: number): boolean {
  const rec = runtime.DEMO;
  if (!rec.sessionRef || !constantTimeEquals(sessionId, rec.sessionRef)) return false;
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return false;
  rec.status = 'CONNECTED';
  rec.authenticated = true;
  rec.lastConnectedAt = new Date(timestampMs).toISOString();
  rec.lastHeartbeatAtMs = timestampMs;
  rec.errorMessage = null;
  return true;
}

export function markLocalDemoTerminalDisconnected(sessionId: string): boolean {
  const rec = runtime.DEMO;
  if (!rec.sessionRef || !constantTimeEquals(sessionId, rec.sessionRef)) return false;
  rec.status = 'CONNECTING';
  rec.lastHeartbeatAtMs = null;
  return true;
}

export function stopLocalDemoTerminalSession(): void {
  const rec = runtime.DEMO;
  rec.status = 'DISCONNECTED';
  rec.authenticated = false;
  rec.sessionRef = null;
  rec.lastGenuineTickAtMs = null;
  rec.lastHeartbeatAtMs = null;
  rec.balance = null;
  rec.equity = null;
  rec.currency = null;
}

export function validateActiveBridgeSession(
  env: EnvironmentMode,
  sessionId: unknown
): { ok: true } | { ok: false; error: string } {
  const rec = runtime[env];
  if (!rec.authenticated || !['CONNECTED', 'CONNECTING'].includes(rec.status) || !rec.sessionRef) {
    return {
      ok: false,
      error: `No active authenticated ${env} Exness MT5 bridge session.`,
    };
  }
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    return {
      ok: false,
      error: 'Missing active bridge sessionId.',
    };
  }
  if (!constantTimeEquals(sessionId.trim(), rec.sessionRef)) {
    return {
      ok: false,
      error: `Invalid or mismatched ${env} bridge sessionId.`,
    };
  }
  return { ok: true };
}

function isAllowedBridgeUrl(urlStr: string): { ok: true; url: URL } | { ok: false; reason: string } {
  if (!urlStr) return { ok: false, reason: 'EXNESS_MT5_BRIDGE_URL is not configured.' };
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { ok: false, reason: 'EXNESS_MT5_BRIDGE_URL is not a valid URL.' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: 'EXNESS_MT5_BRIDGE_URL must use https:// or http://.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    return { ok: false, reason: 'EXNESS_MT5_BRIDGE_URL points to a disallowed metadata host.' };
  }
  return { ok: true, url: parsed };
}

export function getBridgeRequirements(): {
  bridgeConfigured: boolean;
  bridgeEndpointConfigured: boolean;
  bridgeTokenConfigured: boolean;
  requirements: BrokerBridgeRequirement[];
  missingList: string[];
} {
  const bridgeUrlRaw = getConfiguredBridgeUrl();
  const bridgeCheck = isAllowedBridgeUrl(bridgeUrlRaw);
  const bridgeEndpointConfigured = bridgeCheck.ok;
  const bridgeTokenConfigured = Boolean(getConfiguredBridgeToken());
  const demoEnvConfigured = Boolean(
    (process.env.EXNESS_DEMO_MT5_LOGIN || process.env.MT5_LOGIN || '').trim() &&
      (process.env.EXNESS_DEMO_MT5_SERVER || '').trim()
  );
  const realEnvConfigured = Boolean(
    (process.env.EXNESS_REAL_MT5_LOGIN || '').trim() &&
      (process.env.EXNESS_REAL_MT5_SERVER || '').trim()
  );

  const requirements: BrokerBridgeRequirement[] = [
    {
      id: 'bridge_url',
      label: 'External MT5 Bridge Service URL (optional legacy mode)',
      configured: bridgeEndpointConfigured,
      required: false,
      detail: bridgeEndpointConfigured
        ? 'Optional legacy external bridge endpoint is configured.'
        : 'Not required for the direct MT5 Expert Advisor connection. The EA sends DEMO ticks directly to CABNEXA over HTTPS.',
    },
    {
      id: 'bridge_token',
      label: 'Bridge Shared Auth Token (EXNESS_MT5_BRIDGE_TOKEN)',
      configured: bridgeTokenConfigured,
      required: true,
      detail: bridgeTokenConfigured
        ? 'Configured in backend secrets. Enter the same token only in the local MT5 EA inputs; it is never sent to the browser.'
        : 'Missing: Set EXNESS_MT5_BRIDGE_TOKEN in backend Secrets, then configure the same value in the MT5 EA inputs.'
    },
    {
      id: 'demo_env_defaults',
      label: 'Exness DEMO Account Defaults (EXNESS_DEMO_MT5_LOGIN / SERVER)',
      configured: demoEnvConfigured,
      required: false,
      detail: demoEnvConfigured
        ? 'Backend defaults detected (credentials stay server-side).'
        : 'Optional: You may supply DEMO credentials via the form below or configure defaults in backend Secrets.',
    },
    {
      id: 'real_env_defaults',
      label: 'Exness REAL Account Defaults (EXNESS_REAL_MT5_LOGIN / SERVER)',
      configured: realEnvConfigured,
      required: false,
      detail: realEnvConfigured
        ? 'Backend REAL identifier detected (REAL environment stays LOCKED until owner readiness checks pass).'
        : 'Optional: REAL stays strictly LOCKED regardless of credentials until explicitly opened and authorized in Owner Console.',
    },
  ];

  const missingList = requirements
    .filter((r) => r.required && !r.configured)
    .map((r) => r.label);

  if (!bridgeTokenConfigured) {
    missingList.push('EXNESS_MT5_BRIDGE_TOKEN backend secret and matching MT5 EA input');
  }

  return {
    bridgeConfigured: bridgeTokenConfigured,
    bridgeEndpointConfigured,
    bridgeTokenConfigured,
    requirements,
    missingList,
  };
}

export function validateMt5ConnectInput(body: unknown):
  | {
      ok: true;
      data: {
        environment: EnvironmentMode;
        login: string;
        password: string;
        server: string;
      };
    }
  | { ok: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const b = body as Record<string, unknown>;
  const environment = b.environment === 'DEMO' || b.environment === 'REAL' ? b.environment : null;
  if (!environment) {
    return { ok: false, error: 'Environment must be DEMO or REAL.' };
  }
  const login = typeof b.login === 'string' ? b.login.trim() : '';
  if (!/^\d{4,20}$/.test(login)) {
    return { ok: false, error: 'MT5 Account Login must be a numeric ID (4 to 20 digits).' };
  }
  const password = typeof b.password === 'string' ? b.password : '';
  if (!password || password.length < 4 || password.length > 256) {
    return { ok: false, error: 'MT5 Password must be between 4 and 256 characters.' };
  }
  const server = typeof b.server === 'string' ? b.server.trim() : '';
  if (!/^[A-Za-z0-9._-]{3,100}$/.test(server)) {
    return {
      ok: false,
      error: 'MT5 Server must be a valid server name (letters, numbers, dots, hyphens, underscores only).',
    };
  }
  return { ok: true, data: { environment, login, password, server } };
}

function buildSnapshot(
  env: EnvironmentMode,
  options: {
    feedHealth: FeedStatus;
    lastFeedTickAtMs: number | null;
    realLocked: boolean;
    realTradingAuthorized: boolean;
    bridgeMissingList: string[];
  }
): BrokerConnectionSnapshot {
  const rec = runtime[env];
  const lastConnectedMs = rec.lastConnectedAt ? Date.parse(rec.lastConnectedAt) : null;
  const tickMs = rec.authenticated
    ? rec.lastGenuineTickAtMs ?? options.lastFeedTickAtMs
    : null;
  const hbMs = rec.authenticated ? rec.lastHeartbeatAtMs : null;

  return {
    environment: env,
    broker: 'Exness',
    platform: 'MetaTrader 5',
    status: rec.status,
    maskedLogin: rec.maskedLogin,
    server: rec.server,
    authenticated: rec.authenticated,
    lastConnectedAt: rec.lastConnectedAt,
    lastConnectedNy:
      lastConnectedMs && Number.isFinite(lastConnectedMs)
        ? formatNyDateTime(lastConnectedMs, { includeSeconds: true, includeOffset: true })
        : null,
    lastConnectedUtc:
      lastConnectedMs && Number.isFinite(lastConnectedMs)
        ? `${new Date(lastConnectedMs).toISOString().slice(0, 10)} ${formatUtcHms(lastConnectedMs, true)}`
        : null,
    lastAttemptAt: rec.lastAttemptAt,
    lastGenuineTickAtMs: tickMs,
    lastGenuineTickNy: tickMs
      ? formatNyDateTime(tickMs, { includeSeconds: true, includeOffset: true })
      : null,
    lastGenuineTickUtc: tickMs
      ? `${new Date(tickMs).toISOString().slice(0, 10)} ${formatUtcHms(tickMs, true)}`
      : null,
    lastHeartbeatAtMs: hbMs,
    lastHeartbeatNy: hbMs
      ? formatNyDateTime(hbMs, { includeSeconds: true, includeOffset: true })
      : null,
    lastHeartbeatUtc: hbMs
      ? `${new Date(hbMs).toISOString().slice(0, 10)} ${formatUtcHms(hbMs, true)}`
      : null,
    feedHealth: rec.authenticated ? options.feedHealth : 'DISCONNECTED',
    balance: rec.authenticated ? rec.balance : null,
    equity: rec.authenticated ? rec.equity : null,
    currency: rec.authenticated ? rec.currency : null,
    errorMessage: rec.errorMessage,
    missingInfrastructure:
      rec.missingInfrastructure.length > 0 ? rec.missingInfrastructure : options.bridgeMissingList,
    tradingAuthorized: env === 'REAL' ? options.realTradingAuthorized : false,
    realLocked: env === 'REAL' ? options.realLocked : false,
  };
}

export function getBrokerConnectionsResponse(options: {
  demoFeedHealth: FeedStatus;
  realFeedHealth: FeedStatus;
  lastDemoTickAtMs: number | null;
  lastRealTickAtMs: number | null;
  realLocked: boolean;
  realTradingAuthorized: boolean;
}): BrokerConnectionsResponse {
  const bridge = getBridgeRequirements();
  return {
    bridgeConfigured: bridge.bridgeConfigured,
    bridgeEndpointConfigured: bridge.bridgeEndpointConfigured,
    bridgeTokenConfigured: bridge.bridgeTokenConfigured,
    bridgeRequirements: bridge.requirements,
    demo: buildSnapshot('DEMO', {
      feedHealth: options.demoFeedHealth,
      lastFeedTickAtMs: options.lastDemoTickAtMs,
      realLocked: false,
      realTradingAuthorized: false,
      bridgeMissingList: bridge.missingList,
    }),
    real: buildSnapshot('REAL', {
      feedHealth: options.realFeedHealth,
      lastFeedTickAtMs: options.lastRealTickAtMs,
      realLocked: options.realLocked,
      realTradingAuthorized: options.realTradingAuthorized,
      bridgeMissingList: bridge.missingList,
    }),
    checkedAtIso: new Date().toISOString(),
  };
}

export function isBrokerEnvironmentConnected(env: EnvironmentMode): boolean {
  return runtime[env].authenticated && runtime[env].status === 'CONNECTED';
}

export function recordBrokerEnvironmentTick(env: EnvironmentMode, timestampMs: number): void {
  const rec = runtime[env];
  if (rec.authenticated && rec.status === 'CONNECTED' && Number.isFinite(timestampMs) && timestampMs > 0) {
    if (rec.lastGenuineTickAtMs === null || timestampMs >= rec.lastGenuineTickAtMs) {
      rec.lastGenuineTickAtMs = timestampMs;
    }
  }
}

export function recordBrokerEnvironmentHeartbeat(env: EnvironmentMode, timestampMs: number): void {
  const rec = runtime[env];
  if (rec.authenticated && rec.status === 'CONNECTED' && Number.isFinite(timestampMs) && timestampMs > 0) {
    rec.lastHeartbeatAtMs = timestampMs;
    // Deliberately does NOT update lastGenuineTickAtMs so heartbeats never fake tick freshness
  }
}

export function clearBrokerEnvironmentHeartbeat(env: EnvironmentMode): void {
  runtime[env].lastHeartbeatAtMs = null;
}

export function getBrokerEnvironmentLastTickMs(env: EnvironmentMode): number | null {
  return runtime[env].authenticated ? runtime[env].lastGenuineTickAtMs : null;
}

export function getBrokerEnvironmentHeartbeatMs(env: EnvironmentMode): number | null {
  return runtime[env].authenticated ? runtime[env].lastHeartbeatAtMs : null;
}

/**
 * Prepares backend validation of bridge-reported Exness instrument specifications
 * against CABNEXA's configured InstrumentSpec (for Phase 2 live verification).
 * Does not modify existing mappings automatically.
 */
export function validateBrokerReportedSpec(
  configured: InstrumentSpec,
  reported: BrokerReportedInstrumentSpec
): { matched: boolean; mismatches: string[] } {
  const mismatches: string[] = [];
  if (
    !reported.brokerSymbol ||
    reported.brokerSymbol.trim().toUpperCase() !== configured.brokerSymbol.trim().toUpperCase()
  ) {
    mismatches.push(
      `Broker symbol mismatch: configured=${configured.brokerSymbol}, reported=${reported.brokerSymbol || 'EMPTY'}`
    );
  }
  if (typeof reported.tickSize === 'number' && Number.isFinite(reported.tickSize)) {
    if (Math.abs(reported.tickSize - configured.tickSize) > 1e-9) {
      mismatches.push(
        `Tick size mismatch: configured=${configured.tickSize}, reported=${reported.tickSize}`
      );
    }
  }
  if (typeof reported.contractSize === 'number' && Number.isFinite(reported.contractSize)) {
    if (Math.abs(reported.contractSize - configured.contractSize) > 1e-6) {
      mismatches.push(
        `Contract size mismatch: configured=${configured.contractSize}, reported=${reported.contractSize}`
      );
    }
  }
  if (typeof reported.minLot === 'number' && Number.isFinite(reported.minLot)) {
    if (Math.abs(reported.minLot - configured.minLot) > 1e-6) {
      mismatches.push(`minLot mismatch: configured=${configured.minLot}, reported=${reported.minLot}`);
    }
  }
  if (typeof reported.maxLot === 'number' && Number.isFinite(reported.maxLot)) {
    if (Math.abs(reported.maxLot - configured.maxLot) > 1e-6) {
      mismatches.push(`maxLot mismatch: configured=${configured.maxLot}, reported=${reported.maxLot}`);
    }
  }
  if (typeof reported.lotStep === 'number' && Number.isFinite(reported.lotStep)) {
    if (Math.abs(reported.lotStep - configured.lotStep) > 1e-6) {
      mismatches.push(`lotStep mismatch: configured=${configured.lotStep}, reported=${reported.lotStep}`);
    }
  }
  if (
    typeof reported.currencyProfit === 'string' &&
    reported.currencyProfit.trim() &&
    reported.currencyProfit.trim().toUpperCase() !== configured.profitCurrency.trim().toUpperCase()
  ) {
    mismatches.push(
      `Profit currency mismatch: configured=${configured.profitCurrency}, reported=${reported.currencyProfit}`
    );
  }
  return { matched: mismatches.length === 0, mismatches };
}

export async function connectExnessMt5(input: {
  environment: EnvironmentMode;
  login: string;
  password: string;
  server: string;
}): Promise<{
  ok: boolean;
  httpStatus: number;
  error?: string;
  maskedLogin: string;
  server: string;
  sessionId?: string | null;
  balance?: number | null;
  equity?: number | null;
  currency?: string | null;
  missingInfrastructure: string[];
}> {
  const rec = runtime[input.environment];
  const maskedLogin = maskMt5Login(input.login);
  const nowIso = new Date().toISOString();
  rec.lastAttemptAt = nowIso;
  rec.maskedLogin = maskedLogin;
  rec.server = input.server;

  const bridge = getBridgeRequirements();
  const bridgeUrlRaw = getConfiguredBridgeUrl();
  const bridgeCheck = isAllowedBridgeUrl(bridgeUrlRaw);
  const bridgeToken = (process.env.EXNESS_MT5_BRIDGE_TOKEN || '').trim();

  // Never fabricate CONNECTED when MT5 bridge infrastructure is absent
  if (!bridgeCheck.ok) {
    rec.status = 'DISCONNECTED';
    rec.authenticated = false;
    rec.balance = null;
    rec.equity = null;
    rec.currency = null;
    rec.sessionRef = null;
    rec.missingInfrastructure = bridge.missingList;
    rec.errorMessage =
      'Exness MT5 bridge service is not configured on this server. Set EXNESS_MT5_BRIDGE_URL and EXNESS_MT5_BRIDGE_TOKEN pointing to your authenticated MetaTrader 5 bridge service. No connection was established and no account data was simulated.';
    return {
      ok: false,
      httpStatus: 503,
      error: rec.errorMessage,
      maskedLogin,
      server: input.server,
      missingInfrastructure: bridge.missingList,
    };
  }

  if (!bridgeToken) {
    rec.status = 'ERROR';
    rec.authenticated = false;
    rec.balance = null;
    rec.equity = null;
    rec.currency = null;
    rec.sessionRef = null;
    rec.missingInfrastructure = bridge.missingList;
    rec.errorMessage =
      'EXNESS_MT5_BRIDGE_TOKEN is missing from backend Secrets. Refusing to send credentials to an unauthenticated bridge.';
    return {
      ok: false,
      httpStatus: 503,
      error: rec.errorMessage,
      maskedLogin,
      server: input.server,
      missingInfrastructure: bridge.missingList,
    };
  }

  rec.status = 'CONNECTING';
  rec.errorMessage = null;
  rec.missingInfrastructure = [];

  try {
    const endpoint = `${bridgeCheck.url.origin}${bridgeCheck.url.pathname.replace(/\/+$/, '')}/api/v1/mt5/connect`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
      },
      body: JSON.stringify({
        broker: 'Exness',
        platform: 'MT5',
        environment: input.environment,
        login: input.login,
        password: input.password,
        server: input.server,
      }),
      signal: AbortSignal.timeout(12000),
    });

    const data = (await res.json().catch(() => ({}))) as {
      connected?: boolean;
      authenticated?: boolean;
      balance?: unknown;
      equity?: unknown;
      currency?: unknown;
      sessionId?: unknown;
      lastTickAtMs?: unknown;
      error?: unknown;
    };

    if (!res.ok || data.connected !== true || data.authenticated !== true) {
      rec.status = 'ERROR';
      rec.authenticated = false;
      rec.balance = null;
      rec.equity = null;
      rec.currency = null;
      rec.sessionRef = null;
      rec.errorMessage =
        typeof data.error === 'string' && data.error.trim()
          ? data.error.trim()
          : `MT5 bridge rejected authentication (HTTP ${res.status}).`;
      return {
        ok: false,
        httpStatus: res.status >= 400 && res.status < 600 ? res.status : 502,
        error: rec.errorMessage,
        maskedLogin,
        server: input.server,
        missingInfrastructure: [],
      };
    }

    const balance =
      typeof data.balance === 'number' && Number.isFinite(data.balance) ? data.balance : null;
    const equity =
      typeof data.equity === 'number' && Number.isFinite(data.equity) ? data.equity : null;
    const currency =
      typeof data.currency === 'string' && data.currency.trim() ? data.currency.trim() : null;

    rec.status = 'CONNECTED';
    rec.authenticated = true;
    rec.lastConnectedAt = new Date().toISOString();
    rec.lastHeartbeatAtMs = Date.now();
    rec.lastGenuineTickAtMs = null; // Must come from genuine tick ingestion, never assumed on connect
    rec.balance = balance;
    rec.equity = equity;
    rec.currency = currency;
    rec.sessionRef =
      typeof data.sessionId === 'string' && data.sessionId.trim()
        ? data.sessionId.trim()
        : crypto.randomUUID();
    if (typeof data.lastTickAtMs === 'number' && Number.isFinite(data.lastTickAtMs) && data.lastTickAtMs > 0) {
      rec.lastGenuineTickAtMs = data.lastTickAtMs;
    }
    rec.errorMessage = null;

    return {
      ok: true,
      httpStatus: 200,
      maskedLogin,
      server: input.server,
      sessionId: rec.sessionRef,
      balance,
      equity,
      currency,
      missingInfrastructure: [],
    };
  } catch (err) {
    rec.status = 'ERROR';
    rec.authenticated = false;
    rec.balance = null;
    rec.equity = null;
    rec.currency = null;
    rec.sessionRef = null;
    rec.lastGenuineTickAtMs = null;
    rec.lastHeartbeatAtMs = null;
    rec.errorMessage =
      err instanceof Error
        ? `Unable to reach MT5 bridge service: ${err.message}`
        : 'Unable to reach MT5 bridge service.';
    return {
      ok: false,
      httpStatus: 502,
      error: rec.errorMessage,
      maskedLogin,
      server: input.server,
      missingInfrastructure: [],
    };
  }
}

export async function disconnectExnessMt5(env: EnvironmentMode): Promise<{
  ok: true;
  maskedLogin: string | null;
  server: string | null;
}> {
  const rec = runtime[env];
  const prevMasked = rec.maskedLogin;
  const prevServer = rec.server;
  const prevSessionRef = rec.sessionRef;

  const bridgeUrlRaw = getConfiguredBridgeUrl();
  const bridgeCheck = isAllowedBridgeUrl(bridgeUrlRaw);
  const bridgeToken = (process.env.EXNESS_MT5_BRIDGE_TOKEN || '').trim();

  if (bridgeCheck.ok && bridgeToken && (rec.authenticated || prevSessionRef)) {
    try {
      const endpoint = `${bridgeCheck.url.origin}${bridgeCheck.url.pathname.replace(/\/+$/, '')}/api/v1/mt5/disconnect`;
      await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bridgeToken}`,
        },
        body: JSON.stringify({
          environment: env,
          sessionId: prevSessionRef,
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      // Even if remote bridge is unreachable, clear local server-side session honestly
    }
  }

  rec.status = 'DISCONNECTED';
  rec.authenticated = false;
  rec.balance = null;
  rec.equity = null;
  rec.currency = null;
  rec.sessionRef = null;
  rec.errorMessage = null;
  rec.lastGenuineTickAtMs = null;
  rec.lastHeartbeatAtMs = null;

  return { ok: true, maskedLogin: prevMasked, server: prevServer };
}
