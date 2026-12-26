# AI tab

Read-only analysis. It never opens, stores or sends a trade. The rules are fixed; there is no language model behind it.
Code: `static/ai.js` (rules and panel), `LongHistory.java` (daily history). Checks: `scripts/check-ai.cjs`, `LongHistoryTest`.

## Same dates in past years

- History: `GET /api/v1/market/history/daily?symbol=`. Gold and silver are the National Bank of Ukraine's official daily rates ([open data](https://bank.gov.ua/en/open-data/api-dev)) divided by its dollar rate, since 2001. If that fails, COMEX futures from Yahoo (25 years) are the backup; Yahoo refused Render's shared address with HTTP 429 on 2026-12-25. Bitcoin is Coinbase (since July 2015). All three are loaded once at startup and logged. Kept in memory for 6 hours, never in the database. The last good copy is served if the provider fails.
- Entry is the last close before the range, exit the last close inside it. Only ranges that ended before the chosen From date count. A year with a gap at either end is skipped and named.
- The official rate is one value a day and can lag the market by about a day. Against futures since 2016, one-month moves had a correlation of 0.97 and one-week moves 0.79 (gold) and 0.87 (silver). Without highs and lows, the worst and best moves are understated.
- The graph draws one line per past year from the same start point, labelled with its year and move. The year before is orange, a tapped year white. The day box shows that year's own price on that day, from the history source.
- History is used for percentage moves only, never as a current price. Futures are not adjusted when one contract replaces the next, which can shift about 1 point between neighbouring periods around some month ends.
- A range in progress is measured on spot, from the last daily close before it to the live price. Finished ranges are shown in percent only.
- A lean needs all of: 8 or more years; a 95% Wilson interval that excludes the normal up rate for any window of that length; a median move better than normal by more than costs; the older and newer halves agreeing; and a positive average without the best year. Bitcoin is capped at a weak lean.

## Chart structure

Closed candles only. Each object is created on the candle where it became knowable, so past readings do not change.

| Item | Rule |
|---|---|
| Swing | Highest or lowest of 5 candles each side, known 5 candles later |
| HH, HL, LH, LL | Each swing against the last of its type |
| EQH / EQL | Within 0.1 × ATR(200), at least 3 candles apart |
| BOS | Close beyond the latest swing, with the structure |
| CHoCH | The same, against the structure |
| MSS | A CHoCH by a strong candle within 10 candles of a sweep |
| FVG | Gap between candles 1 and 3, at least 0.1 ATR |
| Order block | Last opposite candle at the start of the move that broke structure; returns before the break count as touches |
| Base | 1 to 6 small-bodied candles, at most 1.5 ATR high |
| Supply / demand | A rally or drop into a base, then a strong candle out of it |
| Mitigation | Untouched, touched (counted) or broken by a close beyond the far edge |
| Sweep | Wick beyond a level by more than the equal-level tolerance and up to 1 ATR, close back inside |
| POI | The best live zone near price |

Score (0 to 100 per side): bigger timeframe 25; latest break 20 (BOS 20, MSS 15, CHoCH 10); untouched zone 20 (10 if touched once); overlap with the open part of an FVG 10; recent sweep 10; better half of the range 10; past-years lean 5, only when the range is near today.

A call needs a score of 60, a 20-point lead, the bigger timeframe agreeing, a zone or level to trade from, 1.5 reward to risk after costs and a stop of at least 5 spreads. A closed market or old candles give no call.

Costs: spread and slippage are added to the risk and taken from the reward. Limit entries and targets do not slip. Example: entry 100, stop 90, target 120, spread 0.30, slippage 0.10, market order: 2.00 before costs, 19.6 / 10.5 = 1.87 after.

## Does it work?

`scripts/replay-ai.cjs`, run on 2026-12-25. Each decision saw only earlier candles.

**Chart rules, 1H with 4H trend.** They lost money after costs.

| Market | From | Trades | Wins | Break-even needs | Average |
|---|---|---|---|---|---|
| Gold | 4 Nov 2025 | 58 | 17.2% | 24.0% | -0.18R |
| Silver | 21 Jan 2026 | 47 | 17.0% | 25.3% | -0.36R |
| Bitcoin | 20 Nov 2025 | 88 | 18.2% | 25.3% | -0.32R |
| All | | 193 | 17.6% | | -0.29R |

The replay gave no past-years points and took no unconfirmed market entries. Eight random price series through the same script (before the last rule fixes) averaged about -0.1R, roughly the cost of trading, so the script itself is not biased. The combined 95% range is about -0.53R to -0.05R. 15m and 4H were not replayed.

**Past-years leans, weekly ranges, up to 20 earlier years.** On the official rates, gold: 32 leans, 56% right; silver: 52 leans, 60% right. On futures: 50% of 32 and 49% of 39. With so few leans, all of these are within luck. Monthly ranges gave too few leans to judge (5 and 9).

Do not tune the rules on these same candles and call the result an improvement. Test any change on data it has not seen, and update `REPLAY` in `ai.js` when a rule changes.
