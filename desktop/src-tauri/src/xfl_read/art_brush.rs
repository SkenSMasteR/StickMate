use std::collections::{HashMap, HashSet};

use crate::document::{apply_affine, Affine, Point};
use crate::path::{flatten_path, PathNode};
use crate::stroke::{width_at, WidthMarker};

use super::{build_with_depth, child, named, Element};

const FILE_LIMIT: usize = 512 * 1024;
const SVG_LIMIT: usize = 32 * 1024;
const PATH_LIMIT: usize = 256;
const POINT_LIMIT: usize = 8192;

enum Scale {
    Proportional,
    Stretch,
    Guides(f64, f64),
}

pub(super) struct Brush {
    contours: Vec<Vec<Point>>,
    length: f64,
    width: f64,
    scale: Scale,
}

pub(super) fn library(root: &Element, members: &[(String, Vec<u8>)]) -> HashMap<usize, Brush> {
    let mut brushes = HashMap::new();
    let Some(definitions) = child(root, "brushdefinitions") else { return brushes; };
    for include in named(definitions, "Include").into_iter().take(8) {
        let Some(href) = include.attr("href") else { continue; };
        let Some(xml) = crate::fla::member_bytes(members, href).filter(|body| body.len() <= FILE_LIMIT) else { continue; };
        let Ok(text) = std::str::from_utf8(&xml) else { continue; };
        let Ok(file) = build_with_depth(text, 24) else { continue; };
        if file.name != "paintbrushdefinitions" { continue; }
        for definition in named(&file, "paintbrushdefinition").into_iter().take(256) {
            let Some(id) = definition.attr("index").and_then(|value| value.parse().ok()) else { continue; };
            let Some(brush) = definition.attr("brushParam").and_then(Brush::parse) else { continue; };
            brushes.insert(id, brush);
        }
    }
    brushes
}

impl Brush {
    fn parse(params: &str) -> Option<Self> {
        let fields: serde_json::Value = serde_json::from_str(params).ok()?;
        let get = |name: &str| fields.get(name).and_then(serde_json::Value::as_str);
        if get("FlashPaintBrushType")? != "ArtBrush" { return None; }
        let scale = match get("scaleOptionm").unwrap_or("0") {
            "0" => Scale::Proportional,
            "1" => Scale::Stretch,
            "2" => {
                let start = get("leftEdgePercentage").unwrap_or("0").parse::<f64>().ok()? / 100.0;
                let end = get("rightEdgePercentage").unwrap_or("100").parse::<f64>().ok()? / 100.0;
                if !(0.0..end).contains(&start) || !(0.0..=1.0).contains(&end) { return None; }
                Scale::Guides(start, end)
            }
            _ => return None,
        };
        let direction = get("artDirection").unwrap_or("0");
        if !matches!(direction, "0" | "1" | "2" | "3") { return None; }
        let svg = get("svgData").filter(|svg| svg.len() <= SVG_LIMIT).and_then(|svg| build_with_depth(svg, 24).ok())?;
        if svg.name != "svg" { return None; }
        let [x, y, w, h] = numbers(svg.attr("viewBox")?)?.try_into().ok()?;
        if !(0.0..=1e6).contains(&w) || !(0.0..=1e6).contains(&h) || w < 1e-6 || h < 1e-6 { return None; }
        let mut templates = HashMap::new();
        index_elements(&svg, &mut templates, 0)?;
        let mut contours = Vec::new();
        let mut remaining = 1024;
        read_art(&svg, Affine::default(), &templates, &mut HashSet::new(), &mut contours, &mut remaining, 0)?;
        if contours.is_empty() { return None; }
        let (length, width) = if matches!(direction, "0" | "1") { (w, h) } else { (h, w) };
        let flip = get("flipArt") == Some("true");
        for point in contours.iter_mut().flatten() {
            let (u, v) = match direction {
                "0" => (point.x - x, point.y - y - h / 2.0),
                "1" => (x + w - point.x, y + h / 2.0 - point.y),
                "2" => (point.y - y, x + w / 2.0 - point.x),
                _ => (y + h - point.y, point.x - x - w / 2.0),
            };
            if !u.is_finite() || !v.is_finite() || u.abs() > length * 2.0 || v.abs() > width * 2.0 { return None; }
            *point = Point { x: (u / length).clamp(0.0, 1.0), y: if flip { -v } else { v } };
        }
        Some(Self { contours, length, width, scale })
    }

