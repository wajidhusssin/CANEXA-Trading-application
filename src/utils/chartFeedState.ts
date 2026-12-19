import type { CandleBar, FeedStatus, UpstreamErrorMetadata } from '../types/cabnexa.ts';

export type ChartDisplayFeedStatus = 'LIVE' | 'DELAYED' | 'STALE' | 'UNAVAILABLE';

export function formatFeedStatusLabel(status: FeedStatus): ChartDisplayFeedStatus {
  if (status === 'FRESH') return 'LIVE';
  if (status === 'STALE') return 'STALE';
  if (status === 'DELAYED' || status === 'RECONNECTING') return 'DELAYED';
  return 'UNAVAILABLE';
}

export function sanitizeValidChartBars(rawBars: CandleBar[]): CandleBar[] {
  const valid: CandleBar[] = [];
  for (const bar of rawBars) {
    if (!bar || typeof bar !== 'object') continue;
    const time = Math.floor(bar.time);
    if (!Number.isFinite(time) || time <= 0) continue;
    if (
      !Number.isFinite(bar.open) ||
      !Number.isFinite(bar.high) ||
      !Number.isFinite(bar.low) ||
      !Number.isFinite(bar.close)
    ) {
      continue;
    }
    if (bar.open <= 0 || bar.high <= 0 || bar.low <= 0 || bar.close <= 0) continue;
    if (
      bar.high < bar.low ||
      bar.high < Math.max(bar.open, bar.close) ||
      bar.low > Math.min(bar.open, bar.close)
    ) {
      continue;
    }
    const safeVol = Number.isFinite(bar.volume) && bar.volume >= 0 ? bar.volume : 0;
    valid.push({ ...bar, time, volume: safeVol });
  }
  valid.sort((a, b) => a.time - b.time);
  const deduped: CandleBar[] = [];
  for (const bar of valid) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.time === bar.time) {
      deduped[deduped.length - 1] = bar;
    } else {
      deduped.push(bar);
    }
  }
  return deduped;
}

export interface ChartFeedSnapshot<TData extends { validated: boolean; bars: unknown[] }> {
  marketData: TData | null;
  error: string | null;
  upstreamError: UpstreamErrorMetadata | null;
  hasClearedStaleCandles: boolean;
}

export interface FeedUnavailableViewModel {
  visible: boolean;
  severity: 'restricted' | 'rate_limited' | 'timeout' | 'unavailable';
  title: string;
  summary: string;
  remediation: string;
  providerLabel: string | null;
  symbol: string | null;
  httpStatus: number | null;
  circuitOpen: boolean;
  retryAtIso: string | null;
}

export function extractUpstreamErrorFromPayload(
  payload: unknown,
  httpStatus: number
): { message: string; upstreamError: UpstreamErrorMetadata | null } {
  const obj =
    payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
  const rawMessage =
    obj && typeof obj.error === 'string' && obj.error.trim().length > 0
      ? obj.error.trim()
      : 'Failed to load market data.';

  const maybeMeta = obj?.upstreamError;
  if (maybeMeta && typeof maybeMeta === 'object') {
    const m = maybeMeta as Record<string, unknown>;
    if (
      typeof m.code === 'string' &&
      typeof m.provider === 'string' &&
      typeof m.providerLabel === 'string' &&
      typeof m.message === 'string' &&
      typeof m.remediation === 'string'
    ) {
      return {
        message: m.message,
        upstreamError: {
          code: m.code as UpstreamErrorMetadata['code'],
          provider: m.provider as UpstreamErrorMetadata['provider'],
          providerLabel: m.providerLabel,
          symbol: typeof m.symbol === 'string' ? m.symbol : null,
          httpStatus: typeof m.httpStatus === 'number' ? m.httpStatus : null,
          retryable: Boolean(m.retryable),
          circuitOpen: Boolean(m.circuitOpen),
          retryAfterMs: typeof m.retryAfterMs === 'number' ? m.retryAfterMs : null,
          retryAtIso: typeof m.retryAtIso === 'string' ? m.retryAtIso : null,
          message: m.message,
          remediation: m.remediation,
        },
      };
    }
  }

  if (httpStatus === 451) {
    return {
      message: rawMessage,
      upstreamError: {
        code: 'UPSTREAM_RESTRICTED',
        provider: 'UNKNOWN',
        providerLabel: 'Upstream Market Data Provider',
        symbol: null,
        httpStatus: 451,
        retryable: false,
        circuitOpen: false,
        retryAfterMs: null,
        retryAtIso: null,
        message: rawMessage,
        remediation:
          'Configure an authorized market-data provider (such as OANDA v20) for this instrument.',
      },
    };
  }

  if (httpStatus === 429) {
    return {
      message: rawMessage,
      upstreamError: {
        code: 'UPSTREAM_RATE_LIMITED',
        provider: 'UNKNOWN',
        providerLabel: 'Upstream Market Data Provider',
        symbol: null,
        httpStatus: 429,
        retryable: true,
        circuitOpen: false,
        retryAfterMs: null,
        retryAtIso: null,
        message: rawMessage,
        remediation: 'Wait for the upstream rate-limit window to reset and retry.',
      },
    };
  }

  if (httpStatus === 504) {
    return {
      message: rawMessage,
      upstreamError: {
        code: 'UPSTREAM_TIMEOUT',
        provider: 'UNKNOWN',
        providerLabel: 'Upstream Market Data Provider',
        symbol: null,
        httpStatus: 504,
        retryable: true,
        circuitOpen: false,
        retryAfterMs: null,
        retryAtIso: null,
        message: rawMessage,
        remediation: 'Upstream request timed out. Retry shortly or switch to an authorized provider.',
      },
    };
  }

  return { message: rawMessage, upstreamError: null };
}

