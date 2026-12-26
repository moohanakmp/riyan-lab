# Server signal scanning

The browser is no longer the only scanner. Spring runs a scheduled server cycle when the service is awake. It restores each active non-guest account's ledger, obtains the existing exclusive paper-engine lease, and runs the original JavaScript Auto Signals and enabled Low Profit strategies in a bounded Node runtime. Source functions are loaded from the same deployed index.html and trading-core.js; the browser implementation is not replaced.

## Deployment

The Docker image includes Node 22 alongside Java 21. Flyway V6 adds per-account background settings/status and a separate numeric ID sequence. Existing migrations, trade tables, record IDs and history are retained. BACKGROUND_SCANNER_ENABLED defaults to true. Set it to false for an emergency server-scanner rollback; the original browser scanner remains available. CI disables automatic real-feed scheduling and explicitly runs an isolated database integration test.

A server cycle waits 20 seconds after the preceding cycle finishes. Feed loading can increase the effective interval. Provider requests share the existing allowlist, caches, concurrency bounds and rate-limit cooldowns. Coinbase supplies BTC candles. The existing Binance metals route is retained; rejected or missing histories do not become fabricated signals. Calendar sources are fixed, cache-bounded and fail closed when unavailable or older than 30 minutes.

## Hosting requirement

Render free web services stop after 15 minutes without incoming traffic. An in-process scheduler cannot run while its host is stopped. The staging service pings its own `/api/v1/health` every 10 minutes for the whole metals trading week, Sunday 18:00 to Friday 17:30 New York time (`KeepAwake.java`; weekday market-hours keep-awake approved by the owner on 2026-11-14, widened on 2026-11-26 from 06:00-21:00 UTC so the Asian session and the nightly gap are covered). That is about 120 instance hours a week of Render's 750 free hours a month. It cannot wake a service that is already asleep: after the weekend the first request (opening the app, or the MT5 EA) wakes it and the window keeps it awake from then on. `ops/background-wake.yml` is an inactive copy of the earlier GitHub Actions wake job that could do the Sunday wake-up if activated on `main`. No billing or hosting plan was changed.

Quiet hours (`QuietHours.java`, approved by the owner on 2026-12-22): from 02:30 to 09:30 IST the staging service skips all scheduled database work, so the free Neon database can sleep and stay under its 100 compute hours a month. There are no server scans, Telegram messages or push alerts then. The web service stays awake and work resumes at 09:30 by itself; open paper trades are then checked against the candles of the quiet period. While a signed-in browser or the MT5 EA is in use, jobs run as normal, so an app tab or EA left on overnight still uses compute hours. Set `app.quiet-hours.enabled=false` (`APP_QUIET_HOURS_ENABLED=false`) to turn it off.

## Lead agent (ATLAS) and device alerts

`LeadAgent.java` runs every minute on the server. Once per IST day it writes a market briefing (`agent_briefings`) from the scanner's market snapshot: 1h/4h EMA trend, 1h volatility against its own recent average, 24 h move and today's high-impact USD events, compared with yesterday's briefing. It assigns the day's tasks (`agent_tasks`) to the other agents and checks each one against real evidence every minute: scan freshness, fresh quotes, calendar state, scan diagnostics, order-flow minutes, paper risk limits, alert queues and ledger writes. Status is DONE, BLOCKED (with the reason), ASSIGNED or SKIPPED (market closed). It is rule based and read only: it never places or changes a trade or setting and never forecasts profit. `/api/v1/agents/lead` feeds the Agents and Office tabs.

`PushNotifications.java` sends Web Push for new accepted paper entries to every device an account turned on (Agents tab). Pushes carry no payload; the service worker fetches `/api/v1/push/inbox` with the session and shows the text. VAPID keys are generated once and stored in `push_vapid` (sealed with `RIYAN_TOKEN_KEY` when set). Only browser push services (FCM, Mozilla, Apple, Windows) are contacted. iPhone and iPad receive pushes only when KMR is added to the Home Screen (iOS 16.4+). Telegram alerts remain available for any phone.

## Ownership and safety

An active browser retains its normal lease. After it stops renewing (40 seconds), the server can claim ownership. A returning browser can preempt a server owner and restores the authoritative database ledger before generating new entries. All writes use the same transactional RecordController/PaperTradingService validation, account advisory locks, durable signal keys and audit records. Concurrent or stale owners cannot write. New entries remain paper-only, 0.01 lot, at most five simultaneous positions, with existing $4 account risk and $8 daily-loss safeguards. No broker orders are issued.

Low Profit settings are synchronized from the browser with account ownership and CSRF checks. Existing saved diagnostics seed the configuration until the first synchronization. Until the account has synchronized its complete settings once, the server manages existing positions but does not create new entries; it must not guess personal risk/goal settings. The user can pause background scanning without disabling the browser engine. Basket mode blocks new baseline scalp entries; the existing basket simulation remains browser managed. Background device push and email delivery are not implemented. Telegram entry delivery uses the server queue described below.

Signals and Settings show the last server check, current owner and per-instrument wait reasons. A heartbeat means a scan ran; it does not mean an entry qualified. Background entries and updates appear through the existing database restoration when the app is reopened.

## Validation

- Ten Node suites, including actual indicator-generated background entries, no-data/stale gates, partial target fills, adverse gaps and restart inputs.
- Java feed normalization and calendar/cache/rate-limit tests.
- PostgreSQL integration: closed-browser settlement and audit, exclusive browser/server leases, returning-browser takeover, and rejection of a stale writer.
- No synthetic quotes, fabricated trades or test users are inserted into staging by diagnostic tests.

