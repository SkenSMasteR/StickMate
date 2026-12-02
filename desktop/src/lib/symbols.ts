import { invoke } from "@tauri-apps/api/core";
import type { Document, Layer, Point, Scene, Shape, SoundAsset, SymbolDef } from "./document";

export interface LibraryClip {
  sourceDocument?: string;
  symbols?: SymbolDef[];
  sounds?: SoundAsset[];
}

export function symbolTimeline(id: string): string {
  return `symbol:${id}`;
}

export function resolveTimeline(doc: Document, id: string): Scene | null {
  if (!id.startsWith("symbol:")) return doc.scenes.find((scene) => scene.id === id) ?? null;
  const symbol = doc.symbols?.find((symbol) => symbolTimeline(symbol.id) === id);
  return symbol ? { id, name: symbol.name, layers: symbol.layers } : null;
}

export function symbolReferences(shapes: Shape[]): string[] {
  return shapes.flatMap((shape): string[] => {
    if (shape.kind === "Instance") return [shape.symbol];
    if (shape.kind === "Group") return [...symbolReferences(shape.children), ...symbolReferences(shape.clip ?? [])];
    if (shape.kind === "Figure") return shape.figure.bones.flatMap((bone) => symbolReferences(bone.art));
    return [];
  });
}

export function timelineReferences(layers: Layer[]): string[] {
  return layers.flatMap((layer) => [
    ...layer.keys.flatMap((key) => symbolReferences(key.shapes)),
    ...timelineReferences(layer.children)
  ]);
}

export function symbolUsage(doc: Document, id: string): number {
  return [...doc.scenes, ...(doc.symbols ?? []).filter((symbol) => symbol.id !== id)]
    .flatMap((timeline) => timelineReferences(timeline.layers)).filter((ref) => ref === id).length;
}

export function canPlaceSymbol(doc: Document, timeline: string, id: string): boolean {
  if (!timeline.startsWith("symbol:")) return true;
  const owner = timeline.slice(7);
  const pending = [id];
  const visited = new Set<string>();
  const symbols = new Map(doc.symbols?.map((symbol) => [symbol.id, symbol]));
  while (pending.length) {
    const next = pending.pop()!;
    if (next === owner) return false;
    if (visited.has(next)) continue;
    visited.add(next);
    pending.push(...timelineReferences(symbols.get(next)?.layers ?? []));
  }
  return true;
}

export function docCreateSymbol(id: string, name: string, kind: SymbolDef["kind"]): Promise<Document> {
  return invoke("doc_create_symbol", { id, name, kind });
}

export function docSetSymbol(id: string, symbolId: string, name: string, kind: SymbolDef["kind"]): Promise<Document> {
  return invoke("doc_set_symbol", { id, symbolId, name, kind });
}

export function docDuplicateSymbol(id: string, symbolId: string): Promise<Document> {
  return invoke("doc_duplicate_symbol", { id, symbolId });
}

export function docDeleteSymbol(id: string, symbolId: string, removeInstances = false): Promise<Document> {
  return invoke("doc_delete_symbol", { id, symbolId, removeInstances });
}

export function docPlaceSymbol(id: string, sceneId: string, layerId: string, frame: number, symbolId: string, origin: Point): Promise<Document> {
  return invoke("doc_place_symbol", { id, sceneId, layerId, frame, symbolId, origin });
}

export function docConvertSymbol(id: string, sceneId: string, layerId: string, frame: number, indices: number[], name: string, kind: SymbolDef["kind"], origin: Point): Promise<Document> {
  return invoke("doc_convert_symbol", { id, sceneId, layerId, frame, indices, name, kind, origin });
}