    pub(super) fn map(&self, stroke: &[PathNode], closed: bool, width: f64, widths: &[WidthMarker], miter: f64) -> Option<Vec<Vec<PathNode>>> {
        if stroke.len() > PATH_LIMIT || width <= 0.0 || !width.is_finite() { return None; }
        let mut center = flatten_path(stroke, closed);
        center.dedup_by(|a, b| distance(*a, *b) <= 1e-8);
        let mut arc = vec![0.0];
        let mut tangents = Vec::new();
        for pair in center.windows(2) {
            let span = distance(pair[0], pair[1]);
            arc.push(arc.last()? + span);
            tangents.push(Point { x: (pair[1].x - pair[0].x) / span, y: (pair[1].y - pair[0].y) / span });
        }
        let total = *arc.last()?;
        if total <= 1e-8 || !total.is_finite() { return None; }
        let normal = |tangent: Point| Point { x: -tangent.y, y: tangent.x };
        let mut normals = vec![normal(*tangents.first()?)];
        for pair in tangents.windows(2) {
            let (a, b) = (normal(pair[0]), normal(pair[1]));
            let denominator = 1.0 + a.x * b.x + a.y * b.y;
            let sum = Point { x: a.x + b.x, y: a.y + b.y };
            let size = sum.x.hypot(sum.y);
            normals.push(if size > 1e-8 {
                let scale = (1.0 / denominator.max(1e-8)).min(miter.min(8.0) / size);
                Point { x: sum.x * scale, y: sum.y * scale }
            } else { b });
        }
        normals.push(normal(*tangents.last()?));
        if closed {
            let a = normals[0];
            let b = *normals.last()?;
            let length = (a.x + b.x).hypot(a.y + b.y);
            if length > 1e-8 {
                let seam = Point { x: (a.x + b.x) / length, y: (a.y + b.y) / length };
                *normals.first_mut()? = seam;
                *normals.last_mut()? = seam;
            }
        }
        let lateral_scale = if matches!(self.scale, Scale::Proportional) { total / self.length } else { width / self.width };
        let source_length = self.length * lateral_scale;
        let (start, end, a, b) = match self.scale {
            Scale::Guides(start, end) => {
                let caps = source_length * (start + 1.0 - end);
                let cap_scale = if caps > 0.0 { (total / caps).min(1.0) } else { 1.0 };
                (start, end, source_length * start * cap_scale, total - source_length * (1.0 - end) * cap_scale)
            }
            _ => (0.0, 1.0, 0.0, total),
        };
        let along = |u: f64| {
            if u < start { u * a / start }
            else if u > end { b + (u - end) * (total - b) / (1.0 - end) }
            else { a + (u - start) * (b - a) / (end - start) }
        };
        let project = |distance: f64, lateral: f64| {
            let index = arc.partition_point(|value| *value <= distance).saturating_sub(1).min(center.len() - 2);
            let t = ((distance - arc[index]) / (arc[index + 1] - arc[index])).clamp(0.0, 1.0);
            let point = lerp(center[index], center[index + 1], t);
            let normal = lerp(normals[index], normals[index + 1], t);
            let width = width_at(widths, distance / total, lateral >= 0.0) * 2.0;
            let offset = lateral * lateral_scale * width;
            PathNode { point: Point { x: point.x + normal.x * offset, y: point.y + normal.y * offset }, handle_in: None, handle_out: None }
        };
        let mut result = Vec::new();
        let mut count = 0;
        for contour in &self.contours {
            let mut nodes = Vec::new();
            for (&left, &right) in contour.iter().zip(contour.iter().cycle().skip(1)) {
                let mut cuts = vec![0.0, 1.0];
                if left.x != right.x {
                    for guide in [start, end] {
                        let t = (guide - left.x) / (right.x - left.x);
                        if t > 0.0 && t < 1.0 { cuts.push(t); }
                    }
                }
                cuts.sort_by(f64::total_cmp);
                for part in cuts.windows(2) {
                    let from = lerp(left, right, part[0]);
                    let to = lerp(left, right, part[1]);
                    let from_d = along(from.x);
                    let to_d = along(to.x);
                    nodes.push(project(from_d, from.y));
                    let i = arc.partition_point(|d| *d <= from_d.min(to_d));
                    let j = arc.partition_point(|d| *d < from_d.max(to_d));
                    if i < j {
                        let mut push = |d: f64| {
                            let t = (d - from_d) / (to_d - from_d);
                            nodes.push(project(d, from.y + (to.y - from.y) * t));
                        };
                        if from_d < to_d { arc[i..j].iter().copied().for_each(&mut push); }
                        else { arc[i..j].iter().rev().copied().for_each(&mut push); }
                    }
                    if count + nodes.len() > POINT_LIMIT { return None; }
                }
            }
            nodes.dedup_by(|a, b| distance(a.point, b.point) <= 1e-8);
            if nodes.len() > 1 && distance(nodes[0].point, nodes.last()?.point) <= 1e-8 { nodes.pop(); }
            if nodes.len() >= 3 {
                count += nodes.len();
                result.push(nodes);
            }
        }
        (!result.is_empty()).then_some(result)
    }
}

