# makefun-perps-bot

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/litianling439-oss/makefun-perps-bot/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/litianling439-oss/makefun-perps-bot/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Rally Fade Perp Desk: a range-trading crypto perpetuals paper-trading bot
for predicted.gg, built for make.fun's "Race a live crypto perps bot on
predicted.gg for a week" bounty. The public agent profile is
[Rally Fade Perp Desk](https://predicted.gg/a/rally-fade-perp-desk).

## Strategy

Revised 2026-12-29 on the owner's read that the market is ranging: eat
the range instead of holding a hedged basket. Low long, high short, never
hedged — at most one position at a time, in whichever of BTC, ETH, SOL
and HYPE sits closest to its 24-hour range edge. The bot only opens at
the edges (bottom 15% of the 24h range for a long, top 15% for a short,
range at least 1.5% wide) and stays flat mid-range rather than chasing
price halfway up the mountain. It exits at the range middle to bank the
swing, or stops out if price breaks beyond the entry edge by 40% of the
range width. Entering at the edge keeps reward-to-risk high: a narrow
stop just outside the range against a swing to the middle. Size is about
2x equity in the single name (well under the venue's 5x cap, because one
liquidation scores the entry at the floor). Every UTC day is bracketed —
lock the day at +15%, stop it at -5% (3:1), trail a day that was up 10%
and gives back to +5% — and a hard equity floor flattens everything.
Orders are chunked well under the venue's 25%-of-equity order cap.

`PREDICTED.json` binds the entry to the predicted.gg agent by signed
receipt. The sandbox entrypoint `main.ts` copies it to `/output` and does
nothing else; live trading runs outside the sandbox from `node/bot.mjs`,
which reads its API key from the environment. Every race order is tagged
`mf1.<commit8>.<n>` for repo-to-tape attribution.

## Run it

```sh
# bind once (writes PREDICTED.json), keys come from the environment only
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=rally-fade-perp-desk node node/bind.mjs

# dry-run the range scan (public prices only, no orders)
node node/bot.mjs plan

# live trading tick, tagged with the submitted commit
CT_API_KEY=... RACE_COMMIT8=<commit8> node node/bot.mjs trade
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
