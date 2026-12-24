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
| `core/defs/designs.ts` | Switch ASIC designs offered at each tape-out and their rule changes (`designFx`). |
| `core/defs/scale.ts` | Fabric stages past leaf-spine: scale tiers, GPU lot size, upper switching layers, stage gates. |
| `core/defs/incidents.ts` | Incident kinds, what each check reads, where the fault sits. |
| `core/defs/research.ts` | The permanent research tree. |
| `core/derive.ts` | `derive(state)` → every rate the UI and bot show (throughput, utilization, income…). |
| `core/tick.ts` | `step(state, dt)` mutates; `tick(state, dt)` is the pure wrapper. Both subdivide into ≤ 0.25 s substeps. |
| `core/actions.ts` | Player actions: train step, buy, rebalance, serving split, refresh (prestige). |
| `core/save.ts` | Versioned save envelope, migrations, export strings. |
| `core/offline.ts` | Offline catch-up (same `step()`, 1 s chunks, 8 h cap). |
| `src/sim/` | Greedy bot + `npm run sim` balance report (`--design ID` forces one design every refresh). |
| `src/ui/` | DOM + canvas rendering of the state. `ui/themes.ts` holds one colour palette per generation; `ui/scaleView.ts` draws the pod-and-up overview, `ui/rackView.ts` one rack (scale-up domain); `ui/incidentPanel.ts` and `ui/researchPanel.ts` are the incident card and the research dialog; `ui/tabGuard.ts` decides which tab may write the save. |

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
| 12 | Open-ended discovery | 2 | 1.5e13 | 3 | 2 | Gate of generation 7 |
| 13 | Embodied robotics | 1.9323 | 8.2e13 | 2 | 3 | Gate of generation 8 |
| 14 | Protein design | 1.8796 | 4.6e14 | 3 | 2 | |
| 15 | Photonics design | 1.8386 | 2.6e15 | 2 | 2 | Refresh gain ×1.25 |
| 16 | Proves theorems | 1.8068 | 1.5e16 | 2.5 | 2 | |
| 17 | Plasma control | 1.7822 | 8.3e16 | 3 | 2 | |
| 18 | Runs companies | 1.7631 | 4.9e17 | 3 | 3 | |
| 19 | Materials discovery | 1.7484 | 2.9e18 | 2.5 | 2 | |
| 20 | Recursive self-improvement | 1.7371 | 1.7e19 | 2 | 2 | Refresh gain ×1.5 |
| 21 | Whole-cell simulation | 1.7284 | 1.0e20 | 3 | 2 | |
| 22 | New physics | 1.7217 | 6.0e20 | 3 | 3 | |
| 23 | Planet-scale planning | 1.7165 | 3.7e21 | 2.5 | 2 | |
| 24 | Superintelligence | 1.7126 | 2.2e22 | 3 | 2 | Gate of generation 19 and later; end of the tree |

Capability g + 5 is generation g's gate. From capability 12 on, thresholds are
set from tokens, not round losses: each needs ×5.5 more tokens than the last,
rising to ×6.2. That matches how much a generation multiplies throughput
(×2.5 algorithmic efficiency × ×2 hardware × a few % more GPUs), so runs keep
the same length. Close to L∞ the thresholds need four decimals, and the loss
display switches to four below 1.9. The loss chart plots log(L − L∞) (labelled in
L), so late thresholds stay evenly spaced instead of piling up at the bottom.
The capability list folds all but the latest four reached.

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
demand   = 400 · (8/L)^4 · Π(capability demand ×) · tier(caps) · day(t) · (1 + hype)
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
* **Intelligence brings users.** Besides the loss term and each capability's
  own multiplier, the capabilities that unlock a bigger fabric stage (8 pods,
  11 campus, 14 region, 17 continent, 20 planet) multiply demand by the
  cumulative `K.scale.tierDemand` = ×1.7, 7, 70, 470, 3,700. Without it the
  cluster outgrew its users: serving everyone took ~4% of the cluster at
  campus scale and 0.008% at planet scale, so the autoscaler parked serving
  near zero. The multipliers were set from bot runs so that serving every user
  takes about 20–40% of the cluster at every scale (see Pacing).
