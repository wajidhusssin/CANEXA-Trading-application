import type { ChartDrawing } from './drawings';

export type EnvironmentMode = 'DEMO' | 'REAL';

export type Timeframe = 'M1' | 'M3' | 'M5' | 'M15' | 'M30' | 'H1';

export type NavSection =
  | 'dashboard'
  | 'charts'
  | 'scanner'
  | 'strategy'
  | 'intelligence'
  | 'positions'
  | 'journal'
  | 'risk'
  | 'instruments'
  | 'learning'
  | 'admin'
  | 'broker-connections';

export type AccentPreset = 'emerald' | 'cobalt' | 'amber' | 'slate';

export interface BrokerAccount {
  environment: EnvironmentMode;
  realModeEnabled: boolean;
  brokerName: string;
  platform: string;
  maskedAccountId: string;
  currency: string;
  balance: number;
  equity: number;
  freeMargin: number;
  marginLevelPct: number;
  connected: boolean; // True ONLY when Exness execution bridge is actively connected & authenticated
  exnessBridgeConnected: boolean;
  exnessBridgeStatus: 'CONNECTED' | 'DISCONNECTED';
  chartObservationActive: boolean;
  gatewayStatus: 'Healthy' | 'Observation Only' | 'Degraded' | 'Disconnected';
  lastSyncAt: string;
  dataFreshnessSec: number;
}

export type BrokerConnectionState = 'CONNECTED' | 'DISCONNECTED' | 'CONNECTING' | 'ERROR';

export interface BrokerConnectionSnapshot {
  environment: EnvironmentMode;
  broker: 'Exness';
  platform: 'MetaTrader 5';
  status: BrokerConnectionState;
  maskedLogin: string | null;
  server: string | null;
  authenticated: boolean;
  lastConnectedAt: string | null;
  lastConnectedNy: string | null;
  lastConnectedUtc: string | null;
  lastAttemptAt: string | null;
  lastGenuineTickAtMs: number | null;
  lastGenuineTickNy: string | null;
  lastGenuineTickUtc: string | null;
  lastHeartbeatAtMs?: number | null;
  lastHeartbeatNy?: string | null;
  lastHeartbeatUtc?: string | null;
  feedHealth: FeedStatus;
  balance: number | null;
  equity: number | null;
  currency: string | null;
  errorMessage: string | null;
  missingInfrastructure: string[];
  tradingAuthorized: boolean;
  realLocked: boolean;
}

export interface BrokerReportedInstrumentSpec {
  brokerSymbol: string;
  digits?: number;
  tickSize?: number;
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
  currencyProfit?: string;
}

export interface BrokerBridgeRequirement {
  id: string;
  label: string;
  configured: boolean;
  required: boolean;
  detail: string;
}

export interface BrokerConnectionsResponse {
  bridgeConfigured: boolean;
  bridgeEndpointConfigured: boolean;
  bridgeTokenConfigured: boolean;
  bridgeRequirements: BrokerBridgeRequirement[];
  demo: BrokerConnectionSnapshot;
  real: BrokerConnectionSnapshot;
  checkedAtIso: string;
}

export type ExnessDirectConnectionState =
  | 'NOT_CONFIGURED'
  | 'GATEWAY_NOT_CONFIGURED'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'BLOCKED'
  | 'ERROR';

export type ExnessDirectErrorCode =
  | 'GATEWAY_NOT_CONFIGURED'
  | 'MISSING_CREDENTIALS'
  | 'INVALID_PRIVATE_KEY'
  | 'INVALID_GATEWAY_URL'
  | 'INVALID_ACCESS_POINT'
  | 'ACCESS_POINT_ALLOWLIST_REQUIRED'
  | 'DNS_VALIDATION_FAILED'
  | 'NON_DEMO_ACCOUNT_BLOCKED'
  | 'CLOUDFLARE_1010_BLOCKED'
  | 'AUTH_FAILED'
  | 'FORBIDDEN'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'MALFORMED_RESPONSE'
  | 'UPSTREAM_ERROR';

