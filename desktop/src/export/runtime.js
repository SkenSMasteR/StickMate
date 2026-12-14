(function (root) {
  "use strict";

  const TAU = Math.PI * 2;

  function strokeWidthAt(markers, position, left) {
    if (!markers.length) return 0.5;
    const value = (i) => left ? markers[i].left : markers[i].right;
    const last = markers.length - 1;
    if (position <= markers[0].position) return value(0);
    if (position >= markers[last].position) return value(last);
    const i = markers.findIndex((m, i) => i < last && position <= markers[i + 1].position);
    const slope = (i) => (value(i + 1) - value(i)) / (markers[i + 1].position - markers[i].position);
    const tangent = (i) => {
      if (i === 0) return slope(0);
      if (i === last) return slope(last - 1);
      const a = slope(i - 1), b = slope(i);
      if (a * b <= 0) return 0;
      const h0 = markers[i].position - markers[i - 1].position;
      const h1 = markers[i + 1].position - markers[i].position;
      const w0 = 2 * h1 + h0, w1 = h1 + 2 * h0;
      return (w0 + w1) / (w0 / a + w1 / b);
    };
    const h = markers[i + 1].position - markers[i].position;
    const t = clamp((position - markers[i].position) / h, 0, 1);
    const a = markers[i].corner ? slope(i) : tangent(i);
    const b = markers[i + 1].corner ? slope(i) : tangent(i + 1);
    return Math.max(0, (2*t*t*t-3*t*t+1)*value(i)+(t*t*t-2*t*t+t)*h*a+(-2*t*t*t+3*t*t)*value(i+1)+(t*t*t-t*t)*h*b);
  }

  const strokeCache = new WeakMap();

  function mixStrokeStyle(a, b, t) {
    if (t <= 0 || (!a && !b)) return a;
    if (t >= 1) return b;
    const empty = () => ({cap:"round",join:"round",miterLimit:3,scaleMode:"none",matrix:IDENTITY_MATRIX,widths:[]});
    a = a || empty(); b = b || empty();
    let positions = [...a.widths, ...b.widths].map(m=>m.position).sort((a,b)=>a-b);
    positions = positions.filter((p,i)=>i===0 || p-positions[i-1]>=1e-10);
    if (positions.length>128) positions=Array.from({length:128},(_,i)=>i/127);
    return {...a, matrix:mixAffine(a.matrix,b.matrix,t), miterLimit:mix(a.miterLimit,b.miterLimit,t), widths:positions.map(position=>({position,
      left:mix(strokeWidthAt(a.widths,position,true),strokeWidthAt(b.widths,position,true),t),
      right:mix(strokeWidthAt(a.widths,position,false),strokeWidthAt(b.widths,position,false),t),
      corner:[...a.widths,...b.widths].some(m=>Math.abs(m.position-position)<1e-10 && m.corner)
    }))};
  }

  const strokeMeasureCache = new WeakMap();

  function strokeMeasure(shape) {
    if (shape.nodes.length<2) return null;
    const matrix = shape.strokeStyle?.matrix || IDENTITY_MATRIX;
    let frames=strokeMeasureCache.get(shape.nodes);
    if (!frames) { frames=new WeakMap(); strokeMeasureCache.set(shape.nodes,frames); }
    if (frames.has(matrix)) return frames.get(matrix);
    if (Math.abs(matrix.a*matrix.d-matrix.b*matrix.c) < 1e-12) return null;
    const det = matrix.a*matrix.d-matrix.b*matrix.c;
    const inv = {a:matrix.d/det,b:-matrix.b/det,c:-matrix.c/det,d:matrix.a/det,e:(matrix.c*matrix.f-matrix.d*matrix.e)/det,f:(matrix.b*matrix.e-matrix.a*matrix.f)/det};
    const add = (a,b) => ({x:a.x+b.x,y:a.y+b.y});
    const sub = (a,b) => ({x:a.x-b.x,y:a.y-b.y});
    const mul = (a,t) => ({x:a.x*t,y:a.y*t});
    const cross = (a,b) => a.x*b.y-a.y*b.x;
    const length = (a) => Math.hypot(a.x,a.y);
    const lerp = (a,b,t) => add(a,mul(sub(b,a),t));
    const normal = (a) => ({x:-a.y,y:a.x});
    const local = shape.nodes.map(n => ({point:applyAffine(inv,n.point),handle_in:n.handle_in&&applyAffine(inv,n.handle_in),handle_out:n.handle_out&&applyAffine(inv,n.handle_out)}));
    let samples = [local[0].point];
    const sample = (p,depth) => {
      const world = p.map(p => applyAffine(matrix,p));
      const span = sub(world[3],world[0]);
      const flat = length(span)>1e-9 ? Math.max(Math.abs(cross(sub(world[1],world[0]),span)),Math.abs(cross(sub(world[2],world[0]),span)))/length(span) : Math.max(length(sub(world[1],world[0])),length(sub(world[2],world[0])));
      const excess = length(sub(world[1],world[0]))+length(sub(world[2],world[1]))+length(sub(world[3],world[2]))-length(span);
      if (depth>=10 || Math.max(flat,excess)<=1/64) { samples.push(p[3]); return; }
      const a=lerp(p[0],p[1],.5), b=lerp(p[1],p[2],.5), c=lerp(p[2],p[3],.5);
      const d=lerp(a,b,.5), e=lerp(b,c,.5), f=lerp(d,e,.5);
      sample([p[0],a,d,f],depth+1);
      sample([f,e,c,p[3]],depth+1);
    };
    for (let i=0;i<local.length-(shape.closed?0:1);i++) {
      const a=local[i], b=local[(i+1)%local.length];
      sample([a.point,a.handle_out||a.point,b.handle_in||b.point,b.point],0);
    }
    samples=samples.filter((p,i)=>i===0 || length(sub(p,samples[i-1]))>=1e-10);
    if (samples.length<2) return null;
    const distances=[0];
    for (let i=1;i<samples.length;i++) distances.push(distances[i-1]+length(sub(samples[i],samples[i-1])));
    const total=distances[distances.length-1];
    if (total<1e-9) return null;
    const measured={matrix,samples,distances,total,world:samples.map(p=>applyAffine(matrix,p))};
    frames.set(matrix,measured);
    return measured;
  }

  function strokeFrame(shape, position) {
    const measured=strokeMeasure(shape);
    if(!measured) return null;
    const {matrix,samples,distances,total,world}=measured;
    const distance=clamp(position,0,1)*total;
    let low=0, high=samples.length-2;
    while(low<high) { const middle=Math.floor((low+high)/2); if(distances[middle+1]<distance) low=middle+1; else high=middle; }
    const i=low;
    const t=clamp((distance-distances[i])/(distances[i+1]-distances[i]),0,1);
    const point={x:world[i].x+(world[i+1].x-world[i].x)*t,y:world[i].y+(world[i+1].y-world[i].y)*t};
    let left;
    if(shape.strokeStyle?.scaleMode==="normal") {
      const dx=samples[i+1].x-samples[i].x, dy=samples[i+1].y-samples[i].y, length=Math.hypot(dx,dy);
      left={x:(-matrix.a*dy+matrix.c*dx)/length,y:(-matrix.b*dy+matrix.d*dx)/length};
    } else {
      const dx=world[i+1].x-world[i].x, dy=world[i+1].y-world[i].y, length=Math.hypot(dx,dy);
      const side=matrix.a*matrix.d-matrix.b*matrix.c<0?-1:1;
      left={x:-dy/length*side,y:dx/length*side};
    }
    return {point,left};
  }

  function strokeNearest(shape, point) {
    const measured=strokeMeasure(shape);
    if(!measured) return null;
    const {world,distances,total}=measured;
    let closest={position:0,distance:Infinity};
    for(let i=0;i<world.length-1;i++) {
      const a=world[i], b=world[i+1], dx=b.x-a.x, dy=b.y-a.y;
      const t=clamp(((point.x-a.x)*dx+(point.y-a.y)*dy)/(dx*dx+dy*dy),0,1);
      const distance=Math.hypot(point.x-a.x-dx*t,point.y-a.y-dy*t);
      if(distance<closest.distance) closest={position:(distances[i]+(distances[i+1]-distances[i])*t)/total,distance};
    }
    return closest;
  }

  const nativeStrokeCache = new WeakMap();
  const strokePlacementCache = new WeakMap();

  function strokePlacement(shape, matrix) {
    if (!matrix || shape.strokeStyle?.scaleMode !== "none" ||
      matrix.a === 1 && matrix.b === 0 && matrix.c === 0 && matrix.d === 1) return { shape, matrix: null };
    const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
    if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) return { shape, matrix: null };
    const cached = strokePlacementCache.get(shape);
    if (cached && ["a", "b", "c", "d", "e", "f"].every(key => cached.source[key] === matrix[key])) return cached.value;
    const inverse = { a: matrix.d / determinant, b: -matrix.b / determinant, c: -matrix.c / determinant, d: matrix.a / determinant,
      e: (matrix.c * matrix.f - matrix.d * matrix.e) / determinant, f: (matrix.b * matrix.e - matrix.a * matrix.f) / determinant };
    const value = { shape: transformShape(shape, matrix, 1, 1, 0), matrix: inverse };
    strokePlacementCache.set(shape, { source: { ...matrix }, value });
    return value;
  }

  function nativeStroke(shape) {
    if (nativeStrokeCache.has(shape)) return nativeStrokeCache.get(shape);
    const style = shape.strokeStyle;
    if (!style || style.widths.length || shape.nodes.length < 2 || !Number.isFinite(shape.width) || shape.width <= 0) return null;
    if ((style.cap !== "round" && style.cap !== "butt" && style.cap !== "square") ||
      (style.join !== "round" && style.join !== "miter" && style.join !== "bevel") ||
      !Number.isFinite(style.miterLimit) || style.miterLimit < 1) return null;
    const m = style.matrix || IDENTITY_MATRIX, det = m.a * m.d - m.b * m.c;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
    const inverse = { a:m.d/det,b:-m.b/det,c:-m.c/det,d:m.a/det,e:(m.c*m.f-m.d*m.e)/det,f:(m.b*m.e-m.a*m.f)/det };
    const nodes = shape.nodes.map(node => ({ point:applyAffine(inverse,node.point),handle_in:node.handle_in&&applyAffine(inverse,node.handle_in),handle_out:node.handle_out&&applyAffine(inverse,node.handle_out) }));
    const first = nodes[0].point;
    if (!nodes.some(node => [node.point,node.handle_in,node.handle_out].some(point => point && Math.hypot(point.x-first.x,point.y-first.y)>1e-8))) return null;
    const value = style.scaleMode === "normal" ? { nodes, matrix:m } : { nodes:shape.nodes, matrix:null };
    nativeStrokeCache.set(shape,value);
    return value;
  }

  function strokeOutline(shape) {
    if (strokeCache.has(shape)) return strokeCache.get(shape);
    const style = shape.strokeStyle;
    if (!style || shape.nodes.length < 2 || shape.width <= 0) return [];
    const measured=strokeMeasure(shape);
    if(!measured) return [];
    const {matrix,samples,distances,total}=measured;
    const add = (a,b) => ({x:a.x+b.x,y:a.y+b.y});
    const sub = (a,b) => ({x:a.x-b.x,y:a.y-b.y});
    const mul = (a,t) => ({x:a.x*t,y:a.y*t});
    const cross = (a,b) => a.x*b.y-a.y*b.x;
    const length = (a) => Math.hypot(a.x,a.y);
    const lerp = (a,b,t) => add(a,mul(sub(b,a),t));
    const normal = (a) => ({x:-a.y,y:a.x});
    const mapped=style.scaleMode==="normal";
    const frame=mapped?matrix:IDENTITY_MATRIX;
    const worldScale=mapped?Math.hypot(matrix.a,matrix.b)+Math.hypot(matrix.c,matrix.d):1;
    let positions=distances.map(d=>d/total);
    if (style.widths.length) {
      const steps=clamp(Math.ceil(Math.sqrt(shape.width*worldScale*64)),8,512);
      const knots=[0,...style.widths.map(m=>m.position),1];
      for (let j=1;j<knots.length;j++) for (let i=0;i<=steps;i++) positions.push(knots[j-1]+(knots[j]-knots[j-1])*i/steps);
    }
    positions.sort((a,b)=>a-b);
    positions=positions.filter((p,i)=>i===0 || p-positions[i-1]>=1e-10);
    const points=[], widths=[];
    const mirrored=!mapped && matrix.a*matrix.d-matrix.b*matrix.c<0;
    let cursor=0;
    for (const position of positions) {
      const distance=position*total;
      while (cursor+2<samples.length && distances[cursor+1]<distance) cursor++;
      const t=clamp((distance-distances[cursor])/(distances[cursor+1]-distances[cursor]),0,1);
      const point=lerp(samples[cursor],samples[cursor+1],t);
      points.push(mapped?point:applyAffine(matrix,point));
      widths.push([shape.width*strokeWidthAt(style.widths,position,!mirrored),shape.width*strokeWidthAt(style.widths,position,mirrored)]);
    }
    const directions=points.slice(1).map((p,i)=>{const v=sub(p,points[i]);return mul(v,1/Math.max(length(v),1e-12));});
    const arc=(center,radius,start,sweep)=>{
      const steps=clamp(Math.ceil(Math.sqrt(radius*worldScale*64)*Math.abs(sweep)),2,256);
      return Array.from({length:steps+1},(_,i)=>{const a=start+sweep*i/steps;return add(center,{x:radius*Math.cos(a),y:radius*Math.sin(a)});});
    };
    const last=points.length-1;
    const edge=side=>{
      const channel=side<0?1:0, vertices=[];
      for(let i=0;i<(shape.closed?last:points.length);i++) {
        const reach=widths[i][channel];
        if(!shape.closed && (i===0 || i===last)) {
          const direction=directions[i===0?0:last-1];
          let point=add(points[i],mul(normal(direction),side*reach));
          if(style.cap==="square") point=add(point,mul(direction,(widths[i][0]+widths[i][1])/2*(i===0?-1:1)));
          vertices.push(point);
          continue;
        }
        const before=directions[i===0?directions.length-1:i-1], after=directions[i];
        const turn=cross(before,after), dot=before.x*after.x+before.y*after.y;
        const a=mul(normal(before),side*reach), b=mul(normal(after),side*reach);
        if(Math.abs(turn)<1e-9) {
          if(dot<0 && style.join==="round") vertices.push(...arc(points[i],reach,Math.atan2(a.y,a.x),-Math.PI));
          else vertices.push(add(points[i],b));
          continue;
        }
        const intersection=add(a,mul(before,cross(sub(b,a),after)/turn));
        const outer=turn*side<0;
        if(outer && style.join==="round") vertices.push(...arc(points[i],reach,Math.atan2(a.y,a.x),Math.atan2(turn,dot)));
        else if(!outer || (style.join==="miter" && length(intersection)<=style.miterLimit*reach)) vertices.push(add(points[i],intersection));
        else vertices.push(add(points[i],a),add(points[i],b));
      }
      return vertices;
    };
    const left=edge(1), right=edge(-1).reverse();
    let contours;
    if(shape.closed) {
      const area=points.slice(1).reduce((sum,p,i)=>sum+cross(points[i],p),0), orientation=Math.sign(area);
      const convex=orientation!==0 && directions.every((d,i)=>cross(directions[i===0?last-1:i-1],d)*orientation>=-1e-9);
      const inward=i=>orientation>0?left[i]:right[last-1-i];
      const folded=convex && (orientation>0?left.length:right.length)===last && directions.some((d,i)=>{const edge=sub(inward((i+1)%last),inward(i));return edge.x*d.x+edge.y*d.y< -1e-9;});
      if(folded && widths.every(w=>Math.abs(w[0]-widths[0][0])<1e-9 && Math.abs(w[1]-widths[0][1])<1e-9)) {
        const reach=widths[0][orientation<0?1:0];
        let inner=points.slice(0,last);
        for(let i=0;i<last && inner.length;i++) {
          const start=add(points[i],mul(normal(directions[i]),orientation*reach));
          const distance=p=>cross(directions[i],sub(p,start))*orientation;
          const clipped=[];
          for(let j=0;j<inner.length;j++) {
            const a=inner[j], b=inner[(j+1)%inner.length], da=distance(a), db=distance(b);
            if(da>=-1e-9) clipped.push(a);
            if((da>1e-9 && db< -1e-9)||(da< -1e-9 && db>1e-9)) clipped.push(lerp(a,b,da/(da-db)));
          }
          inner=clipped;
        }
        contours=orientation>0?[inner,right]:[left,inner.reverse()];
      } else contours=[left,right];
      contours=contours.filter(ring=>ring.length>=3);
    }
    else {
      if(style.cap==="round") {
        const n=normal(directions[last-1]), radius=(widths[last][0]+widths[last][1])/2;
        const center=add(points[last],mul(n,(widths[last][0]-widths[last][1])/2));
        left.push(...arc(center,radius,Math.atan2(n.y,n.x),-Math.PI));
      }
      for(const point of right) left.push(point);
      if(style.cap==="round") {
        const n=normal(directions[0]), radius=(widths[0][0]+widths[0][1])/2;
        const center=add(points[0],mul(n,(widths[0][0]-widths[0][1])/2));
        left.push(...arc(center,radius,Math.atan2(-n.y,-n.x),-Math.PI));
      }
      contours=[left];
    }
    const out=contours.map(vertices=>vertices.map(p=>applyAffine(frame,p)));
    strokeCache.set(shape,out);
    return out;
  }

  function clamp(value, low, high) {
    return Math.min(high, Math.max(low, value));
  }

  function layerLength(layer) {
    if (!layer.folder) {
      return layer.length;
    }
    let length = 1;
    for (const child of layer.children) {
      length = Math.max(length, layerLength(child));
    }
    return length;
  }

  function timelineLength(timeline) {
    let length = Math.max(1, timeline.camera?.length ?? 0);
    for (const layer of timeline.layers) {
      length = Math.max(length, layerLength(layer));
    }
    return length;
  }

  function heldKey(layer, frame) {
    let found = null;
    for (const key of layer.keys) {
      if (key.frame <= frame) {
        found = key;
      }
    }
    return found;
  }

  const LINEAR_EASING = { x1: 0, y1: 0, x2: 1, y2: 1 };

  function cubicValue(p1, p2, u) {
    const inv = 1 - u;
    return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
  }

  function cubicSlope(p1, p2, u) {
    const inv = 1 - u;
    return 3 * inv * inv * p1 + 6 * inv * u * (p2 - p1) + 3 * u * u * (1 - p2);
  }

  function curveUnit(x1, x2, target) {
    let u = target;
    for (let steps = 0; steps < 8; steps += 1) {
      const error = cubicValue(x1, x2, u) - target;
      if (Math.abs(error) <= 1e-7) {
        return u;
      }
      const slope = cubicSlope(x1, x2, u);
      if (Math.abs(slope) <= 1e-7) {
        break;
      }
      const next = u - error / slope;
      if (next <= 0 || next >= 1) {
        break;
      }
      u = next;
    }
    let low = 0;
    let high = 1;
    for (let index = 0; index < 32; index += 1) {
      const middle = (low + high) / 2;
      if (cubicValue(x1, x2, middle) < target) {
        low = middle;
      } else {
        high = middle;
      }
    }
    return (low + high) / 2;
  }

  function namedEaseIn(family, t, combined) {
    switch (family) {
      case "quad": return t ** 2;
      case "cubic": return t ** 3;
      case "quart": return t ** 4;
      case "quint": return t ** 5;
      case "sine": return 1 - Math.cos(t * Math.PI / 2);
      case "circ": return 1 - Math.sqrt(Math.max(0, 1 - t * t));
      case "expo": return 2 ** (10 * (t - 1));
      case "back": {
        const amount = combined ? 1.7 * 1.525 : 1.7;
        return t * t * ((amount + 1) * t - amount);
      }
      case "bounce": {
        const u = 1 - t;
        const [offset, height] = u < 1 / 2.75 ? [0, 0]
          : u < 2 / 2.75 ? [1.5 / 2.75, 0.75]
          : u < 2.5 / 2.75 ? [2.25 / 2.75, 0.9375]
          : [2.625 / 2.75, 0.984375];
        return 1 - (7.5625 * (u - offset) ** 2 + height);
      }
      case "elastic": {
        const period = combined ? 0.45 : 0.3;
        return -(2 ** (10 * (t - 1))) * Math.sin((t - 1 - period / 4) * 2 * Math.PI / period);
      }
      default: return t;
    }
  }

  function namedEaseProgress(t, method) {
    if (method.endsWith("InOut")) {
      const family = method.slice(0, -5);
      return t < 0.5 ? namedEaseIn(family, t * 2, true) / 2
        : 1 - namedEaseIn(family, (1 - t) * 2, true) / 2;
    }
    if (method.endsWith("Out")) {
      return 1 - namedEaseIn(method.slice(0, -3), 1 - t, false);
    }
    return namedEaseIn(method.slice(0, -2), t, false);
  }

  function validEasingPoints(points) {
    if (!points || points.length < 4 || (points.length - 1) % 3 !== 0 ||
      points[0].x !== 0 || points[0].y !== 0 ||
      points[points.length - 1].x !== 1 || points[points.length - 1].y !== 1) {
      return false;
    }
    for (let index = 0; index + 3 < points.length; index += 3) {
      const start = points[index].x;
      const end = points[index + 3].x;
      if (end <= start || !points.slice(index, index + 4).every(point =>
        Number.isFinite(point.x) && Number.isFinite(point.y) && point.x >= start && point.x <= end
      )) {
        return false;
      }
    }
    return true;
  }

  function easingChainProgress(t, points) {
    for (let index = 0; index + 3 < points.length; index += 3) {
      const start = points[index];
      const end = points[index + 3];
      if (t <= end.x) {
        const span = end.x - start.x;
        const u = curveUnit((points[index + 1].x - start.x) / span,
          (points[index + 2].x - start.x) / span, (t - start.x) / span);
        const inv = 1 - u;
        return inv ** 3 * start.y + 3 * inv * inv * u * points[index + 1].y +
          3 * inv * u * u * points[index + 2].y + u ** 3 * end.y;
      }
    }
    return 1;
  }

  function easeProgress(t, easing) {
    if (t <= 0) {
      return 0;
    }
    if (t >= 1) {
      return 1;
    }
    const curve = easing || LINEAR_EASING;
    if (validEasingPoints(curve.points)) {
      return easingChainProgress(t, curve.points);
    }
    if (typeof curve.method === "string") {
      return namedEaseProgress(t, curve.method);
    }
    if (curve.x1 === curve.y1 && curve.x2 === curve.y2) {
      return t;
    }
    return cubicValue(curve.y1, curve.y2, curveUnit(curve.x1, curve.x2, t));
  }

  function mix(a, b, t) {
    return a + (b - a) * t;
  }

  function mixPoint(a, b, t) {
    return { x: mix(a.x, b.x, t), y: mix(a.y, b.y, t) };
  }

  function mixBytes(value) {
    if (typeof value !== "string" || value.charAt(0) !== "#") {
      return null;
    }
    const hex = value.slice(1);
    if (!/^(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(hex)) {
      return null;
    }
    if (hex.length <= 4) {
      return [
        parseInt(hex.charAt(0), 16) * 17,
        parseInt(hex.charAt(1), 16) * 17,
        parseInt(hex.charAt(2), 16) * 17,
        hex.length === 4 ? parseInt(hex.charAt(3), 16) * 17 : 255
      ];
    }
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
      hex.length === 8 ? parseInt(hex.slice(6, 8), 16) : 255
    ];
  }

  function mixColor(a, b, t) {
    const from = mixBytes(a);
    const to = mixBytes(b);
    if (!from || !to) {
      return a;
    }
    let out = "#";
    for (let index = 0; index < (from[3] === 255 && to[3] === 255 ? 3 : 4); index += 1) {
      out += Math.floor(mix(from[index], to[index], t) + 0.5)
        .toString(16)
        .padStart(2, "0");
    }
    return out;
  }

  function mixHandle(a, b, aPoint, bPoint, t) {
    if (!a && !b) {
      return null;
    }
    return mixPoint(a || aPoint, b || bPoint, t);
  }

  function mixAffine(a, b, t) {
    const names = ["a", "b", "c", "d", "e", "f"];
    const out = {};
    for (const name of names) {
      out[name] = mix(a[name], b[name], t);
    }
    return out;
  }

  function mixColorTransform(a, b, t) {
    if (!a && !b) return undefined;
    const identity = { mult: [1, 1, 1, 1], offset: [0, 0, 0, 0] };
    const left = a || identity;
    const right = b || identity;
    return {
      mult: left.mult.map((value, i) => mix(value, right.mult[i], t)),
      offset: left.offset.map((value, i) => mix(value, right.offset[i], t))
    };
  }

  function mixSymbolFilters(a = [], b = [], t) {
    const matched = b.map(() => false);
    const neutral = (filter) => ({ ...filter, blurX: 0, blurY: 0, strength: 0, distance: 0 });
    const blend = (left, right) => ({
      ...left,
      blurX: mix(left.blurX, right.blurX, t), blurY: mix(left.blurY, right.blurY, t),
      quality: Math.max(1, Math.min(15, Math.round(mix(left.quality, right.quality, t)))),
      color: mixColor(left.color, right.color, t), alpha: mix(left.alpha, right.alpha, t),
      strength: mix(left.strength, right.strength, t), angle: mix(left.angle, right.angle, t),
      distance: mix(left.distance, right.distance, t)
    });
    const out = a.map((filter) => {
      const index = b.findIndex((other, i) => !matched[i] && other.kind === filter.kind);
      if (index < 0) return blend(filter, neutral(filter));
      matched[index] = true;
      return blend(filter, b[index]);
    });
    b.forEach((filter, i) => { if (!matched[i]) out.push(blend(neutral(filter), filter)); });
    return out.length ? out : undefined;
  }

  function gradientOf(shape) {
    return shape.gradient || null;
  }

  function placementParts(matrix) {
    const scale = Math.hypot(matrix.a, matrix.b);
    return scale < 1e-12 ? [0, 0, matrix.c, matrix.d] : [
      Math.atan2(matrix.b, matrix.a),
      scale,
      (matrix.a * matrix.c + matrix.b * matrix.d) / scale,
      (matrix.a * matrix.d - matrix.b * matrix.c) / scale
    ];
  }

  function mixPlacement(a, b, t) {
    const [angle, sx, skew, sy] = placementParts(a);
    const [otherAngle, otherSx, otherSkew, otherSy] = placementParts(b);
    if (sx === 0 || otherSx === 0) return mixAffine(a, b, t);
    const tau = Math.PI * 2;
    const delta = otherAngle - angle + Math.PI;
    const rotation = angle + (((delta % tau + tau) % tau) - Math.PI) * t;
    const scaleX = mix(sx, otherSx, t);
    const scaleY = mix(sy, otherSy, t);
    const shear = mix(skew, otherSkew, t);
    const sin = Math.sin(rotation);
    const cos = Math.cos(rotation);
    return {
      a: cos * scaleX, b: sin * scaleX,
      c: cos * shear - sin * scaleY, d: sin * shear + cos * scaleY,
      e: mix(a.e, b.e, t), f: mix(a.f, b.f, t)
    };
  }

  function cameraView(camera, frame) {
    if (!camera) return null;
    let lower = 0, upper = camera.keys.length;
    while (lower < upper) {
      const mid = (lower + upper) >>> 1;
      if (camera.keys[mid].frame <= frame) lower = mid + 1;
      else upper = mid;
    }
    const key = camera.keys[lower - 1], next = camera.keys[lower];
    if (!key?.matrix) return null;
    const m = key.tween && next?.matrix
      ? mixPlacement(key.matrix, next.matrix, easeProgress((frame - key.frame) / (next.frame - key.frame), key.easing))
      : key.matrix;
    const det = m.a * m.d - m.b * m.c;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
    const view = {
      a: m.d / det, b: -m.b / det + 0, c: -m.c / det + 0, d: m.a / det,
      e: (m.c * m.f - m.d * m.e) / det + camera.center.x,
      f: (m.b * m.e - m.a * m.f) / det + camera.center.y
    };
    return view.a === 1 && view.b === 0 && view.c === 0 && view.d === 1 && view.e === 0 && view.f === 0 ? null : view;
  }

  function mixStops(a, b, t) {
    return a.map((stop, index) => ({
      offset: mix(stop.offset, b[index].offset, t),
      color: mixColor(stop.color, b[index].color, t)
    }));
  }

  function mixGradient(a, b, t) {
    if (a && b && a.kind === b.kind && a.stops.length === b.stops.length) {
      const stops = mixStops(a.stops, b.stops, t);
      const space = a.space && b.space ? { matrix: mixAffine(a.space.matrix, b.space.matrix, t), spread: a.space.spread, focal: mix(a.space.focal, b.space.focal, t) } : a.space;
      return a.kind === "linear"
        ? { kind: "linear", angle: mix(a.angle, b.angle, t), stops: stops, ...(space ? { space } : {}) }
        : { kind: "radial", stops: stops, ...(space ? { space } : {}) };
    }
    return a || null;
  }

  function gradientsMixable(a, b) {
    if (!a && !b) {
      return true;
    }
    return !!a && !!b && a.kind === b.kind && a.stops.length === b.stops.length;
  }

  function gradientBox(shape) {
    if (shape.kind === "Path") {
      var xs = [];
      var ys = [];
      for (var index = 0; index < shape.nodes.length; index += 1) {
        var node = shape.nodes[index];
        xs.push(node.point.x);
        ys.push(node.point.y);
        if (node.handle_in) {
          xs.push(node.handle_in.x);
          ys.push(node.handle_in.y);
        }
        if (node.handle_out) {
          xs.push(node.handle_out.x);
          ys.push(node.handle_out.y);
        }
      }
      var left = Math.min.apply(null, xs);
      var top = Math.min.apply(null, ys);
      return {
        x: left,
        y: top,
        w: Math.max.apply(null, xs) - left,
        h: Math.max.apply(null, ys) - top
      };
    }
    return { x: shape.x, y: shape.y, w: shape.w, h: shape.h };
  }

  function gradientGeometry(box, gradient) {
    var cx = box.x + box.w / 2;
    var cy = box.y + box.h / 2;
    if (gradient.kind === "radial") {
      return [cx, cy, cx, cy, Math.hypot(box.w / 2, box.h / 2)];
    }
    var rad = (gradient.angle * Math.PI) / 180;
    var dx = Math.cos(rad);
    var dy = Math.sin(rad);
    var half = (Math.abs(dx) * box.w + Math.abs(dy) * box.h) / 2;
    return [cx - dx * half, cy - dy * half, cx + dx * half, cy + dy * half, 0];
  }

  function ink(value) {
    return value === "none" || value === "" ? "transparent" : value;
  }

  const gradientSurfaces = new WeakMap();

  function rasterGradient(ctx, shape, gradient, paint) {
    const bounds = gradientBox(shape);
    const frame = ctx.getTransform();
    if (Math.abs(frame.a * frame.d - frame.b * frame.c) < 1e-12) return "transparent";
    const inverse = m => {
      const det = m.a * m.d - m.b * m.c;
      return { a: m.d / det, b: -m.b / det, c: -m.c / det, d: m.a / det, e: (m.c * m.f - m.d * m.e) / det, f: (m.b * m.e - m.a * m.f) / det };
    };
    const corners = [[bounds.x, bounds.y], [bounds.x + bounds.w, bounds.y], [bounds.x, bounds.y + bounds.h], [bounds.x + bounds.w, bounds.y + bounds.h]].map(([x, y]) => applyAffine(frame, { x, y }));
    const left = Math.max(0, Math.floor(Math.min(...corners.map(p => p.x))));
    const top = Math.max(0, Math.floor(Math.min(...corners.map(p => p.y))));
    const right = Math.min(ctx.canvas.width, Math.ceil(Math.max(...corners.map(p => p.x))));
    const bottom = Math.min(ctx.canvas.height, Math.ceil(Math.max(...corners.map(p => p.y))));
    if (right <= left || bottom <= top) return "transparent";
    let canvas = gradientSurfaces.get(ctx.canvas);
    if (!canvas) { canvas = document.createElement("canvas"); gradientSurfaces.set(ctx.canvas, canvas); }
    if (canvas.width !== right - left) canvas.width = right - left;
    if (canvas.height !== bottom - top) canvas.height = bottom - top;
    const target = canvas.getContext("2d");
    const local = composeAffine(inverse(gradient.space.matrix), inverse(frame));
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.clearRect(0, 0, canvas.width, canvas.height);
    if (paint) {
      const points = [[left, top], [right, top], [left, bottom], [right, bottom]].map(([x, y]) => applyAffine(local, { x, y }));
      const xs = points.map(p => p.x), ys = points.map(p => p.y);
      const m = gradient.space.matrix;
      target.setTransform(frame.a, frame.b, frame.c, frame.d, frame.e - left, frame.f - top);
      target.transform(m.a, m.b, m.c, m.d, m.e, m.f);
      target.fillStyle = paint;
      target.fillRect(Math.min(...xs) - 1, Math.min(...ys) - 1, Math.max(...xs) - Math.min(...xs) + 2, Math.max(...ys) - Math.min(...ys) + 2);
    } else {
      const pixels = target.createImageData(canvas.width, canvas.height);
      const stops = gradient.stops.map(stop => ({ offset: stop.offset, color: mixBytes(stop.color) || [0, 0, 0, 0] }));
      const focus = clamp(gradient.space.focal, -0.999999, 0.999999);
      for (let y = 0; y < canvas.height; y += 1) {
        for (let x = 0; x < canvas.width; x += 1) {
          const p = applyAffine(local, { x: left + x + 0.5, y: top + y + 0.5 });
          const dx = p.x - focus;
          const value = gradient.kind === "linear" ? (p.x + 1) / 2 : (focus * dx + Math.sqrt(dx * dx + (1 - focus * focus) * p.y * p.y)) / (1 - focus * focus);
          const cycle = Math.floor(value);
          const fraction = value - cycle;
          const unit = gradient.space.spread === "reflect" && Math.abs(cycle % 2) === 1 ? 1 - fraction : fraction;
          let index = 0;
          while (index + 1 < stops.length && stops[index + 1].offset <= unit) index += 1;
          const a = stops[index];
          const b = stops[Math.min(index + 1, stops.length - 1)];
          const t = b.offset > a.offset ? clamp((unit - a.offset) / (b.offset - a.offset), 0, 1) : 0;
          const alpha = mix(a.color[3], b.color[3], t);
          const at = (y * canvas.width + x) * 4;
          for (let channel = 0; channel < 3; channel += 1) pixels.data[at + channel] = mix(a.color[channel], b.color[channel], t);
          pixels.data[at + 3] = alpha;
        }
      }
      target.putImageData(pixels, 0, 0);
    }
    const pattern = ctx.createPattern(canvas, "no-repeat");
    pattern.setTransform(composeAffine(inverse(frame), { a: 1, b: 0, c: 0, d: 1, e: left, f: top }));
    return pattern;
  }

  function fillStyle(ctx, shape) {
    var gradient = gradientOf(shape);
    if (!gradient) {
      return ink(shape.fill);
    }
    if (gradient.space) {
      const { matrix: m, spread, focal } = gradient.space;
      const determinant = m.a * m.d - m.b * m.c;
      if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) return "transparent";
      const radial = gradient.kind === "radial";
      const focus = clamp(focal, -0.999999, 0.999999);
      let first = 0;
      let last = 1;
      if (spread !== "pad") {
        const box = gradientBox(shape);
        const values = [[box.x, box.y], [box.x + box.w, box.y], [box.x, box.y + box.h], [box.x + box.w, box.y + box.h]].map(([x, y]) => {
          const u = (m.d * (x - m.e) - m.c * (y - m.f)) / determinant;
          const v = (-m.b * (x - m.e) + m.a * (y - m.f)) / determinant;
          if (!radial) return (u + 1) / 2;
          const dx = u - focus;
          return (focus * dx + Math.sqrt(dx * dx + (1 - focus * focus) * v * v)) / (1 - focus * focus);
        });
        first = radial ? 0 : Math.min(0, Math.floor(Math.min(...values)));
        last = Math.max(1, Math.ceil(Math.max(...values)));
      }
      if (last - first > 256) return rasterGradient(ctx, shape, gradient);
      const nx = m.d / determinant, ny = -m.c / determinant;
      const length = nx * nx + ny * ny;
      const paint = radial ? ctx.createRadialGradient(focus, 0, 0, focus * (1 - last), 0, last)
        : ctx.createLinearGradient(m.e + nx / length * (2 * first - 1), m.f + ny / length * (2 * first - 1), m.e + nx / length * (2 * last - 1), m.f + ny / length * (2 * last - 1));
      const stops = [{ offset: 0, color: gradient.stops[0].color }, ...gradient.stops, { offset: 1, color: gradient.stops[gradient.stops.length - 1].color }];
      for (let cycle = first; cycle < last; cycle += 1) {
        const reverse = spread === "reflect" && Math.abs(cycle % 2) === 1;
        for (const stop of reverse ? stops.slice().reverse() : stops) {
          paint.addColorStop((cycle + (reverse ? 1 - stop.offset : stop.offset) - first) / (last - first), stop.color);
        }
      }
      return radial ? rasterGradient(ctx, shape, gradient, paint) : paint;
    }
    var parts = gradientGeometry(gradientBox(shape), gradient);
    var paint =
      gradient.kind === "linear"
        ? ctx.createLinearGradient(parts[0], parts[1], parts[2], parts[3])
        : ctx.createRadialGradient(parts[0], parts[1], 0, parts[2], parts[3], parts[4]);
    for (var index = 0; index < gradient.stops.length; index += 1) {
      var stop = gradient.stops[index];
      paint.addColorStop(stop.offset, stop.color);
    }
    return paint;
  }

  function mixable(a, b) {
    if (a.kind !== b.kind) {
      return false;
    }
    if (a.kind === "Rect" || a.kind === "Ellipse") {
      return gradientsMixable(gradientOf(a), gradientOf(b));
    }
    if (a.kind === "Text" || a.kind === "Bitmap") {
      return true;
    }
    if (a.kind === "Instance") {
      return a.symbol === b.symbol;
    }
    if (a.kind === "Polygon") {
      return a.sides === b.sides && gradientsMixable(gradientOf(a), gradientOf(b));
    }
    if (a.kind === "Stroke") {
      return a.points.length === b.points.length && a.points.length > 1;
    }
    if (a.kind === "Path") {
      return (
        a.closed === b.closed &&
        a.nodes.length === b.nodes.length &&
        a.nodes.length > 1 &&
        gradientsMixable(gradientOf(a), gradientOf(b))
      );
    }
    if (a.kind === "Group") {
      return (
        a.children.length > 0 &&
        a.children.length === b.children.length &&
        a.children.every((child, index) => mixable(child, b.children[index]))
      );
    }
    if (a.kind === "Figure") {
      return (
        a.figure.bones.length === b.figure.bones.length &&
        a.figure.bones.every((bone, index) => {
          const other = b.figure.bones[index];
          return (
            bone.parent === other.parent &&
            bone.art.length === other.art.length &&
            bone.art.every((child, childIndex) => mixable(child, other.art[childIndex]))
          );
        })
      );
    }
    return false;
  }

  function mixShape(a, b, t) {
    if (t <= 0) {
      return a;
    }
    if (t >= 1) {
      return b;
    }
    if (a.kind !== b.kind) {
      return a;
    }
    const left = gradientOf(a), right = gradientOf(b);
    if (left && right && !!left.space !== !!right.space && gradientsMixable(left, right)) {
      const mapped = shape => {
        const gradient = gradientOf(shape);
        if (gradient.space) return shape;
        const [x1, y1, x2, y2, radius] = gradientGeometry(gradientBox(shape), gradient);
        const a = gradient.kind === "radial" ? Math.max(radius, 0.001) : (x2 - x1) / 2;
        const b = gradient.kind === "radial" ? 0 : (y2 - y1) / 2;
        return { ...shape, gradient: { ...gradient, space: { matrix: { a, b, c: -b, d: a, e: (x1 + x2) / 2, f: (y1 + y2) / 2 }, spread: "pad", focal: 0 } } };
      };
      return mixShape(mapped(a), mapped(b), t);
    }
    if (a.kind === "Instance" && a.symbol === b.symbol) {
      const identity = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
      return { ...a, matrix: mixPlacement(a.matrix || identity, b.matrix || identity, t), color: mixColorTransform(a.color, b.color, t), filters: mixSymbolFilters(a.filters, b.filters, t) };
    }
    if (a.kind === "Group") {
      if (!mixable(a, b)) {
        return a;
      }
      return {
        kind: "Group",
        blend: a.blend,
        color: mixColorTransform(a.color, b.color, t),
        clip: a.clip,
        filters: mixSymbolFilters(a.filters, b.filters, t),
        children: a.children.map((child, index) => mixShape(child, b.children[index], t))
      };
    }
    if (a.kind === "Figure") {
      if (!mixable(a, b)) {
        return a;
      }
      return {
        kind: "Figure",
        figure: {
          x: mix(a.figure.x, b.figure.x, t),
          y: mix(a.figure.y, b.figure.y, t),
          rotation: mix(a.figure.rotation, b.figure.rotation, t),
          bones: a.figure.bones.map((bone, index) => {
            const other = b.figure.bones[index];
            return {
              parent: bone.parent,
              anchor: mixPoint(bone.anchor, other.anchor, t),
              length: mix(bone.length, other.length, t),
              twist: mix(bone.twist, other.twist, t),
              width: mix(bone.width, other.width, t),
              color: mixColor(bone.color, other.color, t),
              art: bone.art.map((child, childIndex) => mixShape(child, other.art[childIndex], t))
            };
          })
        }
      };
    }
    if (a.kind === "Rect" || a.kind === "Ellipse" || a.kind === "Polygon") {
      if (a.kind === "Polygon" && a.sides !== b.sides) {
        return a;
      }
      const box = {
        x: mix(a.x, b.x, t),
        y: mix(a.y, b.y, t),
        w: mix(a.w, b.w, t),
        h: mix(a.h, b.h, t),
        fill: mixColor(a.fill, b.fill, t),
        stroke: mixColor(a.stroke, b.stroke, t),
        width: mix(a.width, b.width, t),
        gradient: mixGradient(gradientOf(a), gradientOf(b), t)
      };
      if (a.kind === "Polygon") {
        box.sides = a.sides;
      }
      return Object.assign({ kind: a.kind }, box);
    }
    if (a.kind === "Stroke") {
      if (a.points.length !== b.points.length || a.points.length < 2) {
        return a;
      }
      return {
        kind: "Stroke",
        points: a.points.map((point, index) => mixPoint(point, b.points[index], t)),
        color: mixColor(a.color, b.color, t),
        width: mix(a.width, b.width, t)
      };
    }
    if (a.kind === "Path") {
      if (
        a.closed !== b.closed ||
        a.nodes.length !== b.nodes.length ||
        a.nodes.length < 2
      ) {
        return a;
      }
      return {
        kind: "Path",
        nodes: a.nodes.map((node, index) => {
          const other = b.nodes[index];
          return {
            point: mixPoint(node.point, other.point, t),
            handle_in: mixHandle(node.handle_in, other.handle_in, node.point, other.point, t),
            handle_out: mixHandle(
              node.handle_out,
              other.handle_out,
              node.point,
              other.point,
              t
            )
          };
        }),
        closed: a.closed,
        strokeStyle: mixStrokeStyle(a.strokeStyle, b.strokeStyle, t),
        fill: mixColor(a.fill, b.fill, t),
        stroke: mixColor(a.stroke, b.stroke, t),
        width: mix(a.width, b.width, t),
        gradient: mixGradient(gradientOf(a), gradientOf(b), t)
      };
    }
    if (a.kind === "Text") {
      return {
        kind: "Text",
        x: mix(a.x, b.x, t),
        y: mix(a.y, b.y, t),
        text: a.text,
        size: mix(a.size, b.size, t),
        family: a.family,
        color: mixColor(a.color, b.color, t),
        spacing: mix(a.spacing || 0, b.spacing || 0, t),
        leading: mix(a.leading || TEXT_LEADING, b.leading || TEXT_LEADING, t),
        align: a.align || "left",
        matrix:
          a.matrix && b.matrix
            ? mixAffine(a.matrix, b.matrix, t)
            : a.matrix || b.matrix || null
      };
    }
    if (a.kind === "Bitmap") {
      return {
        kind: "Bitmap",
        x: mix(a.x, b.x, t),
        y: mix(a.y, b.y, t),
        w: mix(a.w, b.w, t),
        h: mix(a.h, b.h, t),
        source: a.source,
        matrix:
          a.matrix && b.matrix
            ? mixAffine(a.matrix, b.matrix, t)
            : a.matrix || b.matrix || null
      };
    }
    return a;
  }

  const IDENTITY_MATRIX = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

  function applyAffine(matrix, point) {
    return {
      x: matrix.a * point.x + matrix.c * point.y + matrix.e,
      y: matrix.b * point.x + matrix.d * point.y + matrix.f
    };
  }

  function composeAffine(outer, inner) {
    return {
      a: outer.a * inner.a + outer.c * inner.b,
      b: outer.b * inner.a + outer.d * inner.b,
      c: outer.a * inner.c + outer.c * inner.d,
      d: outer.b * inner.c + outer.d * inner.d,
      e: outer.a * inner.e + outer.c * inner.f + outer.e,
      f: outer.b * inner.e + outer.d * inner.f + outer.f
    };
  }

  function affineFrom(pivot, dx, dy, sx, sy, rotation) {
    const angle = (rotation * Math.PI) / 180;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const a = cos * sx;
    const b = sin * sx;
    const c = -sin * sy;
    const d = cos * sy;
    return {
      a: a,
      b: b,
      c: c,
      d: d,
      e: pivot.x - a * pivot.x - c * pivot.y + dx,
      f: pivot.y - b * pivot.x - d * pivot.y + dy
    };
  }

  function rotatedGradient(gradient, rotation) {
    if (!gradient) {
      return null;
    }
    return gradient.kind === "linear"
      ? { ...gradient, angle: gradient.angle + rotation }
      : gradient;
  }

  function transformedGradient(gradient, matrix, rotation) {
    if (!gradient?.space) return rotatedGradient(gradient, rotation);
    const placed = composeAffine(matrix, gradient.space.matrix);
    return { ...gradient, ...(gradient.kind === "linear" ? { angle: Math.atan2(placed.b, placed.a) * 180 / Math.PI } : {}), space: { ...gradient.space, matrix: placed } };
  }

  function cornersPath(corners, matrix, fill, stroke, width, gradient) {
    return {
      kind: "Path",
      nodes: corners.map(function (point) {
        return { point: applyAffine(matrix, point), handle_in: null, handle_out: null };
      }),
      closed: true,
      fill: fill,
      stroke: stroke,
      width: width,
      gradient: gradient
    };
  }

  function transformShape(shape, matrix, sx, sy, rotation) {
    if (shape.kind === "Group") {
      return {
        kind: "Group",
        blend: shape.blend,
        color: shape.color,
        clip: shape.clip?.map((child) => transformShape(child, matrix, sx, sy, rotation)),
        filters: shape.filters,
        children: shape.children.map(function (child) {
          return transformShape(child, matrix, sx, sy, rotation);
        })
      };
    }
    if (shape.kind === "Figure") {
      if (Math.abs(sx - sy) > 0.0001) {
        throw new Error("a figure cannot be stretched in one direction");
      }
      const scale = Math.sqrt(matrix.a * matrix.d - matrix.b * matrix.c);
      const grown = { a: scale, b: 0, c: 0, d: scale, e: 0, f: 0 };
      const moved = applyAffine(matrix, { x: shape.figure.x, y: shape.figure.y });
      return {
        kind: "Figure",
        figure: {
          x: moved.x,
          y: moved.y,
          rotation: shape.figure.rotation + rotation,
          bones: shape.figure.bones.map(function (bone) {
            return {
              parent: bone.parent,
              anchor: { x: bone.anchor.x * scale, y: bone.anchor.y * scale },
              length: bone.length * scale,
              twist: bone.twist,
              width: bone.width * scale,
              color: bone.color,
              art: bone.art.map(function (item) {
                return transformShape(item, grown, scale, scale, 0);
              })
            };
          })
        }
      };
    }
    if (shape.kind === "Instance") {
      return {
        ...shape,
        matrix: composeAffine(matrix, shape.matrix || IDENTITY_MATRIX)
      };
    }
    if (shape.kind === "Stroke") {
      return {
        ...shape,
        points: shape.points.map(function (point) {
          return applyAffine(matrix, point);
        })
      };
    }
    if (shape.kind === "Path") {
      return {
        ...shape,
        strokeStyle: shape.strokeStyle ? { ...shape.strokeStyle, matrix: composeAffine(matrix, shape.strokeStyle.matrix) } : shape.strokeStyle,
        gradient: transformedGradient(shape.gradient, matrix, 0),
        nodes: shape.nodes.map(function (node) {
          return {
            point: applyAffine(matrix, node.point),
            handle_in: node.handle_in ? applyAffine(matrix, node.handle_in) : null,
            handle_out: node.handle_out ? applyAffine(matrix, node.handle_out) : null
          };
        })
      };
    }
    if (shape.kind === "Text") {
      if (!shape.matrix && rotation === 0 && sx === sy) {
        const at = applyAffine(matrix, { x: shape.x, y: shape.y });
        return {
          ...shape,
          x: at.x,
          y: at.y,
          size: shape.size * sx,
          spacing: (shape.spacing || 0) * sx
        };
      }
      return {
        ...shape,
        matrix: shape.matrix ? composeAffine(matrix, shape.matrix) : matrix
      };
    }
    if (shape.kind === "Bitmap") {
      if (!shape.matrix && rotation === 0 && sx === sy) {
        const scale = Math.sqrt(matrix.a * matrix.d - matrix.b * matrix.c);
        const at = applyAffine(matrix, { x: shape.x, y: shape.y });
        return {
          kind: "Bitmap",
          x: at.x,
          y: at.y,
          w: shape.w * scale,
          h: shape.h * scale,
          source: shape.source
        };
      }
      return {
        ...shape,
        matrix: shape.matrix ? composeAffine(matrix, shape.matrix) : matrix
      };
    }
    if (shape.kind === "Ellipse" && rotation !== 0) {
      if (rotation % 90 !== 0) {
        throw new Error("ellipse cannot be rotated");
      }
      const center = applyAffine(matrix, {
        x: shape.x + shape.w / 2,
        y: shape.y + shape.h / 2
      });
      const odd = Math.abs(Math.trunc(rotation / 90)) % 2 === 1;
      const nw = odd ? shape.h * sy : shape.w * sx;
      const nh = odd ? shape.w * sx : shape.h * sy;
      return { ...shape, x: center.x - nw / 2, y: center.y - nh / 2, w: nw, h: nh, gradient: transformedGradient(shape.gradient, matrix, 0) };
    }
    if (shape.kind === "Rect" && rotation !== 0) {
      return cornersPath(
        [
          { x: shape.x, y: shape.y },
          { x: shape.x + shape.w, y: shape.y },
          { x: shape.x + shape.w, y: shape.y + shape.h },
          { x: shape.x, y: shape.y + shape.h }
        ],
        matrix,
        shape.fill,
        shape.stroke,
        shape.width,
        transformedGradient(shape.gradient, matrix, rotation)
      );
    }
    if (shape.kind === "Polygon" && rotation !== 0) {
      return cornersPath(
        polygonVertices(shape.x, shape.y, shape.w, shape.h, shape.sides),
        matrix,
        shape.fill,
        shape.stroke,
        shape.width,
        transformedGradient(shape.gradient, matrix, rotation)
      );
    }
    const corner = applyAffine(matrix, { x: shape.x, y: shape.y });
    return { ...shape, x: corner.x, y: corner.y, w: shape.w * sx, h: shape.h * sy, gradient: transformedGradient(shape.gradient, matrix, 0) };
  }

  function ellipseNodes(x, y, w, h) {
    const step = (Math.PI * 2) / 16;
    const k = (4 / 3) * Math.tan(step / 4);
    const nodes = [];
    for (let index = 0; index < 16; index += 1) {
      const angle = index * step;
      const point = {
        x: x + w / 2 + (w / 2) * Math.cos(angle),
        y: y + h / 2 + (h / 2) * Math.sin(angle)
      };
      const dx = (-w / 2) * Math.sin(angle) * k;
      const dy = (h / 2) * Math.cos(angle) * k;
      nodes.push({
        point: point,
        handle_in: { x: point.x - dx, y: point.y - dy },
        handle_out: { x: point.x + dx, y: point.y + dy }
      });
    }
    return nodes;
  }

  function mappedPaint(shape) {
    const gradient = gradientOf(shape);
    if (!gradient || gradient.space) return gradient;
    const [x1, y1, x2, y2, radius] = gradientGeometry(gradientBox(shape), gradient);
    const a = gradient.kind === "radial" ? Math.max(radius, 0.001) : (x2 - x1) / 2;
    const b = gradient.kind === "radial" ? 0 : (y2 - y1) / 2;
    return { ...gradient, space: { matrix: { a, b, c: -b, d: a, e: (x1 + x2) / 2, f: (y1 + y2) / 2 }, spread: "pad", focal: 0 } };
  }

  function bakeShape(shape, matrix) {
  if (shape.kind === "Path" && shape.width <= 0 && shape.stroke !== "none") return bakeShape({ ...shape, stroke: "none" }, matrix);
    if (shape.kind === "Group") return { ...shape, children: shape.children.map(child => bakeShape(child, matrix)), clip: shape.clip?.map(child => bakeShape(child, matrix)) };
    const outlined = ["Rect", "Ellipse", "Polygon"].includes(shape.kind) && shape.stroke !== "none" && shape.width > 0;
    const canonical = outlined || ["Figure", "Stroke"].includes(shape.kind) || shape.kind === "Path" && !shape.strokeStyle;
    if (matrix.a === 1 && matrix.b === 0 && matrix.c === 0 && matrix.d === 1 && !canonical) return transformShape(shape, matrix, 1, 1, 0);
    if (shape.kind === "Figure") {
      const children = [];
      const places = figurePlaces(shape.figure);
      shape.figure.bones.forEach((bone, index) => {
        const p = places[index], cos = Math.cos(p.angle), sin = Math.sin(p.angle);
        const place = composeAffine(matrix, { a: cos, b: sin, c: -sin, d: cos, e: p.base.x, f: p.base.y });
        if (bone.width > 0) children.push(bakeShape({ kind: "Stroke", points: [{ x: 0, y: 0 }, { x: bone.length, y: 0 }], color: bone.color, width: Math.max(1, bone.width) }, place));
        children.push(...bone.art.map(child => bakeShape(child, place)));
      });
      return { kind: "Group", children };
    }
    if (shape.kind === "Text" || shape.kind === "Bitmap" || shape.kind === "Instance") return { ...shape, matrix: composeAffine(matrix, shape.matrix || { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) };
    if (!outlined && matrix.b === 0 && matrix.c === 0 && matrix.a > 0 && matrix.d > 0 && ["Rect", "Ellipse", "Polygon"].includes(shape.kind)) return transformShape({ ...shape, gradient: mappedPaint(shape) }, matrix, matrix.a, matrix.d, 0);
    const style = { cap: "round", join: "round", miterLimit: 3, scaleMode: "normal", matrix: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, widths: [] };
    let ready = shape;
    const paint = mappedPaint(shape);
    if (shape.kind === "Stroke") {
      ready = { kind: "Path", nodes: shape.points.map(point => ({ point, handle_in: null, handle_out: null })), closed: false, fill: "none", stroke: shape.color, width: shape.width, strokeStyle: style };
    } else if (shape.kind === "Path") {
      ready = { ...shape, gradient: paint, strokeStyle: shape.strokeStyle || (shape.stroke !== "none" && shape.width > 0 ? style : undefined) };
    } else {
      let points;
      if (shape.kind === "Ellipse") points = ellipseNodes(shape.x, shape.y, shape.w, shape.h);
      else {
        if (shape.kind === "Rect") { style.cap = "butt"; style.join = "miter"; }
        const vertices = shape.kind === "Polygon" ? polygonVertices(shape.x, shape.y, shape.w, shape.h, shape.sides)
          : [{ x: shape.x, y: shape.y }, { x: shape.x + shape.w, y: shape.y }, { x: shape.x + shape.w, y: shape.y + shape.h }, { x: shape.x, y: shape.y + shape.h }];
        points = vertices.map(point => ({ point, handle_in: null, handle_out: null }));
      }
      ready = { kind: "Path", nodes: points, closed: true, fill: shape.fill, stroke: shape.width > 0 ? shape.stroke : "none", width: shape.width, gradient: paint, strokeStyle: style };
    }
    return transformShape(ready, matrix, 1, 1, 0);
  }

  function layerMatrix(place) {
    return affineFrom({ x: 0, y: 0 }, place.x, place.y, place.scale, place.scale, place.rotation);
  }

  function colorAlpha(value) {
    const digits = String(value).trim().replace(/^#/, "").toLowerCase();
    if (/[^0-9a-f]/.test(digits)) {
      return ["#000000", 1];
    }
    if (digits.length === 3 || digits.length === 4) {
      const nibble = function (index) {
        return (parseInt(digits.charAt(index), 16) * 17).toString(16).padStart(2, "0");
      };
      const alpha = digits.length === 4 ? parseInt(nibble(3), 16) / 255 : 1;
      return ["#" + nibble(0) + nibble(1) + nibble(2), alpha];
    }
    if (digits.length === 6 || digits.length === 8) {
      const alpha = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1;
      return ["#" + digits.slice(0, 6), alpha];
    }
    return ["#000000", 1];
  }

  function shadeColor(value, opacity) {
    if (opacity >= 0.999 || String(value).charAt(0) !== "#") {
      return value;
    }
    const parts = colorAlpha(value);
    const byte = Math.round(parts[1] * clamp(opacity, 0, 1) * 255);
    return parts[0] + byte.toString(16).padStart(2, "0");
  }

  function tintShape(shape, opacity) {
    const out = JSON.parse(JSON.stringify(shape));
    if (opacity >= 0.999) {
      return out;
    }
    if (out.kind === "Stroke" || out.kind === "Text") {
      out.color = shadeColor(out.color, opacity);
      return out;
    }
    if (out.kind === "Rect" || out.kind === "Ellipse" || out.kind === "Polygon" || out.kind === "Path") {
      out.fill = shadeColor(out.fill, opacity);
      out.stroke = shadeColor(out.stroke, opacity);
      if (out.gradient) {
        for (const stop of out.gradient.stops) {
          stop.color = shadeColor(stop.color, opacity);
        }
      }
      return out;
    }
    if (out.kind === "Group") {
      out.children = out.children.map(function (child) {
        return tintShape(child, opacity);
      });
      return out;
    }
    if (out.kind === "Figure") {
      for (const bone of out.figure.bones) {
        bone.color = shadeColor(bone.color, opacity);
        bone.art = bone.art.map(function (item) {
          return tintShape(item, opacity);
        });
      }
      return out;
    }
    return out;
  }

  function heldFrame(layer, frame) {
    const key = heldKey(layer, frame);
    return key ? key.frame : frame;
  }

  function localFrame(length, looping, first, elapsed) {
    if (looping === "singleFrame") {
      return first;
    }
    if (looping === "playOnce") {
      return Math.min(first + elapsed, Math.max(0, length - 1));
    }
    if (first >= length) {
      return first;
    }
    return (first + elapsed) % length;
  }

  function expandShapes(shapes, elapsed, symbols, book) {
    const out = [];
    for (const shape of shapes) {
      out.push(...expandShape(shape, elapsed, symbols, book));
    }
    return out;
  }

  function expandShape(shape, elapsed, symbols, book) {
    if (shape.kind === "Group") {
      return [
        { ...shape, clip: shape.clip ? expandShapes(shape.clip, elapsed, symbols, book) : shape.clip, children: expandShapes(shape.children, elapsed, symbols, book) }
      ];
    }
    if (shape.kind === "Figure") {
      return [{ ...shape, figure: { ...shape.figure, bones: shape.figure.bones.map((bone) => ({ ...bone, art: expandShapes(bone.art, elapsed, symbols, book) })) } }];
    }
    if (shape.kind !== "Instance") {
      return [JSON.parse(JSON.stringify(shape))];
    }
    if (!shape.visible) {
      return [];
    }
    let index = -1;
    for (let position = 0; position < symbols.length; position += 1) {
      if (symbols[position].id === shape.symbol) {
        index = position;
        break;
      }
    }
    if (index < 0) {
      return [JSON.parse(JSON.stringify(shape))];
    }
    const local = localFrame(
      timelineLength(symbols[index]),
      shape.looping,
      shape.firstFrame,
      elapsed
    );
    const matrix = shape.matrix || IDENTITY_MATRIX;
    const { children, isolate } = symbolShapes(index, local, symbols, book);
    return [
      {
        kind: "Group",
        blend: shape.blend || (isolate ? "layer" : undefined),
        color: shape.color,
        filters: shape.filters,
        children: children.map(function (item) {
          const baked = bakeShape(item, matrix);
          return baked ? baked : item;
        })
      }
    ];
  }

  function blendsWithSiblings(shape) {
    if (shape.kind === "Group") {
      if (shape.blend) return shape.blend !== "layer";
      return !shape.clip && !shape.color && !shape.filters?.length && shape.children.some(blendsWithSiblings);
    }
    return shape.kind === "Figure" && shape.figure.bones.some((bone) => bone.art.some(blendsWithSiblings));
  }

  function symbolShapes(index, frame, symbols, book) {
    const symbol = symbols[index];
    const key = symbol.id + ":" + frame;
    if (book.has(key)) {
      return book.get(key);
    }
    book.set(key, { children: [], isolate: false });
    const children = symbolLayers(symbol.layers, frame, 1, symbols, book);
    const out = { children, isolate: children.some(blendsWithSiblings) };
    book.set(key, out);
    return out;
  }

  function maskProvider(layers, position) {
    if (position === 0 || layers[position].guide) return undefined;
    let previous = position - 1;
    while (previous >= 0 && layers[previous].guide) previous -= 1;
    if (previous < 0) return undefined;
    let at = previous;
    while (at >= 0 && (layers[at].masked || layers[at].guide)) at -= 1;
    const provider = layers[at];
    return provider && !provider.folder && (provider.maskProvider || !layers[previous].masked) ? provider : undefined;
  }

  function layerParents(layers, frame, view = null) {
    const matrices = new Map();
    const attached = new Set();
    const collect = (items, inherited) => {
      for (const layer of items) {
        const pinned = inherited || layer.attachedToCamera;
        if (pinned) attached.add(layer.id);
        if (layer.folder) collect(layer.children || [], pinned);
      }
    };
    if (view) collect(layers, false);
    const find = (items, id) => {
      for (const layer of items) {
        if (layer.id === id) return layer;
        const nested = find(layer.children || [], id);
        if (nested) return nested;
      }
      return null;
    };
    return { viewFor(id) { return attached.has(id) ? null : view; }, matrix(id) {
      const path = [], seen = new Set();
      let current = id, inherited = IDENTITY_MATRIX;
      while (current) {
        if (matrices.has(current)) { inherited = matrices.get(current); break; }
        if (seen.has(current)) break;
        seen.add(current);
        const layer = find(layers, current), item = layer && evaluateLayerContent(layer, frame);
        if (!item) break;
        const key = heldKey(layer, frame), next = layer.keys[layer.keys.indexOf(key) + 1];
        let driver = key.rigMatrix || IDENTITY_MATRIX;
        if (key.tween && next && next.frame > key.frame) {
          driver = mixPlacement(driver, next.rigMatrix || IDENTITY_MATRIX, easeProgress((frame - key.frame) / (next.frame - key.frame), key.easing));
        }
        if (item.shapes[0]?.kind === "Instance") driver = item.shapes[0].matrix || IDENTITY_MATRIX;
        path.push([current, composeAffine(layerMatrix(item.transform), driver)]);
        current = key.parentLayer;
      }
      for (const [layer, local] of path.reverse()) {
        inherited = composeAffine(inherited, local);
        matrices.set(layer, inherited);
      }
      return matrices.get(id) || IDENTITY_MATRIX;
    } };
  }

  function inheritedMatrix(layer, frame, parents) {
    const parent = heldKey(layer, frame)?.parentLayer;
    return parent ? parents.matrix(parent) : null;
  }

  function displayMatrix(layer, frame, parents) {
    const parent = inheritedMatrix(layer, frame, parents);
    const view = parents.viewFor(layer.id);
    return !view ? parent : parent ? composeAffine(view, parent) : view;
  }

  function cameraLayerMatrix(scene, id, frame) {
    const parents = layerParents(scene.layers, frame, cameraView(scene.camera, frame));
    return parents.viewFor(id);
  }

  function layerParentMatrix(layers, id, frame) {
    for (const layer of layers) {
      if (layer.id === id) return inheritedMatrix(layer, frame, layerParents(layers, frame));
    }
    const find = items => {
      for (const layer of items) {
        if (layer.id === id) return layer;
        const child = find(layer.children || []);
        if (child) return child;
      }
      return null;
    };
    const layer = find(layers);
    return layer ? inheritedMatrix(layer, frame, layerParents(layers, frame)) : null;
  }

  function layerMask(layers, position, frame, symbols, book, parents) {
    if (!layers[position].masked) return null;
    const provider = maskProvider(layers, position);
    return maskFrom(provider, frame, symbols, book, parents) || (provider?.maskProvider ? {
      transform: { x: 0, y: 0, rotation: 0, scale: 1, opacity: 1 }, shapes: []
    } : null);
  }

  function symbolLayers(layers, frame, opacity, symbols, book, parents = layerParents(layers, frame)) {
    const out = [];
    for (let position = layers.length - 1; position >= 0; position -= 1) {
      const layer = layers[position];
      if (layer.maskProvider || layer.guide) continue;
      if (layer.folder) {
        if (layer.visible) {
          out.push(...symbolLayers(layer.children, frame, opacity * layer.opacity, symbols, book, parents));
        }
        continue;
      }
      const item = evaluateLayer(layer, frame);
      if (!item) {
        continue;
      }
      const ink = clamp(opacity * item.opacity, 0, 1);
      const elapsed = Math.max(0, frame - heldFrame(layer, frame));
      const local = layerMatrix(item.transform), parent = inheritedMatrix(layer, frame, parents);
      const place = parent ? composeAffine(parent, local) : local;
      const children = expandShapes(item.shapes, elapsed, symbols, book).map((shape) => tintShape(bakeShape(shape, place) || shape, ink));
      const mask = layerMask(layers, position, frame, symbols, book, parents);
      if (mask) {
        const local = layerMatrix(mask.transform);
        const matrix = mask.parentMatrix ? composeAffine(mask.parentMatrix, local) : local;
        out.push({ kind: "Group", children, clip: mask.shapes.map((shape) => bakeShape(shape, matrix) || shape) });
      } else {
        out.push(...children);
      }
    }
    return out;
  }

  function evaluateLayer(layer, frame) {
    if (!layer.visible || layer.guide) return null;
    return evaluateLayerContent(layer, frame);
  }

  function evaluateLayerContent(layer, frame) {
    if (frame >= layer.length) return null;
    const key = heldKey(layer, frame);
    if (!key) {
      return null;
    }
    let transform = { ...key.transform };
    let shapes = key.shapes;
    if (key.tween) {
      const next = layer.keys[layer.keys.indexOf(key) + 1];
      if (next) {
        const span = next.frame - key.frame;
        if (span > 0) {
          const t = easeProgress(clamp((frame - key.frame) / span, 0, 1), key.easing);
          transform = {
            x: transform.x + (next.transform.x - transform.x) * t,
            y: transform.y + (next.transform.y - transform.y) * t,
            rotation:
              transform.rotation + (next.transform.rotation - transform.rotation) * t,
            scale: transform.scale + (next.transform.scale - transform.scale) * t,
            opacity: transform.opacity + (next.transform.opacity - transform.opacity) * t
          };
          const morph = frame > key.frame ? key.morph : null;
          shapes = (morph ? morph.start : key.shapes).map((shape, position) => {
            const other = (morph ? morph.end : next.shapes)[position];
            return other ? mixShape(shape, other, t) : shape;
          });
        }
      }
    }
    return {
      folder: false,
      opacity: clamp(layer.opacity * transform.opacity, 0, 1),
      blend: layer.blend,
      effects: layer.effects,
      mask: null,
      transform,
      shapes,
      children: []
    };
  }

  function evaluateFolder(folder, frame, symbols, book, parents) {
    if (!folder.visible) {
      return null;
    }
    const children = evaluateLayers(folder.children, frame, symbols, book, parents);
    if (children.length === 0) {
      return null;
    }
    return {
      folder: true,
      opacity: clamp(folder.opacity, 0, 1),
      blend: folder.blend,
      effects: folder.effects,
      mask: null,
      transform: { x: 0, y: 0, rotation: 0, scale: 1, opacity: 1 },
      shapes: [],
      children
    };
  }

  function maskFrom(provider, frame, symbols, book, parents) {
    if (!provider || provider.folder || !provider.visible || frame >= provider.length) {
      return null;
    }
    const evaluated = evaluateLayer(provider, frame);
    if (!evaluated) {
      return null;
    }
    const elapsed = Math.max(0, frame - heldFrame(provider, frame));
    const mask = {
      transform: evaluated.transform,
      shapes: expandShapes(evaluated.shapes, elapsed, symbols, book)
    };
    const parent = displayMatrix(provider, frame, parents);
    if (parent) mask.parentMatrix = parent;
    return mask;
  }

  function evaluateLayers(layers, frame, symbols, book, parents = layerParents(layers, frame)) {
    const evaluated = [];
    layers.forEach((layer, position) => {
      if (layer.maskProvider || layer.guide) return;
      const result = layer.folder
        ? evaluateFolder(layer, frame, symbols, book, parents)
        : evaluateLayer(layer, frame);
      if (!result) {
        return;
      }
      if (!layer.folder) {
        const elapsed = Math.max(0, frame - heldFrame(layer, frame));
        result.shapes = expandShapes(result.shapes, elapsed, symbols, book);
      }
      if (!layer.folder) {
        const parent = displayMatrix(layer, frame, parents);
        if (parent) result.parentMatrix = parent;
      }
      result.mask = layerMask(layers, position, frame, symbols, book, parents);
      evaluated.push(result);
    });
    return evaluated;
  }

  function filterOf(effects) {
    if (!effects || effects.length === 0) {
      return "none";
    }
    return effects
      .map(function (effect) {
        return effect.kind === "blur"
          ? "blur(" + effect.radius + "px)"
          : "drop-shadow(" + effect.x + "px " + effect.y + "px " + effect.blur + "px " + effect.color + ")";
      })
      .join(" ");
  }

  function compositeOf(blend) {
    return blend && blend !== "normal" ? blend : "source-over";
  }

  function polygonVertices(x, y, w, h, sides) {
    const cx = x + w / 2;
    const cy = y + h / 2;
    const step = TAU / sides;
    const points = [];
    for (let index = 0; index < sides; index += 1) {
      const angle = -Math.PI / 2 + index * step;
      points.push({ x: cx + (w / 2) * Math.cos(angle), y: cy + (h / 2) * Math.sin(angle) });
    }
    return points;
  }

  const TEXT_ADVANCE = 0.6;
  const TEXT_LEADING = 1.2;

  function textLineWidth(line, size, spacing) {
    const count = [...line].length;
    if (count === 0) {
      return 0;
    }
    return Math.max(0, count * size * TEXT_ADVANCE + spacing * (count - 1));
  }

  function textBlockWidth(text, size, spacing) {
    return Math.max(...text.split("\n").map((line) => textLineWidth(line, size, spacing)), 0);
  }

  function textLineOffset(width, block, align) {
    if (align === "center") {
      return (block - width) / 2;
    }
    if (align === "right") {
      return block - width;
    }
    return 0;
  }

  function textLines(shape) {
    const spacing = shape.spacing || 0;
    const leading = shape.leading || TEXT_LEADING;
    const align = shape.align || "left";
    const block = textBlockWidth(shape.text, shape.size, spacing);
    const lineHeight = shape.size * leading;
    return shape.text.split("\n").map((text, index) => ({
      text,
      x: shape.x + textLineOffset(textLineWidth(text, shape.size, spacing), block, align),
      y: shape.y + index * lineHeight
    }));
  }

  function figurePlaces(figure) {
    const root = { x: figure.x, y: figure.y };
    const out = [];
    for (const bone of figure.bones) {
      const parent = bone.parent === null || bone.parent === undefined ? null : out[bone.parent];
      const frame = parent ? parent.tip : root;
      const parentAngle = parent ? parent.angle : (figure.rotation * Math.PI) / 180;
      const angle = parentAngle + (bone.twist * Math.PI) / 180;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const base = {
        x: frame.x + bone.anchor.x * cos - bone.anchor.y * sin,
        y: frame.y + bone.anchor.x * sin + bone.anchor.y * cos
      };
      out.push({
        base: base,
        tip: { x: base.x + bone.length * cos, y: base.y + bone.length * sin },
        angle: angle
      });
    }
    return out;
  }

  function imageFor(images, source) {
    const found = images.get(source);
    if (found) {
      return found;
    }
    const image = new Image();
    image.src = source;
    images.set(source, image);
    return image;
  }

  function bitmapSources(shape, out) {
    if (shape.kind === "Bitmap") {
      out.push(shape.source);
    } else if (shape.kind === "Group") {
      for (const child of shape.children) {
        bitmapSources(child, out);
      }
    } else if (shape.kind === "Figure") {
      for (const bone of shape.figure.bones) {
        for (const child of bone.art) {
          bitmapSources(child, out);
        }
      }
    }
    return out;
  }

  function projectSources(project) {
    const sources = [];
    for (const scene of project.scenes) {
      for (const layer of scene.layers) {
        collectLayerSources(layer, sources);
      }
    }
    for (const symbol of project.symbols || []) {
      for (const layer of symbol.layers) {
        collectLayerSources(layer, sources);
      }
    }
    return sources;
  }

  function collectLayerSources(layer, out) {
    if (layer.folder) {
      for (const child of layer.children) {
        collectLayerSources(child, out);
      }
      return out;
    }
    for (const key of layer.keys) {
      for (const shape of key.shapes) {
        bitmapSources(shape, out);
      }
    }
    return out;
  }

  function boundsOfPoints(points, padding = 0) {
    if (!points.length) return null;
    let left=Infinity, top=Infinity, right=-Infinity, bottom=-Infinity;
    for (const point of points) {
      left=Math.min(left,point.x); top=Math.min(top,point.y);
      right=Math.max(right,point.x); bottom=Math.max(bottom,point.y);
    }
    return { x:left-padding, y:top-padding, w:right-left+padding*2, h:bottom-top+padding*2 };
  }

  function transformBounds(box, matrix) {
    if (!box) return null;
    return boundsOfPoints([
      { x: box.x, y: box.y }, { x: box.x + box.w, y: box.y },
      { x: box.x, y: box.y + box.h }, { x: box.x + box.w, y: box.y + box.h }
    ].map((point) => applyAffine(matrix, point)));
  }

  function unionPaintBounds(boxes) {
    return boundsOfPoints(boxes.filter(Boolean).flatMap((box) => [
      { x: box.x, y: box.y }, { x: box.x + box.w, y: box.y + box.h }
    ]));
  }

  function paintBounds(shape, ctx) {
    if (shape.kind === "Instance") return null;
    if (shape.kind === "Path" && shape.strokeStyle && shape.stroke !== "none" && shape.width > 0) {
      const stroke = boundsOfPoints(strokeOutline(shape).flat());
      return shape.closed && (shape.fill !== "none" || shape.gradient) ? unionPaintBounds([stroke, gradientBox(shape)]) : stroke;
    }
    if (shape.kind === "Stroke") return boundsOfPoints(shape.points, shape.width / 2);
    if (shape.kind === "Text") {
      ctx.save();
      ctx.font = shape.size + "px " + shape.family;
      ctx.textBaseline = "hanging";
      ctx.letterSpacing = (shape.spacing || 0) + "px";
      const boxes = textLines(shape).map((line) => {
        const metrics = ctx.measureText(line.text);
        const left = metrics.actualBoundingBoxLeft || 0;
        const top = metrics.actualBoundingBoxAscent || 0;
        return { x: line.x - left, y: line.y - top,
          w: left + (metrics.actualBoundingBoxRight ?? metrics.width),
          h: top + (metrics.actualBoundingBoxDescent ?? shape.size) };
      });
      ctx.restore();
      return transformBounds(unionPaintBounds(boxes), shape.matrix || IDENTITY_MATRIX);
    }
    const box = gradientBox(shape);
    const padding = (shape.width || 0) / 2;
    return transformBounds({ x: box.x - padding, y: box.y - padding,
      w: box.w + padding * 2, h: box.h + padding * 2 }, shape.matrix || IDENTITY_MATRIX);
  }

  const colorSurfaces = new WeakMap();

  function scaledBlur(value, scale) {
    return Math.min(255, Math.max(0, (value - 1) * scale + 1));
  }

  function filterPadding(filters, scale) {
    let x = 0;
    let y = 0;
    for (const filter of filters) {
      x += Math.ceil(Math.max(0, (scaledBlur(filter.blurX, scale) - 1) / 2)) * filter.quality;
      y += Math.ceil(Math.max(0, (scaledBlur(filter.blurY, scale) - 1) / 2)) * filter.quality;
      if (filter.kind === "drop-shadow") {
        const angle = filter.angle * Math.PI / 180;
        x += Math.ceil(Math.abs(Math.cos(angle) * filter.distance * scale));
        y += Math.ceil(Math.abs(Math.sin(angle) * filter.distance * scale));
      }
    }
    return { x, y };
  }

  function blurAxis(input, output, width, height, size, horizontal, channels) {
    const radius = (size - 1) / 2;
    const whole = Math.ceil(radius) - 1;
    const edge = whole + 1;
    const weight = Math.floor((radius - whole) * 255) / 255;
    const length = horizontal ? width : height;
    const lines = horizontal ? height : width;
    const step = horizontal ? channels : width * channels;
    for (let line = 0; line < lines; line += 1) {
      const base = horizontal ? line * width * channels : line * channels;
      for (let channel = 0; channel < channels; channel += 1) {
        let sum = 0;
        for (let at = 0; at <= whole && at < length; at += 1) sum += input[base + at * step + channel];
        for (let at = 0; at < length; at += 1) {
          const left = at - edge;
          const right = at + edge;
          const edges = (left >= 0 ? input[base + left * step + channel] : 0) +
            (right < length ? input[base + right * step + channel] : 0);
          output[base + at * step + channel] = Math.floor((sum + weight * edges) / size);
          const remove = at - whole;
          const add = at + whole + 1;
          if (remove >= 0) sum -= input[base + remove * step + channel];
          if (add < length) sum += input[base + add * step + channel];
        }
      }
    }
  }

  function blurPixels(input, width, height, filter, scale, channels) {
    const x = scaledBlur(filter.blurX, scale);
    const y = scaledBlur(filter.blurY, scale);
    if (x <= 1 && y <= 1) return input;
    const first = new Uint8ClampedArray(input.length);
    const second = new Uint8ClampedArray(input.length);
    let current = input;
    let target = first;
    for (let pass = 0; pass < filter.quality; pass += 1) {
      for (const horizontal of [true, false]) {
        const size = horizontal ? x : y;
        if (size <= 1) continue;
        blurAxis(current, target, width, height, size, horizontal, channels);
        current = target;
        target = target === first ? second : first;
      }
    }
    return current;
  }

  function alphaSample(data, width, height, x, y) {
    const left = Math.floor(x);
    const top = Math.floor(y);
    const fx = x - left;
    const fy = y - top;
    let value = 0;
    for (let dy = 0; dy < 2; dy += 1) {
      for (let dx = 0; dx < 2; dx += 1) {
        const sx = left + dx;
        const sy = top + dy;
        if (sx >= 0 && sx < width && sy >= 0 && sy < height) {
          value += data[sy * width + sx] * (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy);
        }
      }
    }
    return value / 255;
  }

  function applySymbolFilters(pixels, width, height, filters, scale) {
    let current = new Uint8ClampedArray(pixels.data.length);
    for (let at = 0; at < current.length; at += 4) {
      const alpha = pixels.data[at + 3];
      for (let channel = 0; channel < 3; channel += 1) current[at + channel] = Math.round(pixels.data[at + channel] * alpha / 255);
      current[at + 3] = alpha;
    }
    for (const filter of filters) {
      if (filter.kind === "blur") {
        current = blurPixels(current, width, height, filter, scale, 4);
        continue;
      }
      const alpha = new Uint8ClampedArray(width * height);
      for (let i = 0; i < alpha.length; i += 1) alpha[i] = current[i * 4 + 3];
      const blurred = blurPixels(alpha, width, height, filter, scale, 1);
      const [hex, filterColorAlpha] = colorAlpha(filter.color);
      const rgb = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
      const angle = filter.angle * Math.PI / 180;
      const dx = filter.kind === "drop-shadow" ? Math.cos(angle) * filter.distance * scale : 0;
      const dy = filter.kind === "drop-shadow" ? Math.sin(angle) * filter.distance * scale : 0;
      const output = new Uint8ClampedArray(current.length);
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const at = (y * width + x) * 4;
          const sourceAlpha = current[at + 3] / 255;
          const sample = alphaSample(blurred, width, height, x - dx, y - dy);
          const glowAlpha = filter.alpha * filterColorAlpha * clamp((filter.inner ? 1 - sample : sample) * filter.strength, 0, 1);
          const mask = filter.inner ? sourceAlpha : filter.knockout ? 1 - sourceAlpha : 1;
          const effectAlpha = glowAlpha * mask;
          const keepSource = filter.knockout || filter.hideObject ? 0 : filter.inner ? 1 - glowAlpha : 1;
          const keepEffect = !filter.inner && !filter.knockout && !filter.hideObject ? 1 - sourceAlpha : 1;
          for (let channel = 0; channel < 3; channel += 1) {
            output[at + channel] = Math.round(rgb[channel] * effectAlpha * keepEffect + current[at + channel] * keepSource);
          }
          output[at + 3] = Math.round((effectAlpha * keepEffect + sourceAlpha * keepSource) * 255);
        }
      }
      current = output;
    }
    for (let at = 0; at < current.length; at += 4) {
      const alpha = current[at + 3];
      for (let channel = 0; channel < 3; channel += 1) pixels.data[at + channel] = alpha ? Math.round(current[at + channel] * 255 / alpha) : 0;
      pixels.data[at + 3] = alpha;
    }
  }

  function devicePaintBounds(shape, matrix, ctx, stageScale, includeFilters = true) {
    if (shape.kind === "Path" && shape.strokeStyle?.scaleMode === "none") {
      return paintBounds({ ...transformShape(shape, matrix, 1, 1, 0), width: shape.width * stageScale }, ctx);
    }
    if (shape.kind === "Group") {
      const bounds = unionPaintBounds(shape.children.map((child) => devicePaintBounds(child, matrix, ctx, stageScale)));
      if (!bounds || !includeFilters) return bounds;
      const padding = filterPadding((shape.filters || []).filter((filter) => filter.enabled !== false), stageScale);
      return { x: bounds.x - padding.x, y: bounds.y - padding.y, w: bounds.w + padding.x * 2, h: bounds.h + padding.y * 2 };
    }
    if (shape.kind === "Figure") {
      const places = figurePlaces(shape.figure);
      return unionPaintBounds(shape.figure.bones.flatMap((bone, i) => {
        const place = places[i];
        const sin = Math.sin(place.angle);
        const cos = Math.cos(place.angle);
        const frame = composeAffine(matrix, { a: cos, b: sin, c: -sin, d: cos, e: place.base.x, f: place.base.y });
        return [
          bone.length > 0 ? transformBounds(boundsOfPoints([place.base, place.tip], bone.width / 2), matrix) : null,
          ...bone.art.map((child) => devicePaintBounds(child, frame, ctx, stageScale))
        ];
      }));
    }
    return transformBounds(paintBounds(shape, ctx), matrix);
  }

  function drawStyledGroup(ctx, shape, images, stageScale) {
    const bounds = devicePaintBounds(shape, ctx.getTransform(), ctx, stageScale, false);
    if (!bounds) return;
    const filters = (shape.filters || []).filter((filter) => filter.enabled !== false);
    const padding = filterPadding(filters, stageScale);
    const left = Math.max(-padding.x, Math.floor(bounds.x - padding.x));
    const top = Math.max(-padding.y, Math.floor(bounds.y - padding.y));
    const width = Math.min(ctx.canvas.width + padding.x, Math.ceil(bounds.x + bounds.w + padding.x)) - left;
    const height = Math.min(ctx.canvas.height + padding.y, Math.ceil(bounds.y + bounds.h + padding.y)) - top;
    if (width <= 0 || height <= 0) return;
    let surface = colorSurfaces.get(ctx.canvas);
    if (!surface) {
      surface = document.createElement("canvas");
      colorSurfaces.set(ctx.canvas, surface);
    }
    if (surface.width !== width || surface.height !== height) {
      surface.width = width;
      surface.height = height;
    }
    const target = surface.getContext("2d", { willReadFrequently: true });
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.clearRect(0, 0, width, height);
    const matrix = ctx.getTransform();
    target.setTransform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e - left, matrix.f - top);
    for (const child of shape.children) drawShape(target, child, images, stageScale, true);
    const color = shape.color;
    const alphaOnly = color && color.mult.slice(0, 3).every((value) => value === 1) &&
      color.offset.every((value) => value === 0) && color.mult[3] >= 0 && color.mult[3] <= 1;
    const solidColor = color && color.mult.slice(0, 3).every((value) => value === 0) &&
      color.offset[3] === 0 && color.mult[3] >= 0 && color.mult[3] <= 1;
    if (solidColor) {
      target.save();
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.globalCompositeOperation = "source-in";
      target.globalAlpha = color.mult[3];
      target.fillStyle = "rgb(" + color.offset.slice(0, 3).map((value) => Math.round(clamp(value, 0, 255))).join(",") + ")";
      target.fillRect(0, 0, width, height);
      target.restore();
    }
    if (filters.length || (color && !solidColor && !alphaOnly)) {
      const pixels = target.getImageData(0, 0, width, height);
      if (color && !solidColor) {
        for (let y = 0; y < height; y += 1) {
          for (let x = 0; x < width; x += 1) {
            if (x + left < Math.floor(bounds.x) || x + left >= Math.ceil(bounds.x + bounds.w) ||
              y + top < Math.floor(bounds.y) || y + top >= Math.ceil(bounds.y + bounds.h)) continue;
            const at = (y * width + x) * 4;
            for (let channel = 0; channel < 4; channel += 1) {
              pixels.data[at + channel] = Math.round(clamp(pixels.data[at + channel] * color.mult[channel] + color.offset[channel], 0, 255));
            }
          }
        }
      }
      if (filters.length) applySymbolFilters(pixels, width, height, filters, stageScale);
      target.putImageData(pixels, 0, 0);
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (alphaOnly && !filters.length) ctx.globalAlpha *= color.mult[3];
    ctx.drawImage(surface, left, top);
    ctx.restore();
  }

  const clipSurfaces = new WeakMap();

  function drawClippedGroup(ctx, shape, images, stageScale, outlineOnly) {
    if (!shape.clip.length) return;
    const bounds = devicePaintBounds({ kind:"Group",children:shape.clip }, ctx.getTransform(), ctx, stageScale);
    if (!bounds) return;
    const left = Math.max(0, Math.floor(bounds.x));
    const top = Math.max(0, Math.floor(bounds.y));
    const width = Math.min(ctx.canvas.width, Math.ceil(bounds.x + bounds.w)) - left;
    const height = Math.min(ctx.canvas.height, Math.ceil(bounds.y + bounds.h)) - top;
    if (width <= 0 || height <= 0) return;
    let surfaces = clipSurfaces.get(ctx.canvas);
    if (!surfaces) {
      surfaces = [document.createElement("canvas"), document.createElement("canvas")];
      clipSurfaces.set(ctx.canvas, surfaces);
    }
    const matrix = ctx.getTransform();
    for (const surface of surfaces) {
      if (surface.width !== width) surface.width = width;
      if (surface.height !== height) surface.height = height;
      const target = surface.getContext("2d");
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.globalAlpha = 1;
      target.globalCompositeOperation = "source-over";
      target.clearRect(0, 0, width, height);
      target.setTransform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e - left, matrix.f - top);
    }
    const target = surfaces[0].getContext("2d");
    const mask = surfaces[1].getContext("2d");
    drawShape(target, { ...shape, clip: null }, images, stageScale, outlineOnly);
    for (const item of shape.clip) drawShape(mask, item, images, stageScale, true);
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.globalCompositeOperation = "destination-in";
    target.drawImage(surfaces[1], 0, 0);
    target.globalCompositeOperation = "source-over";
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(surfaces[0], left, top);
    ctx.restore();
  }

  function drawPathGeometry(ctx, nodes, closed) {
    ctx.beginPath();
    ctx.moveTo(nodes[0].point.x, nodes[0].point.y);
    const segments = closed ? nodes.length : nodes.length - 1;
    for (let index = 0; index < segments; index++) {
      const a = nodes[index], b = nodes[(index + 1) % nodes.length];
      const p1 = a.handle_out || a.point, p2 = b.handle_in || b.point;
      ctx.bezierCurveTo(p1.x,p1.y,p2.x,p2.y,b.point.x,b.point.y);
    }
    if (closed) ctx.closePath();
  }

  const blendSurfaces = new WeakMap();

  function drawBlendedGroup(ctx, shape, images, stageScale, outlineOnly) {
    const matrix = ctx.getTransform();
    const bounds = devicePaintBounds(shape, matrix, ctx, stageScale);
    if (!bounds) return;
    const left = Math.max(0, Math.floor(bounds.x));
    const top = Math.max(0, Math.floor(bounds.y));
    const width = Math.min(ctx.canvas.width, Math.ceil(bounds.x + bounds.w)) - left;
    const height = Math.min(ctx.canvas.height, Math.ceil(bounds.y + bounds.h)) - top;
    if (width <= 0 || height <= 0) return;
    let surface = blendSurfaces.get(ctx.canvas);
    if (!surface) {
      surface = document.createElement("canvas");
      blendSurfaces.set(ctx.canvas, surface);
    }
    if (surface.width !== width) surface.width = width;
    if (surface.height !== height) surface.height = height;
    const target = surface.getContext("2d");
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.globalAlpha = 1;
    target.globalCompositeOperation = "source-over";
    target.clearRect(0, 0, width, height);
    target.setTransform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e - left, matrix.f - top);
    drawShape(target, { ...shape, blend: undefined }, images, stageScale, outlineOnly);
    if (shape.blend === "invert") {
      target.save();
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.globalCompositeOperation = "source-in";
      target.fillStyle = "#ffffff";
      target.fillRect(0, 0, width, height);
      target.restore();
    }
    const operations = { add: "lighter", hardlight: "hard-light", invert: "difference", layer: "source-over" };
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = operations[shape.blend] || shape.blend;
    ctx.drawImage(surface, left, top);
    ctx.restore();
  }

  function drawShape(ctx, shape, images, stageScale = 1, outlineOnly = false) {
    if (shape.kind === "Group") {
      if (shape.blend) {
        drawBlendedGroup(ctx, shape, images, stageScale, outlineOnly);
        return;
      }
      if (shape.clip) {
        drawClippedGroup(ctx, shape, images, stageScale, outlineOnly);
        return;
      }
      if (shape.color || shape.filters?.some((filter) => filter.enabled !== false)) {
        drawStyledGroup(ctx, shape, images, stageScale);
        return;
      }
      for (const child of shape.children) {
        drawShape(ctx, child, images, stageScale, outlineOnly);
      }
      return;
    }
    if (shape.kind === "Instance") {
      return;
    }
    if (shape.kind === "Figure") {
      const places = figurePlaces(shape.figure);
      for (let index = 0; index < shape.figure.bones.length; index += 1) {
        const bone = shape.figure.bones[index];
        const place = places[index];
        ctx.save();
        ctx.translate(place.base.x, place.base.y);
        ctx.rotate(place.angle);
        if (bone.length > 0) {
          ctx.strokeStyle = ink(bone.color);
          ctx.lineWidth = Math.max(bone.width, 1);
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.lineTo(bone.length, 0);
          ctx.stroke();
        }
        for (const child of bone.art) {
          drawShape(ctx, child, images, stageScale, outlineOnly);
        }
        ctx.restore();
      }
      return;
    }
    if (shape.kind === "Stroke") {
      if (shape.points.length < 2) {
        return;
      }
      ctx.strokeStyle = ink(shape.color);
      ctx.lineWidth = shape.width;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(shape.points[0].x, shape.points[0].y);
      for (let index = 1; index < shape.points.length; index += 1) {
        ctx.lineTo(shape.points[index].x, shape.points[index].y);
      }
      ctx.stroke();
      return;
    }
    if (shape.kind === "Text") {
      ctx.save();
      if (shape.matrix) {
        const m = shape.matrix;
        ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
      }
      ctx.fillStyle = ink(shape.color);
      ctx.font = shape.size + "px " + shape.family;
      ctx.textBaseline = "hanging";
      ctx.letterSpacing = (shape.spacing || 0) + "px";
      for (const line of textLines(shape)) {
        ctx.fillText(line.text, line.x, line.y);
      }
      ctx.restore();
      return;
    }
    if (shape.kind === "Path") {
      const nodes = shape.nodes;
      if (nodes.length === 0) {
        return;
      }
      if (shape.closed) {
        ctx.fillStyle = fillStyle(ctx, shape);
      }
      ctx.strokeStyle = ink(shape.stroke);
      ctx.lineWidth = shape.width;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      drawPathGeometry(ctx,nodes,shape.closed);
      if (shape.closed) {
        ctx.fill();
      }
      if (shape.strokeStyle) {
        if (shape.stroke !== "none" && shape.width > 0) {
          const frame = shape.strokeStyle.scaleMode === "none" ? ctx.getTransform() : null;
          const placement = frame ? { a: frame.a / stageScale, b: frame.b / stageScale, c: frame.c / stageScale,
            d: frame.d / stageScale, e: frame.e / stageScale, f: frame.f / stageScale } : null;
          const placed = placement ? strokePlacement(shape, placement) : null;
          const strokeShape = placed?.shape || shape;
          const native = outlineOnly ? null : nativeStroke(strokeShape);
          if (native || placed?.matrix) ctx.save();
          if (placed?.matrix) {
            const m = placed.matrix;
            ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
          }
          if (native) {
            if (native.matrix) {
              const m = native.matrix;
              ctx.transform(m.a,m.b,m.c,m.d,m.e,m.f);
            }
            drawPathGeometry(ctx,native.nodes,shape.closed);
            ctx.lineCap = shape.strokeStyle.cap;
            ctx.lineJoin = shape.strokeStyle.join;
            ctx.miterLimit = shape.strokeStyle.miterLimit;
            ctx.stroke();
            ctx.restore();
            return;
          }
          ctx.fillStyle = ink(shape.stroke);
          ctx.beginPath();
          for (const polygon of strokeOutline(strokeShape)) {
            ctx.moveTo(polygon[0].x, polygon[0].y);
            for (let i = 1; i < polygon.length; i++) ctx.lineTo(polygon[i].x, polygon[i].y);
            ctx.closePath();
          }
          ctx.fill("nonzero");
          if (placed?.matrix) ctx.restore();
        }
      } else ctx.stroke();
      return;
    }
    if (shape.kind === "Bitmap") {
      const image = imageFor(images, shape.source);
      if (!image.complete) {
        return;
      }
      ctx.save();
      if (shape.matrix) {
        const m = shape.matrix;
        ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
      }
      ctx.drawImage(image, shape.x, shape.y, shape.w, shape.h);
      ctx.restore();
      return;
    }
    ctx.fillStyle = fillStyle(ctx, shape);
    ctx.strokeStyle = ink(shape.stroke);
    ctx.lineWidth = shape.width;
    ctx.lineCap = "butt";
    ctx.lineJoin = shape.kind === "Polygon" ? "round" : "miter";
    ctx.beginPath();
    if (shape.kind === "Rect") {
      ctx.rect(shape.x, shape.y, shape.w, shape.h);
    } else if (shape.kind === "Ellipse") {
      ctx.ellipse(shape.x + shape.w / 2, shape.y + shape.h / 2, shape.w / 2, shape.h / 2, 0, 0, TAU);
    } else {
      const points = polygonVertices(shape.x, shape.y, shape.w, shape.h, shape.sides);
      ctx.moveTo(points[0].x, points[0].y);
      for (let index = 1; index < points.length; index += 1) {
        ctx.lineTo(points[index].x, points[index].y);
      }
      ctx.closePath();
    }
    ctx.fill();
    ctx.stroke();
  }

  function audioPlan(project) {
    if (!project.sounds?.length) return [];
    const assets = new Map(project.sounds.map((asset) => [asset.id, asset]));
    const symbols = new Map((project.symbols || []).map((symbol) => [symbol.id, symbol]));
    const audible = new Set();
    const referenced = (shapes) => shapes.flatMap((shape) => shape.kind === "Instance" ? [shape.symbol] : shape.kind === "Group" ? referenced(shape.children) : []);
    const hasSound = (layers) => layers.some((layer) => !layer.guide && (layer.keys.some((key) => key.sound) || hasSound(layer.children || [])));
    const references = (layers) => layers.flatMap((layer) => layer.guide ? [] : [...layer.keys.flatMap((key) => referenced(key.shapes)), ...references(layer.children || [])]);
    for (const symbol of symbols.values()) if (hasSound(symbol.layers)) audible.add(symbol.id);
    let changed = true;
    while (changed) {
      changed = false;
      for (const symbol of symbols.values()) {
        if (!audible.has(symbol.id) && references(symbol.layers).some((id) => audible.has(id))) {
          audible.add(symbol.id);
          changed = true;
        }
      }
    }
    const events = [];
    const fps = project.fps;
    const visit = (layers, offset, low, high, scope, chain) => {
      for (const layer of layers) {
        if (!layer.visible || layer.guide) continue;
        if (layer.folder) { visit(layer.children, offset, low, high, scope, chain); continue; }
        for (let i = 0; i < layer.keys.length; i += 1) {
          const key = layer.keys[i];
          const at = offset + key.frame;
          const end = Math.min(high, offset + (layer.keys[i + 1]?.frame ?? layer.length));
          if (end <= low || at >= high) continue;
          const cue = key.sound;
          const asset = cue && assets.get(cue.sound);
          if (asset && (at >= low || cue.sync === "stream")) {
            const from = Math.min(asset.samples / asset.sampleRate, cue.inPoint / 44100);
            const to = Math.min(asset.samples / asset.sampleRate, cue.outPoint === null ? Infinity : cue.outPoint / 44100);
            const cycle = Math.max(0, to - from);
            const limit = cue.sync === "stream" ? end : high;
            const finish = cue.looping ? limit / fps : Math.min(limit / fps, at / fps + cycle * Math.max(1, cue.loops));
            if (cue.sync === "stop" || cycle > 0) events.push({ cue, asset, start: at / fps, end: finish, low: low / fps, from, cycle, scope });
          }
          const placements = (shapes, path = "") => {
            for (let index = 0; index < shapes.length; index += 1) {
              const shape = shapes[index];
              if (shape.kind === "Group") { placements(shape.children, `${path}/${index}`); continue; }
              if (shape.kind !== "Instance" || !shape.visible || !audible.has(shape.symbol) || chain.includes(shape.symbol)) continue;
              const symbol = symbols.get(shape.symbol);
              const length = timelineLength(symbol);
              if (shape.firstFrame >= length || shape.looping === "singleFrame") continue;
              const step = shape.looping === "loop" ? length : Infinity;
              for (let start = at - shape.firstFrame; start < end; start += step) {
                if (events.length > 100000) throw new Error("Audio timeline contains too many sound events.");
                visit(symbol.layers, start, Math.max(low, at), end, `${scope}/${layer.id}/${key.frame}${path}/${index}/${shape.symbol}`, [...chain, shape.symbol]);
              }
            }
          };
          if (audible.size) placements(key.shapes);
        }
      }
    };
    let offset = 0;
    for (const scene of project.scenes) {
      const length = timelineLength(scene);
      visit(scene.layers, offset, offset, offset + length, scene.id, []);
      offset += length;
    }
    const start = (project.startFrame || 0) / fps;
    const finish = project.endFrame === null || project.endFrame === undefined ? offset / fps : (project.endFrame + 1) / fps;
    const out = [];
    events.sort((a, b) => a.start - b.start);
    for (const event of events) {
      const matching = out.filter((other) => other.scope === event.scope && other.asset.id === event.asset.id && other.end > event.start);
      if (event.cue.sync === "stop") {
        for (const other of matching) other.end = event.start;
        continue;
      }
      if (event.cue.sync === "start" && matching.length) continue;
      out.push(event);
    }
    return out.filter((event) => event.end > start && event.start < finish).map((event) => ({
      ...event, low: Math.max(start, event.low) - start, start: event.start - start, end: Math.min(finish, event.end) - start
    }));
  }

  const decodedSounds = new Map();
  const decodedSoundBudget = 64 * 1024 * 1024;

  function trimDecodedSounds() {
    let bytes = [...decodedSounds.values()].reduce((total, entry) => total + entry.bytes, 0);
    while (decodedSounds.size > 8 || bytes > decodedSoundBudget) {
      const oldest = decodedSounds.keys().next().value;
      bytes -= decodedSounds.get(oldest).bytes;
      decodedSounds.delete(oldest);
    }
  }

  function decodeSound(asset) {
    const existing = decodedSounds.get(asset.source);
    if (existing) {
      decodedSounds.delete(asset.source);
      decodedSounds.set(asset.source, existing);
      return existing.promise;
    }
    if (!asset.source.startsWith("data:audio/")) return Promise.reject(new Error("Sound must be embedded in the project."));
    const decoder = new OfflineAudioContext(2, 1, 48000);
    const entry = { bytes: 0, promise: null };
    entry.promise = fetch(asset.source).then((response) => response.arrayBuffer()).then((bytes) => decoder.decodeAudioData(bytes)).then(buffer => {
      if (decodedSounds.get(asset.source) === entry) {
        entry.bytes = asset.source.length * 2 + (buffer.length || 0) * buffer.numberOfChannels * 4;
        if (entry.bytes > decodedSoundBudget) decodedSounds.delete(asset.source);
        trimDecodedSounds();
      }
      return buffer;
    }).catch(error => {
      if (decodedSounds.get(asset.source) === entry) decodedSounds.delete(asset.source);
      throw error;
    });
    decodedSounds.set(asset.source, entry);
    trimDecodedSounds();
    return entry.promise;
  }

  function soundLevel(event, position, channel) {
    const points = event.cue.envelope;
    let level = 1;
    if (points.length) {
      const mark = position * 44100;
      const index = points.findIndex((point) => point.mark >= mark);
      const field = channel === 0 ? "left" : "right";
      if (index < 0) level = points[points.length - 1][field] / 32768;
      else if (index === 0) level = points[0][field] / 32768;
      else {
        const a = points[index - 1];
        const b = points[index];
        level = mix(a[field], b[field], (mark - a.mark) / Math.max(1, b.mark - a.mark)) / 32768;
      }
    }
    if (points.length) return level;
    const progress = clamp((position - event.from) / event.cycle, 0, 1);
    const effect = event.cue.effect;
    if (effect === "left channel" && channel === 1 || effect === "right channel" && channel === 0) return 0;
    if (effect === "fade in") level *= progress;
    if (effect === "fade out") level *= 1 - progress;
    if (effect === "fade left to right") level *= channel === 0 ? 1 - progress : progress;
    if (effect === "fade right to left") level *= channel === 0 ? progress : 1 - progress;
    return level;
  }

  function scheduleSounds(context, destination, plan, buffers, from, to, shift, active) {
    for (const event of plan) {
      const begin = Math.max(from, event.low, event.start);
      const end = Math.min(to, event.end);
      if (end <= begin) continue;
      const first = Math.floor((begin - event.start) / event.cycle);
      for (let repeat = first; event.start + repeat * event.cycle < end; repeat += 1) {
        const origin = event.start + repeat * event.cycle;
        const left = Math.max(begin, origin);
        const right = Math.min(end, origin + event.cycle);
        if (right <= left) continue;
        const position = event.from + left - origin;
        const source = context.createBufferSource();
        source.buffer = buffers.get(event.asset.id);
        const splitter = context.createChannelSplitter(2);
        const merger = context.createChannelMerger(2);
        source.connect(splitter);
        for (let channel = 0; channel < 2; channel += 1) {
          const gain = context.createGain();
          splitter.connect(gain, source.buffer.numberOfChannels > 1 ? channel : 0);
          gain.connect(merger, 0, channel);
          const at = left + shift;
          gain.gain.setValueAtTime(soundLevel(event, position, channel), at);
          const marks = event.cue.envelope.map((point) => point.mark / 44100).filter((mark) => mark > position && mark < position + right - left);
          marks.push(position + right - left);
          for (const mark of marks) gain.gain.linearRampToValueAtTime(soundLevel(event, mark, channel), at + mark - position);
        }
        merger.connect(destination);
        source.start(left + shift, position, right - left);
        if (active) { active.add(source); source.onended = () => { source.disconnect(); splitter.disconnect(); merger.disconnect(); active.delete(source); }; }
      }
    }
  }

  const audioResources = new WeakMap();

  function createAudio(project, previous) {
    const plan = audioPlan(project);
    const assets = [...new Map(plan.map((event) => [event.asset.id, event.asset])).values()];
    const buffers = new Map();
    const resources = new Map();
    for (const asset of assets) {
      const pending = audioResources.get(previous)?.get(asset.source);
      if (pending) resources.set(asset.source, pending);
    }
    const active = new Set();
    let context = null;
    let output = null;
    let timer = null;
    let epoch = 0;
    let scheduled = 0;
    let generation = 0;
    let muted = false;
    let prepared = null;
    const stop = () => {
      generation += 1;
      if (timer !== null) clearInterval(timer);
      timer = null;
      for (const source of active) { try { source.stop(); } catch {} }
      active.clear();
    };
    const ready = () => prepared || (prepared = Promise.all(assets.map(async (asset) => {
      let pending = resources.get(asset.source);
      if (!pending) { pending = decodeSound(asset); resources.set(asset.source, pending); }
      try { buffers.set(asset.id, await pending); }
      catch (error) { if (resources.get(asset.source) === pending) resources.delete(asset.source); throw error; }
    })).catch((error) => { prepared = null; throw error; }));
    const audio = {
      hasSounds: plan.length > 0,
      ready,
      stop,
      setMuted(value) { muted = value; if (output) output.gain.value = value ? 0 : 1; },
      async start(position) {
        stop();
        if (!plan.length) return;
        const current = generation;
        if (!context) { context = new AudioContext(); output = context.createGain(); output.connect(context.destination); }
        await context.resume();
        await ready();
        if (current !== generation) return;
        output.gain.value = muted ? 0 : 1;
        epoch = context.currentTime - position;
        scheduled = position;
        const pump = () => {
          const now = context.currentTime - epoch;
          const end = now + 3;
          scheduleSounds(context, output, plan, buffers, Math.max(now, scheduled), end, epoch, active);
          scheduled = end;
        };
        pump();
        timer = setInterval(pump, 500);
      },
      position() { return timer === null || !context ? null : context.currentTime - epoch; },
      async render(position, duration, sampleRate = 48000) {
        await ready();
        const context = new OfflineAudioContext(2, Math.max(1, Math.round(duration * sampleRate)), sampleRate);
        scheduleSounds(context, context.destination, plan, buffers, position, position + duration, -position, null);
        return context.startRendering();
      },
      dispose() { stop(); if (context) context.close(); }
    };
    audioResources.set(audio, resources);
    return audio;
  }

  function load(project) {
    const audio = createAudio(project);
    let playGeneration = 0;
    const images = new Map();
    const scenes = project.scenes;
    const scale = project.scale;
    const width = project.width;
    const height = project.height;
    const startFrame = project.startFrame;
    const endFrame = project.endFrame;
    let frameCount = 0;
    if (endFrame === null) {
      for (const scene of scenes) {
        frameCount += timelineLength(scene);
      }
    } else {
      frameCount = endFrame - startFrame + 1;
    }
    let frame = 0;
    let playing = false;
    let loop = project.loop;
    let timer = null;
    let canvas = null;
    let ctx = null;
    let buffer = null;
    let bctx = null;
    let scratch = null;
    let sctx = null;
    const surfaces = [];
    for (const source of projectSources(project)) {
      const image = imageFor(images, source);
      if (!image.complete) {
        image.addEventListener("load", render);
      }
    }

    function evaluate(at) {
      let scene = scenes[0];
      let local = at;
      if (endFrame !== null) {
        local = startFrame + at;
      } else {
        let index = 0;
        while (index < scenes.length - 1 && local >= timelineLength(scenes[index])) {
          local -= timelineLength(scenes[index]);
          index += 1;
        }
        scene = scenes[index];
      }
      const parents = layerParents(scene.layers, local, cameraView(scene.camera, local));
      return evaluateLayers(scene.layers, local, project.symbols || [], new Map(), parents);
    }

    function surface(depth) {
      let entry = surfaces[depth];
      if (!entry) {
        const holder = document.createElement("canvas");
        holder.width = width;
        holder.height = height;
        entry = { canvas: holder, ctx: holder.getContext("2d") };
        surfaces[depth] = entry;
      }
      return entry;
    }

    function composite(target, layer, source) {
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.globalAlpha = layer.opacity;
      target.globalCompositeOperation = compositeOf(layer.blend);
      target.filter = filterOf(layer.effects);
      target.drawImage(source, 0, 0);
      target.filter = "none";
      target.globalCompositeOperation = "source-over";
      target.globalAlpha = 1;
    }

    function renderList(list, target, depth) {
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const layer = list[index];
        if (layer.folder) {
          const holder = surface(depth);
          holder.ctx.setTransform(1, 0, 0, 1, 0, 0);
          holder.ctx.clearRect(0, 0, width, height);
          renderList(layer.children, holder.ctx, depth + 1);
          composite(target, layer, holder.canvas);
          continue;
        }
        if (!layer.mask && layer.opacity === 1 && compositeOf(layer.blend) === "source-over" && filterOf(layer.effects) === "none") {
          target.save();
          target.setTransform(scale, 0, 0, scale, 0, 0);
          if (layer.parentMatrix) { const m = layer.parentMatrix; target.transform(m.a, m.b, m.c, m.d, m.e, m.f); }
          target.translate(layer.transform.x, layer.transform.y);
          target.rotate((layer.transform.rotation * Math.PI) / 180);
          target.scale(layer.transform.scale, layer.transform.scale);
          for (const shape of layer.shapes) drawShape(target, shape, images, scale);
          target.restore();
          continue;
        }
        bctx.setTransform(1, 0, 0, 1, 0, 0);
        bctx.clearRect(0, 0, width, height);
        bctx.setTransform(scale, 0, 0, scale, 0, 0);
        if (layer.parentMatrix) { const m = layer.parentMatrix; bctx.transform(m.a, m.b, m.c, m.d, m.e, m.f); }
        bctx.translate(layer.transform.x, layer.transform.y);
        bctx.rotate((layer.transform.rotation * Math.PI) / 180);
        bctx.scale(layer.transform.scale, layer.transform.scale);
        for (const shape of layer.shapes) {
          drawShape(bctx, shape, images, scale);
        }
        let source = buffer;
        if (layer.mask) {
          sctx.setTransform(1, 0, 0, 1, 0, 0);
          sctx.clearRect(0, 0, width, height);
          sctx.setTransform(scale, 0, 0, scale, 0, 0);
          if (layer.mask.parentMatrix) { const m = layer.mask.parentMatrix; sctx.transform(m.a, m.b, m.c, m.d, m.e, m.f); }
          sctx.translate(layer.mask.transform.x, layer.mask.transform.y);
          sctx.rotate((layer.mask.transform.rotation * Math.PI) / 180);
          sctx.scale(layer.mask.transform.scale, layer.mask.transform.scale);
          for (const shape of layer.mask.shapes) {
            drawShape(sctx, shape, images, scale, true);
          }
          sctx.setTransform(1, 0, 0, 1, 0, 0);
          sctx.globalCompositeOperation = "source-in";
          sctx.drawImage(buffer, 0, 0);
          sctx.globalCompositeOperation = "source-over";
          source = scratch;
        }
        composite(target, layer, source);
      }
    }

    function render() {
      if (!ctx) {
        return;
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (project.background) {
        ctx.fillStyle = project.background;
        ctx.fillRect(0, 0, width, height);
      }
      renderList(evaluate(frame), ctx, 0);
    }

    function tick() {
      const position = audio.position();
      const next = position === null ? frame + 1 : Math.floor(position * project.fps);
      if (next < frameCount) {
        frame = next;
      } else if (loop) {
        frame = 0;
        if (audio.hasSounds) audio.start(0).catch(() => player.pause());
      } else {
        frame = frameCount - 1;
        player.pause();
      }
      render();
    }

    const player = {
      audio,
      async ready() {
        await Promise.all([...new Set(projectSources(project))].map(source => imageFor(images, source).decode()));
        await audio.ready();
      },
      mount(target) {
        canvas = target;
        canvas.width = project.width;
        canvas.height = project.height;
        ctx = canvas.getContext("2d");
        buffer = document.createElement("canvas");
        buffer.width = project.width;
        buffer.height = project.height;
        bctx = buffer.getContext("2d");
        scratch = document.createElement("canvas");
        scratch.width = project.width;
        scratch.height = project.height;
        sctx = scratch.getContext("2d");
        render();
      },
      play() {
        if (playing || !ctx) {
          return;
        }
        playing = true;
        const generation = ++playGeneration;
        if (audio.hasSounds) {
          return audio.start(frame / project.fps).then(() => {
            if (playing && playGeneration === generation) timer = setInterval(tick, 1000 / project.fps);
          }).catch((error) => { if (generation === playGeneration) player.pause(); throw error; });
        }
        timer = setInterval(tick, 1000 / project.fps);
      },
      pause() {
        playing = false;
        playGeneration += 1;
        audio.stop();
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
      },
      seek(value) {
        frame = clamp(Math.floor(value), 0, frameCount - 1);
        if (playing && audio.hasSounds) audio.start(frame / project.fps).catch(() => player.pause());
        render();
      },
      setLoop(value) {
        loop = value;
      },
      get frame() {
        return frame;
      },
      get frameCount() {
        return frameCount;
      },
      get fps() {
        return project.fps;
      },
      get playing() {
        return playing;
      }
    };
    return player;
  }

  const api = { load, audioPlan, createAudio, layerParentMatrix, cameraLayerMatrix, strokeOutline, nativeStroke, strokePlacement, bakeShape, strokeWidthAt, mixStrokeStyle, strokeFrame, strokeNearest, polygonVertices, gradientGeometry };
  root.StickMate = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