* **Day and night.** Users follow the sun: demand × (1 + 0.5 · cos(2π (h − 14) / 24)),
  so ×1.5 at 14:00 and ×0.5 at 02:00. An in-game day lasts 240 s of play
  (`K.serving.day`); the clock runs on total play time and starts at 08:00.
  A fixed split either turns users away at the afternoon peak or idles
  serving GPUs overnight; the autoscaler follows the curve. The cluster-split
  card shows the clock, the phase and the day's demand curve.
* **Hype.** Each capability launch sets `hype = max(hype, 2)` (demand ×3), which
  decays with τ = 120 s.
* **Autoscaler** (capability 3). Every 1 s it sets σ to 1.05 × the share needed
  to meet demand, capped by the budget the slider sets. The label under the
  slider says which limit it is at (demand or budget).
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
×5 per tier after that (3.2T $100B, 6.4T $500B, …). Link speeds keep doubling
(labels switch to P past 1000T). A bigger fabric costs more to re-cable. Generation g
can buy up to tier g (25G in generation 1) and starts each build two tiers
below that (never below 10G).

## Scale tiers: 1k → 10M GPUs

Every three generations the cluster can grow one fabric stage past leaf-spine,
and each stage adds a switching layer on top of everything below it
(`src/core/defs/scale.ts`, `K.scale`, `K.upper`). Scale tier
`t = min(5, ⌊(gen − 1) / 3⌋)`; the highest stage generation g can build is
`2 + t`.

| Stage | Unlocks in gen | Needs capability | Needs ports | Port item (+ports) | New layer above it | GPU lot |
| --- | --- | --- | --- | --- | --- | --- |
| 3 Pods (≈10k) | 4 | 8 | 512 | Pod (+1,024) | Super-spine planes | 10 |
| 4 Campus (≈100k) | 7 | 11 | 5,120 | Building (+10,240) | Campus core planes | 100 |
| 5 Region (≈1M) | 10 | 14 | 51,200 | Campus (+102,400) | DCI line systems (×0.6 capacity) | 1,000 |
| 6 Continent (≈10M) | 13 | 17 | 512,000 | Region (+1.024M) | Long-haul routes | 10,000 |
| 7 Planet (≈100M) | 16 | 20 | 5.12M | Continent (+10.24M) | Subsea cables | 100,000 |

* **Climbing** costs 8 GPU lots and rounds ports up to whole groups. Up to 32
  groups per stage. A group costs a flat 2 lots (the lot price already climbs as the groups fill); a plane costs 1.5 lots × 1.45ⁿ
  (2 planes start installed, 12 max). Pricing in *lots* (the current price of
  the next GPU purchase × switch cost) keeps the fabric relevant whatever the
  GPU price has grown to.
* **GPU lots.** From pods on, GPUs ship by the rack (10), hall (100), … The GPU
  cost index is `n / unit`, so a climb resets the curve: a lot of ten at 5,000
  GPUs costs ten times what one GPU did at 500. The cluster grows roughly ×10
  per tier.
  Accelerator swaps and optics re-cabling are also divided by the unit.
* **Upper-layer load.** Every child (pod, building, …) gets `childPorts / 8`
  uplinks to each plane. The share of its traffic that leaves it is
  `cross × (1 − 1/lit children)` (base cross 0.5, 0.4, 0.3, 0.25, 0.2 going
  up). Each layer has its own utilization; `uFabric` is the worst one and
  `Derived.hotLevel` names it, so the bottleneck note and the ops agent point at
  the right plane.
* **Twists per stage** (one-off purchases, priced in lots): hierarchical
  all-reduce (pods, 20 lots: traffic above the pods ×0.6), optical circuit
  switches (campus, 25: no imbalance in the campus core, ×1.5 capacity),
  local-SGD sync (region, 30: traffic above campuses ×0.3), diverse fiber paths
  (continent, 30: a cut takes half a route), laser relay constellation (planet,
  40: subsea ×1.5).
* **Fiber cuts.** From continent on, a failure can be a long-haul or subsea
  cut instead of a dead switch: one route goes dark for 90 s unless you pay to
  splice it.
* **Capability thresholds** scale with the tier the capability is gated in:
  ×1, 16, 250, 3,500, 30,000, 330,000 tokens (`K.scale.tierTokens`). These are
  set by measurement, not a formula: clusters grow ≈×11.7 per tier, and serving
  takes a one-time larger share once the bigger model ships.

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

Incidents follow failures reported from production:

* ByteDance's MegaScale found that about 0.5% of machines were substantially
  slower and that the slowest one sets the pace of training, and it met stalls
  and slowdowns from flapping network interfaces
  ([arXiv 2402.15627](https://arxiv.org/abs/2402.15627)).
* Microsoft describes NIC pause-frame storms on its lossless Ethernet
  ([RDMA over Commodity Ethernet at Scale](https://www.microsoft.com/en-us/research/?p=317771)).
* Correlated hash functions along a path polarize traffic
  ([USENIX ATC 2022](https://par.nsf.gov/servlets/purl/10420249)).
* Meta's collectives admit traffic at the receiver's pace to limit congestion,
  which is what "Pace the senders" stands for
  ([engineering.fb.com](https://engineering.fb.com/2024/08/05/data-center-engineering/roce-network-distributed-ai-training-at-scale/)).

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
then ×5 per level, for levels 1, 2, 3, … Generation g can buy up to level g − 1 and starts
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
| 8 Aquamarine II | 13 Embodied robotics | 800G → 3.2T | Obsidian → Aquamarine II |
| … | one more each | one more tier each | one more each |
| 19 Opal III | 24 Superintelligence | 1.6P → 6.6P | Topaz III → Opal III |

The gate is capability `5 + g`, so every generation reaches one capability
further than the last, up to generation 19. After that the gate stays at the
last capability, and the panel says the tree has ended.

```
M_next = M · 2.5 · 1.5^(caps − gate) · Π(refresh bonuses of capabilities ≥ gate)
```

Refresh bonuses: Chip design ×1.25, Automated AI research ×1.5, Photonics design
×1.25, Recursive self-improvement ×1.5. A bonus counts only on a refresh that
reaches its capability at or past the gate, i.e. once, as the new frontier.
When every later generation re-earned it, the bonuses compounded (×26 per
refresh by generation 12 against ×6 more tokens per gate) and runs collapsed to
seconds.

Resets money, tokens, GPUs, fabric, upgrades and capabilities. Keeps M, research,
the discoveries (revealed UI), toggles and the scheduler (shipped in firmware).

**Why every generation ends network-bound.** The new accelerator (×2 compute,
×2 traffic per port) arrives mid-run and is priced like the top optics tier,
so a build ends with the fastest GPUs on links one tier short of what they
need. The bot finishes every generation at 80% GPU utilization (port load
×1.24, held at the knee by admission control), and the next ASIC's top optics
would make that same cluster train ×1.25 faster. The refresh card shows both
numbers, or says when the network still has headroom and which GPUs to buy
first.

## Tape-out: one of three switch designs per refresh

Before this, every generation was played the same way. Bot logs showed Gen 4
and Gen 12 buying the same ~25 one-time upgrades in the same order, with GPUs
taking 94–99% of the money. So each refresh now offers three designs
(`core/defs/designs.ts`), and the one you tape out bends the rules for that one
generation. The three offers come from a hash of (save seed, generation), so
they are fixed per save: reloading doesn't reroll them. They never include the
design you are running now. Gen 1 runs the reference design.

| Design | Upside | Downside | How it changes play |
| --- | --- | --- | --- |
| Deep-buffer ASIC | knee +0.08, congestion ×0.5 | each switch moves ×0.5 the uplink bandwidth | buy more spines, run ports hotter |
| Packet-spraying ASIC | no hash imbalance, no elephant flows | knee −0.08 | ECMP upgrades are worthless: skip them |
| In-network reduction | training bytes/token ×0.65 | one optics tier fewer | skip optics: GPUs and the accelerator |
| Merchant silicon | switches, ports and optics ×0.4 | no telemetry (no auto-rebalance, auto-split or ops agent); imbalance ×2 | re-hash and split elephants by hand |
| Co-packaged optics | one optics tier more | a spine or fabric module fails every 2–4 min | watch the fabric; replace dark switches |
| KV-cache pooling | serving batch ×2 | KV cache crosses the fabric (as if disaggregated) | serving fights training for the fabric |

**Switch failures** (Co-packaged optics only). The first comes 2 min after the
fabric has two or more spines/modules, then every 2–4 min. A failed switch
takes `1/modules` of the uplink capacity offline. It is drawn red, and a
"Replace" button appears under the fabric. The vendor replaces it
automatically after 75 s.

**Rebuild.** Upgrades from the previous generation's build (everything except
optics, the accelerator and the scheduler) are kept as a blueprint. One button
buys back the ones you can afford, cheapest first. It shows only when at least
one is both unlocked and affordable. This replaces ~25 clicks a generation
with one, so the remaining decisions are the design-specific ones.

**Balance** (bot, each design forced for gens 2–8; run minutes; reference
38 33 32 32 31 24 25):

| Design | Range | Notes |
| --- | --- | --- |
| Deep-buffer | 40 → 27 | |
| Packet-spraying | 39 → 27 | ends at 79% util |
| KV pooling | 36 → 28 | |
| Co-packaged optics | 35 → 25 | 100% util early: the network is never the limit |
| Merchant | 35 → 22 | |
| In-network reduction | 44 → 20 | slow early (fewer optics), fast late (traffic ×0.65 compounds with the accelerator) |

None of the designs is a trap or a must-pick: every one stays within ~20% of
the reference except In-network reduction late.

## Research: when to refresh

`core/defs/research.ts`. Refreshing at the gate pays 1 research point. Training
on pays one more at each of three marks, as multiples of the gate's tokens
(×1.1, ×1.3, ×1.7: about 7, 20 and 45% more time in a generation 1 run). The
refresh card and the tape-out dialog show what refreshing now pays and how long
the next point takes. Diagnosing each kind of incident on the first try pays
1 point, once per save.

Points buy permanent nodes, in order along four branches (1, 3, then 5 points):

| Branch | 1 point | 3 points | 5 points |
| --- | --- | --- | --- |
| Training | Warm start: 3 capabilities from the start | Data curation: training ×1.15 | Synthetic data: ×1.25 more |
| Network | Pre-plumbed fiber: start one optics speed higher | Structured cabling: switches, ports, optics ×0.4 cost | Error-feedback compression: ×1.15 tokens per Gbps |
| Serving | Cache-aware routing: ×1.15 per serving GPU | Speculative decoding: ×1.35 more | Distilled serving model: ×1.9 more |
| Operations | Runbooks: checks and wrong fixes ×0.5 time | Seasoned on-call: incidents half as bad, half as long | Blameless postmortems: training ×1.6 for 90 s after a first-try diagnosis |

**When should you refresh?** There is no one answer. Greedy bot, reference
design, refreshing the moment the policy allows, minutes for 14 generations:

| Policy | Seed 1 | Seed 2 | Seed 3 |
| --- | --- | --- | --- |
| At the gate, never spends points | 338 | | |
| Always at the gate (1 point) | 253 | 253 | 253 |
| Always 2 points | 251 | | |
| 3 points ×3, then 2 ×3, then 1 | 240 | 239 | 239 |

Early points pay back over every later generation, so staying is worth it early
and not late. Over 3 generations refreshing at the gate is fastest, and always
taking all 4 points was slowest (29% over 8 generations, measured while tuning,
with slightly later marks). One node on its own, without the ones before it,
takes the bot's generation 4 from 29.9 min to:
synthetic data 24.6, postmortems 24.9, error feedback 25.3, curation 26.0,
distilled model 26.1, speculative decoding 28.0, cabling 28.1, pre-plumbed 28.3,
routing 28.9, warm start 29.6. Runbooks save clicks and waiting, not bot time;
seasoned on-call is worth 2.3 min to a player who leaves incidents alone.

With research, generations from the fifth on take the bot 10–18 min to the gate
instead of 18–29. `K.prestige.algoGain` is the lever if that is too fast.

Whole capabilities would not work as marks: the next one past the gate is about
90 minutes away in generation 1.

## Incidents: find out what is wrong

`core/defs/incidents.ts`. From the chassis stage and capability 2 on, something
breaks every 3.5–6.5 minutes: training slows down and the game says by how much,
not why. Each kind moves the four fabric meters its own way (each meter shows
its usual value during an incident), and one check settles it:

| Kind | From gen | Hottest link | Imbalance | Congestion loss | Deciding check | Fix |
| --- | --- | --- | --- | --- | --- | --- |
| Flapping optic | 1 | usual | usual | usual | Link errors | Replace the optic |
| Straggler GPU | 1 | quieter | usual | usual | GPU step times | Drain the slow GPU |
| Hash polarization | 1 | hotter | up | up | Uplink spread | New hash seed per tier |
| Incast | 2 | usual | usual | up | Queues & drops | Pace the senders |
| Pause storm | 3 | near silent | usual | usual | Pause frames | Shut the pausing port |

* A check takes 3 s (6 s for switch counters on merchant silicon) and says what
  the counter shows, never what it means. Hovering the link or GPU at fault
  shows the same counters for free, and the view gives it away to a sharp eye: a
  bad optic flickers, a straggler still computes while the rest wait, a pause
  storm fills the buffers of one leaf.
* The right fix pays 60 s of income, 20 s after one wrong guess, nothing after
  two. A wrong fix ties up the crew for 10 s. After 90 s on-call finds it.
  Either way a postmortem explains the cause.
* An incident costs 35–55% of training, at most 60% on a fabric that was already
  overloaded. With admission control the hottest link is held at the knee, so
  hash polarization shows in imbalance and congestion loss only.
* One mystery at a time: incidents, elephant flows and dark switches wait for
  each other, and a new fabric stage clears an incident. A packet-spraying ASIC
  never polarizes. The shop, the autoscaler, the ops agent, the refresh card and
  "Fit training to fabric" look at the cluster without its incident.
* From generation 2 the note under the fabric names the bottleneck but not the
  fix. "What would fix it?" shows it for 20 s.

Rebalancing doesn't cure polarization: one new seed for every tier keeps the
tiers correlated and only moves the pile-up.

## Saves and offline

* `localStorage["line-rate-save"]` = `{ v, savedAt, state }`, autosaved every 10 s
  and on tab hide/close. Export strings are `LR1:` + base64(JSON).
* ⚙ Menu (top right) holds export, import and **Reset all progress**, which asks
  "Are you sure you want to lose all your progress in this save?" in a second
  dialog (Cancel is focused; Esc cancels) before it replaces the save with a
  fresh generation 1.
* Loading runs `MIGRATIONS[v]` up to `SAVE_VERSION` (now 4), then fills any
  missing fields from `initialState()`. v1 → v2 converts uplink counts to fabric
  modules and the old serving upgrade to batching/KV-cache levels. v2 → v3 maps
  optics to the new speed list by Gbps, gives generation g accelerator level
  g − 2, sets M = 3^(g−1) and adds placeholder history records. v3 → v4 pays one
  research point for each refresh already made.
* **One tab writes the save** (`src/ui/tabGuard.ts`). localStorage reaches
  each tab in one global order of writes, but late. A tab's own write wins in
  its own view over older writes still on their way, and it still gets their
  `storage` events (checked in Chromium). So for writes to one key, a tab can
  tell from its view whether each came before or after its own. Claims and
  releases therefore share one key, `line-rate-save-owner`: `C|claim`, then
  `R|claim|to|time` when an owner has written its progress and let go, or
  `Q|claim|to|time` when a tab that never held the save steps aside.
  * Opening the game claims the save. The tab waits, and never writes, until a
    release lands after its claim. That release follows the owner's final save
    in every tab's order, so the newest claimant already sees that save: it
    reloads from it if it is newer, otherwise it carries on.
  * Closing or reloading the owner tab writes its progress and releases to
    nobody. The next tab takes the save after a 500 ms pause from the moment of
    release, in case a claim the releaser hadn't seen is still on its way.
  * If the owner never answers (it crashed, or the browser froze it), the new
    tab asks after 1.5 s: "Continue here". That is the player's choice to drop
    what the old tab didn't save. If the old tab answers after all, the chosen
    tab writes its own state back.
  * "Play here" in a stopped tab runs the same hand-off the other way.
  * An owner that finds a newer save nobody handed it stops writing. If no
    release explains it within 1.5 s, something outside the protocol (an older
    build of the game) is writing, and this tab stops rather than fight it.
  * Where the browser refuses storage (a sandboxed frame, blocked site data),
    the game keeps the save in memory for that tab and says so in the header and
    the log.
  * `tests/tabGuard.test.ts` models delivery as above, with each page's view
    lagging by any amount, and runs thousands of random sessions. With tabs
    opening, reloading, closing, taking the save back and saving in any order,
    the save never loses anything an owner made, and there is never more than
    one owner. In sessions without closes, they always settle on exactly one
    owner. The player is asked to continue only when a release was addressed to
    a page that reloaded before it arrived (about 5% of these deliberately
    chaotic sessions). The model assumes one thing about timing: events arrive
    within the 500 ms pause.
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

**Past leaf-spine** (`src/ui/scaleView.ts`), the canvas shows the top switching
layer: its planes along the top, the children below, every uplink coloured by
that layer's load. Each level has its own look: pods as rack grids, buildings
as blocks with lit windows, campuses on a metro ring, regions on a continent
map with routes, continents on a rotating globe with subsea cables (far side
dimmed). Click a child to drill in; one more level down is a single pod drawn
with the leaf-spine view. Breadcrumbs (top-left) and the overview inset
(bottom-right) step back up. Every view shows live per-child load, so a hot
building or a cut route is visible from the top. Each view colours only its
own layer, so when the cluster's bottleneck is another layer (often the GPU
links inside every pod at the end of a generation) the header names it in
amber: "▲ bottleneck: GPU links 124%, inside every pod".

**North and south at every level.** Every drilled-in view (a building, a pod,
…) gets a **▲ NORTH** band along the top: the parent level's planes as chips,
this node's top switches wired up to them, coloured and animated by this
node's uplink load ("5 super-spine planes → 9 other pods · uplinks 107%").
Hover it for the numbers; click it to go up a level. Below the planes, a
**▼ SOUTH** label says what each plane wires down to every child. On narrow
screens both shorten.

**Scale-up vs scale-out.** In the leaf-spine and pod views the GPUs are grouped
into racks: scale-up domains outlined in blue, with a blue bus when a rack spans
several leaves and dots that run while the GPUs compute. Leaf ↔ spine and
GPU ↔ leaf links are scale-out and keep the load colours. A rack's size grows
with the accelerator: 8 GPUs (a server) at first, doubling every third
accelerator level up to a whole 1,024-GPU pod (`scaleUpSize` in
`ui/rackView.ts`). Powers of two, so racks line up with 32-port leaves and
1,024-GPU pods.

**One rack** (`src/ui/rackView.ts`): click a rack or any GPU in it.

* Top: the leaves its GPUs plug into, with their uplinks climbing north to the
  spines (and the super-spines, inside a pod).
* Scale-out NIC cables, one per GPU, from each compute tray up to its leaf,
  coloured by GPU-port load. Gradient packets leave in a burst at the end of
  each step, as in the fabric view.
* Compute trays of 4 GPUs, painted by the same training-step pulse.
* Scale-up switch trays below, every GPU wired to every switch (a backplane bus
  when the mesh would be too dense). Blue dots run during the forward/backward
  pass and go quiet while the GPUs wait on the all-reduce.
* Side: the front-end NIC (purple: requests to serving trays) and out-of-band
  management (grey dashed).
* Breadcrumbs, the overview inset and the north band lead back out. Big racks
  draw trays, leaves and switches in groups ("T1–8").

The scale-up side is **drawn, not simulated**: nothing in the sim depends on
it, and its tooltips say so. Tensor-parallel traffic stays inside a domain;
only data-parallel gradients cross the fabric you build, which is the traffic
the game scores. Real domains: a 72-GPU rack is one NVLink domain today, and
the published roadmap goes to 576–1,152 GPUs
([NVIDIA reference architecture](https://docs.nvidia.com/reference-architectures/vera-rubin-nvl72-ai-factory/network-logical-architecture),
[NVIDIA blog](https://developer.nvidia.com/blog/nvidia-nvlink-the-scale-up-network-for-ai-factories/)).

## Pacing (bot, `npm run sim`)

The tables here were measured before incidents and research, which change run
lengths: see [Research](#research-when-to-refresh) for current ones.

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

**Every generation** (greedy; naive refresh in brackets)

| Gen | Top optics | New accelerator | Gate | Refresh | Longest gap |
| --- | --- | --- | --- | --- | --- |
| 1 Aquamarine | 25G at 4:00 | — | 31:59 | 36:59 (46:28) | 65 s |
| 2 Cobalt | 50G at 11:12 | 11:12 | 33:34 | 38:34 (48:23) | 62 s |
| 3 Rhodolite | 100G at 9:12 | 14:04 | 28:06 | 33:06 (46:19) | 80 s |
| 4 Topaz | 200G at 15:28 | 15:28 | 26:50 | 31:50 (49:24) | 95 s |
| 5 Opal | 400G at 27:30 | 27:30 | 26:35 | 31:35 (40:00) | 90 s |
| 6 Peridot | 800G at 27:10 | 27:10 | 25:47 | 30:47 (40:20) | 114 s |
| 7 Obsidian | 1.6T at 20:56 | 20:56 | 19:01 | 24:01 (36:47) | 125 s |
| 8 Aquamarine II | 3.2T at 23:22 | 23:22 | 20:26 | 25:26 (39:57) | 100 s |
| 10 Rhodolite II | 12.8T at 22:11 | 22:11 | 21:09 | 26:09 (41:58) | 86 s |
| 12 Opal II | 51.2T at 20:32 | 20:32 | 19:42 | 24:42 (41:21) | 75 s |
| 14 Obsidian II | 204.8T at 24:40 | 24:40 | 23:26 | 28:26 | 82 s |
| 16 Cobalt III | 819.2T at 21:17 | 21:17 | 20:02 | 25:02 | 82 s |
| 19 Opal III | 6.6P at 11:50 | 11:50 | 21:44 | 26:44 | 106 s |
| 20 Peridot III (tree ended) | 13.1P at 9:28 | 9:28 | 7:30 | 12:30 | 125 s |

Generations 1–19 take 22–39 min greedy and 37–49 min naive (naive checked
through 12), and every one buys its accelerator and ends at 80% GPU utilization
with the next ASIC worth ×1.25 on the same cluster. From generation 7 the greedy
bot often reaches the gate first and buys the new hardware during its 5-minute
wait. A human who reads, explores and doesn't optimize every second should
land between the two columns plus thinking time. `tests/pacing.test.ts` guards
five generations: scheduler < 150 s, gate 6 in 25–45 min, later generations
15–45 min, each reaches its gate in order, buys its accelerator, ends
network-bound (u past the knee, utilization < 95%, next ASIC > ×1.1) and never
goes 2 minutes without a purchase. `tests/generations.test.ts` checks the gate
moves every generation to 19 and that prices and rates stay finite to 40.

**With scale tiers, intelligence-driven demand and day/night** (greedy, seed 1,
`npx tsx src/sim/tune.ts 18`). "Users need" is the share of the whole cluster
it would take to serve every user at the daily mean, mid-run median:

| Gens | Stage reached | Run length | Cluster at refresh | Users need | Longest gap |
| --- | --- | --- | --- | --- | --- |
| 1–3 | Leaf-spine | 37:18, 42:27, 32:44 | 422–536 GPUs | 26–58% | 53–68 s |
| 4–6 | Pods (at 12:20 in gen 4) | 35:19, 27:32, 28:41 | 5.8k–6.8k | 21–38% | 68–131 s |
| 7–9 | Campus | 29:14, 22:54, 26:03 | 72k–81k | 19–32% | 50–90 s |
| 10–12 | Region | 33:03, 27:24, 22:43 | 862k–945k | 22–29% | 72–87 s |
| 13–15 | Continent | 37:27, 29:24, 37:26 | 9.9M–10.8M | 24–30% | 77–96 s |
| 16–18 | Planet | 29:28, 31:15, 31:56 | 111M–121M | 19–27% | 75–139 s |

Before intelligence-driven demand, users needed 4% of the cluster at campus
scale and 0.008% at planet scale. The two gaps over two minutes (gens 6 and
17) are the bot saving at the afternoon peak and then earning half as much
overnight. Once a generation can build a stage it already reached before,
the bot climbs through the old ones in the first seconds (capabilities and
money carry the early stages); the new stage arrives 0:30–6:21 into the run.
The tables above this one were measured before scale tiers and are kept for
the early-game milestones.

Known limits: past generation 19 the tree has ended, so runs shrink (12:30,
7:33, 5:34 for 20–22). Mid-run, the fabric can still have headroom for a while
between the top optics and the new accelerator; the refresh card says so.

## Dev aids

* `?speed=10` in the URL runs the sim 10× faster.
* `window.lineRate.give(1e6)`, `window.lineRate.buy('gpu', 10)` in the console.
* `npm run sim -- --hold 2` refreshes once it pays 2 points (`--hold 3,3,1`: by
  generation, the last one repeating). `--ignore-incidents` leaves them to
  on-call, `--no-research` never spends points.
* `npm run sim -- --runs 2 --spend` (spend breakdown), `--naive` (cheapest-first
  player that never touches the split or rebalances), `--cps 2`.
* `npx tsx src/sim/tune.ts 18 groupPrice=2` overrides `K.scale` fields and
  prints run lengths, longest gaps, final GPU counts and stage climbs.
