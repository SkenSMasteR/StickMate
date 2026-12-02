import type { Document, Keyframe, Layer, Point, Shape, SymbolDef } from "@/lib/document";
import { canPlaceSymbol, symbolReferences, timelineReferences } from "@/lib/symbols";
import type { LibraryClip } from "@/lib/symbols";
import { transformShape } from "../backend";
import type { MockExtension } from "../backend";

export function collectLibrary(doc: Document, shapes: Shape[], keys: Keyframe[]): LibraryClip {
  const ids = new Set([...symbolReferences(shapes), ...keys.flatMap((key) => symbolReferences(key.shapes))]);
  const sounds = new Set(keys.flatMap((key) => key.sound ? [key.sound.sound] : []));
  const visited = new Set<string>();
  const symbols: SymbolDef[] = [];
  const visitLayers = (layers: Layer[]) => layers.forEach((layer) => {
    layer.keys.forEach((key) => { if (key.sound) sounds.add(key.sound.sound); }); visitLayers(layer.children);
  });
  for (const id of ids) {
    if (visited.has(id)) continue;
    visited.add(id);
    const symbol = doc.symbols?.find((symbol) => symbol.id === id);
    if (symbol) {
      symbols.push(structuredClone(symbol));
      timelineReferences(symbol.layers).forEach((id) => ids.add(id));
      visitLayers(symbol.layers);
    }
  }
  return { sourceDocument: doc.id, symbols, sounds: structuredClone(doc.sounds?.filter((sound) => sounds.has(sound.id)) ?? []) };
}

export function importLibrary(doc: Document, clip: LibraryClip, shapes: Shape[], keys: Keyframe[], makeId: (prefix: string) => string, reseed: (layer: Layer) => void): void {
  const same = clip.sourceDocument === doc.id;
  const symbols = new Map(clip.symbols?.map((symbol) => [symbol.id, same ? symbol.id : makeId("y")]));
  const sounds = new Map(clip.sounds?.map((sound) => [sound.id, same ? sound.id : makeId("a")]));
  const remapShapes = (shapes: Shape[]) => shapes.forEach((shape) => {
    if (shape.kind === "Instance") shape.symbol = symbols.get(shape.symbol) ?? shape.symbol;
    if (shape.kind === "Group") { remapShapes(shape.children); remapShapes(shape.clip ?? []); }
    if (shape.kind === "Figure") shape.figure.bones.forEach((bone) => remapShapes(bone.art));
  });
  const remapKeys = (keys: Keyframe[]) => keys.forEach((key) => {
    remapShapes(key.shapes);
    if (key.sound) key.sound.sound = sounds.get(key.sound.sound) ?? key.sound.sound;
  });
  const remapLayers = (layers: Layer[]) => layers.forEach((layer) => { remapKeys(layer.keys); remapLayers(layer.children); });
  for (const source of clip.sounds ?? []) {
    const id = sounds.get(source.id)!;
    if (!doc.sounds?.some((sound) => sound.id === id)) (doc.sounds ??= []).push({ ...structuredClone(source), id });
  }
  for (const source of clip.symbols ?? []) {
    const id = symbols.get(source.id)!;
    if (same && doc.symbols?.some((symbol) => symbol.id === id)) continue;
    const copy = structuredClone(source);
    copy.id = id;
    let count = 1;
    while (doc.symbols?.some((symbol) => symbol.name.toLowerCase() === copy.name.toLowerCase())) copy.name = `${source.name} copy ${count++}`;
    copy.layers.forEach(reseed); remapLayers(copy.layers);
    (doc.symbols ??= []).push(copy);
  }
  remapShapes(shapes); remapKeys(keys);
}

export function validateSymbolEdit(before: Document, next: Document): void {
  for (const symbol of next.symbols ?? []) {
    const old = new Set(timelineReferences(before.symbols?.find((item) => item.id === symbol.id)?.layers ?? []));
    for (const ref of timelineReferences(symbol.layers)) {
      if (!old.has(ref) && !canPlaceSymbol(next, `symbol:${symbol.id}`, ref)) throw new Error("a symbol cannot contain itself");
    }
  }
}

function nameFor(doc: Document, name: string, except?: string): string {
  name = name.trim();
  if (!name || name.length > 512) throw new Error("invalid symbol name");
  if (doc.symbols?.some((symbol) => symbol.id !== except && symbol.name.toLowerCase() === name.toLowerCase())) throw new Error("a symbol with that name already exists");
  return name;
}

function instance(symbol: string, point: Point): Shape {
  return { kind: "Instance", symbol, name: "", visible: true, firstFrame: 0, looping: "loop", matrix: { a: 1, b: 0, c: 0, d: 1, e: point.x, f: point.y } };
}

