import fs from 'fs';
import path from 'path';
import type {
  AppStateSnapshot,
  AuditLogEntry,
  CabNotification,
  EnvironmentControlState,
  EnvironmentMode,
  NotificationDeliveryStatus,
  NotificationEventType,
  NotificationSettingsState,
  Timeframe,
} from '../src/types/cabnexa.ts';
import { formatNyDateTime } from '../src/utils/timezone.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STATE_FILE = process.env.CABNEXA_STATE_FILE
  ? path.resolve(process.env.CABNEXA_STATE_FILE)
  : path.join(DATA_DIR, 'cabnexa_state.json');

export function createInitialState(): AppStateSnapshot {
  const now = new Date().toISOString();

  return {
    account: {
      environment: 'DEMO',
      realModeEnabled: false,
      brokerName: 'Exness Demo (EXNESS BRIDGE: DISCONNECTED)',
      platform: 'DEMO · Chart Observation Only · EXNESS BRIDGE: DISCONNECTED',
      maskedAccountId: 'EXN-DEMO-••••4821',
      currency: 'USD',
      balance: 25000.0,
      equity: 25142.8,
      freeMargin: 24318.4,
      marginLevelPct: 3049.8,
      connected: false,
      exnessBridgeConnected: false,
      exnessBridgeStatus: 'DISCONNECTED',
      chartObservationActive: true,
      gatewayStatus: 'Disconnected',
      lastSyncAt: now,
      dataFreshnessSec: 999,
    },
    autopilot: {
      scanningEnabled: true,
      newEntriesEnabled: false,
      positionManagementActive: true,
      emergencyStopLocked: false,
      lastScanAt: now,
    },
    riskSettings: {
      perTradeRiskPct: 0.5,
      combinedOpenRiskMaxPct: 2.0,
      dailyLossLimitPct: 1.5,
      drawdownWarningPct: 4.0,
      drawdownPausePct: 6.0,
      maxSimultaneousPositions: 3,
      minMarginLevelPct: 500,
      capitalProtectionMode: false,
      capitalProtectionScaleFactor: 0.5,
      updatedAt: now,
      version: 1,
    },
    feedThresholds: {
      freshMs: Number(process.env.FEED_FRESH_THRESHOLD_MS || 1000) || 1000,
      delayedMs: Number(process.env.FEED_DELAYED_THRESHOLD_MS || 3000) || 3000,
      staleMs: Number(process.env.FEED_DELAYED_THRESHOLD_MS || 3000) || 3000,
      disconnectMs: Number(process.env.FEED_HEARTBEAT_TIMEOUT_MS || 12000) || 12000,
    },
    capitalEvents: [
      {
        id: 'CAP-001',
        environment: 'DEMO',
        type: 'ALLOCATION',
        amount: 25000,
        currency: 'USD',
        effectiveDate: '2026-12-01',
        reference: 'EXN-DEMO-INIT-25K',
        notes: 'Initial Demo account starting capital allocation for Phase 1–6 verification.',
        reconciled: true,
        createdAt: '2026-12-01T08:00:00.000Z',
      },
    ],
    instruments: [
      {
        id: 'inst-gold',
        requestedLabel: 'GOLD/USD',
        brokerSymbol: 'XAUUSDm',
        assetClass: 'Metals',
        status: 'Active',
        contractSize: 100,
        minLot: 0.01,
        maxLot: 20,
        lotStep: 0.01,
        tickSize: 0.01,
        tickValueUsd: 1.0,
        profitCurrency: 'USD',
        volumeBasis: 'PAXGUSDT — GOLD PROXY (Exchange Trade Volume · Non-Broker)',
        typicalSpreadPoints: 18,
        maxAllowedSpreadPoints: 35,
        sessions: 'Sun 23:00 – Fri 21:55 UTC (Daily 22:00–23:00 break)',
        allowedTimeframes: ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'],
        checklist: {
          brokerSymbolVerified: true,
          contractSpecsKnown: true,
          sessionsAndSpreadsKnown: true,
          marketDataAndVolumeIdentified: true,
          strategyTimeframeConfigured: true,
          historicalDataAvailable: true,
        },
        exnessValidation: {
          brokerSymbolChecked: false,
          bidAskChecked: false,
          contractSpecsChecked: false,
          tickSizeChecked: false,
          tickValueChecked: false,
          volumeStepChecked: false,
          environmentChecked: false,
          verified: false,
          note: 'Unverified against live Exness MT5 bridge; proxy observation only.',
        },
      },
      {
        id: 'inst-eurusd',
        requestedLabel: 'EUR/USD',
        brokerSymbol: 'EURUSDm',
        assetClass: 'Forex',
        status: 'Active',
        contractSize: 100000,
        minLot: 0.01,
        maxLot: 50,
        lotStep: 0.01,
        tickSize: 0.00001,
        tickValueUsd: 1.0,
        profitCurrency: 'USD',
        volumeBasis: 'EURUSDT — EUR PROXY (Exchange Trade Volume · Non-Broker)',
        typicalSpreadPoints: 8,
        maxAllowedSpreadPoints: 18,
        sessions: '24/5 FX Session (London/NY priority)',
        allowedTimeframes: ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'],
        checklist: {
          brokerSymbolVerified: true,
          contractSpecsKnown: true,
          sessionsAndSpreadsKnown: true,
          marketDataAndVolumeIdentified: true,
          strategyTimeframeConfigured: true,
          historicalDataAvailable: true,
        },
        exnessValidation: {
          brokerSymbolChecked: false,
          bidAskChecked: false,
          contractSpecsChecked: false,
          tickSizeChecked: false,
          tickValueChecked: false,
          volumeStepChecked: false,
          environmentChecked: false,
          verified: false,
          note: 'Unverified against live Exness MT5 bridge; reference/proxy observation only.',
        },
      },
      {
        id: 'inst-tecusd',
        requestedLabel: 'TECUSD',
        brokerSymbol: 'UNCONFIRMED',
        assetClass: 'Unconfirmed',
        status: 'Pending Validation',
        contractSize: 1,
        minLot: 0.1,
        maxLot: 10,
        lotStep: 0.1,
        tickSize: 0.1,
        tickValueUsd: 0.1,
        profitCurrency: 'USD',
        volumeBasis: 'Unverified Source',
        typicalSpreadPoints: 0,
        maxAllowedSpreadPoints: 25,
        sessions: 'Unconfirmed',
        allowedTimeframes: ['M15', 'H1'],
        checklist: {
          brokerSymbolVerified: false,
          contractSpecsKnown: false,
          sessionsAndSpreadsKnown: false,
          marketDataAndVolumeIdentified: false,
          strategyTimeframeConfigured: false,
          historicalDataAvailable: false,
        },
        exnessValidation: {
          brokerSymbolChecked: false,
          bidAskChecked: false,
          contractSpecsChecked: false,
          tickSizeChecked: false,
          tickValueChecked: false,
          volumeStepChecked: false,
          environmentChecked: false,
          verified: false,
          note: 'Underlying index and Exness broker symbol are unconfirmed.',
        },
        validationNote:
          'PRD Open Item: Underlying index is not confirmed (do not assume Nasdaq-100). Blocked from scanning and trading until owner resolves broker symbol.',
      },
      {
        id: 'inst-btc',
        requestedLabel: 'BitcoinUSD',
        brokerSymbol: 'BTCUSDm',
        assetClass: 'Crypto',
        status: 'Active',
        contractSize: 1,
        minLot: 0.01,
        maxLot: 10,
        lotStep: 0.01,
        tickSize: 0.1,
        tickValueUsd: 0.1,
        profitCurrency: 'USD',
        volumeBasis: 'BTCUSDT — CRYPTO PROXY (Exchange Trade Volume · Non-Broker)',
        typicalSpreadPoints: 180,
        maxAllowedSpreadPoints: 350,
        sessions: '24/7 Continuous',
        allowedTimeframes: ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'],
        checklist: {
          brokerSymbolVerified: true,
          contractSpecsKnown: true,
          sessionsAndSpreadsKnown: true,
          marketDataAndVolumeIdentified: true,
          strategyTimeframeConfigured: true,
          historicalDataAvailable: true,
        },
        exnessValidation: {
          brokerSymbolChecked: false,
          bidAskChecked: false,
          contractSpecsChecked: false,
          tickSizeChecked: false,
          tickValueChecked: false,
          volumeStepChecked: false,
          environmentChecked: false,
          verified: false,
          note: 'Unverified against live Exness MT5 bridge; proxy observation only.',
        },
      },
      {
        id: 'inst-eth',
        requestedLabel: 'EthereumUSD',
        brokerSymbol: 'ETHUSDm',
        assetClass: 'Crypto',
        status: 'Active',
        contractSize: 1,
        minLot: 0.01,
        maxLot: 25,
        lotStep: 0.01,
        tickSize: 0.01,
        tickValueUsd: 0.01,
        profitCurrency: 'USD',
        volumeBasis: 'ETHUSDT — CRYPTO PROXY (Exchange Trade Volume · Non-Broker)',
        typicalSpreadPoints: 25,
        maxAllowedSpreadPoints: 60,
        sessions: '24/7 Continuous',
        allowedTimeframes: ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'],
        checklist: {
          brokerSymbolVerified: true,
          contractSpecsKnown: true,
          sessionsAndSpreadsKnown: true,
          marketDataAndVolumeIdentified: true,
          strategyTimeframeConfigured: true,
          historicalDataAvailable: true,
        },
        exnessValidation: {
          brokerSymbolChecked: false,
          bidAskChecked: false,
          contractSpecsChecked: false,
          tickSizeChecked: false,
          tickValueChecked: false,
          volumeStepChecked: false,
          environmentChecked: false,
          verified: false,
          note: 'Unverified against live Exness MT5 bridge; proxy observation only.',
        },
      },
    ],
    strategyVersions: [
      {
        version: 'v1.0-demo-provisional',
        createdAt: '2026-12-18T00:00:00.000Z',
        status: 'Active (Demo)',
        ownerApproved: true,
        notes:
          'Phase 0 Research Baseline: Captures verified CAB/VSA structural rules while explicitly marking unverified bearish symmetry, channel rules, and exit parameters as Provisional/Unresolved.',
        rules: [
          {
            id: 'CAB-CTX-01',
            title: 'Selling Background Wave Assessment',
            category: 'Context',
            direction: 'Bullish',
            status: 'Verified',
            sourceCitation: 'Owner CAB/VSA Lesson Notes · Section 1',
            scope: 'M5–H1 Validated Instruments',
            definition:
              'A bullish Climactic Action Bar (Selling Climax) requires an observable preceding downward price wave rather than isolated noise inside tight consolidation.',
            testCoverage: 'Unit + Historical Visual Audit',
          },
          {
            id: 'CAB-BAR-02',
            title: 'Climactic Action Bar Spread & Close Structure',
            category: 'CAB Detection',
            direction: 'Bullish',
            status: 'Provisional',
            sourceCitation: 'Owner CAB/VSA Lesson Notes · Section 2 (Thresholds pending OOS test)',
            scope: 'M5–H1',
            definition:
              'Bar spread >= 1.45x trailing 20-bar average spread on a selling candle with lower absorption wick; candidate is a sign of potential strength, never an automatic entry.',
            testCoverage: 'Provisional threshold — Backtesting Phase 9',
          },
          {
            id: 'CAB-VOL-03',
            title: 'Unusually High Relative Volume Spike',
            category: 'Volume',
            direction: 'Both',
            status: 'Provisional',
            sourceCitation: 'Weis / VSA Principles · Tick Volume Basis',
            scope: 'M1–H1 (Tick Volume)',
            definition:
              'Candidate volume >= 1.85x trailing 20-bar average volume. Must explicitly record whether source is Tick Volume or Exchange Volume.',
            testCoverage: 'Sensitivity calibration pending',
          },
          {
            id: 'CAB-TRG-04',
            title: 'CAB High Trigger Line & Confirmation Close',
            category: 'Trigger',
            direction: 'Bullish',
            status: 'Verified',
            sourceCitation: 'PRD §9.2 Candidate Setup Workflow',
            scope: 'M5–H1',
            definition:
              'Do not enter merely because CAB High is touched. Require confirmed candle close above CAB High trigger line with no invalidation close below CAB Low.',
            testCoverage: 'Deterministic Gate Tested',
          },
          {
            id: 'CAB-BEAR-05',
            title: 'Bearish CAB Symmetry (Buying Climax)',
            category: 'CAB Detection',
            direction: 'Bearish',
            status: 'Unresolved',
            sourceCitation: 'PRD §9.1 Rulebook Caution',
            scope: 'Unassigned',
            definition:
              'UNRESOLVED: Bearish symmetry must NOT be assumed from bullish examples. Requires owner-supplied lesson verification and backtest evidence before enabling.',
            testCoverage: 'Blocked from live/demo auto-execution',
          },
          {
            id: 'CAB-RSK-06',
            title: 'Mandatory Stop Loss & 2% Portfolio Ceiling',
            category: 'Risk',
            direction: 'Both',
            status: 'Verified',
            sourceCitation: 'PRD §12.3 Hard Invariant',
            scope: 'Global Portfolio',
            definition:
              'Every executed order must attach a protective Stop Loss below CAB Low. Combined open risk across all active demo positions must never exceed 2.0% of current broker equity.',
            testCoverage: 'Enforced in Risk Engine',
          },
          {
            id: 'CAB-EXIT-07',
            title: 'Trailing Stop / Partial Exit / Channel Logic',
            category: 'Exit',
            direction: 'Both',
            status: 'Unresolved',
            sourceCitation: 'PRD §14 Position Management Constraint',
            scope: 'Unassigned',
            definition:
              'UNRESOLVED: Do not invent trailing stops, break-even moves, or partial exits until researched, documented, and approved in Strategy Approval Centre.',
            testCoverage: 'Disabled',
          },
        ],
      },
    ],
    positions: [
      {
        id: 'POS-DEMO-1041',
        environment: 'DEMO',
        setupId: 'CAB-XAUUSDm-M15-HIST-01',
        symbol: 'GOLD/USD',
        direction: 'LONG',
        lotSize: 0.12,
        entryPrice: 2634.8,
        currentPrice: 2641.2,
        stopLoss: 2624.5,
        takeProfit: 2655.4,
        openedAt: new Date(Date.now() - 3 * 3600 * 1000).toISOString(),
        strategyVersion: 'v1.0-demo-provisional',
        openRiskUsd: 125.76,
        openRiskPct: 0.5,
        grossPnlUsd: 76.8,
        spreadCostUsd: 2.16,
        commissionUsd: 0.84,
        swapUsd: 0.0,
        netPnlUsd: 73.8,
        status: 'OPEN',
      },
      {
        id: 'POS-DEMO-1038',
        environment: 'DEMO',
        setupId: 'CAB-EURUSDm-M15-HIST-02',
        symbol: 'EUR/USD',
        direction: 'LONG',
        lotSize: 0.35,
        entryPrice: 1.0492,
        currentPrice: 1.0518,
        stopLoss: 1.0457,
        takeProfit: 1.0562,
        openedAt: new Date(Date.now() - 26 * 3600 * 1000).toISOString(),
        closedAt: new Date(Date.now() - 18 * 3600 * 1000).toISOString(),
        strategyVersion: 'v1.0-demo-provisional',
        openRiskUsd: 124.5,
        openRiskPct: 0.5,
        grossPnlUsd: 91.0,
        spreadCostUsd: 2.8,
        commissionUsd: 2.45,
        swapUsd: -1.15,
        netPnlUsd: 84.6,
        status: 'CLOSED',
        exitReason: 'Fixed Target Reached (Demo Verified)',
      },
    ],
    setups: [],
    journal: [
      {
        id: 'JRN-1041',
        environment: 'DEMO',
        setupId: 'CAB-XAUUSDm-M15-HIST-01',
        symbol: 'GOLD/USD',
        direction: 'LONG',
        timeframe: 'M15',
        strategyVersion: 'v1.0-demo-provisional',
        ruleIds: ['CAB-CTX-01', 'CAB-BAR-02', 'CAB-VOL-03', 'CAB-TRG-04', 'CAB-RSK-06'],
        decision: 'EXECUTED_DEMO',
        timestamp: new Date(Date.now() - 3 * 3600 * 1000).toISOString(),
        proposedEntry: 2634.7,
        actualFill: 2634.8,
        stopLoss: 2624.5,
        takeProfit: 2655.4,
        lotSize: 0.12,
        riskUsd: 125.76,
        riskPct: 0.5,
        combinedOpenRiskPctAtDecision: 0.5,
        qualityScore: 89,
        failedGates: [],
        explanation:
          'Selling climax bar with 2.4x tick volume absorbed into 2625 support. M15 bar closed above CAB High trigger; mandatory SL placed below CAB Low.',
      },
      {
        id: 'JRN-1040',
        environment: 'DEMO',
        setupId: 'CAB-TECUSD-M15-BLOCK-01',
        symbol: 'TECUSD',
        direction: 'LONG',
        timeframe: 'M15',
        strategyVersion: 'v1.0-demo-provisional',
        ruleIds: ['CAB-CTX-01'],
        decision: 'REJECTED',
        timestamp: new Date(Date.now() - 5 * 3600 * 1000).toISOString(),
        proposedEntry: 21150.0,
        stopLoss: 21080.0,
        lotSize: 0,
        riskUsd: 0,
        riskPct: 0,
        combinedOpenRiskPctAtDecision: 0.5,
        qualityScore: 62,
        failedGates: ['GATE-INST-02'],
        explanation:
          'Rejected by deterministic gate GATE-INST-02: TECUSD underlying and broker contract specs are unconfirmed. Do not assume Nasdaq-100.',
      },
      {
        id: 'JRN-1038',
        environment: 'DEMO',
        setupId: 'CAB-EURUSDm-M15-HIST-02',
        symbol: 'EUR/USD',
        direction: 'LONG',
        timeframe: 'M15',
        strategyVersion: 'v1.0-demo-provisional',
        ruleIds: ['CAB-CTX-01', 'CAB-BAR-02', 'CAB-VOL-03', 'CAB-TRG-04', 'CAB-RSK-06'],
        decision: 'CLOSED',
        timestamp: new Date(Date.now() - 26 * 3600 * 1000).toISOString(),
        proposedEntry: 1.0492,
        actualFill: 1.0492,
        stopLoss: 1.0457,
        takeProfit: 1.0562,
        lotSize: 0.35,
        riskUsd: 124.5,
        riskPct: 0.5,
        combinedOpenRiskPctAtDecision: 0.5,
        qualityScore: 87,
        failedGates: [],
        explanation: 'Closed at fixed 2R target. Net profit reported after spread, commission, and swap.',
        grossPnlUsd: 91.0,
        netPnlUsd: 84.6,
        rMultiple: 0.68,
      },
    ],
    biasReports: [
      {
        id: 'BIAS-GOLD-INIT',
        environment: 'DEMO',
        instrumentId: 'inst-gold',
        symbol: 'GOLD/USD',
        createdAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
        sessionWindow: 'London / NY Overlap',
        bias: 'Bullish',
        evidence:
          'H1 structure held higher low above 2624.50 following a 2.4x relative tick-volume selling climax candle on M15.',
        primaryScenario:
          'Continuation above 2642.00 toward 2655.40 provided pullbacks hold higher lows on declining volume.',
        alternativeScenario:
          'Failure to hold 2634.00 shifts H1 into neutral ranging between 2624.50 and 2645.00.',
        invalidation: 'H1 candle close below 2624.50 invalidates bullish CAB absorption thesis.',
        keyLevels: ['2624.50 (CAB Low / Invalidation)', '2634.80 (Trigger Base)', '2655.40 (Structural Target)'],
        cabImplications:
          'Bullish CAB test-of-strength setups valid on M5/M15 pullbacks; bearish CAB setups remain disabled (Unresolved rule).',
        confidenceLabel: 'Moderate-High (Demo Feed)',
        dataFreshness: 'Fresh (Tick Volume Verified)',
        missingInputs: 'No live economic calendar feed wired yet; verify major USD releases manually.',
        sourceModel: 'Initial Baseline Analyst',
      },
    ],
    knowledgeLibrary: [
      {
        id: 'KNW-001',
        sourceType: 'Book Excerpt',
        title: 'Trades About to Happen — Research Candidate Entry',
        authorOrCreator: 'David H. Weis',
        sourceUrlOrRef: 'PRD §17 Starting Collection (Owner Reference Only)',
        ingestedAt: '2026-12-18T00:00:00.000Z',
        accessDisclosure: 'Candidate index only — full copyrighted text NOT ingested.',
        summary:
          'Reference candidate covering Wyckoff price-volume analysis, wave volume, absorption, springs, and upthrusts. Requires owner-supplied excerpts or licensed notes before rule extraction.',
        concepts: ['Wyckoff Absorption', 'Price-Volume Wave', 'Spring & Upthrust'],
        ruleCandidates: [
          {
            claim: 'Climactic volume after sustained down-wave with narrow close off lows indicates potential demand absorption.',
            tag: 'Provisional',
          },
        ],
        provenanceNote: 'Registered as starting research candidate per PRD §17. No fabricated page citations.',
      },
      {
        id: 'KNW-002',
        sourceType: 'Book Excerpt',
        title: 'Trading and Exchanges — Research Candidate Entry',
        authorOrCreator: 'Larry Harris',
        sourceUrlOrRef: 'PRD §17 Starting Collection (Owner Reference Only)',
        ingestedAt: '2026-12-18T00:00:00.000Z',
        accessDisclosure: 'Candidate index only — full copyrighted text NOT ingested.',
        summary:
          'Market microstructure, liquidity, order types, execution quality, and transaction cost modelling (spread, slippage, adverse selection).',
        concepts: ['Transaction Cost Modelling', 'Liquidity & Spreads', 'Execution Quality'],
        ruleCandidates: [
          {
            claim: 'All backtests and position sizing must deduct conservative spread, commission, and slippage allowances.',
            tag: 'Verified',
          },
        ],
        provenanceNote: 'Registered per PRD §17 & §16 execution-cost standards.',
      },
    ],
    auditLogs: [
      {
        id: 'AUD-001',
        timestamp: now,
        actor: 'System / Owner',
        environment: 'DEMO',
        category: 'SYSTEM',
        action: 'PLATFORM_INITIALIZED',
        detail: 'CABNEXA initialized in DEMO-ONLY mode. Real execution disabled and technically isolated.',
      },
      {
        id: 'AUD-002',
        timestamp: now,
        actor: 'Risk Engine',
        environment: 'DEMO',
        category: 'RISK',
        action: 'INVARIANT_ENFORCED',
        detail: 'Combined open risk ceiling locked at 2.00% hard maximum.',
      },
    ],
    roadmap: [
      {
        phase: 0,
        name: 'Research Baseline',
        deliverables: 'CAB rulebook, source register, unresolved-rule list, data requirements',
        exitCriteria: 'Rules classified; no invented thresholds',
        status: 'Active Baseline',
      },
      {
        phase: 1,
        name: 'Foundation',
        deliverables: 'Frontend, backend API, persistent store, auth, demo/real isolation',
        exitCriteria: 'Secure owner session; demo/real isolation',
        status: 'Active Baseline',
      },
      {
        phase: 2,
        name: 'Design System',
        deliverables: 'Dark/light, moon/sun control, accent presets, responsive shell',
        exitCriteria: 'Theme persists; accessible contrast',
        status: 'Active Baseline',
      },
      {
        phase: 3,
        name: 'Admin & Capital',
        deliverables: 'Owner controls, capital events, risk settings, immutable audit log',
        exitCriteria: 'Broker equity distinguished from manual allocations',
        status: 'Active Baseline',
      },
      {
        phase: 4,
        name: 'Broker Gateway',
        deliverables: 'Demo connection, account sync, specs and reconciliation',
        exitCriteria: 'No order until verified; disconnect lock works',
        status: 'In Progress',
      },
      {
        phase: 5,
        name: 'Instruments & Data',
        deliverables: 'Dynamic watchlist, price/volume ingestion and quality checks',
        exitCriteria: 'Symbols and volume basis validated',
        status: 'Active Baseline',
      },
      {
        phase: 6,
        name: 'CAB Scanner & Charts',
        deliverables: 'Candidate detection, volume histogram, trigger annotations',
        exitCriteria: 'Verified test cases; chart labels match rulebook',
        status: 'Active Baseline',
      },
      {
        phase: 7,
        name: 'Decision & Risk',
        deliverables: 'Quality scoring, mandatory gates, sizing, <=2% combined exposure',
        exitCriteria: 'Independent risk tests; <=2% combined open risk',
        status: 'Active Baseline',
      },
      {
        phase: 8,
        name: 'Market Intelligence',
        deliverables: 'Daily bias, narrative, scenarios and forecast archive',
        exitCriteria: 'Every report has evidence, freshness and invalidation',
        status: 'Active Baseline',
      },
      {
        phase: 9,
        name: 'Backtesting',
        deliverables: 'Historical replay, costs, out-of-sample and robustness',
        exitCriteria: 'Reproducible baseline results',
        status: 'Planned',
      },
      {
        phase: 10,
        name: 'Demo Autopilot',
        deliverables: 'Automated demo orders, position management and recovery',
        exitCriteria: 'No duplicates; mandatory SL; restart reconciliation',
        status: 'In Progress',
      },
      {
        phase: 11,
        name: 'Learning Centre',
        deliverables: 'Source ingestion, knowledge search, rule extraction',
        exitCriteria: 'Traceable citations; copyright-aware handling',
        status: 'Active Baseline',
      },
      {
        phase: 12,
        name: 'Experiments & Approvals',
        deliverables: 'Research lab, comparison, owner approval and version promotion',
        exitCriteria: 'No silent production rule changes',
        status: 'Planned',
      },
      {
        phase: 13,
        name: 'Analytics & Operations',
        deliverables: 'Journal, reports, alerts, backups and deployment hardening',
        exitCriteria: 'Recovery drills and audit completeness',
        status: 'In Progress',
      },
      {
        phase: 14,
        name: 'Real-Account Readiness',
        deliverables: 'Separate security, compliance, execution and risk review',
        exitCriteria: 'Explicit owner activation after all gates; disabled until then',
        status: 'Planned',
      },
    ],
    drawings: {},
    notificationSettings: {
      demo: {
        enabled: true,
        cabAlertSound: true,
        entryExecutionSound: true,
        desktopNotifications: true,
        eventFilter: 'ALL',
      },
      real: {
        enabled: true,
        cabAlertSound: true,
        entryExecutionSound: true,
        desktopNotifications: true,
        eventFilter: 'ALL',
      },
      soundMuted: false,
    },
    notifications: [
      {
        id: 'NOTIF-INIT-01',
        eventId: 'CAB-NOTIF-GOLD-01',
        eventType: 'CAB_GENERATED',
        title: 'CAB Generated: GOLD/USD (M15)',
        message: 'Selling Climax absorption detected at 2625 support with 2.4x relative tick volume.',
        instrumentId: 'inst-gold',
        symbol: 'GOLD/USD',
        timeframe: 'M15',
        cabId: 'CAB-XAUUSDm-M15-HIST-01',
        direction: 'BUY',
        environment: 'DEMO',
        brokerName: 'Exness Demo',
        maskedAccountId: 'EXN-DEMO-••••4821',
        deliveryStatus: 'DELIVERED',
        read: false,
        sourceTimestampMs: Date.now() - 3600000,
        createdAt: new Date(Date.now() - 3600000).toISOString(),
        nyTimeString: '2026-12-18 08:30:00 EDT (UTC-4)',
        utcTimeString: '2026-12-18 12:30:00 UTC',
      },
      {
        id: 'NOTIF-INIT-02',
        eventId: 'EXEC-NOTIF-POS-1041',
        eventType: 'ENTRY_EXECUTED',
        title: 'Entry Executed: GOLD/USD (LONG 0.12 lots)',
        message: 'Broker confirmed fill @ 2634.80. Mandatory Stop Loss attached at 2624.50 (Risk: 0.5%).',
        instrumentId: 'inst-gold',
        symbol: 'GOLD/USD',
        timeframe: 'M15',
        tradeId: 'POS-DEMO-1041',
        brokerOrderId: 'ORD-EXN-9021',
        brokerPositionId: 'POS-DEMO-1041',
        direction: 'BUY',
        environment: 'DEMO',
        brokerName: 'Exness Demo',
        maskedAccountId: 'EXN-DEMO-••••4821',
        deliveryStatus: 'DELIVERED',
        read: false,
        sourceTimestampMs: Date.now() - 3000000,
        createdAt: new Date(Date.now() - 3000000).toISOString(),
        nyTimeString: '2026-12-18 08:35:00 EDT (UTC-4)',
        utcTimeString: '2026-12-18 12:35:00 UTC',
      },
      {
        id: 'NOTIF-INIT-03',
        eventId: 'REAL-INIT-STATUS-01',
        eventType: 'BROKER_STATUS',
        title: 'REAL Account Safety Guard: Active',
        message: 'REAL execution is disabled by default. Real trading requires explicit authorization and authenticated MT5 bridge.',
        environment: 'REAL',
        brokerName: 'Exness Real (MT5)',
        maskedAccountId: 'EXN-REAL-••••9012',
        deliveryStatus: 'DELIVERED',
        read: false,
        sourceTimestampMs: Date.now() - 2400000,
        createdAt: new Date(Date.now() - 2400000).toISOString(),
        nyTimeString: '2026-12-18 08:45:00 EDT (UTC-4)',
        utcTimeString: '2026-12-18 12:45:00 UTC',
      },
    ],
    environmentControls: {
      demoStatus: 'OPEN',
      realStatus: 'LOCKED', // ALWAYS LOCKED BY DEFAULT
      realTradingAuthorized: false,
      realBrokerConnected: false,
      realBrokerStatus: 'DISCONNECTED',
      realMaskedAccountId: 'EXN-REAL-••••9012',
      realBalance: 50000.0,
      realEquity: 50000.0,
      realFreeMargin: 50000.0,
      realOpenPositionsCount: 0,
      realAggregateRiskPct: 0.0,
      lastReconciliationAt: now,
      lockedAt: now,
      lockReason: 'Initial setup security baseline: REAL starts strictly LOCKED.',
    },
  };
}