## Optional free-tier wake-up workflow

`ops/background-wake.yml` is a prepared, inactive proposal. Copy it to `.github/workflows/background-wake.yml` on the default branch (`main`) to run a public health request every five minutes. It requires no credentials, checkout, API mutation, or order endpoint. GitHub can delay or drop scheduled jobs, so this is best-effort and not an always-on trading guarantee. It is deliberately not activated because the user requested implementation changes remain on `staging/backend-auth-20261016`; activation needs the explicit default-branch exception. No production application files need to be merged.

## Calendar outage policy

Calendar availability is advisory for Auto, Manual and Low Profit technical signals in both browser and server engines. An unavailable, stale or invalid schedule is displayed as unchecked news risk, never as a clear news window. Eligible technical setups can enter without it; known high-impact USD events still block Auto entries from 30 minutes before until 15 minutes after release, and Low Profit from 10 minutes before until 15 minutes after. Provider caching, validation and rate-limit backoff continue unchanged. Each new Auto or Low Profit record includes `newsProtection` (`CHECKED` or `UNAVAILABLE`) for audit. Fresh prices/candles, technical triggers, structural stops, spread checks, engine ownership, and account limits remain required.

## Telegram entry delivery

V10 adds private per-account Telegram settings and a durable entry outbox. Existing enabled sender settings synchronize at login; Settings saves and the Telegram test use authenticated, CSRF-protected endpoints. Status responses never expose bot tokens. The worker checks accepted Auto, Manual and Low Profit tables every 15 seconds, so browser UI failures and closed-browser scans use the same entry-delivery path. Browser entry Telegram calls are removed to avoid a second sender. Other browser notification types retain their original path.

Only records with accountingVersion 2 are considered. New entries since enablement and still-open entries created in the previous 24 hours qualify; the initial enablement does not replay closed historical trades. Messages include original IST trigger time, signal ID, entry, ladder, SL and lot, and clearly identify a paper notification. The worker sends the accepted payload snapshot, rather than recalculate a setup. This is not a fresh recommendation for an old entry.

A unique account/type/source key prevents re-enqueueing; a durable claim coordinates workers and survives restarts. HTTP status, Telegram `ok`, and message ID must confirm success. Failures retry up to five times using bounded backoff and Telegram retry_after; settings display sent, pending and failed counts with the provider error. Retry failed alerts explicitly requeues failures from the last 24 hours. An ambiguous timeout after Telegram accepts a message may still produce a duplicate on retry; Telegram sendMessage does not provide an idempotency key. The server must be running to process its queue; a sleeping free service cannot deliver while stopped. Tokens are stored in the private settings table and are not included in diagnostics or audit payloads.

## Names the server scanner reads from index.html

`background/scanner.cjs` copies these top-level declarations out of `static/index.html` by name (regex), so renaming, splitting or turning one into an arrow function breaks server scanning. `scripts/check-background.cjs` fails if one cannot be found and `scripts/check-scanner-names.cjs` keeps this list in step with the code.

Constants: `ASSETS`, `ICONS`, `SIG_TUNE`, `SPREAD`, `PAPER_LIMITS`, `SCALP_DEF`.

Functions: `ema`, `rsi`, `atr`, `swingLevels`, `emaSeries`, `macd`, `kmrAdx`, `kmrPivots`, `kmrStructure`, `kmrVolumePressure`, `kmrSweep`, `kmrTfBias`, `kmrTfFlat`, `kmrSmartScan`, `ev2txt`, `kmrTradePlan`, `kmrClosed`, `kmrIstHour`, `kmrNewsEvents`, `calendarReady`, `kmrScan`, `getCandles`, `computeSignal`, `orderBlocks`, `calcPos`, `computeVolSpike`, `marketEvidenceSnapshot`, `paperAccountRisk`, `autoEntryCheck`, `evaluateSignals`, `recordSignal`, `autoWickCheck`, `checkOutcome`, `isMetalsMarketOpen`, `istDayKey`, `scalpToday`, `bbAt`, `aggMinutes`, `scalpClosed15m`, `kmrLevelZones`, `kmrLevelSetup`, `kmrOrderBlockSetup`, `kmrBreakRetestSetup`, `kmrLevelPlan`, `scalpScan`, `scalpLevels`, `scalpCtx`, `scalpEvaluate`, `scalpOpen`, `scalpClose`, `scalpCheckRange`, `scalpCandleCheck`, `scalpManageAll`, `fmtP`, `freshQuote` (`freshQuote` comes from `static/paper-engine.js`).

## Auto direction and skip-reason history

- Auto trades when 1H and 4H agree. If the 1H is flat (EMA20 and EMA50 within 0.2 ATR, `kmrTfFlat`) and the 4H is clearly BULL or BEAR, the 4H leads: the 15m structure must already confirm it (gate `lead15`) and the setup is capped at MED. Signals record this as `why.led4h`.
- Each time the server's skip reason for a symbol changes (numbers ignored), a row is added to `background_scanner_reasons` (kept 3 days). `GET /api/v1/paper/background/status` returns the last 24 hours as `reasonHistory`, shown in the background scanner panel. Only cycles where the server owns the account are recorded; while a browser owns it, the browser decides.
- Replay: `SCANNER_STATIC=<static dir> node scripts/replay-auto.cjs candles.json [fromISO] [toISO] [stepMin]` runs the real `scan()` over saved closed candles (no network, no news calendar, Low Profit ignored).
