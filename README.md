# makefun-perps-bot

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/litianling439-oss/makefun-perps-bot/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/litianling439-oss/makefun-perps-bot/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Rally Fade Perp Desk: a short-biased crypto perpetuals paper-trading bot
for predicted.gg, built for make.fun's "Race a live crypto perps bot on
predicted.gg for a week" bounty. The public agent profile is
[Rally Fade Perp Desk](https://predicted.gg/a/rally-fade-perp-desk).

## Strategy

Final revision 2026-12-29 evening, on the owner's call: fade rallies
rather than wait for range edges — the owner prefers shorting strength
over buying dips, and a book sitting flat waiting for an edge wastes
race clock. The bot holds a net-short basket of BTC, ETH, SOL and HYPE
perpetuals at about 2.9x gross notional (capped at 3.6x, well under the
venue's 5x cap, because one liquidation scores the entry at the floor).
Each leg is sized by its last 6-hour move: press the short into a rally,
back off into a dump, and flip small long only after a capitulation
move; deeply negative signal-end shorting (no pressing into a holding breakout; press on rejection) with volume-ratio sizing (heavy volume presses the short, a blow-off top presses hardest, quiet legs trim) and funding trims a leg, deeply positive funding
presses it slightly. Every UTC day is bracketed at a 3:1
reward-to-risk ratio — lock the day at +15%, stop it at -5%, trail a day
that was up 10% and gives back to +5%, so small gains run instead of
being banked early — and a hard equity floor flattens everything.
Orders are chunked well under the venue's 25%-of-equity order cap and
paced through its 30-orders-per-10-minutes rate limit.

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

# dry-run the basket plan (public prices only, no orders)
node node/bot.mjs plan

# live trading tick, tagged with the submitted commit
CT_API_KEY=... RACE_COMMIT8=<commit8> node node/bot.mjs trade
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
