import type {
  BrokerAccount,
  AutopilotState,
  CabAnnotation,
  CabSetupDecision,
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

export function isExnessSpecVerified(
  inst: InstrumentSpec,
  exnessBridgeConnected: boolean,
  isProxyData: boolean
): boolean {
  if (!exnessBridgeConnected || isProxyData) return false;
  if (inst.exnessValidation) {
    return (
      inst.exnessValidation.brokerSymbolChecked &&
      inst.exnessValidation.bidAskChecked &&
      inst.exnessValidation.contractSpecsChecked &&
      inst.exnessValidation.tickSizeChecked &&
      inst.exnessValidation.tickValueChecked &&
      inst.exnessValidation.volumeStepChecked &&
      inst.exnessValidation.environmentChecked &&
      inst.exnessValidation.verified
    );
  }
  return isInstrumentValidated(inst);
}

export function calculatePositionRisk(params: {
  accountEquity: number;
  instrument: InstrumentSpec;
  entryPrice: number;
  stopLoss: number;
  desiredRiskPct: number;
  existingOpenPositions: DemoPosition[];
  combinedOpenRiskMaxPct: number;
  allowExnessExecutionSizing?: boolean;
  isProxyFeed?: boolean;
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
  sizingBlockedReason?: string;
} {
  const {
    accountEquity,
    instrument,
    entryPrice,
    stopLoss,
    desiredRiskPct,
    existingOpenPositions,
    combinedOpenRiskMaxPct,
    allowExnessExecutionSizing = true,
    isProxyFeed = false,
  } = params;

  const safeCeiling = Math.min(combinedOpenRiskMaxPct, 2.0);
  const openPositions = existingOpenPositions.filter((p) => p.status === 'OPEN');
  const existingOpenRiskUsd = openPositions.reduce((sum, p) => sum + p.openRiskUsd, 0);
  const existingOpenRiskPct =
    accountEquity > 0 ? roundTo((existingOpenRiskUsd / accountEquity) * 100, 3) : 0;

  if (isProxyFeed || !allowExnessExecutionSizing) {
    return {
      lotSize: 0,
      riskUsd: 0,
      riskPctOfEquity: 0,
      existingOpenRiskUsd: roundTo(existingOpenRiskUsd, 2),
      existingOpenRiskPct,
      projectedCombinedRiskPct: existingOpenRiskPct,
      exceedsCombinedCeiling: existingOpenRiskPct > safeCeiling,
      stopDistancePoints:
        instrument.tickSize > 0
          ? Math.round(Math.abs(entryPrice - stopLoss) / instrument.tickSize)
          : 0,
      estimatedCostUsd: 0,
      sizingBlockedReason: isProxyFeed
        ? 'Blocked: Cannot calculate Exness order size from proxy quote.'
        : 'Blocked: EXNESS BRIDGE DISCONNECTED or broker specifications unverified.',
    };
  }

  const stopDistancePrice = Math.abs(entryPrice - stopLoss);
  const stopDistancePoints =
    instrument.tickSize > 0 ? Math.round(stopDistancePrice / instrument.tickSize) : 0;

  const targetRiskUsd = accountEquity * (desiredRiskPct / 100);
  const riskPerLot =
    stopDistancePoints > 0 ? stopDistancePoints * instrument.tickValueUsd : 0;

  const spreadCostPerLot = instrument.typicalSpreadPoints * instrument.tickValueUsd;
  const commissionPerLot = 7.0;
  const totalRiskPerLot = riskPerLot + spreadCostPerLot + commissionPerLot;

  const rawLots = totalRiskPerLot > 0 ? targetRiskUsd / totalRiskPerLot : instrument.minLot;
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

  // Only inspect COMPLETED historical bars as CAB climax candidates (never incomplete forming bar)
  const candidateIndices: number[] = [];
  for (let i = 25; i < bars.length - 1; i++) {
    const b = bars[i];
    if (
      b.completionStatus !== 'FORMING' &&
      (b.relativeVolume ?? 1) >= 1.85 &&
      (b.spreadRatio ?? 1) >= 1.45 &&
      b.close < b.open
    ) {
      candidateIndices.push(i);
    }
  }

  const recentIndices = candidateIndices.slice(-2);
  const decimals = PRICE_SEEDS[instrument.requestedLabel]?.decimals ?? 2;

  for (const idx of recentIndices) {
    const cabBar = bars[idx];
    const nextBar = bars[idx + 1];
    const afterBar = bars[idx + 2];
    const latestBar = bars[bars.length - 1];

    const triggerLevel = roundTo(cabBar.high, decimals);
    const stopLoss = roundTo(cabBar.low - instrument.tickSize * 12, decimals);
    const proposedEntry = triggerLevel;
    const riskSpan = Math.abs(proposedEntry - stopLoss);
    const takeProfit = roundTo(proposedEntry + riskSpan * 2.0, decimals);

    const nextConfirmed =
      Boolean(nextBar && nextBar.completionStatus !== 'FORMING' && nextBar.close > triggerLevel);
    const afterConfirmed =
      Boolean(afterBar && afterBar.completionStatus !== 'FORMING' && afterBar.close > triggerLevel);
    const triggerConfirmed = nextConfirmed || afterConfirmed;
    const triggerWindowExpired = Boolean(afterBar && afterBar.completionStatus !== 'FORMING' && !triggerConfirmed);
    const invalidated = latestBar.close < stopLoss;

    const exnessConnected = Boolean(account.exnessBridgeConnected && telemetry.exnessBridgeConnected);
    const isProxyData = telemetry.isProxyData || telemetry.providerType === 'PUBLIC_PROXY';
    const exnessVerified = isExnessSpecVerified(instrument, exnessConnected, isProxyData);

    const effectiveRiskPct = riskSettings.capitalProtectionMode
      ? riskSettings.perTradeRiskPct * riskSettings.capitalProtectionScaleFactor
      : riskSettings.perTradeRiskPct;

    // Never calculate an Exness order lot size from proxy quotes or unverified bridge specs
    const riskCalc = calculatePositionRisk({
      accountEquity: account.equity,
      instrument,
      entryPrice: proposedEntry,
      stopLoss,
      desiredRiskPct: effectiveRiskPct,
      existingOpenPositions: openPositions,
      combinedOpenRiskMaxPct: riskSettings.combinedOpenRiskMaxPct,
      allowExnessExecutionSizing: exnessConnected && exnessVerified,
      isProxyFeed: isProxyData,
    });

    const spreadAcceptable = instrument.typicalSpreadPoints <= instrument.maxAllowedSpreadPoints;
    const activePositionsCount = openPositions.filter((p) => p.status === 'OPEN').length;
    const withinMaxPositions = activePositionsCount < riskSettings.maxSimultaneousPositions;

    const dataFreshAndVerified =
      !isStale &&
      telemetry.feedStatus === 'FRESH' &&
      telemetry.candleOrderingValid &&
      !isProxyData;

    const gates: MandatoryGateResult[] = [
      {
        gateId: 'GATE-ENV-01',
        label: 'Demo Environment & Exness Bridge Health',
        passed: account.environment === 'DEMO' && exnessConnected,
        detail: exnessConnected
          ? `EXNESS BRIDGE: CONNECTED (${account.brokerName}, ${account.environment})`
          : 'EXNESS BRIDGE: DISCONNECTED — Execution blocked; chart observation via proxy/reference only.',
      },
      {
        gateId: 'GATE-INST-02',
        label: 'Exness Symbol & Spec Verification (Non-Proxy)',
        passed: validated && instrument.status === 'Active' && !isProxyData && exnessVerified,
        detail: isProxyData
          ? `PROXY DATA — NOT BROKER DATA (${telemetry.actualSource}): Proxy quotes cannot validate Exness ${instrument.brokerSymbol} or authorise orders.`
          : !exnessVerified
            ? `${instrument.brokerSymbol} not yet verified against active Exness MT5 bridge specs.`
            : `${instrument.brokerSymbol} verified (${volumeSource})`,
      },
      {
        gateId: 'GATE-DATA-03',
        label: 'Market Data Freshness & Integrity',
        passed: dataFreshAndVerified,
        detail: isProxyData
          ? `Status: ${telemetry.feedStatus} (${telemetry.lastGenuineSourceEventAgeMs ?? telemetry.lastDataAgeMs ?? 'N/A'}ms) · ${telemetry.chartReferenceLabel} — Proxy data cannot authorise trades.`
          : telemetry.feedStatus !== 'FRESH'
            ? `Failed freshness gate: Feed is ${telemetry.feedStatus} (age ${telemetry.lastGenuineSourceEventAgeMs ?? telemetry.lastDataAgeMs ?? 'N/A'}ms > ${telemetry.freshThresholdMs}ms fresh threshold).`
            : !telemetry.candleOrderingValid
              ? 'Failed integrity check: Candle UTC ordering invalid.'
              : `FRESH (${telemetry.lastGenuineSourceEventAgeMs ?? 0}ms <= ${telemetry.freshThresholdMs}ms) · ${telemetry.chartReferenceLabel}`,
      },
      {
        gateId: 'GATE-TRIG-04',
        label: 'CAB Trigger Confirmation',
        passed: triggerConfirmed && !invalidated,
        detail: invalidated
          ? `Invalidated: price closed below CAB Low (${stopLoss})`
          : triggerConfirmed
            ? `Confirmed close above Buy Trigger (${triggerLevel})`
            : triggerWindowExpired
              ? `Failed: Trigger confirmation close above ${triggerLevel} did not occur within confirmation window.`
              : `Unconfirmed: Awaiting completed close above Buy Trigger (${triggerLevel})`,
      },
      {
        gateId: 'GATE-RISK-05',
        label: 'Mandatory SL, Non-Proxy Sizing & <= 2% Open Risk',
        passed:
          stopLoss > 0 &&
          !riskCalc.sizingBlockedReason &&
          !riskCalc.exceedsCombinedCeiling &&
          withinMaxPositions,
        detail: riskCalc.sizingBlockedReason
          ? riskCalc.sizingBlockedReason
          : `Projected combined open risk: ${riskCalc.projectedCombinedRiskPct}% (hard ceiling 2.0%)`,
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
      // Only permit WATCHLIST if ALL safety/broker/data/risk/exec gates pass and ONLY un-expired trigger is awaited
      const failedGates = gates.filter((g) => !g.passed);
      const onlyWaitingTrigger =
        failedGates.length === 1 &&
        failedGates[0].gateId === 'GATE-TRIG-04' &&
        !triggerWindowExpired;
      disposition = onlyWaitingTrigger && score.total >= 70 ? 'WATCHLIST' : 'REJECTED';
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
        ? `Climactic selling bar detected at ${new Date(cabBar.time * 1000).toISOString().slice(11, 16)} UTC with ${cabBar.relativeVolume}x normalized relative volume and ${cabBar.spreadRatio}x spread. Trigger confirmed above ${triggerLevel}. All 6 mandatory gates passed.`
        : disposition === 'WATCHLIST'
          ? `CAB structure identified (${cabBar.relativeVolume}x normalized rel. vol), placed on Watchlist awaiting verified trigger confirmation (score ${score.total}/100).`
          : `Setup REJECTED (${failedList.join(', ')}). Mandatory deterministic safety gate failed; score (${score.total}/100) cannot override mandatory gates.`;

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
      cabHigh: roundTo(cabBar.high, decimals),
      cabLow: roundTo(cabBar.low, decimals),
      triggerLevel,
      sellTriggerLevel: null,
      sellTriggerNote: 'Bearish CAB symmetry UNRESOLVED (CAB-BEAR-05)',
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
          ? `Reassess on next ${timeframe} completed bar close above ${triggerLevel}`
          : 'Archived in Trade Journal for rule calibration',
      calculatedLotSize: riskCalc.lotSize,
      riskAmountUsd: riskCalc.riskUsd,
      riskPctOfEquity: riskCalc.riskPctOfEquity,
      sizingBlockedReason: riskCalc.sizingBlockedReason,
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
      cabHigh: roundTo(cabBar.high, decimals),
      cabLow: roundTo(cabBar.low, decimals),
      triggerPrice: triggerLevel,
      proposedEntry,
      stopLoss,
      takeProfit,
      definiteLevel: roundTo(cabBar.low, decimals),
      invalidationReason: invalidated ? 'Close below CAB Low' : undefined,
    });
  }

  return { decisions, annotations };
}
