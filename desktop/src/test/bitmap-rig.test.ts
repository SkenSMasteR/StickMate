import { describe, expect, it } from 'vitest';
import { nearestBone, skeleton, type RigSegment } from '@/lib/bitmap-rig';
import { figurePlaces, swingFigure } from '@/lib/document';
const segments: RigSegment[] = [
 {start:{x:40,y:60},end:{x:40,y:160},parent:null},
 {start:{x:40,y:160},end:{x:140,y:160},parent:0}
];
describe('PNG bone binding',()=>{
 it('reconstructs drawn joints and connected hierarchy',()=>{
 const f=skeleton(segments), places=figurePlaces(f);
 places.forEach((p,i)=>{expect(p.base.x).toBeCloseTo(segments[i].start.x);expect(p.base.y).toBeCloseTo(segments[i].start.y);expect(p.tip.x).toBeCloseTo(segments[i].end.x);expect(p.tip.y).toBeCloseTo(segments[i].end.y);});
 const posed=swingFigure(f,0,{x:140,y:60})!;
 const moved=figurePlaces(posed);expect(moved[1].base.x).toBeCloseTo(moved[0].tip.x);expect(moved[1].base.y).toBeCloseTo(moved[0].tip.y);
 });
 it('assigns pixels to the closest segment including endpoints',()=>{
 expect(nearestBone({x:42,y:80},segments)).toBe(0);
 expect(nearestBone({x:120,y:163},segments)).toBe(1);
 expect(nearestBone({x:180,y:160},segments)).toBe(1);
 });
});

it('binds transparent pixels once and preserves the bitmap rest transform', async () => {
 const { vi } = await import('vitest');
 const { bindBitmap } = await import('@/lib/bitmap-rig');
 const masks: number[][] = [];
 const pixels = new Uint8ClampedArray([255,0,0,255,0,255,0,128]);
 vi.stubGlobal('Image', class { naturalWidth=2; naturalHeight=1; onload=()=>{}; set src(_:string){queueMicrotask(()=>this.onload());} });
 const ctx = {drawImage:vi.fn(),getImageData:()=>({data:pixels}),createImageData:()=>({data:new Uint8ClampedArray(8)}),putImageData:(mask:{data:Uint8ClampedArray})=>masks.push([...mask.data])};
 vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockReturnValue(ctx as never);
 vi.spyOn(HTMLCanvasElement.prototype,'toDataURL').mockReturnValue('data:image/png;base64,test');
 try {
 const bitmap = {kind:'Bitmap' as const,x:0,y:0,w:200,h:100,source:'data:image/png;base64,input',matrix:{a:1,b:0,c:0,d:1,e:10,f:20}};
 const result=await bindBitmap(bitmap,segments);
 expect(result.kind).toBe('Figure');if(result.kind!=='Figure')return;
 expect(masks.reduce((sum,m)=>sum+m[3],0)).toBe(255);
 expect(masks.reduce((sum,m)=>sum+m[7],0)).toBe(128);
 const places=figurePlaces(result.figure);
 result.figure.bones.forEach((bone,i)=>{const art=bone.art[0];if(art.kind!=='Bitmap')throw Error('bitmap required');const m=art.matrix!,p=places[i],c=Math.cos(p.angle),s=Math.sin(p.angle);expect(c*m.e-s*m.f+p.base.x).toBeCloseTo(10);expect(s*m.e+c*m.f+p.base.y).toBeCloseTo(20);expect(c*m.a-s*m.b).toBeCloseTo(1);});
 } finally {vi.unstubAllGlobals();vi.restoreAllMocks();}
});