export interface ExnessDirectStepResult {
  step:
    | 'CONFIG_CHECK'
    | 'ACCESS_POINT_DISCOVERY'
    | 'ACCESS_POINT_ALLOWLIST'
    | 'ACCOUNT_INFO'
    | 'DEMO_VERIFICATION'
    | 'API_LIMITS'
    | 'INSTRUMENTS'
    | 'INSTRUMENT_CONDITIONS'
    | 'TRADING_SNAPSHOT';
  label: string;
  status: 'PASSED' | 'SKIPPED' | 'FAILED' | 'BLOCKED' | 'NOT_RUN';
  httpStatus: number | null;
  detail: string;
}

export interface ExnessDirectApiLimitsSummary {
  requestsPerSecond: number | null;
  requestsPerMinute: number | null;
  rawLimitCount: number | null;
  summary: string | null;
}

export interface ExnessDirectInstrumentSummary {
  symbol: string;
  description?: string;
  currencyBase?: string;
  currencyQuote?: string;
  tradeMode?: string;
}

export interface ExnessDirectConfigItem {
  envVar:
    | 'EXN_API_KEY'
    | 'EXN_PRIVATE_KEY'
    | 'EXN_ACCOUNT_ID'
    | 'EXN_DISCOVERY_BASE_URL'
    | 'EXN_ALLOWED_ACCESS_POINT_HOSTS'
    | 'EXN_API_BASE_URL';
  configured: boolean;
  required: boolean;
  detail: string;
}

export type ExnessDirectBodyClassification = 'EMPTY' | 'HTML' | 'JSON_ERROR' | 'OTHER';

export interface ExnessDirectHttpErrorMetadata {
  httpStatus: number | null;
  contentType: string | null;
  cfRay: string | null;
  server: string | null;
  bodyByteLength: number;
  bodyClassification: ExnessDirectBodyClassification;
  upstreamErrorCode: string | null;
}

export interface ExnessDirectStatusSnapshot {
  broker: 'Exness';
  environment: 'DEMO';
  permission: 'READ-ONLY';
  status: ExnessDirectConnectionState;
  statusLabel: string;
  gatewayConfigured: boolean;
  gatewayHost: string | null;
  accessPointHost: string | null;
  discoveredAccessPointHost: string | null;
  maskedAccountId: string | null;
  configItems: ExnessDirectConfigItem[];
  lastCheckedAtIso: string | null;
  lastCheckedNy: string | null;
  lastCheckedUtc: string | null;
  lastConnectedAtIso: string | null;
  lastConnectedNy: string | null;
  lastConnectedUtc: string | null;
  isDemoVerified: boolean;
  currency: string | null;
  balance: number | null;
  equity: number | null;
  usedMargin: number | null;
  freeMargin: number | null;
  tradeMode: string | null;
  availableInstrumentsCount: number | null;
  instrumentSample: ExnessDirectInstrumentSummary[];
  instrumentConditionsChecked: boolean;
  instrumentConditionsSampleSymbol: string | null;
  tradingSnapshotRetrieved: boolean;
  openPositionsCount: number | null;
  pendingOrdersCount: number | null;
  apiLimits: ExnessDirectApiLimitsSummary | null;
  cloudflareBlocked: boolean;
  rateLimitUntilIso: string | null;
  errorCode: ExnessDirectErrorCode | null;
  errorMessage: string | null;
  lastErrorMetadata: ExnessDirectHttpErrorMetadata | null;
  steps: ExnessDirectStepResult[];
  realLocked: boolean;
  realTradingAuthorized: boolean;
}

export interface CapitalEvent {
  id: string;
  environment: EnvironmentMode;
  type: 'ALLOCATION' | 'DEPOSIT' | 'WITHDRAWAL';
  amount: number;
  currency: string;
  effectiveDate: string;
  reference: string;
  notes: string;
  reconciled: boolean;
  createdAt: string;
}

export interface RiskSettings {
  perTradeRiskPct: number; // e.g., 0.50%
  combinedOpenRiskMaxPct: number; // Hard immutable invariant <= 2.0%
  dailyLossLimitPct: number;
  drawdownWarningPct: number;
  drawdownPausePct: number;
  maxSimultaneousPositions: number;
  minMarginLevelPct: number;
  capitalProtectionMode: boolean;
  capitalProtectionScaleFactor: number;
  updatedAt: string;
  version: number;
}

export interface ValidationChecklist {
  brokerSymbolVerified: boolean;
  contractSpecsKnown: boolean;
  sessionsAndSpreadsKnown: boolean;
  marketDataAndVolumeIdentified: boolean;
  strategyTimeframeConfigured: boolean;
  historicalDataAvailable: boolean;
}

