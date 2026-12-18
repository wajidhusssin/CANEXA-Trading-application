import type {
  BrokerAccount,
  AutopilotState,
  CabAnnotation,
  CabSetupDecision,
  CandleBar,
  DemoPosition,
  InstrumentSpec,
  MandatoryGateResult,
  QualityScoreBreakdown,
  RiskSettings,
  Timeframe,
} from '../src/types/cabnexa.ts';

import { marketFeedHub, PRICE_SEEDS, roundTo } from './marketFeed.ts';

export async function generateMarketSeriesAsync(
  instrument: InstrumentSpec,
  timeframe: Timeframe,
  barCount = 140
) {
  return marketFeedHub.getAggregatedSeriesAsync(instrument, timeframe, barCount);
}

export function generateMarketSeries(
  instrument: InstrumentSpec,
  timeframe: Timeframe,
  barCount = 140
) {
  return marketFeedHub.getCachedSeries(instrument, timeframe, barCount);
}

export function isInstrumentValidated(inst: InstrumentSpec): boolean {
  const c = inst.checklist;
  return (
    c.brokerSymbolVerified &&
    c.contractSpecsKnown &&
    c.sessionsAndSpreadsKnown &&
    c.marketDataAndVolumeIdentified &&
    c.strategyTimeframeConfigured &&
    c.historicalDataAvailable
  );
}

export function calculatePositionRisk(params: {
  accountEquity: number;
  instrument: InstrumentSpec;
  entryPrice: number;
  stopLoss: number;
  desiredRiskPct: number;
  existingOpenPositions: DemoPosition[];
  combinedOpenRiskMaxPct: number;
}): {
  lotSize: number;
  riskUsd: number;
  riskPctOfEquity: number;
  existingOpenRiskUsd: number;
  existingOpenRiskPct: number;
  projectedCombinedRiskPct: number;
  exceedsCombinedCeiling: boolean;
  stopDistancePoints: number;
  estimatedCostUsd: number;
} {
  const {
    accountEquity,
    instrument,
    entryPrice,
    stopLoss,
    desiredRiskPct,
    existingOpenPositions,
    combinedOpenRiskMaxPct,
  } = params;

  const safeCeiling = Math.min(combinedOpenRiskMaxPct, 2.0);
  const openPositions = existingOpenPositions.filter((p) => p.status === 'OPEN');
  const existingOpenRiskUsd = openPositions.reduce((sum, p) => sum + p.openRiskUsd, 0);
  const existingOpenRiskPct =
    accountEquity > 0 ? roundTo((existingOpenRiskUsd / accountEquity) * 100, 3) : 0;

  const stopDistancePrice = Math.abs(entryPrice - stopLoss);
  const stopDistancePoints =
    instrument.tickSize > 0 ? Math.round(stopDistancePrice / instrument.tickSize) : 0;

  const targetRiskUsd = accountEquity * (desiredRiskPct / 100);
  const riskPerLot =
    stopDistancePoints > 0 ? stopDistancePoints * instrument.tickValueUsd : 0;

  // Include conservative spread + commission allowance per lot
  const spreadCostPerLot = instrument.typicalSpreadPoints * instrument.tickValueUsd;
  const commissionPerLot = 7.0; // Conservative Exness Raw/Zero round-turn estimate
  const totalRiskPerLot = riskPerLot + spreadCostPerLot + commissionPerLot;

  const rawLots = totalRiskPerLot > 0 ? targetRiskUsd / totalRiskPerLot : instrument.minLot;
  // Quantize down to lotStep so we never exceed intended risk
  const steps = Math.floor(rawLots / instrument.lotStep);
  let lotSize = roundTo(
    Math.max(instrument.minLot, Math.min(instrument.maxLot, steps * instrument.lotStep)),
    2
  );

  if (riskPerLot <= 0) {
    lotSize = instrument.minLot;
  }

  const estimatedCostUsd = roundTo((spreadCostPerLot + commissionPerLot) * lotSize, 2);
  const actualRiskUsd = roundTo(totalRiskPerLot * lotSize, 2);
  const riskPctOfEquity = accountEquity > 0 ? roundTo((actualRiskUsd / accountEquity) * 100, 3) : 0;
  const projectedCombinedRiskPct = roundTo(existingOpenRiskPct + riskPctOfEquity, 3);
  const exceedsCombinedCeiling = projectedCombinedRiskPct > safeCeiling;

  return {
    lotSize,
    riskUsd: actualRiskUsd,
    riskPctOfEquity,
    existingOpenRiskUsd: roundTo(existingOpenRiskUsd, 2),
    existingOpenRiskPct,
    projectedCombinedRiskPct,
    exceedsCombinedCeiling,
    stopDistancePoints,
    estimatedCostUsd,
  };
}