function removeInstances(layers: Layer[], id: string): void {
  const remove = (shapes: Shape[]): Shape[] => shapes.flatMap((shape): Shape[] => {
    if (shape.kind === "Instance") return shape.symbol === id ? [] : [shape];
    if (shape.kind === "Group") {
      const children = remove(shape.children);
      return children.length ? [{ ...shape, children, clip: shape.clip ? remove(shape.clip) : shape.clip }] : [];
    }
    if (shape.kind === "Figure") return [{ ...shape, figure: { ...shape.figure, bones: shape.figure.bones.map((bone) => ({ ...bone, art: remove(bone.art) })) } }];
    return [shape];
  });
  for (const layer of layers) {
    for (const key of layer.keys) key.shapes = remove(key.shapes);
    removeInstances(layer.children, id);
  }
}

export const handlers: MockExtension = (context) => ({
  doc_create_symbol: (args) => context.edit(args.id as string, (doc) => {
    const name = nameFor(doc, args.name as string);
    (doc.symbols ??= []).push({ id: context.id("y"), name, kind: args.kind as SymbolDef["kind"], layers: [context.newLayer("Layer 1")] });
  }, "create_symbol"),
  doc_set_symbol: (args) => context.edit(args.id as string, (doc) => {
    const name = nameFor(doc, args.name as string, args.symbolId as string);
    const symbol = doc.symbols?.find((symbol) => symbol.id === args.symbolId);
    if (!symbol) throw new Error("unknown symbol");
    symbol.name = name; symbol.kind = args.kind as SymbolDef["kind"];
  }, "set_symbol"),
  doc_duplicate_symbol: (args) => context.edit(args.id as string, (doc) => {
    const source = doc.symbols?.find((symbol) => symbol.id === args.symbolId);
    if (!source) throw new Error("unknown symbol");
    const copy = structuredClone(source);
    let count = 1;
    let name = `${source.name} copy`;
    while (doc.symbols?.some((symbol) => symbol.name.toLowerCase() === name.toLowerCase())) name = `${source.name} copy ${++count}`;
    copy.id = context.id("y"); copy.name = name;
    copy.layers.forEach(context.reseedLayer);
    doc.symbols!.push(copy);
  }, "duplicate_symbol"),
  doc_delete_symbol: (args) => context.edit(args.id as string, (doc) => {
    if (!doc.symbols?.some((symbol) => symbol.id === args.symbolId)) throw new Error("unknown symbol");
    const timelines = [...doc.scenes, ...doc.symbols.filter((symbol) => symbol.id !== args.symbolId)];
    if (!args.removeInstances && timelines.some((timeline) => timelineReferences(timeline.layers).includes(args.symbolId as string))) throw new Error("symbol is in use");
    doc.symbols = doc.symbols.filter((symbol) => symbol.id !== args.symbolId);
    timelines.forEach((timeline) => removeInstances(timeline.layers, args.symbolId as string));
  }, "delete_symbol"),
  doc_place_symbol: (args) => context.edit(args.id as string, (doc) => {
    if (!doc.symbols?.some((symbol) => symbol.id === args.symbolId)) throw new Error("unknown symbol");
    const target = context.layer(doc, args.sceneId as string, args.layerId as string);
    context.writable(target);
    target.keys[context.keyAt(target, args.frame as number)].shapes.push(instance(args.symbolId as string, args.origin as Point));
  }, "place_symbol"),
  doc_convert_symbol: (args) => context.edit(args.id as string, (doc) => {
    const name = nameFor(doc, args.name as string);
    const target = context.layer(doc, args.sceneId as string, args.layerId as string);
    context.writable(target);
    const shapes = target.keys[context.keyAt(target, args.frame as number)].shapes;
    const indices = [...new Set(args.indices as number[])].sort((a, b) => a - b);
    if (!indices.length || indices.some((index) => index >= shapes.length || index < 0)) throw new Error("unknown shape");
    const point = args.origin as Point;
    const layer = context.newLayer("Layer 1");
    layer.keys[0].shapes = indices.map((index) => transformShape(shapes[index], { a: 1, b: 0, c: 0, d: 1, e: -point.x, f: -point.y }, 1, 1, 0));
    const id = context.id("y");
    for (const index of [...indices].reverse()) shapes.splice(index, 1);
    shapes.splice(indices[0], 0, instance(id, point));
    (doc.symbols ??= []).push({ id, name, kind: args.kind as SymbolDef["kind"], layers: [layer] });
  }, "convert_symbol")
});