export interface ExnessValidationState {
  brokerSymbolChecked: boolean;
  bidAskChecked: boolean;
  contractSpecsChecked: boolean;
  tickSizeChecked: boolean;
  tickValueChecked: boolean;
  volumeStepChecked: boolean;
  environmentChecked: boolean;
  verified: boolean;
  note: string;
}

export interface InstrumentSpec {
  id: string;
  requestedLabel: string;
  brokerSymbol: string;
  assetClass: 'Metals' | 'Forex' | 'Crypto' | 'Index' | 'Unconfirmed';
  status: 'Active' | 'Paused' | 'Disabled' | 'Pending Validation';
  contractSize: number;
  minLot: number;
  maxLot: number;
  lotStep: number;
  tickSize: number;
  tickValueUsd: number;
  profitCurrency: string;
  volumeBasis: string;
  typicalSpreadPoints: number;
  maxAllowedSpreadPoints: number;
  sessions: string;
  allowedTimeframes: Timeframe[];
  checklist: ValidationChecklist;
  exnessValidation?: ExnessValidationState;
  validationNote?: string;
}

export type VolumeSourceType = 'EXCHANGE_TRADE_VOLUME' | 'BROKER_TICK_VOLUME' | 'UNAVAILABLE';

export interface CandleBar {
  time: number; // UNIX seconds (UTC start of candle — never shifted by display timezone)
  startTimestampMs?: number;
  endTimestampMs?: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  volumeSourceType?: VolumeSourceType;
  volumeAvailable?: boolean;
  exchangeVolume?: number | null;
  brokerTickVolume?: number | null;
  quoteCount?: number;
  tradeCount?: number;
  elapsedFraction?: number;
  source?: string;
  completionStatus?: 'COMPLETED' | 'FORMING';
  priceComponent?: 'MID' | 'TRADE' | 'BID' | 'ASK';
  tickCount?: number;
  isCabCandidate?: boolean;
  cabDirection?: 'BULLISH_CLIMAX' | 'BEARISH_CLIMAX';
  relativeVolume?: number;
  spreadRatio?: number;
}

export type FeedStatus = 'FRESH' | 'DELAYED' | 'STALE' | 'RECONNECTING' | 'DISCONNECTED';

export type OandaConnectionState =
  | 'UNCONFIGURED'
  | 'AUTHENTICATING'
  | 'CONNECTED'
  | 'AUTH_FAILED'
  | 'INELIGIBLE'
  | 'STREAM_ERROR'
  | 'RECONNECTING';

export interface OandaStatusSummary {
  configured: boolean;
  environment: 'practice' | 'live';
  maskedAccountId: string | null;
  connectionState: OandaConnectionState;
  streamConnected: boolean;
  authenticated: boolean;
  accountCurrency?: string;
  eligibleInstruments: string[];
  unavailableInstruments: string[];
  lastHeartbeatAtMs: number | null;
  lastHeartbeatSourceIso: string | null;
  reconnectAttempts: number;
  errorMessage?: string;
  cadenceNote: string;
}

export interface QuoteSnapshot {
  bid: number | null;
  ask: number | null;
  mid: number | null;
  spreadPoints: number | null;
  sourceSymbol: string;
  sourceName: string;
  hasSourceTimestamp: boolean;
  sourceTimestampMs: number | null;
  serverReceiptMs: number;
  eventType: MarketTick['eventType'] | null;
  quoteId?: number;
}

export interface TradeSnapshot {
  price: number;
  qty: number;
  sourceSymbol: string;
  sourceName: string;
  sourceTimestampMs: number;
  serverReceiptMs: number;
  eventType: 'TRADE' | 'EXNESS_BRIDGE';
  tradeId?: number;
}

export interface MarketTick {
  seq: number;
  instrumentId: string;
  brokerSymbol: string;
  sourceSymbol: string;
  sourceName: string;
  providerType: 'OANDA_V20' | 'EXNESS_BRIDGE' | 'PUBLIC_PROXY';
  eventType: 'OANDA_PRICE' | 'BOOK_TICKER' | 'TRADE' | 'EXNESS_BRIDGE';
  providerEventTimeIso?: string | null;
  hasSourceTimestamp: boolean;
  sourceTimestampMs: number | null; // Null when upstream event omits timestamp (never copied from receiptMs)
  serverTimeMs: number; // Independent backend receipt timestamp
  backendProcessedAtMs: number;
  providerToBackendDelayMs: number | null;
  backendProcessingDelayMs: number;
  bid: number;
  ask: number;
  mid: number;
  spreadPoints: number;
  tradeQty: number;
  brokerTickVolume?: number | null;
  quoteOnly?: boolean;
  isGenuineTrade?: boolean;
  volumeBasis: string;
  tradeable?: boolean;
  quoteId?: number;
  tradeId?: number;
  tickId?: string;
}

