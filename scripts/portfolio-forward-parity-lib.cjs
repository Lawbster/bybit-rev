const fs=require('fs'),path=require('path'),z=require('zlib'),v8=require('v8'),crypto=require('crypto'),assert=require('assert/strict');
const frozen=require('../research-inputs/portfolio-forward-parity-pfp01-2026-11-21.json'),M=60000,old=Date.parse(frozen.oldEnd),start=Date.parse(frozen.start);
const requested=process.env.PFP_RESEARCH_THROUGH||frozen.end,end=Date.parse(requested);
assert(Number.isFinite(end)&&end%M===0&&end>=Date.parse(frozen.end)&&end<Date.UTC(2027,0,1)&&/Z$/.test(requested),'expected a closed UTC minute at or after the frozen cutoff, in 2026');
const extension=end!==Date.parse(frozen.end),card=extension?{...frozen,end:new Date(end).toISOString()}:frozen,root='backtests/portfolio-forward-parity/pfp01'+(extension?'-'+end:''),base='backtests/portfolio-allocation-pal01/prepared';
const sha=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'),read=f=>JSON.parse(f.endsWith('.gz')?z.gunzipSync(fs.readFileSync(f)):fs.readFileSync(f)),save=(f,o)=>fs.writeFileSync(f,f.endsWith('.gz')?z.gzipSync(JSON.stringify(o)):JSON.stringify(o,null,2),{flag:'wx'});
const checked=(f,h)=>{assert.equal(sha(f),h,f);return read(f);},sealed=(dir,file)=>checked(dir+'/'+file,read(dir+'/complete.json').outputs[file]);
function series(){const m=read(root+'/series/complete.json'),f=base+'/series.v8.gz',g=root+'/series/tail.v8.gz';assert.equal(sha(f),m.parent);assert.equal(sha(g),m.tailSha);let {s}=v8.deserialize(z.gunzipSync(fs.readFileSync(f))),tail=v8.deserialize(z.gunzipSync(fs.readFileSync(g)));for(const [k,v]of Object.entries(tail))s[k]=s[k].concat(v);return s;}
function seal(dir,files){save(dir+'/complete.json',{outputs:Object.fromEntries(files.map(f=>[f,sha(dir+'/'+f)]))});}
module.exports={fs,path,assert,card,root,base,sha,read,save,checked,sealed,series,seal,M,old,end,start};