export function scanInstrumentForCabSetups(params: {
  instrument: InstrumentSpec;
  timeframe: Timeframe;
  account: BrokerAccount;
  autopilot: AutopilotState;
  riskSettings: RiskSettings;
  openPositions: DemoPosition[];
  preloadedSeries?: ReturnType<typeof marketFeedHub.getCachedSeries>;
}): {
  decisions: CabSetupDecision[];
  annotations: CabAnnotation[];
} {
  const { instrument, timeframe, account, autopilot, riskSettings, openPositions, preloadedSeries } =
    params;
  const validated = isInstrumentValidated(instrument);
  const series = preloadedSeries ?? generateMarketSeries(instrument, timeframe, 140);
  const { bars, isStale, telemetry, volumeSource } = series;

  const decisions: CabSetupDecision[] = [];
  const annotations: CabAnnotation[] = [];

  // Inspect candidate CAB bars in recent history
  const candidateIndices: number[] = [];
  for (let i = 25; i < bars.length - 1; i++) {
    const b = bars[i];
    if ((b.relativeVolume ?? 1) >= 1.85 && (b.spreadRatio ?? 1) >= 1.45 && b.close < b.open) {
      candidateIndices.push(i);
    }
  }

  // Evaluate the most recent 2 candidates
  const recentIndices = candidateIndices.slice(-2);

  for (const idx of recentIndices) {
    const cabBar = bars[idx];
    const nextBar = bars[idx + 1];
    const afterBar = bars[idx + 2];
    const latestBar = bars[bars.length - 1];

    const triggerLevel = cabBar.high;
    const stopLoss = roundTo(
      cabBar.low - instrument.tickSize * 12,
      PRICE_SEEDS[instrument.requestedLabel]?.decimals ?? 2
    );
    const proposedEntry = triggerLevel;
    const riskSpan = Math.abs(proposedEntry - stopLoss);
    const takeProfit = roundTo(
      proposedEntry + riskSpan * 2.0,
      PRICE_SEEDS[instrument.requestedLabel]?.decimals ?? 2
    );

    const triggerConfirmed =
      (nextBar && nextBar.close > triggerLevel) || (afterBar && afterBar.close > triggerLevel);
    const invalidated = latestBar.close < stopLoss;

    const effectiveRiskPct = riskSettings.capitalProtectionMode
      ? riskSettings.perTradeRiskPct * riskSettings.capitalProtectionScaleFactor
      : riskSettings.perTradeRiskPct;

    const riskCalc = calculatePositionRisk({
      accountEquity: account.equity,
      instrument,
      entryPrice: proposedEntry,
      stopLoss,
      desiredRiskPct: effectiveRiskPct,
      existingOpenPositions: openPositions,
      combinedOpenRiskMaxPct: riskSettings.combinedOpenRiskMaxPct,
    });

    const spreadAcceptable = instrument.typicalSpreadPoints <= instrument.maxAllowedSpreadPoints;
    const activePositionsCount = openPositions.filter((p) => p.status === 'OPEN').length;
    const withinMaxPositions = activePositionsCount < riskSettings.maxSimultaneousPositions;

    const gates: MandatoryGateResult[] = [
      {
        gateId: 'GATE-ENV-01',
        label: 'Demo Environment & Broker Health',
        passed: account.environment === 'DEMO' && account.connected && account.gatewayStatus === 'Healthy',
        detail: account.connected
          ? `Connected to ${account.brokerName} (${account.environment})`
          : 'Broker gateway disconnected',
      },
      {
        gateId: 'GATE-INST-02',
        label: 'Instrument Spec & Symbol Validation',
        passed: validated && instrument.status === 'Active',
        detail: validated
          ? `${instrument.brokerSymbol} validated (${volumeSource})`
          : instrument.validationNote || 'Instrument checklist incomplete',
      },
      {
        gateId: 'GATE-DATA-03',
        label: 'Market Data Freshness',
        passed: !isStale && telemetry.feedStatus === 'LIVE',
        detail: `Status: ${telemetry.feedStatus} · Source: ${volumeSource} · 60s Ticks: ${telemetry.ticksLast60s}`,
      },
      {
        gateId: 'GATE-TRIG-04',
        label: 'CAB Trigger Confirmation',
        passed: Boolean(triggerConfirmed) && !invalidated,
        detail: invalidated
          ? `Invalidated: price closed below CAB Low (${stopLoss})`
          : triggerConfirmed
            ? `Confirmed close above CAB High (${triggerLevel})`
            : `Awaiting confirmation close above ${triggerLevel}`,
      },
      {
        gateId: 'GATE-RISK-05',
        label: 'Mandatory SL & <= 2% Combined Open Risk',
        passed: stopLoss > 0 && !riskCalc.exceedsCombinedCeiling && withinMaxPositions,
        detail: `Projected combined open risk: ${riskCalc.projectedCombinedRiskPct}% (hard ceiling 2.0%)`,
      },
      {
        gateId: 'GATE-EXEC-06',
        label: 'Spread & Autopilot Safety Lock',
        passed: spreadAcceptable && !autopilot.emergencyStopLocked,
        detail: autopilot.emergencyStopLocked
          ? 'Blocked: Emergency Stop Lock is active'
          : `Spread ${instrument.typicalSpreadPoints} pts <= max ${instrument.maxAllowedSpreadPoints} pts`,
      },
    ];

    const allMandatoryPassed = gates.every((g) => g.passed);

    // Quality scoring rubric (PRD §10)
    const score: QualityScoreBreakdown = {
      marketContext: idx > 30 ? 17 : 15,
      cabCandleAndBackground: (cabBar.spreadRatio ?? 1) >= 1.7 ? 23 : 19,
      volumeConfirmation: (cabBar.relativeVolume ?? 1) >= 2.2 ? 18 : 15,
      triggerAndPrice: triggerConfirmed ? 14 : 9,
      executionConditions: spreadAcceptable ? 9 : 4,
      riskCompliance: !riskCalc.exceedsCombinedCeiling ? 10 : 0,
      total: 0,
    };
    score.total =
      score.marketContext +
      score.cabCandleAndBackground +
      score.volumeConfirmation +
      score.triggerAndPrice +
      score.executionConditions +
      score.riskCompliance;

    let disposition: CabSetupDecision['disposition'];
    if (invalidated) {
      disposition = 'INVALIDATED';
    } else if (!allMandatoryPassed) {
      // Distinguish waiting for trigger vs hard failure
      const onlyTriggerMissing =
        gates.filter((g) => !g.passed).length === 1 && !gates.find((g) => g.gateId === 'GATE-TRIG-04')?.passed;
      disposition = onlyTriggerMissing && score.total >= 70 ? 'WATCHLIST' : 'REJECTED';
    } else if (score.total >= 85) {
      disposition = 'APPROVED';
    } else if (score.total >= 70) {
      disposition = 'WATCHLIST';
    } else {
      disposition = 'REJECTED';
    }

    const setupId = `CAB-${instrument.brokerSymbol}-${timeframe}-${cabBar.time}`;
    const failedList = gates.filter((g) => !g.passed).map((g) => g.gateId);

    const explanation =
      disposition === 'APPROVED'
        ? `Climactic selling bar detected at ${new Date(cabBar.time * 1000).toISOString().slice(11, 16)} UTC with ${cabBar.relativeVolume}x relative volume and ${cabBar.spreadRatio}x spread. Trigger confirmed above ${triggerLevel}. All 6 mandatory gates passed.`
        : disposition === 'WATCHLIST'
          ? `CAB structure identified (${cabBar.relativeVolume}x rel. vol), placed on Watchlist awaiting verified trigger confirmation or score threshold (current ${score.total}/100).`
          : `Setup blocked/rejected (${failedList.join(', ')}). Mandatory deterministic gate or invalidation rule failed; score (${score.total}/100) is overridden.`;

    decisions.push({
      id: setupId,
      environment: account.environment,
      instrumentId: instrument.id,
      symbol: instrument.requestedLabel,
      timeframe,
      direction: 'LONG',
      strategyVersion: 'v1.0-demo-provisional',
      ruleIds: ['CAB-CTX-01', 'CAB-BAR-02', 'CAB-VOL-03', 'CAB-TRG-04', 'CAB-RSK-06'],
      detectedAt: new Date(cabBar.time * 1000).toISOString(),
      cabTimestamp: cabBar.time,
      cabHigh: cabBar.high,
      cabLow: cabBar.low,
      triggerLevel,
      proposedEntry,
      stopLoss,
      takeProfit,
      relativeVolumeRatio: cabBar.relativeVolume ?? 1,
      spreadRatio: cabBar.spreadRatio ?? 1,
      volumeBasis: volumeSource,
      score,
      gates,
      disposition,
      explanation,
      nextReassessment:
        disposition === 'WATCHLIST'
          ? `Reassess on next ${timeframe} bar close above ${triggerLevel}`
          : 'Archived in Trade Journal for rule calibration',
      calculatedLotSize: riskCalc.lotSize,
      riskAmountUsd: riskCalc.riskUsd,
      riskPctOfEquity: riskCalc.riskPctOfEquity,
    });

    annotations.push({
      setupId,
      instrumentId: instrument.id,
      symbol: instrument.requestedLabel,
      timeframe,
      direction: 'LONG',
      status: disposition,
      ruleVersion: 'v1.0-demo-provisional',
      cabTime: cabBar.time,
      cabHigh: cabBar.high,
      cabLow: cabBar.low,
      triggerPrice: triggerLevel,
      proposedEntry,
      stopLoss,
      takeProfit,
      definiteLevel: cabBar.low,
      invalidationReason: invalidated ? 'Close below CAB Low' : undefined,
    });
  }

  return { decisions, annotations };
}
