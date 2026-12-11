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
| `core/formulas.ts` | Loss curve, congestion, geometric costs. |
| `core/defs/generations.ts` | Generation names, mottos, per-generation optics and accelerator limits, refresh gates. |
| `core/derive.ts` | `derive(state)` → every rate the UI and bot show (throughput, utilization, income…). |
| `core/tick.ts` | `step(state, dt)` mutates; `tick(state, dt)` is the pure wrapper. Both subdivide into ≤ 0.25 s substeps. |
| `core/actions.ts` | Player actions: train step, buy, rebalance, serving split, refresh (prestige). |
| `core/save.ts` | Versioned save envelope, migrations, export strings. |
| `core/offline.ts` | Offline catch-up (same `step()`, 1 s chunks, 8 h cap). |
| `src/sim/` | Greedy bot + `npm run sim` balance report. |
| `src/ui/` | DOM + canvas rendering of the state. `ui/themes.ts` holds one colour palette per generation. |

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
| 6 | Reasoning | 3 | 8.5e8 | 2.5 | 3 | Admission control; gate of generation 1 |
| 7 | Research | 2.7 | 4.9e9 | 3 | 2 | Gate of generation 2 |
| 8 | Long-horizon agents | 2.5 | 2.2e10 | 2 | 2.5 | KV-cache offload; gate of generation 3 |
| 9 | Chip design | 2.33 | 1.1e11 | 2 | 2 | Refresh gain ×1.25; gate of generation 4 |
| 10 | Scientific discovery | 2.2 | 4.9e11 | 3 | 3 | Gate of generation 5 |
| 11 | Automated AI research | 2.09 | 2.6e12 | 2.5 | 2 | Refresh gain ×1.5; gate of generation 6 |
| 12 | Open-ended discovery | 2 | 1.5e13 | 3 | 2 | Gate of generation 7 and later |

Price and demand multipliers stack: each capability raises both what a token is
worth and how many tokens users want. Every launch also adds a demand spike
(below).

## Training throughput

```
g      = 400 · compute upgrades · 2^accel                  per-GPU tokens/s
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
* `M` (algorithmic efficiency, carried across refreshes) applies after the
  min(): the same cluster turns its compute into M× more useful training. It
  doesn't touch serving or demand, and it doesn't change a run's network balance.
* `accel` is the accelerator level bought this generation (below). Each level
  doubles `g`, so it doubles the gradient traffic on every port too.

| Knob | Values (by tier) |
| --- | --- |
| Link speeds | 10, 25, 50, 100, 200, 400, 800G, 1.6T, … (generation g tops out at tier g) |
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
batch    = 6 · batching · KV cache · HBM · 1.5^accel        decode sequences per GPU
eff      = batch / (batch + 18)                             share of compute decode can use
s_gpu    = g · eff · (disaggregated ? 1.4 · δ : 1)          serving tokens/s per GPU
demand   = 400 · (8/L)^4 · Π(capability demand ×) · (1 + hype)
served   = min(n_s · s_gpu, demand)
price    = 0.008 · (8/L)^3 · Π(capability price ×)
income   = $1/s grant + served · price
```

* Decode reads the weights and every sequence's KV cache each step, so it is
  memory-bandwidth bound; batching more sequences amortizes the weight reads.
  KV-cache capacity caps the batch. Serving upgrades all raise `batch`:
  continuous batching ×1.6, PagedAttention ×2.5, FP8 KV cache ×2 more, prefix
  caching ×1.5 more, high-memory GPUs ×1.76 (80 → 141 GB), KV-cache offload
  ×1.5 (capability 8). Each accelerator level adds ×1.5 HBM.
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
$50, 50G $20K, 100G $2M, 200G $20M, 400G $200M, 800G $2B, 1.6T $20B per link,
×10 per tier after that. A bigger fabric costs more to re-cable. Generation g
can buy up to tier g (25G in generation 1) and starts each build two tiers
below that (never below 10G).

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

Generations follow the hardware cadence:

* Switch ASICs double bandwidth per generation: Broadcom's Tomahawk 6 is
  102.4 Tb/s, twice Tomahawk 5's 51.2 Tb/s
  ([Broadcom](https://www.broadcom.com/company/news/product-releases/64031),
  [The Next Platform](https://www.nextplatform.com/connect/2025/06/03/the-ai-datacenter-is-ravenous-for-1024-tb/sec-ethernet-switch-asics/1647633)).
  Hence one more optics tier, ×2 per port, per refresh.
* Per-GPU network bandwidth has climbed with each accelerator generation, about
  200G → 400G → 800G per GPU (A100 → H100 → ConnectX-8 SuperNIC,
  [NVIDIA](https://docs.nvidia.com/networking/display/connectx8supernic/introduction)).
  That is why a new accelerator doubles gradient traffic per port here.
* Algorithmic progress: the compute needed for a given language-model loss has
  halved roughly every 8 months, with a wide confidence interval
  ([Epoch AI](https://epoch.ai/blog/algorithmic-progress-in-language-models),
  [arXiv 2403.05812](https://arxiv.org/abs/2403.05812)). The carried-over `M`
  stands for this, and applies to training only.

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
| KV-cache offload (capability 8) | $2B |
| Autoscaler / auto-rebalancer / ops agent / admission control | $150K / $200K / $5M / $50M |

Accelerators (one new model per generation, from generation 2) replace every
GPU at once: `$/GPU × GPUs`, with $/GPU = $100K, $10M, $60M, $400M, $3B, $20B,
$150B, … for levels 1, 2, 3, … Generation g can buy up to level g − 1 and starts
at level g − 2 (never below the base GPU).

Upgrades are hidden until you hold at least 50% of their cost, then stay
visible (`state.revealed`, kept across refreshes). The fabric card names the fix
for the current bottleneck and its price even while it is still hidden.

## Refresh (prestige): the next switch ASIC

Each generation is a switch ASIC with a name and a colour theme (Aquamarine,
Cobalt, Rhodolite, Topaz, Opal, Peridot, Obsidian, then the names repeat with
II, III, …). Hovering the generation badge lists the current generation and
the records of the ones before it.

| Generation g | Refresh gate | Optics (start → max) | Accelerator (start → max) |
| --- | --- | --- | --- |
| 1 Aquamarine | 6 Reasoning | 10G → 25G | base |
| 2 Cobalt | 7 Research | 10G → 50G | base → Cobalt |
| 3 Rhodolite | 8 Long-horizon agents | 25G → 100G | Cobalt → Rhodolite |
| 4 Topaz | 9 Chip design | 50G → 200G | Rhodolite → Topaz |
| 5 Opal | 10 Scientific discovery | 100G → 400G | Topaz → Opal |
| 6 Peridot | 11 Automated AI research | 200G → 800G | Opal → Peridot |
| 7 Obsidian | 12 Open-ended discovery | 400G → 1.6T | Peridot → Obsidian |

The gate is capability `5 + g` (capped at the last one), so every generation
reaches one capability further than the last.

```
M_next = M · 2.5 · 1.5^(caps − gate) · Π(refresh bonuses reached)
```

Refresh bonuses: Chip design ×1.25, Automated AI research ×1.5.

Resets money, tokens, GPUs, fabric, upgrades and capabilities. Keeps M, the
discoveries (revealed UI), toggles and the scheduler (shipped in firmware).

**Why every generation ends network-bound.** The new accelerator (×2 compute,
×2 traffic per port) arrives mid-run and is priced like the top optics tier,
so a build ends with the fastest GPUs on links one tier short of what they
need. The bot finishes every generation at 80% GPU utilization (port load
×1.24, held at the knee by admission control), and the next ASIC's top optics
would make that same cluster train ×1.25 faster. The refresh card shows both
numbers, or says when the network still has headroom and which GPUs to buy
first.

## Saves and offline

* `localStorage["line-rate-save"]` = `{ v, savedAt, state }`, autosaved every 10 s
  and on tab hide/close. Export strings are `LR1:` + base64(JSON).
* Loading runs `MIGRATIONS[v]` up to `SAVE_VERSION` (now 3), then fills any
  missing fields from `initialState()`. v1 → v2 converts uplink counts to fabric
  modules and the old serving upgrade to batching/KV-cache levels. v2 → v3 maps
  optics to the new speed list by Gbps, gives generation g accelerator level
  g − 2, sets M = 3^(g−1) and adds placeholder history records.
* Offline: elapsed wall time (capped at 8 h) is simulated with the same `step()`
  in 1 s chunks. Tests check it matches live 60 fps ticking within 1%. Without
  the scheduler, offline time only earns serving income.

## Fabric view

`src/ui/fabricCanvas.ts` draws the backend network on top and, once serving
exists, the frontend along the bottom (users → load balancer → serving GPUs).
It reads `Derived` only and takes its colours from the current generation's theme.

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
touches the split, never rebalances). Both refresh 5 minutes after the gate.

**Generation 1**

| Milestone | Greedy | Naive |
| --- | --- | --- |
| Babbling (serving) | 0:26 | 0:26 |
| Job scheduler | 1:26 | 1:45 |
| 25G optics | 4:00 | 3:10 |
| Chassis | 4:48 | 4:46 |
| Leaf-spine | 9:27 | 11:29 |
| Tool use | 14:09 | 19:05 |
| Reasoning (gate) | 31:59 | 41:28 |
| Refresh | 36:59 | 46:28 |

**Every generation** (greedy; naive in brackets)

| Gen | Top optics | New accelerator | Gate | Refresh | Longest gap |
| --- | --- | --- | --- | --- | --- |
| 1 Aquamarine | 25G at 4:00 | — | 31:59 | 36:59 (46:28) | 65 s |
| 2 Cobalt | 50G at 11:12 | 11:12 (24:16) | 33:34 | 38:34 (48:23) | 62 s |
| 3 Rhodolite | 100G at 9:12 | 14:04 (38:08) | 28:06 | 33:06 (46:19) | 80 s |
| 4 Topaz | 200G at 15:28 | 15:28 (44:02) | 26:50 | 31:50 (49:24) | 95 s |
| 5 Opal | 400G at 27:30 | 27:30 | 26:35 | 31:35 | 90 s |
| 6 Peridot | 800G at 21:44 | 21:44 | 21:01 | 26:01 | 63 s |

Every generation, greedy and naive, ends at 80% GPU utilization with the next
ASIC worth ×1.25 on the same cluster. A human who reads, explores and doesn't
optimize every second should land between the two columns plus thinking time.
`tests/pacing.test.ts` guards five generations: scheduler < 150 s, gate 6 in
25–45 min, later generations 15–45 min, each reaches its gate in order, buys its
accelerator, ends network-bound (u past the knee, utilization < 95%, next ASIC
> ×1.1) and never goes 2 minutes without a purchase.

Known limits: the capability list ends at 12, so from generation 7 on the gate
stays at Open-ended discovery and runs shorten (an earlier 7-run sim: 18:33 for
generation 7, with a 134 s gap). Mid-run, the fabric can still have headroom
for a while between the top optics and the new accelerator; the refresh card
says so.

## Dev aids

* `?speed=10` in the URL runs the sim 10× faster.
* `window.lineRate.give(1e6)`, `window.lineRate.buy('gpu', 10)` in the console.
* `npm run sim -- --runs 2 --spend` (spend breakdown), `--naive` (cheapest-first
  player that never touches the split or rebalances), `--cps 2`.
