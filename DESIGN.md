# Line Rate — design notes (layer 1)

You train a model on a cluster whose network you build. GPUs make compute, the
fabric decides how much of it turns into training, and the loss curve decides
what the model can do and what it earns.

All numbers below live in `src/core/constants.ts` (global knobs) and
`src/core/defs/upgrades.ts` / `src/core/defs/capabilities.ts` (per-item data).
Retune, then run `npm run sim` to see the pacing.

## Code map

| Path | What |
| --- | --- |
| `src/core/` | Pure, deterministic simulation. No DOM, no wall clock; randomness only from the PRNG stored in the state. |
| `core/num.ts` | Number helpers. Resource math goes through `N.*` so a big-number library can replace plain doubles later. |
| `core/formulas.ts` | Loss curve, congestion, prestige multiplier, geometric costs. |
| `core/derive.ts` | `derive(state)` → every rate the UI and bot show (throughput, utilization, income…). |
| `core/tick.ts` | `step(state, dt)` mutates; `tick(state, dt)` is the pure wrapper. Both subdivide into ≤ 0.25 s substeps. |
| `core/actions.ts` | Player actions: train step, buy, rebalance, serving split, prestige. |
| `core/save.ts` | Versioned save envelope, migrations, export strings. |
| `core/offline.ts` | Offline catch-up (same `step()`, 1 s chunks, 8 h cap). |
| `src/sim/` | Greedy bot + `npm run sim` balance report. |
| `src/ui/` | DOM + canvas rendering of the state. |

Adding a later layer: add state fields (with defaults in `initialState`, so old
saves pick them up through `mergeDefaults`), new rows in the defs tables, and
bump `SAVE_VERSION` with a migration only if an existing field changes meaning.

## Loss and capabilities

```
L(T) = L∞ + A · (1 + T/T0)^(−α)        L∞ = 1.7, A = 9.3, T0 = 1200, α = 0.15
```

`L(0) = L∞ + A = 11 ≈ ln(vocab)`, like a real untrained model. For T ≫ T0 this is
the plain power law `L∞ + A′·T^(−α)` with `A′ = A·T0^α`. α ended up at 0.15 instead of
the 0.1 we started from: with 0.1, capabilities 8 → 2.5 span ~9 orders of magnitude
of tokens, more than one run's economy can grow throughput by.

| # | Capability | L ≤ | Tokens | Income × | Reveals |
| --- | --- | --- | --- | --- | --- |
| 1 | Babbling | 8 | 1.5e4 | 1 | Serving (money) and the train/serve split |
| 2 | Summarizes logs | 6 | 2.0e5 | 1.5 | Buffers and ECN upgrades |
| 3 | Translation | 5 | 1.2e6 | 2 | Serving upgrades |
| 4 | Writes code | 4 | 1.3e7 | 2 | Auto-rebalancer (fabric feedback) |
| 5 | Tool use | 3.5 | 6.8e7 | 2.5 | Ops agent: auto-buys ports and uplinks |
| 6 | Reasoning | 3 | 6.0e8 | 2.5 | Admission control (fabric feedback) and prestige |
| 7 | Research | 2.5 | 1.5e10 | 3 | Prestige gain ×1.5 (a generation-2 goal) |

## Throughput

```
g      = 400 · compute upgrades                      per-GPU tokens/s
c      = linkSpeed[tier] · 70 · comm upgrades         tokens/s one link carries
n_t    = GPUs · (1 − σ)       n_s = GPUs · σ          σ = serving share
D      = n_t · g                                      training demand
h      = hashImbalance[tier] · (1 + skew) + elephant  (stage ≥ 1 only)
Cap    = min(n_t · c,  stage 0 ? ∞ : uplinks · c / (1 + h))
u      = D / Cap                                      offered load on the hottest link
φ(u)   = 1 / (1 + k · max(0, u − knee)²)              tail-latency penalty
Θ      = min(u, 1) · Cap · φ(u) · M                   training tokens/s
util   = Θ / (D · M)                                  GPU utilization
```

* The first term of `Cap` is per-GPU port bandwidth. It binds at the top-of-rack
  stage, where the switch itself is non-blocking: BF16 doubles `g` and pushes the
  10G ports past 100% until you buy 25G optics.
* The second term is the ECMP-hashed backplane/spine. The hottest link carries
  `(1 + h)×` the mean, so imbalance directly shrinks usable capacity.
* Past saturation, adding training GPUs *lowers* Θ, because φ keeps falling while
  `min(u,1)·Cap` is flat. Every buy button shows the predicted Δtok/s, so this
  is visible.
