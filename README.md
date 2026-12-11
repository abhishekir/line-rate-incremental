# Line Rate

An incremental game about training a model on a cluster whose network you build.
GPUs make compute; the fabric decides how much of it becomes training.

```bash
npm install
npm run dev      # play at http://localhost:5173 (add ?speed=10 to fast-forward)
npm test         # sim-core unit tests + pacing guard rails
npm run sim      # headless greedy bot: pacing timeline (see flags in src/sim/run.ts)
npm run build    # static files in dist/ (relative paths: host at any URL or subfolder)
```

Formulas, constants and tuning notes: [DESIGN.md](DESIGN.md).
