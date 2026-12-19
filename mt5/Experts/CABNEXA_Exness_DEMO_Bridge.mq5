#property strict
#property version   "1.00"
#property description "CABNEXA Exness MT5 DEMO quote bridge. Sends genuine terminal ticks only."

input string InpCabnexaBaseUrl = "https://YOUR-CABNEXA-RENDER-DOMAIN";
input string InpBridgeBearerToken = "";
input string InpDemoSessionId = "";
input string InpInstrumentId = "";
input string InpExpectedBrokerSymbol = "";
input int    InpHeartbeatSeconds = 15;
input int    InpRequestTimeoutMs = 5000;

ulong g_lastHeartbeatMs = 0;
ulong g_lastTickSendMs = 0;
string g_lastTickKey = "";
bool g_warnedWebRequest = false;

string TrimTrailingSlash(string value)
{
   while(StringLen(value) > 0 && StringGetCharacter(value, StringLen(value)-1) == '/')
      value = StringSubstr(value, 0, StringLen(value)-1);
   return value;
}

bool IsDemoAccount()
{
   return (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO);
}

bool PostJson(const string endpoint, const string body)
{
   string url = TrimTrailingSlash(InpCabnexaBaseUrl) + endpoint;
   string headers = "Authorization: Bearer " + InpBridgeBearerToken + "\r\nContent-Type: application/json\r\n";
   char data[];
   int count = StringToCharArray(body, data, 0, WHOLE_ARRAY, CP_UTF8);
   if(count <= 1)
      return false;
   ArrayResize(data, count - 1);

   char result[];
   string resultHeaders;
   ResetLastError();
   int status = WebRequest("POST", url, headers, InpRequestTimeoutMs, data, result, resultHeaders);
   if(status == -1)
   {
      int err = GetLastError();
      if(!g_warnedWebRequest)
      {
         Print("CABNEXA bridge: WebRequest failed. Add the CABNEXA HTTPS domain to MT5 Tools > Options > Expert Advisors > Allow WebRequest. Error=", err);
         g_warnedWebRequest = true;
      }
      return false;
   }
   if(status < 200 || status >= 300)
   {
      Print("CABNEXA bridge HTTP ", status, " from ", endpoint, ". Response: ", CharArrayToString(result, 0, -1, CP_UTF8));
      return false;
   }
   return true;
}

void SendHeartbeat(const bool terminalConnected)
{
   long nowMs = (long)TimeGMT() * 1000;
   string body = StringFormat(
      "{\"environment\":\"DEMO\",\"sessionId\":\"%s\",\"timestampMs\":%I64d,\"mt5Connected\":%s}",
      InpDemoSessionId, nowMs, terminalConnected ? "true" : "false"
   );
   if(PostJson("/api/broker/heartbeat", body))
      g_lastHeartbeatMs = GetTickCount64();
}

void SendLatestTick()
{
   ulong now = GetTickCount64();
   if(g_lastTickSendMs > 0 && now - g_lastTickSendMs < 100)
      return;
   if(!IsDemoAccount())
      return;
   if(_Symbol != InpExpectedBrokerSymbol)
      return;

   MqlTick tick;
   if(!SymbolInfoTick(_Symbol, tick))
      return;
   if(tick.time_msc <= 0 || tick.bid <= 0 || tick.ask <= 0 || tick.ask < tick.bid)
      return;

   string tickKey = StringFormat("%I64d|%s|%s", tick.time_msc,
                                 DoubleToString(tick.bid, _Digits),
                                 DoubleToString(tick.ask, _Digits));
   if(tickKey == g_lastTickKey)
      return;

   string body = StringFormat(
      "{\"environment\":\"DEMO\",\"sessionId\":\"%s\",\"instrumentId\":\"%s\",\"brokerSymbol\":\"%s\",\"bid\":%s,\"ask\":%s,\"sourceTimestampMs\":%I64d,\"tickId\":\"%s\"}",
      InpDemoSessionId,
      InpInstrumentId,
      _Symbol,
      DoubleToString(tick.bid, _Digits),
      DoubleToString(tick.ask, _Digits),
      tick.time_msc,
      tickKey
   );

   if(PostJson("/api/broker/ingest-tick", body))
   {
      g_lastTickKey = tickKey;
      g_lastTickSendMs = now;
   }
}

int OnInit()
{
   if(StringLen(InpBridgeBearerToken) < 24 ||
      StringLen(InpDemoSessionId) < 32 ||
      StringLen(InpInstrumentId) < 1 ||
      StringLen(InpExpectedBrokerSymbol) < 1)
   {
      Print("CABNEXA bridge: configure backend URL, bridge token, DEMO session ID, instrument ID and exact broker symbol.");
      return INIT_PARAMETERS_INCORRECT;
   }

   if(StringFind(InpCabnexaBaseUrl, "https://") != 0)
   {
      Print("CABNEXA bridge: HTTPS is required.");
      return INIT_PARAMETERS_INCORRECT;
   }

   if(_Symbol != InpExpectedBrokerSymbol)
   {
      Print("CABNEXA bridge: attach this EA to the exact broker symbol ", InpExpectedBrokerSymbol,
            ". Current chart symbol is ", _Symbol, ".");
      return INIT_PARAMETERS_INCORRECT;
   }

   if(!IsDemoAccount())
   {
      Print("CABNEXA bridge: REAL/contest accounts are rejected. Open an Exness DEMO MT5 account first.");
      return INIT_FAILED;
   }

   EventSetTimer(1);
   SendHeartbeat((bool)TerminalInfoInteger(TERMINAL_CONNECTED));
   SendLatestTick();
   Print("CABNEXA Exness DEMO bridge initialized for ", _Symbol,
         ". This EA has no order-placement or trade-execution functions.");
   return INIT_SUCCEEDED;
}

void OnTick()
{
   if((bool)TerminalInfoInteger(TERMINAL_CONNECTED) && IsDemoAccount())
      SendLatestTick();
}

void OnTimer()
{
   bool demo = IsDemoAccount();
   bool terminalConnected = demo && (bool)TerminalInfoInteger(TERMINAL_CONNECTED);
   ulong now = GetTickCount64();

   if(g_lastHeartbeatMs == 0 || now - g_lastHeartbeatMs >= (ulong)MathMax(5, InpHeartbeatSeconds) * 1000)
      SendHeartbeat(terminalConnected);

   if(terminalConnected)
      SendLatestTick();
}

void OnDeinit(const int reason)
{
   EventKillTimer();
   if(IsDemoAccount())
      SendHeartbeat(false);
   Print("CABNEXA Exness DEMO bridge stopped. Reason=", reason);
}