/**
 * Pure transition helper used by LiveChartsView on failed market-data fetches.
 * Always clears stale candles when loading a new instrument/timeframe fails so
 * data from a previously loaded symbol is never misattributed to the active one.
 */
export function applyChartFetchFailure<TData extends { validated: boolean; bars: unknown[] }>(params: {
  previous: TData | null;
  message: string;
  upstreamError: UpstreamErrorMetadata | null;
}): ChartFeedSnapshot<TData> {
  return {
    marketData: null,
    error: params.message,
    upstreamError: params.upstreamError,
    hasClearedStaleCandles: Boolean(params.previous && params.previous.bars.length > 0),
  };
}

/**
 * Pure transition helper used by LiveChartsView on successful market-data fetches.
 */
export function applyChartFetchSuccess<TData extends { validated: boolean; bars: unknown[] }>(
  data: TData
): ChartFeedSnapshot<TData> {
  return {
    marketData: data,
    error: null,
    upstreamError: null,
    hasClearedStaleCandles: false,
  };
}

export function deriveFeedUnavailableView(params: {
  loading: boolean;
  validated: boolean | null;
  barCount: number;
  error: string | null;
  upstreamError: UpstreamErrorMetadata | null;
  instrumentLabel: string;
}): FeedUnavailableViewModel {
  const { loading, validated, barCount, error, upstreamError, instrumentLabel } = params;

  if (loading || validated === false || barCount > 0) {
    return {
      visible: false,
      severity: 'unavailable',
      title: '',
      summary: '',
      remediation: '',
      providerLabel: null,
      symbol: null,
      httpStatus: null,
      circuitOpen: false,
      retryAtIso: null,
    };
  }

  if (upstreamError?.code === 'UPSTREAM_RESTRICTED') {
    return {
      visible: true,
      severity: 'restricted',
      title: 'Feed Unavailable — Upstream Provider Restricted',
      summary: `${upstreamError.providerLabel} declined historical candle requests${
        upstreamError.symbol ? ` for ${upstreamError.symbol}` : ''
      } (HTTP ${upstreamError.httpStatus ?? 451}) due to regional or regulatory access restrictions.`,
      remediation:
        upstreamError.remediation ||
        `Configure an authorized market-data provider (such as OANDA v20) to chart ${instrumentLabel}.`,
      providerLabel: upstreamError.providerLabel,
      symbol: upstreamError.symbol,
      httpStatus: upstreamError.httpStatus,
      circuitOpen: upstreamError.circuitOpen,
      retryAtIso: upstreamError.retryAtIso,
    };
  }

  if (upstreamError?.code === 'UPSTREAM_RATE_LIMITED') {
    return {
      visible: true,
      severity: 'rate_limited',
      title: 'Feed Unavailable — Rate Limit Reached',
      summary: `${upstreamError.providerLabel} temporarily rate-limited candle requests${
        upstreamError.symbol ? ` for ${upstreamError.symbol}` : ''
      } (HTTP ${upstreamError.httpStatus ?? 429}).`,
      remediation:
        upstreamError.remediation ||
        'Wait for the cooldown window to expire before retrying, or configure an authorized primary feed.',
      providerLabel: upstreamError.providerLabel,
      symbol: upstreamError.symbol,
      httpStatus: upstreamError.httpStatus,
      circuitOpen: upstreamError.circuitOpen,
      retryAtIso: upstreamError.retryAtIso,
    };
  }

  if (upstreamError?.code === 'UPSTREAM_TIMEOUT') {
    return {
      visible: true,
      severity: 'timeout',
      title: 'Feed Unavailable — Upstream Request Timed Out',
      summary: `${upstreamError.providerLabel} did not respond in time${
        upstreamError.symbol ? ` for ${upstreamError.symbol}` : ''
      }.`,
      remediation:
        upstreamError.remediation ||
        'Check network connectivity or retry shortly. You may also configure an authorized provider such as OANDA v20.',
      providerLabel: upstreamError.providerLabel,
      symbol: upstreamError.symbol,
      httpStatus: upstreamError.httpStatus,
      circuitOpen: upstreamError.circuitOpen,
      retryAtIso: upstreamError.retryAtIso,
    };
  }

  return {
    visible: true,
    severity: 'unavailable',
    title: 'Feed Unavailable — No Historical Candles',
    summary:
      upstreamError?.message ||
      error ||
      `No historical candle data could be loaded for ${instrumentLabel}.`,
    remediation:
      upstreamError?.remediation ||
      'Retry loading the feed or configure an authorized market-data provider (such as OANDA v20).',
    providerLabel: upstreamError?.providerLabel ?? null,
    symbol: upstreamError?.symbol ?? null,
    httpStatus: upstreamError?.httpStatus ?? null,
    circuitOpen: upstreamError?.circuitOpen ?? false,
    retryAtIso: upstreamError?.retryAtIso ?? null,
  };
}
