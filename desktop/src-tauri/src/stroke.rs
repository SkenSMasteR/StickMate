use serde::{Deserialize, Serialize};

use crate::document::{apply_affine, Affine, Point};
use crate::path::PathNode;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StrokeCap { #[default] Round, Butt, Square }

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StrokeJoin { #[default] Round, Miter, Bevel }

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StrokeScale { Normal, #[default] None }

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WidthMarker {
    pub position: f64,
    pub left: f64,
    pub right: f64,
    #[serde(default)]
    pub corner: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StrokeStyle {
    pub cap: StrokeCap,
    pub join: StrokeJoin,
    pub miter_limit: f64,
    pub scale_mode: StrokeScale,
    pub matrix: Affine,
    pub widths: Vec<WidthMarker>,
}

impl Default for StrokeStyle {
    fn default() -> Self {
        Self { cap: StrokeCap::Round, join: StrokeJoin::Round, miter_limit: 3.0, scale_mode: StrokeScale::None, matrix: Affine::default(), widths: Vec::new() }
    }
}

impl StrokeStyle {
    pub fn validate(&self) -> Result<(), String> {
        let m = self.matrix;
        if ![m.a, m.b, m.c, m.d, m.e, m.f, self.miter_limit].iter().all(|x| x.is_finite()) || !(1.0..=1000.0).contains(&self.miter_limit) { return Err("stroke style is invalid".into()); }
        if self.widths.len() > 128 { return Err("stroke profile has too many markers".into()); }
        let mut previous = -1.0;
        for marker in &self.widths {
            if ![marker.position, marker.left, marker.right].iter().all(|x| x.is_finite()) || !(0.0..=1.0).contains(&marker.position) || marker.position <= previous || !(0.0..=32.0).contains(&marker.left) || !(0.0..=32.0).contains(&marker.right) { return Err("stroke profile is invalid".into()); }
            previous = marker.position;
        }
        Ok(())
    }
}

fn add(a: Point, b: Point) -> Point { Point { x: a.x + b.x, y: a.y + b.y } }
fn sub(a: Point, b: Point) -> Point { Point { x: a.x - b.x, y: a.y - b.y } }
fn mul(a: Point, t: f64) -> Point { Point { x: a.x * t, y: a.y * t } }
fn cross(a: Point, b: Point) -> f64 { a.x * b.y - a.y * b.x }
fn length(a: Point) -> f64 { a.x.hypot(a.y) }
fn lerp(a: Point, b: Point, t: f64) -> Point { add(a, mul(sub(b, a), t)) }
fn normal(a: Point) -> Point { Point { x: -a.y, y: a.x } }

pub fn inverse(m: &Affine) -> Option<Affine> {
    let det = m.a * m.d - m.b * m.c;
    if !det.is_finite() || det.abs() < 1e-12 { return None; }
    Some(Affine { a: m.d / det, b: -m.b / det, c: -m.c / det, d: m.a / det, e: (m.c * m.f - m.d * m.e) / det, f: (m.b * m.e - m.a * m.f) / det })
}

pub fn width_at(markers: &[WidthMarker], position: f64, left: bool) -> f64 {
    if markers.is_empty() { return 0.5; }
    let value = |index: usize| if left { markers[index].left } else { markers[index].right };
    if position <= markers[0].position { return value(0); }
    let last = markers.len() - 1;
    if position >= markers[last].position { return value(last); }
    let i = (0..last).find(|&i| position <= markers[i + 1].position).unwrap();
    let slope = |index: usize| (value(index + 1) - value(index)) / (markers[index + 1].position - markers[index].position);
    let tangent = |index: usize| {
        if index == 0 { return slope(0); }
        if index == last { return slope(last - 1); }
        let a = slope(index - 1);
        let b = slope(index);
        if a * b <= 0.0 { return 0.0; }
        let h0 = markers[index].position - markers[index - 1].position;
        let h1 = markers[index + 1].position - markers[index].position;
        let w0 = 2.0 * h1 + h0;
        let w1 = h1 + 2.0 * h0;
        (w0 + w1) / (w0 / a + w1 / b)
    };
    let h = markers[i + 1].position - markers[i].position;
    let t = ((position - markers[i].position) / h).clamp(0.0, 1.0);
    let a = if markers[i].corner { slope(i) } else { tangent(i) };
    let b = if markers[i + 1].corner { slope(i) } else { tangent(i + 1) };
    ((2.0 * t.powi(3) - 3.0 * t * t + 1.0) * value(i) + (t.powi(3) - 2.0 * t * t + t) * h * a + (-2.0 * t.powi(3) + 3.0 * t * t) * value(i + 1) + (t.powi(3) - t * t) * h * b).max(0.0)
}

pub fn mix(a: &Option<StrokeStyle>, b: &Option<StrokeStyle>, t: f64) -> Option<StrokeStyle> {
    if t <= 0.0 || (a.is_none() && b.is_none()) { return a.clone(); }
    if t >= 1.0 { return b.clone(); }
    let a = a.clone().unwrap_or_default();
    let b = b.clone().unwrap_or_default();
    let mut positions: Vec<_> = a.widths.iter().chain(&b.widths).map(|m| m.position).collect();
    positions.sort_by(f64::total_cmp);
    positions.dedup_by(|a,b| (*a-*b).abs()<1e-10);
    if positions.len()>128 { positions=(0..128).map(|i|i as f64/127.0).collect(); }
    let blend = |a: f64,b: f64| a+(b-a)*t;
    let widths=positions.into_iter().map(|position| WidthMarker {
        position,
        left: blend(width_at(&a.widths,position,true),width_at(&b.widths,position,true)),
        right: blend(width_at(&a.widths,position,false),width_at(&b.widths,position,false)),
        corner: a.widths.iter().chain(&b.widths).any(|m|(m.position-position).abs()<1e-10 && m.corner),
    }).collect();
    Some(StrokeStyle { matrix: crate::document::mix_affine(&a.matrix,&b.matrix,t), miter_limit: blend(a.miter_limit,b.miter_limit), widths, ..a })
}

fn sample_curve(points: [Point; 4], matrix: &Affine, depth: u8, out: &mut Vec<Point>) {
    let world = points.map(|p| apply_affine(matrix, &p));
    let span = sub(world[3], world[0]);
    let flat = if length(span) > 1e-9 { cross(sub(world[1], world[0]), span).abs().max(cross(sub(world[2], world[0]), span).abs()) / length(span) } else { length(sub(world[1], world[0])).max(length(sub(world[2], world[0]))) };
    let excess = length(sub(world[1], world[0])) + length(sub(world[2], world[1])) + length(sub(world[3], world[2])) - length(span);
    if depth >= 10 || flat.max(excess) <= 1.0 / 64.0 { out.push(points[3]); return; }
    let a = lerp(points[0], points[1], 0.5);
    let b = lerp(points[1], points[2], 0.5);
    let c = lerp(points[2], points[3], 0.5);
    let d = lerp(a, b, 0.5);
    let e = lerp(b, c, 0.5);
    let f = lerp(d, e, 0.5);
    sample_curve([points[0], a, d, f], matrix, depth + 1, out);
    sample_curve([f, e, c, points[3]], matrix, depth + 1, out);
}

pub fn outline(nodes: &[PathNode], closed: bool, width: f64, style: &StrokeStyle) -> Vec<Vec<Point>> {
    if nodes.len() < 2 || width <= 0.0 { return Vec::new(); }
    let Some(inv) = inverse(&style.matrix) else { return Vec::new(); };
    let local: Vec<_> = nodes.iter().map(|node| PathNode { point: apply_affine(&inv, &node.point), handle_in: node.handle_in.map(|p| apply_affine(&inv, &p)), handle_out: node.handle_out.map(|p| apply_affine(&inv, &p)) }).collect();
    let mut samples = vec![local[0].point];
    for i in 0..local.len() - usize::from(!closed) {
        let a = &local[i];
        let b = &local[(i + 1) % local.len()];
        sample_curve([a.point, a.handle_out.unwrap_or(a.point), b.handle_in.unwrap_or(b.point), b.point], &style.matrix, 0, &mut samples);
    }
    samples.dedup_by(|a,b| length(sub(*a,*b)) < 1e-10);
    if samples.len() < 2 { return Vec::new(); }
    let mut distances = vec![0.0];
    for pair in samples.windows(2) { distances.push(distances.last().unwrap() + length(sub(pair[1], pair[0]))); }
    let total = *distances.last().unwrap();
    if total < 1e-9 { return Vec::new(); }
    let mapped = style.scale_mode == StrokeScale::Normal;
    let matrix = if mapped { style.matrix } else { Affine::default() };
    let world_scale = if mapped { style.matrix.a.hypot(style.matrix.b) + style.matrix.c.hypot(style.matrix.d) } else { 1.0 };
    let mut positions: Vec<_> = distances.iter().map(|d| d / total).collect();
    if !style.widths.is_empty() {
        let steps = (width * world_scale * 64.0).sqrt().ceil().clamp(8.0, 512.0) as usize;
        let knots: Vec<_> = std::iter::once(0.0).chain(style.widths.iter().map(|m| m.position)).chain(std::iter::once(1.0)).collect();
        for pair in knots.windows(2) { for i in 0..=steps { positions.push(pair[0] + (pair[1] - pair[0]) * i as f64 / steps as f64); } }
    }
    positions.sort_by(f64::total_cmp);
    positions.dedup_by(|a,b| (*a-*b).abs() < 1e-10);
    let mut points = Vec::new();
    let mut widths = Vec::new();
    let mirrored = !mapped && style.matrix.a * style.matrix.d - style.matrix.b * style.matrix.c < 0.0;
    let mut cursor = 0;
    for position in positions {
        let distance = position * total;
        while cursor + 2 < samples.len() && distances[cursor + 1] < distance { cursor += 1; }
        let t = ((distance - distances[cursor]) / (distances[cursor + 1] - distances[cursor])).clamp(0.0, 1.0);
        let point = lerp(samples[cursor], samples[cursor + 1], t);
        points.push(if mapped { point } else { apply_affine(&style.matrix, &point) });
        widths.push([width * width_at(&style.widths, position, !mirrored), width * width_at(&style.widths, position, mirrored)]);
    }
    let directions: Vec<_> = points.windows(2).map(|p| { let v = sub(p[1],p[0]); mul(v, 1.0 / length(v).max(1e-12)) }).collect();
    let arc = |center: Point, radius: f64, start: f64, sweep: f64| {
        let steps = ((radius * world_scale * 64.0).sqrt() * sweep.abs()).ceil().clamp(2.0, 256.0) as usize;
        (0..=steps).map(|i| { let a = start + sweep * i as f64 / steps as f64; add(center, Point { x: radius * a.cos(), y: radius * a.sin() }) }).collect::<Vec<_>>()
    };
    let last = points.len() - 1;
    let edge = |side: f64| {
        let channel = usize::from(side < 0.0);
        let mut vertices = Vec::new();
        for i in 0..if closed { last } else { points.len() } {
            let reach = widths[i][channel];
            if !closed && (i == 0 || i == last) {
                let direction = directions[if i == 0 { 0 } else { last - 1 }];
                let mut point = add(points[i],mul(normal(direction),side*reach));
                if style.cap == StrokeCap::Square { point=add(point,mul(direction,(widths[i][0]+widths[i][1])/2.0*if i == 0 { -1.0 } else { 1.0 })); }
                vertices.push(point);
                continue;
            }
            let before = directions[if i == 0 { directions.len()-1 } else { i-1 }];
            let after = directions[i];
            let turn = cross(before,after);
            let dot = before.x*after.x+before.y*after.y;
            let a=mul(normal(before),side*reach);
            let b=mul(normal(after),side*reach);
            if turn.abs()<1e-9 {
                if dot<0.0 && style.join == StrokeJoin::Round { vertices.extend(arc(points[i],reach,a.y.atan2(a.x),-std::f64::consts::PI)); }
                else { vertices.push(add(points[i],b)); }
                continue;
            }
            let intersection=add(a,mul(before,cross(sub(b,a),after)/turn));
            let outer=turn*side<0.0;
            if outer && style.join == StrokeJoin::Round {
                vertices.extend(arc(points[i],reach,a.y.atan2(a.x),turn.atan2(dot)));
            } else if !outer || (style.join == StrokeJoin::Miter && length(intersection)<=style.miter_limit*reach) {
                vertices.push(add(points[i],intersection));
            } else {
                vertices.push(add(points[i],a)); vertices.push(add(points[i],b));
            }
        }
        vertices
    };
    let mut left=edge(1.0);
    let mut right=edge(-1.0);
    right.reverse();
    let contours=if closed {
        let area: f64 = points.windows(2).map(|p|cross(p[0],p[1])).sum();
        let orientation=area.signum();
        let convex=orientation!=0.0 && (0..last).all(|i|cross(directions[if i==0 {last-1} else {i-1}],directions[i])*orientation>=-1e-9);
        let inward=|i: usize|if orientation>0.0 {left[i]} else {right[last-1-i]};
        let folded=convex && (if orientation>0.0 {left.len()} else {right.len()})==last && (0..last).any(|i| {let edge=sub(inward((i+1)%last),inward(i));edge.x*directions[i].x+edge.y*directions[i].y< -1e-9});
        if folded && widths.iter().all(|w|(w[0]-widths[0][0]).abs()<1e-9 && (w[1]-widths[0][1]).abs()<1e-9) {
            let reach=widths[0][usize::from(orientation<0.0)];
            let mut inner=points[..last].to_vec();
            for i in 0..last {
                if inner.is_empty() { break; }
                let start=add(points[i],mul(normal(directions[i]),orientation*reach));
                let distance=|p: Point|cross(directions[i],sub(p,start))*orientation;
                let mut clipped=Vec::new();
                for j in 0..inner.len() {
                    let a=inner[j]; let b=inner[(j+1)%inner.len()];
                    let da=distance(a); let db=distance(b);
                    if da>=-1e-9 { clipped.push(a); }
                    if (da>1e-9 && db< -1e-9) || (da< -1e-9 && db>1e-9) { clipped.push(lerp(a,b,da/(da-db))); }
                }
                inner=clipped;
            }
            if orientation>0.0 { left=inner; } else { inner.reverse(); right=inner; }
        }
        vec![left,right].into_iter().filter(|ring|ring.len()>=3).collect()
    } else {
        if style.cap == StrokeCap::Round {
            let n=normal(directions[last-1]);
            let radius=(widths[last][0]+widths[last][1])/2.0;
            let center=add(points[last],mul(n,(widths[last][0]-widths[last][1])/2.0));
            left.extend(arc(center,radius,n.y.atan2(n.x),-std::f64::consts::PI));
        }
        left.extend(right);
        if style.cap == StrokeCap::Round {
            let n=normal(directions[0]);
            let radius=(widths[0][0]+widths[0][1])/2.0;
            let center=add(points[0],mul(n,(widths[0][0]-widths[0][1])/2.0));
            left.extend(arc(center,radius,(-n.y).atan2(-n.x),-std::f64::consts::PI));
        }
        vec![left]
    };
    contours.into_iter().map(|vertices|vertices.into_iter().map(|p|apply_affine(&matrix,&p)).collect()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line() -> Vec<PathNode> {
        vec![PathNode { point: Point { x: 0.0, y: 0.0 }, handle_in: None, handle_out: None }, PathNode { point: Point { x: 100.0, y: 0.0 }, handle_in: None, handle_out: None }]
    }

    fn bounds(polygons: &[Vec<Point>]) -> [f64; 4] {
        let points: Vec<_> = polygons.iter().flatten().collect();
        [points.iter().map(|p| p.x).fold(f64::INFINITY,f64::min), points.iter().map(|p| p.y).fold(f64::INFINITY,f64::min), points.iter().map(|p| p.x).fold(f64::NEG_INFINITY,f64::max), points.iter().map(|p| p.y).fold(f64::NEG_INFINITY,f64::max)]
    }

    #[test]
    fn caps_have_the_expected_extent() {
        for (cap, expected) in [(StrokeCap::Butt,[0.0,-5.0,100.0,5.0]), (StrokeCap::Square,[-5.0,-5.0,105.0,5.0]), (StrokeCap::Round,[-5.0,-5.0,105.0,5.0])] {
            let style = StrokeStyle { cap, ..StrokeStyle::default() };
            let actual = bounds(&outline(&line(),false,10.0,&style));
            for (a,b) in actual.into_iter().zip(expected) { assert!((a-b).abs()<0.02,"{cap:?}: {actual:?}"); }
        }
    }

    #[test]
    fn thick_closed_strokes_do_not_leave_inverted_holes() {
        let covered=|rings: &[Vec<Point>],point: Point| {
            let mut winding=0;
            for ring in rings { for i in 0..ring.len() {
                let a=ring[i]; let b=ring[(i+1)%ring.len()];
                let side=cross(sub(b,a),sub(point,a));
                if a.y<=point.y && b.y>point.y && side>0.0 { winding+=1; }
                if a.y>point.y && b.y<=point.y && side<0.0 { winding-=1; }
            }}
            winding!=0
        };
        for reverse in [false,true] { for height in [20.0,100.0] {
            let mut nodes: Vec<_>=[(0.0,0.0),(100.0,0.0),(100.0,height),(0.0,height)].into_iter().map(|(x,y)|PathNode {point: Point {x,y},handle_in:None,handle_out:None}).collect();
            if reverse { nodes.reverse(); }
            let point=Point {x:50.0,y:height/2.0};
            assert!(!covered(&outline(&nodes,true,10.0,&StrokeStyle::default()),point));
            assert!(covered(&outline(&nodes,true,120.0,&StrokeStyle::default()),point));
        }}
    }

    #[test]
    fn tapered_straight_strokes_keep_their_interior_width() {
        let style = StrokeStyle { widths: vec![WidthMarker { position: 0.0,left: 0.0,right: 0.0,corner: true },WidthMarker { position: 0.5,left: 0.5,right: 0.25,corner: false },WidthMarker { position: 1.0,left: 0.0,right: 0.0,corner: true }], ..StrokeStyle::default() };
        let polygons = outline(&line(),false,20.0,&style);
        let actual = bounds(&polygons);
        assert_eq!(polygons.len(),1);
        assert!(polygons[0].len()>10);
        assert_eq!(actual,[0.0,-5.0,100.0,10.0]);
        assert!(polygons.iter().flatten().filter(|p|p.x==0.0 || p.x==100.0).all(|p|p.y.abs()<1e-9));
    }

    #[test]
    fn scaling_can_preserve_or_scale_the_stroke_width() {
        let nodes: Vec<_> = line().into_iter().map(|mut node| { node.point.x*=2.0; node }).collect();
        let mut style = StrokeStyle { cap: StrokeCap::Butt, matrix: Affine { a: 2.0,b: 0.0,c: 0.0,d: 3.0,e: 0.0,f: 0.0 }, ..StrokeStyle::default() };
        assert_eq!(bounds(&outline(&nodes,false,10.0,&style)),[0.0,-5.0,200.0,5.0]);
        style.scale_mode=StrokeScale::Normal;
        assert_eq!(bounds(&outline(&nodes,false,10.0,&style)),[0.0,-15.0,200.0,15.0]);
    }

    #[test]
    fn smooth_profiles_do_not_overshoot_marker_widths() {
        let markers=vec![WidthMarker {position: 0.0,left: 0.0,right: 0.0,corner: true},WidthMarker {position: 0.1,left: 0.5,right: 0.5,corner: false},WidthMarker {position: 0.9,left: 0.2,right: 0.2,corner: false},WidthMarker {position: 1.0,left: 0.0,right: 0.0,corner: true}];
        for i in 0..=1000 { assert!((0.0..=0.5).contains(&width_at(&markers,i as f64/1000.0,true))); }
        assert_eq!(width_at(&markers,0.1,true),0.5);
        assert_eq!(width_at(&markers,0.9,true),0.2);
    }

    #[test]
    fn invalid_profiles_and_collapsed_transforms_are_handled() {
        let mut style=StrokeStyle::default();
        style.widths=vec![WidthMarker {position: 0.5,left: -1.0,right: 0.5,corner: false}];
        assert!(style.validate().is_err());
        style.widths.clear();
        style.matrix.a=0.0;
        assert!(outline(&line(),false,10.0,&style).is_empty());
    }

    #[test]
    fn document_paths_preserve_profiles_through_serialization_and_transform() {
        use crate::document::{self, Shape};
        let style = StrokeStyle { cap: StrokeCap::Butt, scale_mode: StrokeScale::Normal, widths: vec![WidthMarker { position: 0.0,left: 0.5,right: 0.5,corner: true },WidthMarker { position: 1.0,left: 0.5,right: 0.5,corner: true }], ..StrokeStyle::default() };
        let shape = Shape::Path { nodes: line(), closed: false, stroke_style: Some(style.clone()), fill: "none".into(), stroke: "#000000".into(), width: 10.0, gradient: None };
        document::validate(&shape).unwrap();
        let json = serde_json::to_string(&shape).unwrap();
        assert!(json.contains("\"strokeStyle\""));
        assert_eq!(serde_json::from_str::<Shape>(&json).unwrap(),shape);
        let matrix = Affine { a: 0.0,b: 2.0,c: -3.0,d: 0.0,e: 50.0,f: 60.0 };
        let transformed = document::transform_shape(&shape,&matrix,2.0,3.0,90.0).unwrap();
        let Shape::Path { nodes, stroke_style: Some(profile), width, .. } = transformed else { panic!("styled path"); };
        assert_eq!(profile.matrix,matrix);
        assert_eq!(profile.widths,style.widths);
        for (actual, expected) in bounds(&outline(&nodes,false,width,&profile)).into_iter().zip([35.0,60.0,65.0,260.0]) { assert!((actual-expected).abs()<1e-9); }
        let plain: Shape = serde_json::from_str("{\"kind\":\"Path\",\"nodes\":[],\"closed\":false,\"fill\":\"none\",\"stroke\":\"#000000\",\"width\":1}").unwrap();
        assert!(matches!(plain,Shape::Path {stroke_style: None,..}));
    }
}
