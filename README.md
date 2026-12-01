# token-launch-radar-v3

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/trimokunn-collab/token-launch-radar-v3/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/trimokunn-collab/token-launch-radar-v3/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

A token launch radar: it ranks the 198 pre-token protocols in the sealed DefiLlama
snapshot by implied value — TVL × fitted launch multiple × token odds — and gives
each a costed farm plan. Both models are fitted on the snapshot itself and every
term is kept only if it lowers the held-out error in two tests: leave-one-out and
walk-forward (older-listed tokens price newer-listed ones). A shuffled-growth
control term is tested the same way and must not help.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
```

Node 22.18+, standard library only. Writes `out/board.json`, `out/dashboard/`
(including the generated `data.js`), `out/screenshots/` and `out/dossier.json`.

## Method

- **Value model.** log(market cap / TVL) on a size curve in ln TVL plus
  ridge-shrunk category effects, fitted on the 95 traded tokens with a listing
  date. Typical miss (median folded ratio): leave-one-out ×3.11, walk-forward
  ×2.59, against ×4.50 / ×4.98 for a flat multiple. Family, 7-day growth, age
  and chain count were tested and rejected; the shuffled-growth control fails
  walk-forward as it must.
- **Token odds.** Ridge logistic model on the 442 peers the house rule does not
  set aside (244 record a token). Age, family, size and 7-day growth survived
  both ten-fold and walk-forward Brier tests (walk-forward Brier 0.229 vs 0.330
  base rate). Peers without a listing date take the dated peers' median age.
- **Ranges.** P25–P75 and P10–P90 bands come from held-out residuals; walk-forward
  coverage is 52% and 73% against stated 50% and 80%.
- **Verdicts.** Scenario: a $10,000 ticket held 12 weeks, 7.8% of launch value
  assumed to reach depositors pro-rata. FARM means the expected drop, net of
  plan fees, also beats the ticket's T-bill cost (4%/yr) and pays $25/h. The
  dashboard lets you change the ticket, drop share and horizon; every verdict
  recomputes.

## Limits

DefiLlama records no token for the ranked protocols; that is not proof none
exists. The multiple is a snapshot fit, not a forecast — walk-forward, 52% of
real caps land within ×3 of the model. The drop share is an assumption, stated
on the page so it can be changed.

---

<sub>Entered on [make.fun](https://make.fun/?ref=0rb8e34q&utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