export function addNotification(
  state: AppStateSnapshot,
  payload: {
    eventId: string;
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
    environment?: EnvironmentMode;
    brokerName?: string;
    maskedAccountId?: string;
    deliveryStatus?: NotificationDeliveryStatus;
    metadata?: Record<string, unknown>;
  },
  wsBroadcast?: (msg: unknown) => void
): CabNotification | null {
  if (!state.notifications) state.notifications = [];
  const env: EnvironmentMode = payload.environment || state.account.environment || 'DEMO';

  // Deduplicate strictly within the target environment
  if (state.notifications.some((n) => n.eventId === payload.eventId && n.environment === env)) {
    return null;
  }

  const nowMs = Date.now();
  const brokerName =
    payload.brokerName ||
    (env === 'REAL' ? 'Exness Real (MT5)' : 'Exness Demo');
  const maskedAccountId =
    payload.maskedAccountId ||
    (env === 'REAL' ? 'EXN-REAL-••••9012' : (state.account.maskedAccountId || 'EXN-DEMO-••••4821'));

  const notif: CabNotification = {
    id: `NOTIF-${nowMs}-${Math.floor(Math.random() * 1000)}`,
    eventId: payload.eventId,
    eventType: payload.eventType,
    title: payload.title,
    message: payload.message,
    instrumentId: payload.instrumentId,
    symbol: payload.symbol,
    timeframe: payload.timeframe,
    cabId: payload.cabId,
    tradeId: payload.tradeId,
    brokerOrderId: payload.brokerOrderId,
    brokerPositionId: payload.brokerPositionId,
    direction: payload.direction,
    environment: env,
    brokerName,
    maskedAccountId,
    deliveryStatus: payload.deliveryStatus || 'DELIVERED',
    read: false,
    sourceTimestampMs: nowMs,
    createdAt: new Date(nowMs).toISOString(),
    nyTimeString: formatNyDateTime(nowMs, { includeSeconds: true, includeOffset: true }),
    utcTimeString: new Date(nowMs).toISOString(),
    metadata: payload.metadata,
  };

  state.notifications.unshift(notif);
  if (state.notifications.length > 400) {
    state.notifications = state.notifications.slice(0, 400);
  }
  if (wsBroadcast) {
    wsBroadcast({ type: 'notification', notification: notif });
  }
  return notif;
}