export interface CandleReconciliationResult {
  checkedAtMs: number;
  timeframe: Timeframe;
  source: string;
  candleTimeSec: number;
  localBar?: { open: number; high: number; low: number; close: number; volume: number };
  nativeBar?: { open: number; high: number; low: number; close: number; volume: number };
  maxPriceDiff: number;
  matched: boolean;
  note: string;
}

export interface FeedThresholds {
  freshMs: number;
  delayedMs: number;
  staleMs: number;
  disconnectMs: number;
}

export type UpstreamErrorCode =
  | 'UPSTREAM_RESTRICTED'
  | 'UPSTREAM_RATE_LIMITED'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_SERVER_ERROR'
  | 'UPSTREAM_NETWORK_ERROR'
  | 'UPSTREAM_UNAVAILABLE'
  | 'UPSTREAM_BAD_RESPONSE';

export type UpstreamProviderId = 'BINANCE_SPOT' | 'OANDA_V20' | 'EXNESS_BRIDGE' | 'UNKNOWN';

export interface UpstreamErrorMetadata {
  code: UpstreamErrorCode;
  provider: UpstreamProviderId;
  providerLabel: string;
  symbol: string | null;
  httpStatus: number | null;
  retryable: boolean;
  circuitOpen: boolean;
  retryAfterMs: number | null;
  retryAtIso: string | null;
  message: string;
  remediation: string;
}

export interface BinanceCircuitBreakerStatus {
  provider: 'BINANCE_SPOT';
  state: 'CLOSED' | 'OPEN';
  code: UpstreamErrorCode | null;
  httpStatus: number | null;
  openedAtMs: number | null;
  nextRetryAtMs: number | null;
  retryAtIso: string | null;
  retryAfterMs: number | null;
  tripCount: number;
  restrictedTripCount?: number;
  rateLimitTripCount?: number;
  lastError: UpstreamErrorMetadata | null;
}

export interface FeedTelemetry {
  providerType: 'OANDA_V20' | 'EXNESS_BRIDGE' | 'PUBLIC_PROXY';
  dataClassification: 'PROXY_DATA' | 'OANDA_REFERENCE' | 'EXNESS_BROKER';
  isProxyData: boolean;
  proxyWarningLabel: string | null;
  actualSource: string;
  chartReferenceLabel: string;
  executionBrokerLabel: string;
  exnessBridgeConnected: boolean;
  upstreamConnected: boolean;
  oandaStatus: OandaStatusSummary;
  oandaInstrumentEligible: boolean;
  oandaSymbol: string | null;
  feedStatus: FeedStatus;
  lastQuote: QuoteSnapshot | null;
  lastTrade: TradeSnapshot | null;
  quoteCount60s: number;
  tradeCount60s: number;
  totalQuoteEvents: number;
  totalTradeEvents: number;
  volumeSourceType: VolumeSourceType;
  volumeAvailable: boolean;
  lastTickReceivedAtMs: number | null;
  lastQuoteReceiptMs: number | null;
  lastSourceTimestampMs: number | null;
  lastGenuineSourceEventAgeMs: number | null;
  lastProcessedAtMs: number | null;
  lastDataAgeMs: number | null;
  lastProviderToBackendDelayMs: number | null;
  lastBackendProcessingDelayMs: number | null;
  heartbeatAtMs: number | null;
  heartbeatAgeMs: number | null;
  ticksLast60s: number;
  freshThresholdMs: number;
  delayedThresholdMs: number;
  staleThresholdMs: number;
  disconnectThresholdMs: number;
  candlePriceBasis: 'MIDPOINT' | 'EXCHANGE_TRADE';
  missingHistoricalIntervals: number;
  candleOrderingValid: boolean;
  duplicateCandlesRemoved: number;
  rejectedDuplicates: number;
  rejectedOutOfOrder: number;
  rejectedInvalid: number;
  reconciliation: CandleReconciliationResult | null;
  lastUpstreamError?: UpstreamErrorMetadata | null;
  recentTicks: MarketTick[];
}

