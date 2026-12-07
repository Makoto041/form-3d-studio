const assert=require('node:assert/strict'),fs=require('node:fs'),M=require('./model');
for(const p of [M.defaults,{...M.defaults,ribs:0},{...M.defaults,diameter:240,height:240,ribs:48,depth:8,twist:-60},{...M.defaults,diameter:70,height:50,wall:5,depth:8,taper:25}]){
 const m=M.mesh(p),r=M.validate(m);assert(r.valid);assert(Math.abs(r.dimensions[2]-p.height)<1e-7);assert(r.dimensions[0]<=p.diameter+1e-6);assert.equal(M.stl(m).byteLength,84+50*r.triangles);console.log(JSON.stringify(r));
}
assert.throws(()=>M.mesh({...M.defaults,wall:0}));
const m=M.mesh(M.defaults);fs.writeFileSync('sample-planter.stl',Buffer.from(M.stl(m)));fs.writeFileSync('sample-validation.json',JSON.stringify(M.validate(m),null,2));