fn distance(a: Point, b: Point) -> f64 {
    (a.x - b.x).hypot(a.y - b.y)
}

fn lerp(a: Point, b: Point, t: f64) -> Point {
    Point { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

fn index_elements<'a>(el: &'a Element, out: &mut HashMap<&'a str, &'a Element>, depth: usize) -> Option<()> {
    if depth > 24 { return None; }
    if let Some(id) = el.attr("id") {
        if out.insert(id, el).is_some() { return None; }
    }
    for child in &el.children { index_elements(child, out, depth + 1)?; }
    Some(())
}

fn read_art<'a>(el: &'a Element, parent: Affine, templates: &HashMap<&str, &'a Element>, chain: &mut HashSet<&'a str>, out: &mut Vec<Vec<Point>>, remaining: &mut usize, depth: usize) -> Option<()> {
    if depth > 24 || out.len() >= 16 { return None; }
    *remaining = remaining.checked_sub(1)?;
    for attr in ["style", "clip-path", "mask", "filter", "fill-opacity", "opacity"] {
        if el.attr(attr).is_some() { return None; }
    }
    if el.attr("fill").is_some_and(|fill| !matches!(fill, "#000000" | "#000" | "black")) || el.attr("stroke").is_some_and(|stroke| stroke != "none") {
        return None;
    }
    let mut matrix = parent;
    if let Some(transform) = el.attr("transform") {
        let values = transform.trim().strip_prefix("matrix(")?.strip_suffix(')')?;
        let [a, b, c, d, e, f] = numbers(values)?.try_into().ok()?;
        matrix = crate::xfl::compose(&parent, &Affine { a, b, c, d, e, f });
    }
    match el.name.as_str() {
        "defs" => (),
        "svg" | "g" => {
            for item in &el.children { read_art(item, matrix, templates, chain, out, remaining, depth + 1)?; }
        }
        "use" => {
            let id = el.attr("href")?.strip_prefix('#')?;
            if !chain.insert(id) { return None; }
            let offset = Affine { e: el.number("x", 0.0), f: el.number("y", 0.0), ..Affine::default() };
            read_art(templates.get(id)?, crate::xfl::compose(&matrix, &offset), templates, chain, out, remaining, depth + 1)?;
            chain.remove(id);
        }
        "path" => {
            let mut nodes = path(el.attr("d")?)?;
            for node in &mut nodes {
                node.point = apply_affine(&matrix, &node.point);
                node.handle_in = node.handle_in.map(|point| apply_affine(&matrix, &point));
                node.handle_out = node.handle_out.map(|point| apply_affine(&matrix, &point));
            }
            let mut points = flatten_path(&nodes, true);
            points.pop();
            points.dedup_by(|a, b| distance(*a, *b) <= 1e-8);
            if points.len() > 1 && distance(points[0], *points.last()?) <= 1e-8 { points.pop(); }
            if points.len() < 3 { return None; }
            out.push(points);
        }
        _ => return None,
    }
    Some(())
}

