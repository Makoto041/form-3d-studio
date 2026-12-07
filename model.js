/* Parametric closed-bottom planter. Coordinates and STL units: mm. */
const Model = (() => {
  const defaults = { diameter: 208, height: 190, wall: 2.4, base: 3.2, ribs: 30, depth: 3, twist: 24, taper: 12 };
  function check(p) {
    const ranges={diameter:[60,240],height:[50,240],wall:[1.6,5],base:[2,8],ribs:[0,48],depth:[0,8],twist:[-60,60],taper:[0,25]};
    for(const [k,[a,b]] of Object.entries(ranges)) if(!Number.isFinite(p[k])||p[k]<a||p[k]>b) throw Error(k+' out of range');
    if(!Number.isInteger(p.ribs)) throw Error('ribs must be integer');
    if(p.diameter/2*(1-p.taper/100)-p.depth-p.wall<10) throw Error('Interior too small');
  }
  function mesh(p, N=192, H=100) {
    check(p); N=Math.max(N,p.ribs*6); const v=[], f=[];
    function ring(z, inner) {
      const start=v.length, t=z/p.height;
      const envelope=Math.sin(Math.PI*t)**2;
      for(let i=0;i<N;i++) {
        const a=2*Math.PI*i/N;
        const phase=p.ribs*(a-p.twist*Math.PI/180*t);
        const r=p.diameter/2*(1-p.taper/100*(1-t)**1.7)- (p.ribs? p.depth*envelope*(1-Math.cos(phase))/2:0) -(inner?p.wall:0);
        v.push([r*Math.cos(a),r*Math.sin(a),z]);
      } return start;
    }
    const outer=[], inner=[];
    for(let j=0;j<=H;j++) outer.push(ring(p.height*j/H,false));
    for(let j=0;j<=H;j++) inner.push(ring(p.base+(p.height-p.base)*j/H,true));
    function bridge(a,b,rev=false) { for(let i=0;i<N;i++){const k=(i+1)%N;const tris=[[a+i,a+k,b+k],[a+i,b+k,b+i]];for(const t of tris)f.push(rev?t.reverse():t);} }
    for(let j=0;j<H;j++){bridge(outer[j],outer[j+1]);bridge(inner[j],inner[j+1],true);}
    bridge(outer[H],inner[H]);
    const bottom=v.push([0,0,0])-1, floor=v.push([0,0,p.base])-1;
    for(let i=0;i<N;i++){const k=(i+1)%N;f.push([bottom,outer[0]+k,outer[0]+i],[floor,inner[0]+i,inner[0]+k]);}
    return {v,f};
  }
  const sub=(a,b)=>a.map((x,i)=>x-b[i]); const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]]; const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
  function validate(m) {
    const edges=new Map(); let volume=0, degenerate=0;
    for(const [a,b,c] of m.f){const A=m.v[a],B=m.v[b],C=m.v[c]; volume+=dot(A,cross(B,C))/6;if(Math.hypot(...cross(sub(B,A),sub(C,A)))<1e-9)degenerate++;
      for(const [x,y] of [[a,b],[b,c],[c,a]]){const key=x<y?x+','+y:y+','+x;const e=edges.get(key)||[0,0];e[0]++;e[1]+=x<y?1:-1;edges.set(key,e);}}
    let invalidEdges=0; for(const [n,d] of edges.values())if(n!==2||d!==0)invalidEdges++;
    const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];for(const v of m.v)for(let i=0;i<3;i++){min[i]=Math.min(min[i],v[i]);max[i]=Math.max(max[i],v[i]);}
    return {closed:invalidEdges===0,invalidEdges,degenerate,volume,dimensions:max.map((x,i)=>x-min[i]),triangles:m.f.length,valid:invalidEdges===0&&degenerate===0&&volume>0};
  }
  function stl(m){const buf=new ArrayBuffer(84+50*m.f.length),d=new DataView(buf);d.setUint32(80,m.f.length,true);let o=84;for(const t of m.f){const [a,b,c]=t.map(i=>m.v[i]);const n=cross(sub(b,a),sub(c,a));const l=Math.hypot(...n);for(const x of [...n.map(x=>x/l),...a,...b,...c]){d.setFloat32(o,x,true);o+=4;}d.setUint16(o,0,true);o+=2;}return buf;}
  return {defaults,check,mesh,validate,stl};
})();
if(typeof module!=='undefined')module.exports=Model;