export type MarketWsServerMessage =
  | {
      type: 'subscribed';
      instrumentId: string;
      brokerSymbol: string;
      sourceSymbol: string;
      actualSource: string;
      providerType: 'OANDA_V20' | 'EXNESS_BRIDGE' | 'PUBLIC_PROXY';
      isProxyData: boolean;
      proxyWarningLabel: string | null;
      exnessBridgeConnected: boolean;
      oandaStatus: OandaStatusSummary;
      serverTimeMs: number;
      status: FeedStatus;
      reason?: string;
      lastSeq: number;
      lastTickReceivedAtMs: number | null;
      lastQuoteReceiptMs: number | null;
      lastSourceTimestampMs: number | null;
      heartbeatAtMs: number | null;
      ticksLast60s: number;
      quoteCount60s: number;
      tradeCount60s: number;
      totalQuoteEvents: number;
      totalTradeEvents: number;
      lastQuote: QuoteSnapshot | null;
      lastTrade: TradeSnapshot | null;
      thresholds: FeedThresholds;
    }
  | {
      type: 'tick';
      tick: MarketTick;
      ticksLast60s: number;
      quoteCount60s: number;
      tradeCount60s: number;
      totalQuoteEvents: number;
      totalTradeEvents: number;
      lastQuote: QuoteSnapshot | null;
      lastTrade: TradeSnapshot | null;
      heartbeatAtMs: number | null;
      serverBroadcastAtMs: number;
    }
  | {
      type: 'candle:finalized';
      instrumentId: string;
      timeframe: Timeframe;
      bar: CandleBar;
      serverTimeMs: number;
    }
  | {
      type: 'feed:status';
      instrumentId?: string;
      status: FeedStatus;
      reason?: string;
      serverTimeMs: number;
      lastTickReceivedAtMs?: number | null;
      lastQuoteReceiptMs?: number | null;
      lastSourceTimestampMs?: number | null;
      heartbeatAtMs?: number | null;
      ticksLast60s?: number;
      quoteCount60s?: number;
      tradeCount60s?: number;
      oandaStatus?: OandaStatusSummary;
      thresholds?: FeedThresholds;
    }
  | {
      type: 'pong';
      clientSentAtMs?: number;
      serverTimeMs: number;
    }
  | {
      type: 'notification';
      notification: CabNotification;
    }
  | {
      type: 'notification_settings';
      settings: NotificationSettingsState;
    }
  | {
      type: 'error';
      error: string;
    };

export interface CabAnnotation {
  setupId: string;
  instrumentId: string;
  symbol: string;
  timeframe: Timeframe;
  direction: 'LONG' | 'SHORT';
  status: 'APPROVED' | 'WATCHLIST' | 'REJECTED' | 'INVALIDATED';
  ruleVersion: string;
  cabTime: number;
  cabHigh: number;
  cabLow: number;
  triggerPrice: number;
  proposedEntry: number;
  stopLoss: number;
  takeProfit?: number;
  definiteLevel?: number;
  invalidationReason?: string;
}

export interface QualityScoreBreakdown {
  marketContext: number; // max 20
  cabCandleAndBackground: number; // max 25
  volumeConfirmation: number; // max 20
  triggerAndPrice: number; // max 15
  executionConditions: number; // max 10
  riskCompliance: number; // max 10
  total: number; // max 100
}

