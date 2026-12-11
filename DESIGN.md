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
L(T) = L∞ + A · (1 + T/T0)^(−α)        L∞ = 1.7, A = 9.3, T0 = 1700, α = 0.15
```

`L(0) = L∞ + A = 11 ≈ ln(vocab)`, like a real untrained model. For T ≫ T0 this is
the plain power law `L∞ + A′·T^(−α)` with `A′ = A·T0^α`. α ended up at 0.15 instead of
the 0.1 we started from: with 0.1, capabilities 8 → 2.5 span ~9 orders of magnitude
of tokens, more than one run's economy can grow throughput by.

| # | Capability | L ≤ | Tokens | Price × | Demand × | Reveals |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Babbling | 8 | 2.1e4 | 1 | 1 | Serving and the train/serve split |
| 2 | Summarizes logs | 6 | 2.9e5 | 1.5 | 2 | Buffers, ECN, continuous batching |
| 3 | Translation | 5 | 1.7e6 | 2.5 | 2.5 | KV-cache upgrades, autoscaler |
| 4 | Writes code | 4 | 1.9e7 | 2.5 | 2 | Auto-rebalancer, high-memory GPUs |
| 5 | Tool use | 3.5 | 9.7e7 | 2.5 | 2 | Ops agent, disaggregated prefill/decode |
| 6 | Reasoning | 3 | 8.5e8 | 2.5 | 3 | Admission control and prestige |
| 7 | Research | 2.5 | 2.2e10 | 3 | 2 | Prestige gain ×1.5 (a generation-2 goal) |

Price and demand multipliers stack: each capability raises both what a token is
worth and how many tokens users want. Every launch also adds a demand spike
(below).

## Training throughput

```
g      = 400 · compute upgrades                            per-GPU tokens/s
c      = linkSpeed[tier] · 55 · comm upgrades               tokens/s one link carries
n_t    = GPUs · (1 − σ)       n_s = GPUs · σ               σ = serving share
D      = n_t · g                                           training demand
kv     = disaggregated ? 0.25 · decode rate : 0            KV traffic per serving GPU
f      = (1 − σ) · g + σ · kv                              backend load per GPU
uPort  = max(n_t > 0 ? g : 0, n_s > 0 ? kv : 0) / c        busiest GPU port

stage ≥ 1 (chassis, leaf-spine):
P      = ports per line card / leaf (16 / 32)
m      = fabric modules / spines;  ℓ = links from each card or leaf to each (2 / 4)
h      = hashImbalance[tier] · (1 + skew) + elephant
uFab   = min(GPUs, P) · f · (1 + h) / (m · ℓ · c)          hottest uplink of the fullest card/leaf

