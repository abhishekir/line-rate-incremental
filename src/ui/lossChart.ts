import { CAPABILITIES, K, lossAt, N, tokensForLoss, type GameState } from '../core';
import { setupCanvas } from './dom';
import { alpha, THEMES, type Theme } from './themes';

/**
 * Live loss curve with capability thresholds. Log tokens across; log reducible loss
 * (L − L∞) up, labelled in L, so late thresholds near L∞ stay evenly spaced.
 */

let T: Theme = THEMES[0];
/** Colours follow the generation theme. */
export function setChartTheme(t: Theme): void {
  T = t;
}

export function drawLossChart(canvas: HTMLCanvasElement, s: GameState): void {
  const { ctx, w, h } = setupCanvas(canvas);
  ctx.clearRect(0, 0, w, h);

  const tokens = N.toNumber(s.tokens);
  const curX = tokens > 0 ? Math.log10(tokens) : 0;
  const nextCap = CAPABILITIES[Math.min(s.caps, CAPABILITIES.length - 1)];
  const nextX = Math.log10(Math.max(10, N.toNumber(tokensForLoss(nextCap.threshold))));
  const x0 = 1;
  const x1 = Math.max(5, curX + 1, nextX + 0.6);
  const reducible = (L: number) => Math.max(1e-9, L - K.loss.Linf);
  const y0 = Math.log10(Math.min(0.2, 0.6 * reducible(nextCap.threshold), 0.6 * reducible(lossAt(s.tokens))));
  const y1 = Math.log10(K.loss.A + 0.5);

  const padL = 30;
  const padR = 8;
  const padT = 8;
  const padB = 18;
  const X = (lx: number) => padL + ((lx - x0) / (x1 - x0)) * (w - padL - padR);
  const Y = (L: number) => padT + (1 - (Math.log10(reducible(L)) - y0) / (y1 - y0)) * (h - padT - padB);

  // Grid
  ctx.font = '10px ui-monospace, monospace';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1;
  // Token labels: 1K, 1M, … at decade steps that fit (~36px each).
  const fits = Math.max(1, Math.floor((w - padL - padR) / 36));
  const labelEvery = [1, 2, 3, 6, 9, 12, 15].find((k) => (x1 - x0) / k <= fits) ?? 18;
  const SUF = ['', 'K', 'M', 'B', 'T', 'Qa', 'Qi', 'Sx', 'Sp', 'Oc', 'No', 'Dc'];
  const tokLabel = (d: number) =>
    d < 3 ? String(10 ** d) : labelEvery % 3 === 0 && d / 3 < SUF.length ? `1${SUF[d / 3]}` : `1e${d}`;
  for (let d = Math.ceil(x0); d <= Math.floor(x1); d++) {
    const x = X(d);
    ctx.strokeStyle = T.line;
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, h - padB);
    ctx.stroke();
    if (d % labelEvery === 0) {
      ctx.fillStyle = '#4d5a67';
      ctx.textAlign = 'center';
      ctx.fillText(tokLabel(d), x, h - 7);
    }
  }
  let lastTickY = -Infinity;
  for (const L of [11, 8, 6, 4, 3, 2.5, 2.2, 2, 1.9, 1.8, 1.75, 1.72, 1.71, 1.705, 1.702, 1.701]) {
    const y = Y(L);
    if (y > h - padB || y - lastTickY < 14) continue;
    lastTickY = y;
    ctx.strokeStyle = T.line;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
    ctx.fillStyle = '#4d5a67';
    ctx.textAlign = 'right';
    ctx.fillText(String(L), padL - 5, y);
  }

  // Capability thresholds
  CAPABILITIES.forEach((c, i) => {
    const y = Y(c.threshold);
    if (y < padT || y > h - padB) return;
    const done = i < s.caps;
    const next = i === s.caps;
    ctx.strokeStyle = done ? '#1f5a3d' : next ? T.accentDim : '#1c2630';
    ctx.setLineDash(done ? [] : [4, 4]);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
    if (next || i === s.caps - 1) {
      ctx.fillStyle = done ? '#39d98a' : T.accent;
      ctx.textAlign = 'right';
      // Last reached above its line, next below its own: close thresholds stay readable.
      const ly = done ? y - 7 : y + 12 < h - padB ? y + 12 : y - 7;
      ctx.fillText(c.name, w - padR - 2, ly);
    }
  });
  ctx.setLineDash([]);

  // Scaling-law curve (where you're headed)
  ctx.strokeStyle = T.line2;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  for (let i = 0; i <= 120; i++) {
    const lx = x0 + ((x1 - x0) * i) / 120;
    const px = X(lx);
    const py = Y(lossAt(N.of(10 ** lx)));
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.stroke();
  ctx.setLineDash([]);

  // History
  const hist = s.lossHistory;
  if (hist.length > 1) {
    const grad = ctx.createLinearGradient(X(x0), 0, X(curX), 0);
    grad.addColorStop(0, T.accentDim);
    grad.addColorStop(1, T.accent);
    ctx.strokeStyle = grad;
    ctx.lineWidth = 2;
    ctx.beginPath();
    let started = false;
    for (const [lx, L] of hist) {
      if (lx < x0) continue;
      const px = X(lx);
      const py = Y(L);
      if (!started) {
        ctx.moveTo(px, py);
        started = true;
      } else ctx.lineTo(px, py);
    }
    if (curX >= x0) ctx.lineTo(X(curX), Y(lossAt(s.tokens)));
    ctx.stroke();
  }

  // Current point
  if (curX >= x0) {
    const px = X(curX);
    const py = Y(lossAt(s.tokens));
    const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 300);
    ctx.fillStyle = alpha(T.accent, 0.15 + 0.15 * pulse);
    ctx.beginPath();
    ctx.arc(px, py, 7 + 2 * pulse, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = T.accent;
    ctx.beginPath();
    ctx.arc(px, py, 3, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.fillStyle = '#4d5a67';
  ctx.textAlign = 'left';
  ctx.fillText('loss', padL + 3, padT + 6);
  ctx.textAlign = 'right';
  ctx.fillText('tokens →', w - padR, h - 7 - 10);
}