fn numbers(input: &str) -> Option<Vec<f64>> {
    input.split(|ch: char| ch.is_ascii_whitespace() || ch == ',').filter(|word| !word.is_empty())
        .map(|word| word.parse::<f64>().ok().filter(|value| value.is_finite())).collect()
}

enum Token {
    Command(u8),
    Number(f64),
}

fn tokens(input: &str) -> Option<Vec<Token>> {
    let mut out = Vec::new();
    let bytes = input.as_bytes();
    let mut at = 0;
    while at < bytes.len() && out.len() <= PATH_LIMIT * 8 {
        let first = bytes[at];
        if first.is_ascii_whitespace() || first == b',' { at += 1; continue; }
        if first.is_ascii_alphabetic() { out.push(Token::Command(first)); at += 1; continue; }
        let start = at;
        if matches!(first, b'+' | b'-') { at += 1; }
        while bytes.get(at).is_some_and(u8::is_ascii_digit) { at += 1; }
        if bytes.get(at) == Some(&b'.') {
            at += 1;
            while bytes.get(at).is_some_and(u8::is_ascii_digit) { at += 1; }
        }
        if matches!(bytes.get(at), Some(b'e' | b'E')) {
            at += 1;
            if matches!(bytes.get(at), Some(b'+' | b'-')) { at += 1; }
            while bytes.get(at).is_some_and(u8::is_ascii_digit) { at += 1; }
        }
        if start == at { return None; }
        let value: f64 = input.get(start..at)?.parse().ok()?;
        if !value.is_finite() { return None; }
        out.push(Token::Number(value));
    }
    (at == bytes.len()).then_some(out)
}

fn path(input: &str) -> Option<Vec<PathNode>> {
    let tokens = tokens(input)?;
    let mut items = tokens.into_iter().peekable();
    if !matches!(items.next(), Some(Token::Command(b'M'))) { return None; }
    let point = |items: &mut std::iter::Peekable<std::vec::IntoIter<Token>>| {
        match (items.next()?, items.next()?) {
            (Token::Number(x), Token::Number(y)) => Some(Point { x, y }),
            _ => None,
        }
    };
    let mut nodes = vec![PathNode { point: point(&mut items)?, handle_in: None, handle_out: None }];
    let mut command = b'L';
    loop {
        if let Some(Token::Command(name)) = items.peek() {
            command = *name;
            items.next();
        } else if items.peek().is_none() {
            return None;
        }
        if matches!(command, b'Z' | b'z') {
            return (items.next().is_none() && nodes.len() >= 3).then_some(nodes);
        }
        if nodes.len() >= PATH_LIMIT { return None; }
        let mut incoming = None;
        let end = match command {
            b'L' => point(&mut items)?,
            b'Q' => {
                let control = point(&mut items)?;
                let end = point(&mut items)?;
                let start = nodes.last_mut()?;
                start.handle_out = Some(lerp(start.point, control, 2.0 / 3.0));
                incoming = Some(lerp(end, control, 2.0 / 3.0));
                end
            }
            b'C' => {
                nodes.last_mut()?.handle_out = Some(point(&mut items)?);
                incoming = Some(point(&mut items)?);
                point(&mut items)?
            }
            _ => return None,
        };
        nodes.push(PathNode { point: end, handle_in: incoming, handle_out: None });
    }
}
