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
  | 'admin';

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
  connected: boolean;
  gatewayStatus: 'Healthy' | 'Degraded' | 'Disconnected';
  lastSyncAt: string;
  dataFreshnessSec: number;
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
  validationNote?: string;
}

export interface CandleBar {
  time: number; // UNIX seconds (UTC)
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  isCabCandidate?: boolean;
  cabDirection?: 'BULLISH_CLIMAX' | 'BEARISH_CLIMAX';
  relativeVolume?: number;
  spreadRatio?: number;
}

export type FeedStatus = 'LIVE' | 'RECONNECTING' | 'DELAYED' | 'DISCONNECTED';

export interface MarketTick {
  seq: number;
  instrumentId: string;
  brokerSymbol: string;
  sourceSymbol: string;
  sourceName: string;
  eventType: 'BOOK_TICKER' | 'TRADE' | 'EXNESS_BRIDGE';
  sourceTimestampMs: number;
  serverTimeMs: number;
  bid: number;
  ask: number;
  mid: number;
  spreadPoints: number;
  tradeQty: number;
  volumeBasis: string;
}

export interface FeedTelemetry {
  actualSource: string;
  exnessBridgeConnected: boolean;
  upstreamConnected: boolean;
  feedStatus: FeedStatus;
  lastTickReceivedAtMs: number | null;
  lastSourceTimestampMs: number | null;
  ticksLast60s: number;
  staleThresholdMs: number;
  disconnectThresholdMs: number;
  candlePriceBasis: string;
  recentTicks: MarketTick[];
}

export type MarketWsServerMessage =
  | {
      type: 'subscribed';
      instrumentId: string;
      brokerSymbol: string;
      sourceSymbol: string;
      actualSource: string;
      exnessBridgeConnected: boolean;
      serverTimeMs: number;
      status: FeedStatus;
      lastSeq: number;
      lastTickReceivedAtMs: number | null;
      ticksLast60s: number;
    }
  | {
      type: 'tick';
      tick: MarketTick;
      ticksLast60s: number;
    }
  | {
      type: 'feed:status';
      instrumentId?: string;
      status: FeedStatus;
      reason?: string;
      serverTimeMs: number;
      lastTickReceivedAtMs?: number | null;
      ticksLast60s?: number;
    }
  | {
      type: 'pong';
      serverTimeMs: number;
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

export interface AppStateSnapshot {
  account: BrokerAccount;
  autopilot: AutopilotState;
  riskSettings: RiskSettings;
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
}
