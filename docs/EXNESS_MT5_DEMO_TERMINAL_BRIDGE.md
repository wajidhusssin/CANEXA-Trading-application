# CABNEXA Exness MT5 DEMO Terminal Bridge

This is a direct terminal-to-CABNEXA market-data bridge. It does not require a separate Windows VPS bridge service and does not use the Exness Direct API.

## Safety and scope

- DEMO account only. The EA checks `ACCOUNT_TRADE_MODE_DEMO` before sending any market data.
- The server accepts only `environment: "DEMO"`; REAL tick and heartbeat ingestion remains rejected.
- The EA contains no order placement, order modification, or trade execution calls.
- The EA does not request, store, or transmit the MT5 account password or account login.
- Only genuine MT5 terminal bid/ask ticks and their source timestamps are sent. It does not fabricate trade volume or candles.
- REAL remains LOCKED and `realTradingAuthorized=false`.

## Backend configuration

1. In the CABNEXA backend environment, set `EXNESS_MT5_BRIDGE_TOKEN` to a long, random secret (at least 32 random bytes recommended).
2. Do not commit the token, put it in source control, or send it in chat.
3. Restart/redeploy the backend after setting the secret.
4. The direct EA mode does not require `EXNESS_MT5_BRIDGE_URL`. That URL is retained only for the legacy external bridge integration.

## Create a DEMO session

1. Sign in to CABNEXA Owner Console.
2. Open **Broker Connections** and select **DEMO**.
3. Select **Create DEMO Terminal Session**.
4. Copy the displayed session ID. It is returned once and is held in server memory; a backend restart invalidates it.
5. The UI lists active instrument IDs and their exact broker symbols. Use the exact pair for each EA instance.

Creating a session does not prove that MT5 is connected. Status remains waiting/connecting until the terminal EA sends a valid DEMO heartbeat. Feed health becomes FRESH only after genuine ticks pass server validation.

## Install the Expert Advisor

1. Open Exness MetaTrader 5 desktop terminal and log in to an Exness DEMO account.
2. In MT5, choose **File → Open Data Folder**.
3. Copy `mt5/Experts/CABNEXA_Exness_DEMO_Bridge.mq5` into `MQL5/Experts/`.
4. Open MetaEditor, compile the EA, and confirm there are no compilation errors.
5. In MT5, open **Tools → Options → Expert Advisors** and enable **Allow WebRequest for listed URL**. Add the exact HTTPS origin of the CABNEXA Render app (for example, `https://your-service.onrender.com`).
6. Open the exact Exness broker symbol shown in CABNEXA's active instrument mapping table and attach the EA to that chart.
7. Configure these EA inputs:
   - `InpCabnexaBaseUrl`: CABNEXA HTTPS origin, no trailing slash.
   - `InpBridgeBearerToken`: the same value as backend `EXNESS_MT5_BRIDGE_TOKEN`.
   - `InpDemoSessionId`: the session ID generated in CABNEXA.
   - `InpInstrumentId`: exact ID shown in CABNEXA.
   - `InpExpectedBrokerSymbol`: exact Exness symbol shown in CABNEXA.
8. Enable Algo Trading only as required for the EA to run. This EA has no trading functions; it only publishes market data.
9. Repeat steps 6–8 for each instrument you want to stream, using that instrument's own chart, ID, and broker symbol.

## Expected operation

- The EA sends a heartbeat approximately every 15 seconds.
- It sends a new quote when the chart symbol receives a new MT5 tick.
- CABNEXA validates the bearer token, DEMO session, instrument ID, exact broker symbol, bid/ask, source timestamp, freshness, future skew, and duplicate/out-of-order conditions.
- Quote-only updates do not create fake trade volume. Volume is shown as unavailable unless a genuine supported volume field is received.
- Market closures naturally produce no new ticks. A healthy heartbeat alone never makes chart data FRESH.
- After a CABNEXA backend restart, create a new session and update the EA's `InpDemoSessionId` input.

## Disconnect

Use **Disconnect DEMO** in CABNEXA Broker Connections or remove/disable the EA. Disconnecting in CABNEXA invalidates the server-side session, so the EA's subsequent posts are rejected.

## Official technical references

- [MetaQuotes: WebRequest](https://www.mql5.com/en/docs/network/webrequest)
- [MetaQuotes: AccountInfoInteger](https://www.mql5.com/en/docs/account/accountinfointeger)
- [MetaQuotes: MqlTick structure](https://www.mql5.com/en/docs/constants/structures/mqltick)