export function loadState(): AppStateSnapshot {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(STATE_FILE)) {
    const initial = createInitialState();
    fs.writeFileSync(STATE_FILE, JSON.stringify(initial, null, 2), 'utf-8');
    return initial;
  }
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as AppStateSnapshot;
    if (!parsed.drawings) parsed.drawings = {};
    if (!parsed.notifications) parsed.notifications = [];
    if (!parsed.notificationSettings) {
      parsed.notificationSettings = {
        demo: {
          enabled: true,
          cabAlertSound: true,
          entryExecutionSound: true,
          desktopNotifications: true,
          eventFilter: 'ALL',
        },
        real: {
          enabled: true,
          cabAlertSound: true,
          entryExecutionSound: true,
          desktopNotifications: true,
          eventFilter: 'ALL',
        },
        soundMuted: false,
      };
    }
    for (const notif of parsed.notifications) {
      if (!notif.environment) notif.environment = 'DEMO';
      if (!notif.deliveryStatus) notif.deliveryStatus = 'DELIVERED';
      if (!notif.brokerName) {
        notif.brokerName = notif.environment === 'REAL' ? 'Exness Real (MT5)' : 'Exness Demo';
      }
      if (!notif.maskedAccountId) {
        notif.maskedAccountId =
          notif.environment === 'REAL' ? 'EXN-REAL-••••9012' : 'EXN-DEMO-••••4821';
      }
    }
    if (!parsed.feedThresholds) {
      parsed.feedThresholds = {
        freshMs: Number(process.env.FEED_FRESH_THRESHOLD_MS || 1000) || 1000,
        delayedMs: Number(process.env.FEED_DELAYED_THRESHOLD_MS || 3000) || 3000,
        staleMs: Number(process.env.FEED_DELAYED_THRESHOLD_MS || 3000) || 3000,
        disconnectMs: Number(process.env.FEED_HEARTBEAT_TIMEOUT_MS || 12000) || 12000,
      };
    }
    if (typeof parsed.account.exnessBridgeConnected !== 'boolean') {
      parsed.account.exnessBridgeConnected = false;
    }
    if (!parsed.account.exnessBridgeStatus) {
      parsed.account.exnessBridgeStatus = parsed.account.exnessBridgeConnected
        ? 'CONNECTED'
        : 'DISCONNECTED';
    }
    if (typeof parsed.account.chartObservationActive !== 'boolean') {
      parsed.account.chartObservationActive = true;
    }
    if (!parsed.environmentControls) {
      const nowIso = new Date().toISOString();
      parsed.environmentControls = {
        demoStatus: 'OPEN',
        realStatus: 'LOCKED',
        realTradingAuthorized: false,
        realBrokerConnected: false,
        realBrokerStatus: 'DISCONNECTED',
        realMaskedAccountId: 'EXN-REAL-••••9012',
        realBalance: 50000.0,
        realEquity: 50000.0,
        realFreeMargin: 50000.0,
        realOpenPositionsCount: 0,
        realAggregateRiskPct: 0.0,
        lastReconciliationAt: nowIso,
        lockedAt: nowIso,
        lockReason: 'Initial setup security baseline: REAL starts strictly LOCKED.',
      };
    }
    // Synchronize realModeEnabled strictly with open + authorized REAL status
    parsed.account.realModeEnabled = Boolean(
      parsed.environmentControls.realStatus === 'OPEN' &&
        parsed.environmentControls.realTradingAuthorized
    );
    // Never leave stale connected=true if Exness bridge is disconnected
    if (!parsed.account.exnessBridgeConnected) {
      parsed.account.connected = false;
      parsed.account.gatewayStatus = 'Disconnected';
    }
    for (const inst of parsed.instruments) {
      if (inst.status === 'Active') {
        inst.allowedTimeframes = ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'];
      }
      if (!inst.exnessValidation) {
        inst.exnessValidation = {
          brokerSymbolChecked: false,
          bidAskChecked: false,
          contractSpecsChecked: false,
          tickSizeChecked: false,
          tickValueChecked: false,
          volumeStepChecked: false,
          environmentChecked: false,
          verified: false,
          note: 'Unverified against live Exness MT5 bridge.',
        };
      }
    }
    return parsed;
  } catch {
    const initial = createInitialState();
    fs.writeFileSync(STATE_FILE, JSON.stringify(initial, null, 2), 'utf-8');
    return initial;
  }
}

export function saveState(state: AppStateSnapshot): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
}

export function appendAudit(
  state: AppStateSnapshot,
  category: AuditLogEntry['category'],
  action: string,
  detail: string,
  actor = 'Owner'
): void {
  state.auditLogs.unshift({
    id: `AUD-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    timestamp: new Date().toISOString(),
    actor,
    environment: state.account.environment,
    category,
    action,
    detail,
  });
  if (state.auditLogs.length > 250) {
    state.auditLogs = state.auditLogs.slice(0, 250);
  }
}
