import { CAPABILITIES, K, lossAt, N, tokensForLoss, type GameState } from '../core';
import { setupCanvas } from './dom';
import { fmt } from './format';
import { alpha, THEMES, type Theme } from './themes';

/** Live log-log loss curve with capability thresholds. */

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
  const x1 = Math.min(14, Math.max(5, curX + 1, nextX + 0.6));
  const y0 = Math.log10(K.loss.Linf * 0.95);
  const y1 = Math.log10(K.loss.Linf + K.loss.A + 1);

  const padL = 30;
  const padR = 8;
  const padT = 8;
  const padB = 18;
  const X = (lx: number) => padL + ((lx - x0) / (x1 - x0)) * (w - padL - padR);
  const Y = (L: number) => padT + (1 - (Math.log10(L) - y0) / (y1 - y0)) * (h - padT - padB);

  // Grid
  ctx.font = '10px ui-monospace, monospace';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1;
  for (let d = Math.ceil(x0); d <= Math.floor(x1); d++) {
    const x = X(d);
    ctx.strokeStyle = T.line;
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, h - padB);
    ctx.stroke();
    if (d % (x1 - x0 > 8 ? 2 : 1) === 0) {
      ctx.fillStyle = '#4d5a67';
      ctx.textAlign = 'center';
      ctx.fillText(fmt(10 ** d), x, h - 7);
    }
  }
  for (const L of [2, 3, 4, 6, 8, 11]) {
    const y = Y(L);
    ctx.strokeStyle = T.line;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
    ctx.fillStyle = '#4d5a67';
    ctx.textAlign = 'right';
    ctx.fillText(String(L), padL - 5, y);
  }

  // Asymptote
  ctx.setLineDash([2, 4]);
  ctx.strokeStyle = T.line2;
  const yInf = Y(K.loss.Linf);
  ctx.beginPath();
  ctx.moveTo(padL, yInf);
  ctx.lineTo(w - padR, yInf);
  ctx.stroke();
  ctx.fillStyle = '#4d5a67';
  ctx.textAlign = 'left';
  ctx.fillText('L∞', padL + 3, yInf - 7);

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