* Admission control (capability 6) caps `u` at `u* = min(1, √(knee² + 1/k))`,
  the argmax of `min(u,1)·φ(u)`.
* `M` (generation multiplier) applies after the min(), so a new generation is
  M× faster at everything without changing a run's network balance.
* Serving GPUs use the frontend network, not the training fabric. Moving idle
  training GPUs to serving is the cheap fix when network-bound; "Fit training to
  fabric" sets σ so training sits at `u*`.

| Knob | Values (by tier) |
| --- | --- |
| Link speeds | 10, 25, 100 Gbps in gen 1; 400 after the first prestige |
| Compute ×: precision | 1, 2 (BF16), 4 (FP8) |
| Compute ×: kernels | 1, 1.6 (fused), 2.4 (graph compiler) |
| Comm ×: tokens per Gbps | 1, 1.5 (bucketing), 3 (compression) |
| Hash imbalance base | 0.6, 0.4 (entropy), 0.22 (flowlet), 0.1 (adaptive) |
| Congestion knee | 0.80, 0.86, 0.92 (buffers) |
| Congestion k | 4, 2, 1 (ECN, DCQCN) |

**Skew and rebalancing.** Skew drifts 0 → 1 over 75 s. A manual rebalance resets
it (2 s cooldown); the auto-rebalancer does it every 12 s.

**Elephant flows** start 90 s after the chassis, then every 150–300 s (seeded).
Each one adds `1.2 · (1 − mitigation)` to `h` for 60 s. Every rebalance splits it
(×0.7); below 0.1 it dies and pays a bounty of 45 s of income. If it runs out on
its own, there's no bounty. Better hashing reduces the initial strength (0, 20%,
50%, 75%).

## Fabric stages

| Stage | Ports (start / per buy / max) | Uplinks (start / per buy) | Bought with |
| --- | --- | --- | --- |
| 0 ToR switch | 2 / 1 / 8 | non-blocking | Port license $20 ×1.5ⁿ |
| 1 Chassis ($2K) | 16 / 16 / 128 | 12 / 6 | Line card $2K ×1.7ⁿ, fabric module $1.5K ×1.5ⁿ |
| 2 Leaf-spine ($500K) | 160 / 32 / 2048 | carried over / 16 | Leaf $15K ×2.5ⁿ, spine $15K ×2.3ⁿ |

Leaf and spine cost growth is matched to the GPU cost curve (32 GPUs ≈ 3.5× the
price at 1.04/GPU), so the fabric stays a meaningful share of spending.

## Economy

```
income = $1/s grant + n_s · g · M · p0 · (8 / L)^q · Π(capability income ×) · serving upgrades
p0 = 0.002, q = 3
GPU cost = $10 · 1.04ⁿ        (needs a free port)
```

Upgrades are hidden until you hold at least 50% of their cost, then stay
visible (`state.revealed`, kept across prestige).

## Prestige: "Next ASIC generation"

Available from capability 6 (Reasoning).

```
M = max(M_prev, 1 + a · bonus · max(0, log10(lifetimeTokens) − b))     a = 1, b = 5
bonus = 1.5 after capability 7
```

Resets money, tokens, GPUs, fabric, upgrades and capabilities. Keeps M, the
discoveries (revealed UI), and the scheduler (shipped in firmware). Raises the
max optics tier by one (400G). First prestige lands at about ×5.

## Saves and offline

* `localStorage["line-rate-save"]` = `{ v, savedAt, state }`, autosaved every 10 s
  and on tab hide/close. Export strings are `LR1:` + base64(JSON).
* Loading runs `MIGRATIONS[v]` up to `SAVE_VERSION`, then fills any missing
  fields from `initialState()`.
* Offline: elapsed wall time (capped at 8 h) is simulated with the same `step()`
  in 1 s chunks. Tests check it matches live 60 fps ticking within 1%. Without
  the scheduler, offline time only earns serving income.

## Pacing (bot, `npm run sim`)

See the latest numbers in the commit log / `npm run sim`. Targets: first
automation ~2 min, prestige unlock ~30–45 min for an optimizing bot (humans
~45–90), no stretch over 2 min without a purchase, generation 2 reaching the
gen-1 prestige point ~4–5× faster.

## Dev aids

* `?speed=10` in the URL runs the sim 10× faster.
* `window.lineRate.give(1e6)`, `window.lineRate.buy('gpu', 10)` in the console.
* `npm run sim -- --runs 2 --spend` (spend breakdown), `--naive` (cheapest-first
  player that never touches the split or rebalances), `--cps 2`.
