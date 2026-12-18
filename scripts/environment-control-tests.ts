import assert from 'node:assert/strict';
import { createInitialState } from '../server/store.ts';
import {
  applyEmergencyStop,
  enforceRealLockOnRestart,
  lockRealEnvironment,
  openRealEnvironment,
  setRealTradingAuthorization,
  toggleDemoEnvironment,
} from '../server/environmentControls.ts';

async function runEnvironmentControlTests() {
  console.log('=== CABNEXA REAL Environment Open / Lock Acceptance Tests ===\n');

  // AT1: REAL defaults strictly to LOCKED with trading authorization disabled
  {
    const state = createInitialState();
    assert.equal(state.environmentControls?.realStatus, 'LOCKED');
    assert.equal(state.environmentControls?.realTradingAuthorized, false);
    assert.equal(state.account.realModeEnabled, false);
    assert.equal(state.environmentControls?.demoStatus, 'OPEN');
    console.log('[PASS] AT1: REAL defaults strictly to LOCKED and authorization DISABLED (DEMO independent).');
  }

  // AT2 & AT4: Owner can open REAL after successful readiness checks, and opening does NOT authorize trading
  {
    const state = createInitialState();
    state.environmentControls!.realBrokerConnected = true;
    const result = openRealEnvironment(state, {
      ownerConfirmed: true,
      realMoneyAcknowledged: true,
      ownerIdentity: 'Wajid Hussain',
      realBrokerConnected: true,
      realCredentialsConfigured: true,
      marketFeedHealthy: true,
      isProxyData: false,
      reconciliationFresh: true,
      instrumentSpecsVerified: true,
      strategyActive: true,
    });
    assert.equal(result.ok, true, 'Opening REAL should succeed when all readiness checks pass');
    assert.equal(state.environmentControls?.realStatus, 'OPEN');
    assert.equal(state.environmentControls?.realTradingAuthorized, false, 'Opening REAL MUST NOT auto-authorize trading');
    assert.equal(state.account.realModeEnabled, false);
    console.log('[PASS] AT2 & AT4: REAL opens after passing checks, with trading authorization kept DISABLED.');
  }

  // AT3: Failed readiness checks prevent opening REAL and explain why
  {
    const state = createInitialState();
    const resNoCreds = openRealEnvironment(state, {
      ownerConfirmed: true,
      realMoneyAcknowledged: true,
      ownerIdentity: 'Wajid Hussain',
      realBrokerConnected: false,
      realCredentialsConfigured: false,
      marketFeedHealthy: false,
      isProxyData: true,
      reconciliationFresh: false,
      instrumentSpecsVerified: false,
      strategyActive: true,
    });
    assert.equal(resNoCreds.ok, false);
    assert.equal(state.environmentControls?.realStatus, 'LOCKED');
    assert.ok(resNoCreds.error && resNoCreds.error.includes('Missing authenticated Exness Real MT5 credentials'));
    assert.ok(resNoCreds.error && resNoCreds.error.includes('PROXY DATA'));

    // Also test missing confirmation acknowledgment
    const resNoAck = openRealEnvironment(state, {
      ownerConfirmed: true,
      realMoneyAcknowledged: false,
      ownerIdentity: 'Wajid Hussain',
      realBrokerConnected: true,
      realCredentialsConfigured: true,
      marketFeedHealthy: true,
      isProxyData: false,
      reconciliationFresh: true,
      instrumentSpecsVerified: true,
      strategyActive: true,
    });
    assert.equal(resNoAck.ok, false);
    assert.equal(state.environmentControls?.realStatus, 'LOCKED');
    console.log('[PASS] AT3: Failed readiness checks and missing confirmation block opening REAL with clear reasons.');
  }

  // AT5: Separate explicit authorization is required for execution
  {
    const state = createInitialState();
    // Cannot authorize while LOCKED
    const rejLocked = setRealTradingAuthorization(state, {
      authorized: true,
      ownerConfirmed: true,
      tradingAuthAcknowledged: true,
      ownerIdentity: 'Wajid Hussain',
      realBrokerConnected: true,
      realCredentialsConfigured: true,
    });
    assert.equal(rejLocked.ok, false);
    assert.equal(state.environmentControls?.realTradingAuthorized, false);

    // Open REAL first
    openRealEnvironment(state, {
      ownerConfirmed: true,
      realMoneyAcknowledged: true,
      ownerIdentity: 'Wajid Hussain',
      realBrokerConnected: true,
      realCredentialsConfigured: true,
      marketFeedHealthy: true,
      isProxyData: false,
      reconciliationFresh: true,
      instrumentSpecsVerified: true,
      strategyActive: true,
    });

    // Reject without separate acknowledgment
    const rejNoAck = setRealTradingAuthorization(state, {
      authorized: true,
      ownerConfirmed: true,
      tradingAuthAcknowledged: false,
      ownerIdentity: 'Wajid Hussain',
      realBrokerConnected: true,
      realCredentialsConfigured: true,
    });
    assert.equal(rejNoAck.ok, false);

    // Succeed with explicit separate authorization
    const okAuth = setRealTradingAuthorization(state, {
      authorized: true,
      ownerConfirmed: true,
      tradingAuthAcknowledged: true,
      ownerIdentity: 'Wajid Hussain',
      realBrokerConnected: true,
      realCredentialsConfigured: true,
    });
    assert.equal(okAuth.ok, true);
    assert.equal(state.environmentControls?.realTradingAuthorized, true);
    assert.equal(state.account.realModeEnabled, true);
    console.log('[PASS] AT5: Separate explicit authorization enforced before enabling REAL trading.');
  }

  // AT6 & AT7: Locking REAL blocks new entries immediately and preserves existing open positions
  {
    const state = createInitialState();
    state.positions.push({
      id: 'POS-REAL-KEEP-1',
      environment: 'REAL',
      setupId: 'CAB-REAL-1',
      symbol: 'GOLD/USD',
      direction: 'LONG',
      lotSize: 0.05,
      entryPrice: 2635.0,
      currentPrice: 2638.0,
      stopLoss: 2625.0,
      openedAt: new Date().toISOString(),
      strategyVersion: 'v1',
      openRiskUsd: 50,
      openRiskPct: 0.1,
      grossPnlUsd: 15,
      spreadCostUsd: 1,
      commissionUsd: 0.5,
      swapUsd: 0,
      netPnlUsd: 13.5,
      status: 'OPEN',
    });
    state.environmentControls!.realStatus = 'OPEN';
    state.environmentControls!.realTradingAuthorized = true;
    state.account.realModeEnabled = true;

    lockRealEnvironment(state, {
      reason: 'Owner manual REAL LOCK test',
      ownerIdentity: 'Wajid Hussain',
    });
    assert.equal(state.environmentControls?.realStatus, 'LOCKED');
    assert.equal(state.environmentControls?.realTradingAuthorized, false);
    assert.equal(state.account.realModeEnabled, false);
    const existing = state.positions.find((p) => p.id === 'POS-REAL-KEEP-1');
    assert.equal(existing?.status, 'OPEN', 'Existing REAL position MUST NOT be silently closed on LOCK');
    console.log('[PASS] AT6 & AT7: Locking blocks new entries immediately while preserving existing REAL positions.');
  }

  // AT8: Restart never unlocks REAL
  {
    const state = createInitialState();
    state.environmentControls!.realStatus = 'OPEN';
    state.environmentControls!.realTradingAuthorized = true;
    state.account.realModeEnabled = true;

    const changed = enforceRealLockOnRestart(state);
    assert.equal(changed, true);
    assert.equal(state.environmentControls?.realStatus, 'LOCKED');
    assert.equal(state.environmentControls?.realTradingAuthorized, false);
    assert.equal(state.account.realModeEnabled, false);
    console.log('[PASS] AT8: Restart auto-locks REAL and revokes trading authorization.');
  }

  // AT9: DEMO controls cannot change REAL status
  {
    const state = createInitialState();
    state.environmentControls!.realStatus = 'LOCKED';
    state.environmentControls!.realTradingAuthorized = false;

    toggleDemoEnvironment(state, 'LOCKED', { ownerIdentity: 'Wajid Hussain' });
    assert.equal(state.environmentControls?.demoStatus, 'LOCKED');
    assert.equal(state.environmentControls?.realStatus, 'LOCKED');

    toggleDemoEnvironment(state, 'OPEN', { ownerIdentity: 'Wajid Hussain' });
    assert.equal(state.environmentControls?.demoStatus, 'OPEN');
    assert.equal(state.environmentControls?.realStatus, 'LOCKED');
    assert.equal(state.environmentControls?.realTradingAuthorized, false);
    console.log('[PASS] AT9: DEMO Open/Lock controls strictly isolated from REAL status.');
  }

  // AT10: Every action is audit logged with NY + UTC timestamps, owner identity, and config version
  {
    const state = createInitialState();
    state.auditLogs = [];
    toggleDemoEnvironment(state, 'LOCKED', { ownerIdentity: 'Wajid Hussain' });
    openRealEnvironment(state, {
      ownerConfirmed: true,
      realMoneyAcknowledged: true,
      ownerIdentity: 'Wajid Hussain',
      realBrokerConnected: false,
      realCredentialsConfigured: false,
      marketFeedHealthy: false,
      isProxyData: true,
    });
    lockRealEnvironment(state, { ownerIdentity: 'Wajid Hussain', reason: 'Audit check' });

    assert.ok(state.auditLogs.length >= 3);
    for (const log of state.auditLogs) {
      assert.ok(log.detail.includes('Config v'));
      assert.ok(log.detail.includes('UTC:'));
      assert.ok(log.detail.includes('NY:'));
      assert.ok(log.actor === 'Wajid Hussain');
    }
    console.log('[PASS] AT10: All environment actions recorded with NY/UTC timestamps, owner identity, and config version.');
  }

  // AT11: Immutable 2% combined open-risk ceiling cannot be overridden
  {
    const state = createInitialState();
    state.riskSettings.combinedOpenRiskMaxPct = 2.5; // Attempt unsafe override
    const res = openRealEnvironment(state, {
      ownerConfirmed: true,
      realMoneyAcknowledged: true,
      ownerIdentity: 'Wajid Hussain',
      realBrokerConnected: true,
      realCredentialsConfigured: true,
      marketFeedHealthy: true,
      isProxyData: false,
      reconciliationFresh: true,
      instrumentSpecsVerified: true,
      strategyActive: true,
    });
    assert.equal(res.ok, false);
    assert.ok(res.error && res.error.includes('2.0%'));
    assert.equal(state.environmentControls?.realStatus, 'LOCKED');
    console.log('[PASS] AT11: Immutable 2.0% combined open-risk ceiling enforced.');
  }

  // AT12: Emergency Stop locks REAL and blocks entries independently, and clearing never auto-unlocks REAL
  {
    const state = createInitialState();
    state.environmentControls!.realStatus = 'OPEN';
    state.environmentControls!.realTradingAuthorized = true;
    state.account.realModeEnabled = true;

    applyEmergencyStop(state, true, { reason: 'Independent safety halt', ownerIdentity: 'Wajid Hussain' });
    assert.equal(state.autopilot.emergencyStopLocked, true);
    assert.equal(state.autopilot.newEntriesEnabled, false);
    assert.equal(state.environmentControls?.realStatus, 'LOCKED');
    assert.equal(state.environmentControls?.realTradingAuthorized, false);

    applyEmergencyStop(state, false, { ownerIdentity: 'Wajid Hussain' });
    assert.equal(state.autopilot.emergencyStopLocked, false);
    assert.equal(state.environmentControls?.realStatus, 'LOCKED', 'Clearing Emergency Stop MUST NOT auto-unlock REAL');
    console.log('[PASS] AT12: Emergency Stop independently locks REAL and clearing never auto-unlocks REAL.');
  }

  console.log('\n=== All 12 REAL Environment Control Acceptance Tests Passed Successfully ===');
}

runEnvironmentControlTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
