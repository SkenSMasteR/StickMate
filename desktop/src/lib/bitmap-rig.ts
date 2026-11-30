import { figurePlaces, type Figure, type Point, type Shape } from './document';

export interface RigSegment { start: Point; end: Point; parent: number | null }

export function skeleton(segments: RigSegment[]): Figure {
  const figure: Figure = { x: 0, y: 0, rotation: 0, bones: [] };
  for (const segment of segments) {
    const parent = segment.parent === null ? undefined : figurePlaces(figure)[segment.parent];
    const angle = Math.atan2(segment.end.y - segment.start.y, segment.end.x - segment.start.x);
    figure.bones.push({ parent: parent ? segment.parent : null,
      anchor: parent ? { x: 0, y: 0 } : segment.start,
      length: Math.hypot(segment.end.x - segment.start.x, segment.end.y - segment.start.y),
      twist: (angle - (parent?.angle ?? 0)) * 180 / Math.PI,
      width: 0, color: '#00000000', art: [] });
    // Root anchors are expressed in the bone's rotated coordinate system.
    if (!parent) figure.bones[figure.bones.length - 1].anchor = {
      x: segment.start.x * Math.cos(angle) + segment.start.y * Math.sin(angle),
      y: -segment.start.x * Math.sin(angle) + segment.start.y * Math.cos(angle)
    };
  }
  return figure;
}

export function nearestBone(point: Point, segments: RigSegment[]): number {
  let best = -1, distance = Infinity;
  segments.forEach(({ start, end }, index) => {
    const dx = end.x - start.x, dy = end.y - start.y;
    const t = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy || 1)));
    const d = (point.x - start.x - t * dx) ** 2 + (point.y - start.y - t * dy) ** 2;
    if (d < distance) { distance = d; best = index; }
  });
  return best;
}

// Bake disjoint transparent cutouts into ordinary bone artwork, preserving native save,
// tween and export support without introducing a separate rendering format.
export async function bindBitmap(bitmap: Extract<Shape, { kind: 'Bitmap' }>, segments: RigSegment[]): Promise<Shape> {
  if (!segments.length || segments.length > 64) throw new Error('Draw between 1 and 64 bones.');
  const image = new Image();
  await new Promise<void>((resolve, reject) => { image.onload = () => resolve(); image.onerror = () => reject(new Error('Could not load the PNG.')); image.src = bitmap.source; });
  const scale = Math.min(1, 2048 / Math.max(image.naturalWidth, image.naturalHeight));
  const w = Math.max(1, Math.round(image.naturalWidth * scale)), h = Math.max(1, Math.round(image.naturalHeight * scale));
  const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d'); if (!ctx) throw new Error('Image processing is unavailable.');
  ctx.drawImage(image, 0, 0, w, h);
  const pixels = ctx.getImageData(0, 0, w, h);
  const owners = new Uint8Array(w * h);
  const m = bitmap.matrix ?? { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const offset = (y * w + x) * 4; if (!pixels.data[offset + 3]) continue;
    const px = bitmap.x + (x + .5) / w * bitmap.w, py = bitmap.y + (y + .5) / h * bitmap.h;
    const bone = nearestBone({ x: m.a * px + m.c * py + m.e, y: m.b * px + m.d * py + m.f }, segments);
    owners[y * w + x] = bone;
  }
  const figure = skeleton(segments), places = figurePlaces(figure);
  figure.bones.forEach((bone, i) => {
    const mask = ctx.createImageData(w, h);
    for (let pixel = 0; pixel < w * h; pixel++) {
      if (owners[pixel] === i) mask.data.set(pixels.data.subarray(pixel * 4, pixel * 4 + 4), pixel * 4);
    }
    ctx.putImageData(mask, 0, 0);
    const p = places[i], c = Math.cos(p.angle), s = Math.sin(p.angle);
    bone.art = [{ ...bitmap, source: canvas.toDataURL('image/png'), matrix: {
      a: c * m.a + s * m.b, b: -s * m.a + c * m.b,
      c: c * m.c + s * m.d, d: -s * m.c + c * m.d,
      e: c * (m.e - p.base.x) + s * (m.f - p.base.y),
      f: -s * (m.e - p.base.x) + c * (m.f - p.base.y)
    } }];
  });
  return { kind: 'Figure', figure };
}

