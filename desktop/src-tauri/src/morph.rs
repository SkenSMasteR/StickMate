use serde::{Deserialize, Serialize};

use crate::document::{Document, Point, Shape};
use crate::path::{flatten_path, PathNode};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MorphCurve {
    pub control_a: Point,
    pub control_b: Point,
    pub anchor_a: Point,
    pub anchor_b: Point,
    pub line: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MorphSegment {
    pub start_a: Point,
    pub start_b: Point,
    pub curves: Vec<MorphCurve>,
    pub strokes: [i32; 2],
    pub fills: [i32; 2],
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MorphHint {
    pub start: Point,
    pub end: Point,
    pub key: i32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MorphSource {
    pub segments: Vec<MorphSegment>,
    pub hints: Vec<MorphHint>,
    pub mapping: String,
    pub acceleration: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MorphTween {
    pub start: Vec<Shape>,
    pub end: Vec<Shape>,
    pub source_start: Vec<Shape>,
    pub source_end: Vec<Shape>,
    pub source: Option<MorphSource>,
}

fn lerp(a: Point, b: Point, t: f64) -> Point {
    Point { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

fn distance(a: Point, b: Point) -> f64 {
    (a.x - b.x).powi(2) + (a.y - b.y).powi(2)
}

pub fn curve_nodes(start: Point, curves: &[MorphCurve], end: bool) -> (Vec<PathNode>, bool) {
    let mut nodes = vec![PathNode { point: start, handle_in: None, handle_out: None }];
    for curve in curves {
        let point = if end { curve.anchor_b } else { curve.anchor_a };
        let control = if end { curve.control_b } else { curve.control_a };
        let last = nodes.last_mut().unwrap();
        let handle_in = if curve.line { None } else {
            last.handle_out = Some(lerp(last.point, control, 2.0 / 3.0));
            Some(lerp(point, control, 2.0 / 3.0))
        };
        nodes.push(PathNode { point, handle_in, handle_out: None });
    }
    let closed = nodes.len() > 2 && distance(nodes[0].point, nodes.last().unwrap().point) < 1e-8;
    if closed {
        nodes[0].handle_in = nodes.pop().unwrap().handle_in;
    }
    (nodes, closed)
}

fn path(shape: &Shape) -> Option<(&[PathNode], bool)> {
    match shape { Shape::Path { nodes, closed, .. } if nodes.len() > 1 => Some((nodes, *closed)), _ => None }
}

fn geometry_cost(a: &[PathNode], b: &[PathNode], closed: bool) -> f64 {
    let sample = |nodes: &[PathNode]| {
        let points = flatten_path(nodes, closed);
        let stride = (points.len() / 64).max(1);
        points.into_iter().step_by(stride).collect::<Vec<_>>()
    };
    let points = sample(a);
    let other = sample(b);
    points.iter().map(|point| other.iter().map(|other| distance(*point, *other)).fold(f64::INFINITY, f64::min)).sum::<f64>() / points.len() as f64
        + other.iter().map(|point| points.iter().map(|other| distance(*point, *other)).fold(f64::INFINITY, f64::min)).sum::<f64>() / other.len() as f64
}

fn styled(nodes: Vec<PathNode>, closed: bool, prototypes: &[Shape]) -> Option<Shape> {
    let prototype = prototypes.iter().filter_map(|shape| {
        let (other, other_closed) = path(shape)?;
        (other_closed == closed).then(|| (geometry_cost(&nodes, other, closed), shape))
    }).min_by(|a, b| a.0.total_cmp(&b.0))?.1;
    let Shape::Path { fill, stroke, width, gradient, stroke_style, .. } = prototype else { return None; };
    Some(Shape::Path { stroke_style: stroke_style.clone(), nodes, closed, fill: fill.clone(), stroke: stroke.clone(), width: *width, gradient: gradient.clone() })
}

pub fn from_source(source: MorphSource, start: &[Shape], end: &[Shape]) -> Option<MorphTween> {
    if source.segments.is_empty() || source.segments.len() > 256 || source.segments.iter().any(|segment| segment.curves.is_empty() || segment.curves.len() > 1024) { return None; }
    let mut a = Vec::new();
    let mut b = Vec::new();
    for segment in &source.segments {
        let (nodes, closed) = curve_nodes(segment.start_a, &segment.curves, false);
        let (other, other_closed) = curve_nodes(segment.start_b, &segment.curves, true);
        if nodes.len() < 2 || nodes.len() != other.len() || closed != other_closed { return None; }
        a.push(styled(nodes, closed, start)?);
        b.push(styled(other, closed, end)?);
    }
    Some(MorphTween { start: a, end: b, source_start: start.to_vec(), source_end: end.to_vec(), source: Some(source) })
}

fn split_longest(nodes: &mut Vec<PathNode>, closed: bool) {
    let count = nodes.len() - usize::from(!closed);
    let index = (0..count).max_by(|a, b| {
        let length = |i: usize| {
            let a = &nodes[i];
            let b = &nodes[(i + 1) % nodes.len()];
            distance(a.point, a.handle_out.unwrap_or(a.point)).sqrt()
                + distance(a.handle_out.unwrap_or(a.point), b.handle_in.unwrap_or(b.point)).sqrt()
                + distance(b.handle_in.unwrap_or(b.point), b.point).sqrt()
        };
        length(*a).total_cmp(&length(*b))
    }).unwrap();
    split_segment(nodes, index, 0.5);
}

fn split_segment(nodes: &mut Vec<PathNode>, index: usize, amount: f64) {
    let next = (index + 1) % nodes.len();
    let a = nodes[index].clone();
    let b = nodes[next].clone();
    let straight = a.handle_out.is_none() && b.handle_in.is_none();
    let one = a.handle_out.unwrap_or(if straight { lerp(a.point, b.point, 1.0 / 3.0) } else { a.point });
    let two = b.handle_in.unwrap_or(if straight { lerp(a.point, b.point, 2.0 / 3.0) } else { b.point });
    let p = lerp(a.point, one, amount);
    let q = lerp(one, two, amount);
    let r = lerp(two, b.point, amount);
    let s = lerp(p, q, amount);
    let t = lerp(q, r, amount);
    nodes[index].handle_out = (!straight).then_some(p);
    nodes[next].handle_in = (!straight).then_some(r);
    nodes.insert(index + 1, PathNode { point: lerp(s, t, amount), handle_in: (!straight).then_some(s), handle_out: (!straight).then_some(t) });
}

fn split_to_match(nodes: &mut Vec<PathNode>, other: &[PathNode], closed: bool) {
    let target = other.iter().max_by(|a, b| {
        let nearest = |point: Point| nodes.iter().map(|node| distance(point, node.point)).fold(f64::INFINITY, f64::min);
        nearest(a.point).total_cmp(&nearest(b.point))
    }).unwrap().point;
    let mut best = (f64::INFINITY, 0, 0.5);
    for index in 0..nodes.len() - usize::from(!closed) {
        let a = &nodes[index];
        let b = &nodes[(index + 1) % nodes.len()];
        if a.handle_out.is_none() && b.handle_in.is_none() {
            let span = distance(a.point, b.point);
            let t = if span > 1e-8 { (((target.x - a.point.x) * (b.point.x - a.point.x) + (target.y - a.point.y) * (b.point.y - a.point.y)) / span).clamp(0.01, 0.99) } else { 0.5 };
            let score = distance(target, lerp(a.point, b.point, t));
            if score < best.0 { best = (score, index, t); }
        } else {
            for sample in 1..32 {
                let t = sample as f64 / 32.0;
                let p = lerp(a.point, a.handle_out.unwrap_or(a.point), t);
                let q = lerp(a.handle_out.unwrap_or(a.point), b.handle_in.unwrap_or(b.point), t);
                let r = lerp(b.handle_in.unwrap_or(b.point), b.point, t);
                let score = distance(target, lerp(lerp(p, q, t), lerp(q, r, t), t));
                if score < best.0 { best = (score, index, t); }
            }
        }
    }
    if best.0.is_finite() { split_segment(nodes, best.1, best.2); } else { split_longest(nodes, closed); }
}

fn align(a: &[PathNode], b: &mut Vec<PathNode>, closed: bool) {
    let mut best = b.clone();
    let mut cost = f64::INFINITY;
    for reverse in [false, true] {
        let mut candidate = b.clone();
        if reverse {
            candidate.reverse();
            for node in &mut candidate { std::mem::swap(&mut node.handle_in, &mut node.handle_out); }
        }
        for _ in 0..if closed { b.len() } else { 1 } {
            let score: f64 = a.iter().zip(&candidate).map(|(a, b)| distance(a.point, b.point)).sum();
            if score < cost { cost = score; best = candidate.clone(); }
            candidate.rotate_left(1);
        }
    }
    *b = best;
}

pub fn prepare(start: &[Shape], end: &[Shape]) -> Option<MorphTween> {
    if start.is_empty() || start.len() != end.len() || start.len() > 256 { return None; }
    let mut a = start.to_vec();
    let mut b = Vec::new();
    let mut available: Vec<_> = end.iter().collect();
    for shape in &mut a {
        let (nodes, closed) = path(shape)?;
        let index = available.iter().enumerate().filter_map(|(index, shape)| {
            let (other, other_closed) = path(shape)?;
            (closed == other_closed).then(|| (index, geometry_cost(nodes, other, closed)))
        }).min_by(|a, b| a.1.total_cmp(&b.1))?.0;
        let mut other = available.remove(index).clone();
        let Shape::Path { nodes: a_nodes, .. } = shape else { return None; };
        let Shape::Path { nodes: b_nodes, stroke_style, .. } = &mut other else { return None; };
        if a_nodes.len().max(b_nodes.len()) > 1024 { return None; }
        while a_nodes.len() < b_nodes.len() { split_to_match(a_nodes, b_nodes, closed); }
        while b_nodes.len() < a_nodes.len() { split_to_match(b_nodes, a_nodes, closed); }
        if stroke_style.as_ref().map_or(true, |style| style.widths.is_empty()) { align(a_nodes, b_nodes, closed); }
        b.push(other);
    }
    Some(MorphTween { start: a, end: b, source_start: start.to_vec(), source_end: end.to_vec(), source: None })
}

pub fn refresh(doc: &mut Document) {
    fn stale(items: &[crate::document::Layer]) -> bool {
        items.iter().any(|layer| stale(&layer.children) || layer.keys.iter().enumerate().any(|(index, key)| {
            let Some(morph) = &key.morph else { return false; };
            match layer.keys.get(index + 1) {
                Some(next) => !key.tween || morph.source_start != key.shapes || morph.source_end != next.shapes,
                None => true,
            }
        }))
    }
    fn layers(items: &mut [crate::document::Layer]) {
        for layer in items {
            layers(&mut layer.children);
            for index in 0..layer.keys.len() {
                let (before, after) = layer.keys.split_at_mut(index + 1);
                let key = &mut before[index];
                let Some(next) = after.first() else { key.morph = None; continue; };
                if !key.tween { key.morph = None; continue; }
                if let Some(morph) = &key.morph {
                    if morph.source_start != key.shapes || morph.source_end != next.shapes {
                        key.morph = prepare(&key.shapes, &next.shapes);
                    }
                }
            }
        }
    }
    for scene in &mut doc.scenes { layers(&mut scene.layers); }
    if doc.symbols.iter().any(|symbol| stale(&symbol.layers)) {
        for symbol in &mut doc.symbols {
            if stale(&symbol.layers) { layers(&mut symbol.layers); }
        }
    }
}

pub fn export_source(morph: &MorphTween) -> MorphSource {
    if let Some(source) = &morph.source { return source.clone(); }
    fn split(p: [Point; 4]) -> ([Point; 4], [Point; 4]) {
        let a = lerp(p[0], p[1], 0.5);
        let b = lerp(p[1], p[2], 0.5);
        let c = lerp(p[2], p[3], 0.5);
        let d = lerp(a, b, 0.5);
        let e = lerp(b, c, 0.5);
        let f = lerp(d, e, 0.5);
        ([p[0], a, d, f], [f, e, c, p[3]])
    }
    fn curves(a: [Point; 4], b: [Point; 4], depth: u8, out: &mut Vec<MorphCurve>) {
        let control = |p: [Point; 4]| {
            let q = Point { x: (3.0 * p[1].x - p[0].x) / 2.0, y: (3.0 * p[1].y - p[0].y) / 2.0 };
            let r = Point { x: (3.0 * p[2].x - p[3].x) / 2.0, y: (3.0 * p[2].y - p[3].y) / 2.0 };
            (lerp(q, r, 0.5), distance(q, r))
        };
        let (qa, ea) = control(a);
        let (qb, eb) = control(b);
        if depth < 8 && ea.max(eb) > 0.01 {
            let (al, ar) = split(a);
            let (bl, br) = split(b);
            curves(al, bl, depth + 1, out);
            curves(ar, br, depth + 1, out);
        } else {
            out.push(MorphCurve { control_a: qa, control_b: qb, anchor_a: a[3], anchor_b: b[3], line: false });
        }
    }
    let mut segments = Vec::new();
    let mut fills = Vec::new();
    let mut strokes = Vec::new();
    for (a, b) in morph.start.iter().zip(&morph.end) {
        let (Shape::Path { stroke_style: _, nodes: a, closed, fill: af, stroke: ast, width: aw, gradient: ag }, Shape::Path { nodes: b, fill: bf, stroke: bst, width: bw, gradient: bg, .. }) = (a, b) else { continue; };
        let mut indexes = [-1; 4];
        for (side, (fill, stroke, width, gradient)) in [(af, ast, aw, ag), (bf, bst, bw, bg)].into_iter().enumerate() {
            if fill != "none" || gradient.is_some() {
                let style = (fill.clone(), gradient.clone());
                let index = fills.iter().position(|other| *other == style).unwrap_or_else(|| { fills.push(style); fills.len() - 1 });
                indexes[side + 2] = index as i32;
            }
            if stroke != "none" && *width > 0.0 {
                let style = (stroke.clone(), *width);
                let index = strokes.iter().position(|other| *other == style).unwrap_or_else(|| { strokes.push(style); strokes.len() - 1 });
                indexes[side] = index as i32;
            }
        }
        let mut mapped = Vec::new();
        for index in 0..a.len() - usize::from(!closed) {
            let next = (index + 1) % a.len();
            if a[index].handle_out.is_none() && a[next].handle_in.is_none() && b[index].handle_out.is_none() && b[next].handle_in.is_none() {
                mapped.push(MorphCurve { control_a: lerp(a[index].point, a[next].point, 0.5), control_b: lerp(b[index].point, b[next].point, 0.5), anchor_a: a[next].point, anchor_b: b[next].point, line: true });
            } else {
                let cubic = |nodes: &[PathNode]| [nodes[index].point, nodes[index].handle_out.unwrap_or(nodes[index].point), nodes[next].handle_in.unwrap_or(nodes[next].point), nodes[next].point];
                curves(cubic(a), cubic(b), 0, &mut mapped);
            }
        }
        segments.push(MorphSegment { start_a: a[0].point, start_b: b[0].point, curves: mapped, strokes: [indexes[0], indexes[1]], fills: [indexes[2], indexes[3]] });
    }
    MorphSource { segments, hints: Vec::new(), mapping: "distributive".to_string(), acceleration: 0.0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shape(points: &[(f64, f64)], closed: bool) -> Shape {
        Shape::Path { stroke_style: None, nodes: points.iter().map(|&(x, y)| PathNode { point: Point { x, y }, handle_in: None, handle_out: None }).collect(), closed, fill: "#ff0000".into(), stroke: "none".into(), width: 0.0, gradient: None }
    }

    #[test]
    fn different_vertex_counts_keep_endpoints_and_align_closed_contours() {
        let a = shape(&[(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 10.0)], true);
        let b = shape(&[(10.0, 10.0), (10.0, 0.0), (5.0, 0.0), (0.0, 0.0), (0.0, 10.0)], true);
        let tween = prepare(&[a.clone()], &[b.clone()]).unwrap();
        let (start, _) = path(&tween.start[0]).unwrap();
        let (end, _) = path(&tween.end[0]).unwrap();
        assert_eq!(start.len(), 5);
        assert!(start.iter().zip(end).all(|(a, b)| distance(a.point, b.point) < 1e-8));
        assert_eq!(tween.source_start, vec![a]);
        assert_eq!(tween.source_end, vec![b]);
    }

    #[test]
    fn subdivision_keeps_cubic_curves_exact() {
        let mut nodes = vec![PathNode { point: Point { x: 0.0, y: 0.0 }, handle_in: None, handle_out: Some(Point { x: 0.0, y: 20.0 }) }, PathNode { point: Point { x: 20.0, y: 0.0 }, handle_in: Some(Point { x: 20.0, y: 20.0 }), handle_out: None }];
        split_longest(&mut nodes, false);
        assert_eq!(nodes[1].point, Point { x: 10.0, y: 15.0 });
        assert_eq!(nodes[0].handle_out, Some(Point { x: 0.0, y: 10.0 }));
        assert_eq!(nodes[2].handle_in, Some(Point { x: 20.0, y: 10.0 }));
    }

    #[test]
    fn asymmetric_profiles_keep_their_endpoint_direction() {
        let a = shape(&[(0.0,0.0),(20.0,0.0)],false);
        let mut b = shape(&[(20.0,10.0),(0.0,10.0)],false);
        if let Shape::Path { stroke_style, .. } = &mut b {
            *stroke_style = Some(crate::stroke::StrokeStyle { widths: vec![crate::stroke::WidthMarker {position:0.0,left:0.0,right:0.5,corner:true},crate::stroke::WidthMarker {position:1.0,left:1.0,right:0.0,corner:true}], ..Default::default() });
        }
        let tween=prepare(&[a],&[b.clone()]).unwrap();
        assert_eq!(tween.end,vec![b]);
    }

    #[test]
    fn explicit_mapping_is_not_reordered_by_nearest_vertex() {
        let start = shape(&[(0.0, 0.0), (20.0, 0.0)], false);
        let end = shape(&[(0.0, 20.0), (20.0, 20.0)], false);
        let source = MorphSource { segments: vec![MorphSegment { start_a: Point { x: 20.0, y: 0.0 }, start_b: Point { x: 0.0, y: 20.0 }, curves: vec![MorphCurve { control_a: Point { x: 10.0, y: 0.0 }, control_b: Point { x: 10.0, y: 20.0 }, anchor_a: Point { x: 0.0, y: 0.0 }, anchor_b: Point { x: 20.0, y: 20.0 }, line: true }], strokes: [0, 0], fills: [-1, -1] }], hints: Vec::new(), mapping: "angular".into(), acceleration: 0.0 };
        let tween = from_source(source.clone(), &[start], &[end]).unwrap();
        assert_eq!(path(&tween.start[0]).unwrap().0[0].point.x, 20.0);
        assert_eq!(path(&tween.end[0]).unwrap().0[0].point.x, 0.0);
        assert_eq!(export_source(&tween), source);
    }

    #[test]
    fn exported_curves_keep_correspondence_after_subdivision() {
        let a = shape(&[(0.0, 0.0), (20.0, 0.0)], false);
        let mut b = a.clone();
        if let Shape::Path { nodes, .. } = &mut b { nodes[0].handle_out = Some(Point { x: 0.0, y: 40.0 }); }
        let tween = prepare(&[a], &[b]).unwrap();
        let source = export_source(&tween);
        let imported = from_source(source, &tween.start, &tween.end).unwrap();
        assert!(path(&imported.start[0]).unwrap().0.len() > 2);
        assert!(geometry_cost(path(&tween.end[0]).unwrap().0, path(&imported.end[0]).unwrap().0, false) < 1.0);
    }
}