export interface MandatoryGateResult {
  gateId: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface CabSetupDecision {
  id: string;
  environment: EnvironmentMode;
  instrumentId: string;
  symbol: string;
  timeframe: Timeframe;
  direction: 'LONG' | 'SHORT';
  strategyVersion: string;
  ruleIds: string[];
  detectedAt: string;
  cabTimestamp: number;
  cabHigh: number;
  cabLow: number;
  triggerLevel: number;
  sellTriggerLevel?: number | null;
  sellTriggerNote?: string;
  proposedEntry: number;
  stopLoss: number;
  takeProfit?: number;
  relativeVolumeRatio: number;
  spreadRatio: number;
  volumeBasis: string;
  score: QualityScoreBreakdown;
  gates: MandatoryGateResult[];
  disposition: 'APPROVED' | 'WATCHLIST' | 'REJECTED' | 'INVALIDATED';
  explanation: string;
  nextReassessment: string;
  calculatedLotSize: number;
  riskAmountUsd: number;
  riskPctOfEquity: number;
  sizingBlockedReason?: string;
}

export interface StrategyRule {
  id: string;
  title: string;
  category: 'Context' | 'CAB Detection' | 'Volume' | 'Trigger' | 'Exit' | 'Risk';
  direction: 'Bullish' | 'Bearish' | 'Both';
  status: 'Verified' | 'Provisional' | 'Unresolved';
  sourceCitation: string;
  scope: string;
  definition: string;
  testCoverage: string;
}

export interface StrategyVersion {
  version: string;
  createdAt: string;
  status: 'Active (Demo)' | 'Draft' | 'Archived';
  ownerApproved: boolean;
  notes: string;
  rules: StrategyRule[];
}

export interface DemoPosition {
  id: string;
  environment: EnvironmentMode;
  setupId: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  lotSize: number;
  entryPrice: number;
  currentPrice: number;
  stopLoss: number;
  takeProfit?: number;
  openedAt: string;
  strategyVersion: string;
  openRiskUsd: number;
  openRiskPct: number;
  grossPnlUsd: number;
  spreadCostUsd: number;
  commissionUsd: number;
  swapUsd: number;
  netPnlUsd: number;
  status: 'OPEN' | 'CLOSED';
  closedAt?: string;
  exitReason?: string;
}

export interface TradeJournalEntry {
  id: string;
  environment: EnvironmentMode;
  setupId: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  timeframe: Timeframe;
  strategyVersion: string;
  ruleIds: string[];
  decision: 'EXECUTED_DEMO' | 'WATCHLIST' | 'REJECTED' | 'INVALIDATED' | 'CLOSED';
  timestamp: string;
  proposedEntry: number;
  actualFill?: number;
  stopLoss: number;
  takeProfit?: number;
  lotSize: number;
  riskUsd: number;
  riskPct: number;
  combinedOpenRiskPctAtDecision: number;
  qualityScore: number;
  failedGates: string[];
  explanation: string;
  grossPnlUsd?: number;
  netPnlUsd?: number;
  rMultiple?: number;
}

export interface DailyBiasReport {
  id: string;
  environment: EnvironmentMode;
  instrumentId: string;
  symbol: string;
  createdAt: string;
  sessionWindow: string;
  bias: 'Strong Bullish' | 'Bullish' | 'Neutral / Ranging' | 'Bearish' | 'Strong Bearish' | 'Uncertain';
  evidence: string;
  primaryScenario: string;
  alternativeScenario: string;
  invalidation: string;
  keyLevels: string[];
  cabImplications: string;
  confidenceLabel: string;
  dataFreshness: string;
  missingInputs: string;
  sourceModel: string;
}

export interface KnowledgeItem {
  id: string;
  sourceType: 'Owner Notes' | 'YouTube Transcript' | 'Article / Paper' | 'Book Excerpt' | 'Trade Outcome';
  title: string;
  authorOrCreator: string;
  sourceUrlOrRef: string;
  ingestedAt: string;
  accessDisclosure: string;
  summary: string;
  concepts: string[];
  ruleCandidates: {
    claim: string;
    tag: 'Verified' | 'Provisional' | 'Disputed' | 'Unresolved';
  }[];
  provenanceNote: string;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  actor: string;
  environment: EnvironmentMode;
  category: 'AUTH' | 'RISK' | 'CAPITAL' | 'AUTOPILOT' | 'INSTRUMENT' | 'STRATEGY' | 'EXECUTION' | 'SYSTEM';
  action: string;
  detail: string;
}

export interface AutopilotState {
  scanningEnabled: boolean;
  newEntriesEnabled: boolean;
  positionManagementActive: boolean;
  emergencyStopLocked: boolean;
  lastScanAt: string;
  lockReason?: string;
}

export interface RoadmapPhase {
  phase: number;
  name: string;
  deliverables: string;
  exitCriteria: string;
  status: 'Active Baseline' | 'In Progress' | 'Planned';
}

export type NotificationEventType =
  | 'CAB_GENERATED'
  | 'CAB_TRIGGER_CONFIRMED'
  | 'CAB_CONFIRMED'
  | 'ENTRY_EXECUTED'
  | 'PARTIAL_FILL'
  | 'ORDER_REJECTED'
  | 'RISK_REJECTED'
  | 'BROKER_REJECTED'
  | 'SETUP_INVALIDATED'
  | 'CAB_INVALIDATED'
  | 'STOP_LOSS_MODIFIED'
  | 'SL_MODIFIED'
  | 'TAKE_PROFIT_MODIFIED'
  | 'TP_MODIFIED'
  | 'PARTIAL_CLOSE'
  | 'TRADE_CLOSED'
  | 'BROKER_DISCONNECTED'
  | 'BROKER_RECONNECTED'
  | 'BROKER_STATUS'
  | 'MARKET_DATA_STALE'
  | 'MARKET_FEED_STATUS'
  | 'EMERGENCY_STOP_ACTIVATED'
  | 'EMERGENCY_STOP'
  | 'REAL_ENVIRONMENT_OPENED'
  | 'REAL_ENVIRONMENT_LOCKED'
  | 'REAL_TRADING_AUTHORIZED'
  | 'REAL_TRADING_REVOKED'
  | 'REAL_READINESS_FAILED'
  | 'DEMO_ENVIRONMENT_TOGGLED';

export type EnvironmentControlStatus = 'OPEN' | 'LOCKED';

export interface EnvironmentControlState {
  demoStatus: EnvironmentControlStatus;
  realStatus: EnvironmentControlStatus; // Defaults strictly to 'LOCKED'
  realTradingAuthorized: boolean; // Defaults strictly to false
  realBrokerConnected: boolean;
  realBrokerStatus: 'CONNECTED' | 'DISCONNECTED';
  realMaskedAccountId: string;
  realBalance: number;
  realEquity: number;
  realFreeMargin: number;
  realOpenPositionsCount: number;
  realAggregateRiskPct: number;
  lastReconciliationAt: string;
  lockedAt?: string;
  lockReason?: string;
}

export interface RealReadinessCheckItem {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
  critical: boolean;
}

export interface RealOpeningReadinessResult {
  passed: boolean;
  timestamp: string;
  checks: RealReadinessCheckItem[];
  rejectionReason?: string;
}

export type NotificationDeliveryStatus = 'DELIVERED' | 'QUEUED' | 'ACKNOWLEDGED';

export interface EnvironmentNotificationConfig {
  enabled: boolean;
  cabAlertSound: boolean;
  entryExecutionSound: boolean;
  desktopNotifications: boolean;
  eventFilter: 'ALL' | 'CAB' | 'EXEC' | 'ALERT';
}

export interface NotificationSettingsState {
  demo: EnvironmentNotificationConfig;
  real: EnvironmentNotificationConfig;
  soundMuted: boolean;
}

export interface CabNotification {
  id: string;
  eventId: string; // Idempotency key
  eventType: NotificationEventType;
  title: string;
  message: string;
  instrumentId?: string;
  symbol?: string;
  timeframe?: Timeframe;
  cabId?: string;
  tradeId?: string;
  brokerOrderId?: string;
  brokerPositionId?: string;
  direction?: 'BUY' | 'SELL' | 'LONG' | 'SHORT' | 'BULLISH' | 'BEARISH';
  environment: EnvironmentMode; // Strictly DEMO or REAL
  brokerName?: string;
  maskedAccountId?: string;
  deliveryStatus: NotificationDeliveryStatus;
  read: boolean;
  sourceTimestampMs: number;
  createdAt: string;
  nyTimeString: string;
  utcTimeString: string;
  metadata?: Record<string, unknown>;
}

export interface AppStateSnapshot {
  account: BrokerAccount;
  autopilot: AutopilotState;
  riskSettings: RiskSettings;
  feedThresholds?: FeedThresholds;
  capitalEvents: CapitalEvent[];
  instruments: InstrumentSpec[];
  strategyVersions: StrategyVersion[];
  positions: DemoPosition[];
  setups: CabSetupDecision[];
  journal: TradeJournalEntry[];
  biasReports: DailyBiasReport[];
  knowledgeLibrary: KnowledgeItem[];
  auditLogs: AuditLogEntry[];
  roadmap: RoadmapPhase[];
  drawings?: Record<string, ChartDrawing[]>;
  notifications: CabNotification[];
  notificationSettings?: NotificationSettingsState;
  environmentControls?: EnvironmentControlState;
}
