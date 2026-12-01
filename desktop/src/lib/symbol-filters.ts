import type { SymbolFilter } from "./document";

export function symbolBlurKernel(amount: number, scale = 1): { weights: number[]; divisor: number } | null {
  const size = Math.min(255, Math.max(0, (amount - 1) * scale + 1));
  if (size <= 1) return null;
  const radius = (size - 1) / 2;
  const whole = Math.ceil(radius) - 1;
  const edge = Math.floor((radius - whole) * 255) / 255;
  const weights = Array.from({ length: (whole + 1) * 2 + 1 }, () => 1);
  weights[0] = edge;
  weights[weights.length - 1] = edge;
  return { weights, divisor: size };
}

export function symbolFilterPadding(filters: SymbolFilter[], scale = 1): { x: number; y: number } {
  let x = 0;
  let y = 0;
  for (const filter of filters) {
    if (filter.enabled === false) continue;
    const blurX = Math.min(255, Math.max(0, (filter.blurX - 1) * scale + 1));
    const blurY = Math.min(255, Math.max(0, (filter.blurY - 1) * scale + 1));
    x += Math.ceil(Math.max(0, (blurX - 1) / 2)) * filter.quality / scale;
    y += Math.ceil(Math.max(0, (blurY - 1) / 2)) * filter.quality / scale;
    if (filter.kind === "drop-shadow") {
      const angle = filter.angle * Math.PI / 180;
      x += Math.ceil(Math.abs(Math.cos(angle) * filter.distance * scale)) / scale;
      y += Math.ceil(Math.abs(Math.sin(angle) * filter.distance * scale)) / scale;
    }
  }
  return { x, y };
}
