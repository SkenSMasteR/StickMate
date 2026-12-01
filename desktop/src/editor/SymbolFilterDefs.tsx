import type { ReactNode } from "react";
import type { Bounds, ColorTransform, SymbolFilter } from "@/lib/document";
import { symbolBlurKernel, symbolFilterPadding } from "@/lib/symbol-filters";

const BYTE_FLOOR_BIAS = -0.499 / 255;

export default function SymbolFilterDefs({ id, color, filters, bounds, stageScale = 1 }: {
  id: string;
  color?: ColorTransform | null;
  filters: SymbolFilter[];
  bounds: Bounds;
  stageScale?: number;
}) {
  const nodes: ReactNode[] = [];
  let source = "SourceGraphic";
  let sequence = 0;
  const result = () => `${id}-${sequence++}`;
  if (color) {
    const name = result();
    const values = color.mult.flatMap((mult, i) => [
      ...[0, 1, 2, 3].map((channel) => channel === i ? mult : 0), color.offset[i] / 255
    ]).join(" ");
    nodes.push(<feColorMatrix key={name} in={source} result={name} type="matrix" values={values}
      x={bounds.x} y={bounds.y} width={bounds.w} height={bounds.h} />);
    source = name;
  }
  const blur = (input: string, filter: SymbolFilter): string => {
    let current = input;
    for (let pass = 0; pass < filter.quality; pass += 1) {
      for (const horizontal of [true, false]) {
        const kernel = symbolBlurKernel(horizontal ? filter.blurX : filter.blurY, stageScale);
        if (!kernel) continue;
        const name = result();
        const size = kernel.weights.length;
        nodes.push(<feConvolveMatrix key={name} in={current} result={name}
          order={horizontal ? `${size} 1` : `1 ${size}`} kernelMatrix={kernel.weights.join(" ")}
          divisor={kernel.divisor} bias={BYTE_FLOOR_BIAS} edgeMode="none" preserveAlpha={false} kernelUnitLength={1 / stageScale} />);
        current = name;
      }
    }
    return current;
  };
  for (const filter of filters) {
    if (filter.enabled === false) continue;
    if (filter.kind === "blur") {
      source = blur(source, filter);
      continue;
    }
    const alpha = result();
    nodes.push(<feColorMatrix key={alpha} in={source} result={alpha} type="matrix"
      values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0" />);
    let softened = blur(alpha, filter);
    if (filter.kind === "drop-shadow") {
      const shifted = result();
      const angle = filter.angle * Math.PI / 180;
      nodes.push(<feOffset key={shifted} in={softened} result={shifted}
        dx={Math.cos(angle) * filter.distance} dy={Math.sin(angle) * filter.distance} />);
      softened = shifted;
    }
    const strength = result();
    nodes.push(<feComponentTransfer key={strength} in={softened} result={strength}>
      <feFuncA type="linear" slope={filter.inner ? -filter.strength : filter.strength}
        intercept={filter.inner ? filter.strength : 0} />
    </feComponentTransfer>);
    const flood = result();
    nodes.push(<feFlood key={flood} result={flood} floodColor={filter.color} floodOpacity={filter.alpha} />);
    const tinted = result();
    nodes.push(<feComposite key={tinted} in={flood} in2={strength} operator="in" result={tinted} />);
    const output = result();
    if (filter.inner) {
      const masked = result();
      nodes.push(<feComposite key={masked} in={tinted} in2={source} operator="in" result={masked} />);
      if (filter.knockout || filter.hideObject) {
        nodes.push(<feOffset key={output} in={masked} result={output} />);
      } else {
        const remainder = result();
        nodes.push(<feComposite key={remainder} in={source} in2={tinted} operator="out" result={remainder} />);
        nodes.push(<feComposite key={output} in={masked} in2={remainder} operator="arithmetic"
          k1={0} k2={1} k3={1} k4={0} result={output} />);
      }
    } else if (filter.knockout) {
      nodes.push(<feComposite key={output} in={tinted} in2={source} operator="out" result={output} />);
    } else if (filter.hideObject) {
      nodes.push(<feOffset key={output} in={tinted} result={output} />);
    } else {
      nodes.push(<feComposite key={output} in={source} in2={tinted} operator="over" result={output} />);
    }
    source = output;
  }
  if (!nodes.length) nodes.push(<feOffset key="identity" in="SourceGraphic" />);
  const padding = symbolFilterPadding(filters, stageScale);
  return <defs><filter id={id} data-symbol-filter filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse"
    x={bounds.x - padding.x} y={bounds.y - padding.y}
    width={bounds.w + padding.x * 2} height={bounds.h + padding.y * 2} colorInterpolationFilters="sRGB">
    {nodes}
  </filter></defs>;
}