u      = max(uPort, uFab)
φ(u)   = 1 / (1 + k · max(0, u − knee)²)                   tail-latency penalty
δ      = min(u, 1) · φ(u) / u                               delivered fraction (GPU utilization)
Θ      = D · δ · M                                          training tokens/s
```

* **Ports.** At the top-of-rack stage the switch is non-blocking, so only the
  GPU links can bind: BF16 doubles `g` and pushes 10G ports past 100% until you
  buy 25G optics.
* **Per-switch uplinks.** GPUs fill line cards / leaves in order and the split
  applies on each, so the fullest one is the hottest. A card or leaf with no
  GPUs has dark uplinks: it carries nothing and adds no load. Adding GPUs to a
  new card therefore never congests the fabric; adding *compute per GPU* does.
  The oversubscription ratio `P : m·ℓ` is shown on the fabric card and in the
  shop (chassis starts at 4:1, leaf-spine at 4:1 with 2 spines).
* **ECMP.** The hottest link carries `(1 + h)×` the mean, so imbalance directly
  shrinks usable capacity. Fabric modules carry over one-for-one as spines.
* **Past saturation** adding training compute *lowers* Θ, because φ keeps
  falling while `min(u,1)` is flat. Every buy button shows the predicted
  Δtok/s, so this is visible.
* **Admission control** (capability 6) caps `u` at `u* = min(1, √(knee² + 1/k))`,
  the argmax of `min(u,1)·φ(u)`.
* `M` (generation multiplier) applies after the min(), so a new generation is
  M× faster at everything without changing a run's network balance.

| Knob | Values (by tier) |
| --- | --- |
| Link speeds | 10, 25, 100 Gbps in gen 1; 400 after the first prestige |
| Compute ×: precision | 1, 2 (BF16), 4 (FP8) |
| Compute ×: kernels | 1, 1.6 (fused), 2.4 (graph compiler) |
| Comm ×: tokens per Gbps | 1, 1.5 (bucketing), 2.25 (compression) |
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

## Serving

Serving is bound by GPU memory and by how many users there are, not by the
backend network.

```
batch    = 6 · batching · KV cache · HBM                    decode sequences per GPU
eff      = batch / (batch + 18)                             share of compute decode can use
s_gpu    = g · eff · (disaggregated ? 1.4 · δ : 1) · M      serving tokens/s per GPU
demand   = 400 · (8/L)^4 · Π(capability demand ×) · M · (1 + hype)
served   = min(n_s · s_gpu, demand)
price    = 0.008 · (8/L)^3 · Π(capability price ×)
income   = $1/s grant + served · price
```

* Decode reads the weights and every sequence's KV cache each step, so it is
  memory-bandwidth bound; batching more sequences amortizes the weight reads.
  KV-cache capacity caps the batch. Serving upgrades all raise `batch`:
  continuous batching ×1.6, PagedAttention ×2.5, FP8 KV cache ×2 more, prefix
  caching ×1.5 more, high-memory GPUs ×1.76 (80 → 141 GB).
* Serving GPUs past demand sit idle and earn nothing, so serving is a sizing
  problem: σ should track demand. The demand meter shows served vs. turned away
  or idle.
* **Hype.** Each capability launch sets `hype = max(hype, 2)` (demand ×3), which
  decays with τ = 120 s.
* **Autoscaler** (capability 3). Every 1 s it sets σ to 1.05 × the share needed
  to meet demand, capped by the budget the slider sets.
* **Disaggregated prefill/decode** (capability 5). Serving ×1.4, but every
  serving GPU now ships KV cache over the backend fabric (`kv` above), so the
  serving fleet competes with training for uplinks, and a congested fabric
  (`δ < 1`) slows serving too. This is the one place serving needs the network.

## Fabric stages

| Stage | Ports (start / per buy / max) | Uplinks | Bought with |
| --- | --- | --- | --- |
| 0 ToR switch | 2 / 1 / 8 | non-blocking | Port license $20 ×1.5ⁿ |
| 1 Chassis ($1.2K) | 16 / 16 / 128 | 2–12 fabric modules × 2 links to every line card | Line card $2K ×1.7ⁿ, fabric module $1.5K ×1.6ⁿ |
| 2 Leaf-spine ($500K) | 160 / 32 / 2048 | 2–12 spines × 4 links to every leaf | Leaf $15K ×2.5ⁿ, spine $15K ×2.1ⁿ |

Optics are priced per link (`$/link × max(8, GPU links + lit uplinks)`): 25G
$50, 100G $150K, 400G $1B per link. A bigger fabric costs more to re-cable.

## Real-world basis

The trade-offs are modeled on how production clusters behave. Sources:

* Decode is memory-bandwidth bound and KV-cache capacity limits batch size;
  PagedAttention targets the 60–80% of KV memory lost to fragmentation
  ([arXiv 2511.00868](https://arxiv.org/pdf/2511.00868)). FP8 KV cache gave
  ~1.5× throughput ([arXiv 2407.09111](https://arxiv.org/pdf/2407.09111)).
* Splitwise splits prefill and decode onto different machines and moves the KV
  cache over InfiniBand: up to 1.4× throughput at 20% lower cost
  ([Microsoft Research](https://www.microsoft.com/en-us/research/blog/splitwise-improves-gpu-usage-by-splitting-llm-inference-phases/)).
  NVIDIA Dynamo moves KV over RDMA and reports TCP inflating time-to-first-token
  by orders of magnitude ([docs](https://docs.nvidia.com/dynamo/v1.2.0/kubernetes-deployment/operate/disagg-communication)).
* Meta runs a separate frontend network (ingest, checkpoints, logging) and a
  backend RoCE network for training collectives
  ([engineering.fb.com](https://engineering.fb.com/2024/08/05/data-center-engineering/roce-network-distributed-ai-training-at-scale/)).
  That is why non-disaggregated serving does not load the training fabric here.
* Mixture-of-experts serving uses all-to-all expert parallelism over RDMA
  ([DeepEP](https://github.com/deepseek-ai/DeepEP)). Not modeled yet: a natural
  later-layer reason for serving to need the backend.

Simplification: real chassis switches usually spray cells across fabric
modules, so they have no ECMP hash imbalance. The game applies ECMP at the
chassis stage to introduce the mechanic before leaf-spine, where it is real.

## Economy

```
GPU cost = $10 · 1.04ⁿ        (needs a free port)
```

| One-time upgrade | Cost |
| --- | --- |
| Job scheduler (automation) | $100 |
| Mixed precision BF16 / FP8 | $120 / $2.5M |
| Fused kernels / graph compiler | $6K / $25M |
| Gradient bucketing / compression | $900 / $5M |
| Entropy injection / flowlet / adaptive routing | $6K / $200K / $200M |
| Deep buffers / shared buffer pool | $1.5K / $800K |
| ECN / DCQCN | $3K / $3M |
| Continuous batching | $2.5K |
| PagedAttention / FP8 KV cache / prefix caching | $80K / $4M / $60M |
| High-memory GPU refresh / disaggregated prefill-decode | $15M / $30M |
| Autoscaler / auto-rebalancer / ops agent / admission control | $150K / $200K / $5M / $50M |

Upgrades are hidden until you hold at least 50% of their cost, then stay
visible (`state.revealed`, kept across prestige). The fabric card names the fix
for the current bottleneck and its price even while it is still hidden.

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
* Loading runs `MIGRATIONS[v]` up to `SAVE_VERSION` (now 2), then fills any
  missing fields from `initialState()`. v1 → v2 converts uplink counts to fabric
  modules and the old serving upgrade to batching/KV-cache levels.
* Offline: elapsed wall time (capped at 8 h) is simulated with the same `step()`
  in 1 s chunks. Tests check it matches live 60 fps ticking within 1%. Without
  the scheduler, offline time only earns serving income.

## Fabric view

`src/ui/fabricCanvas.ts` draws the backend network on top and, once serving
exists, the frontend along the bottom (users → load balancer → serving GPUs).
It reads `Derived` only.

* Uplink colour and packet rate follow each link's load: the card's or leaf's
  GPUs × backend load per GPU × that link's ECMP weight. Dark dotted uplinks
  belong to cards or leaves without GPUs.
* GPU tiles follow the training step: compute fills the tile, then it pulses
  amber/red for the share of the step spent waiting on the all-reduce
  (`1 − δ`). Without gradient bucketing the gradients leave in a burst at the
  end of the step; with it they overlap with compute.
* Purple = serving (pink = prefill when disaggregated), outlined = idle serving
  GPUs. Lilac packets on the backend are KV-cache transfers. Requests turned
  away queue red at the load balancer and bounce back.
* ECN-marked packets get an orange ring; packets drop (red sparks) from links
  past 100%.
* Hover (or tap) any GPU, link, card/leaf, module/spine, the load balancer or
  users for live numbers; click to pin.

## Pacing (bot, `npm run sim`)

Greedy bot, 4 clicks/s, seed 1. "Naive" = `--naive` (cheapest-first, never
touches the split, never rebalances).

| Milestone | Run 1 | Run 2 (×5.1) | Naive run 1 |
| --- | --- | --- | --- |
| Babbling (serving) | 0:26 | 0:05 | 0:26 |
| Job scheduler | 1:26 | kept | 1:45 |
| Summarizes logs | 3:53 | 0:50 | 3:44 |
| Chassis | 4:48 | 1:00 | 4:46 |
| Translation | 6:55 | 1:32 | 7:51 |
| Leaf-spine | 9:27 | 2:39 | 11:29 |
| Writes code | 10:11 | 2:26 | 11:41 |
| Tool use | 14:09 | 3:14 | 19:05 |
| 100G optics | 16:34 | — | 47:39 |
| Reasoning (prestige unlocks) | 27:27 | 6:07 | 41:28 |
| Prestige (bot waits 10 min) | 37:27 (×5.12) | 16:07 (×5.69) | 51:28 (×5.10) |
| Longest gap without a purchase | 81 s | 29 s | 53 s |

A human who reads, explores and doesn't optimize every second should land
between the naive and greedy columns plus thinking time: roughly 45–70 min to
the first prestige. `tests/pacing.test.ts` guards these bands (scheduler
< 2.5 min, prestige unlock 25–45 min, no 2-min gap, run 2 ≥ 3× faster).

Known gap: after 100G optics (~16 min greedy) the backend runs at ~30% port
load for the rest of generation 1, so the network stops being the puzzle until
disaggregation loads it again. Later layers (MoE all-to-all, multi-building
scale-out) are the intended fix.

## Dev aids

* `?speed=10` in the URL runs the sim 10× faster.
* `window.lineRate.give(1e6)`, `window.lineRate.buy('gpu', 10)` in the console.
* `npm run sim -- --runs 2 --spend` (spend breakdown), `--naive` (cheapest-first
  player that never touches the split or rebalances), `--cps 2`.
