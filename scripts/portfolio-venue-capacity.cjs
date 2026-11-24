// VC02 fixed-quantity path feasibility, not a new strategy or liquidation engine.
const {assert,fs,sha,save,sealed,seal,read,M}=require('./portfolio-forward-parity-lib.cjs');
const {parent,K}=require('./opportunity-portfolio-parent.cjs');
const card='research-inputs/portfolio-venue-feasibility-vc02-2026-11-24.json',out='backtests/portfolio-venue-feasibility/vc02',seed=read(card).seedEachWindow;
const h=3600000,iso=t=>new Date(t).toISOString(),maker=f=>f.owner==='main'&&f.kind==='close'&&['tp','stale_tp'].includes(f.reason);
function rates(d,start,end){
 const file='backtests/positioning/HYPEUSDT/hl_funding_1h.jsonl',collector='data/HYPEUSDT_funding_live_hyperliquid.jsonl';
 assert.equal(sha(file),read('backtests/positioning/HYPEUSDT/manifest.json').sources.hlFunding.sha256);
 const a=new Map(fs.readFileSync(file,'utf8').trim().split(/\r?\n/).map(l=>{const r=JSON.parse(l);return [Math.round(r.ts/h)*h,r.fundingRate]})),last=Math.max(...a.keys());
 const tail=end>last+h?fs.readFileSync(collector,'utf8').trim().split(/\r?\n/).map(l=>JSON.parse(l)).filter(r=>r.fundingIntervalHours===1&&Number.isFinite(r.fundingRate)):[];let i=0;const ss=[];
 for(let at=Math.ceil(start/h)*h;at<end;at+=h){let rate=a.get(at);if(rate===undefined&&at>last){while(i<tail.length&&tail[i].timestamp<=at)i++;if(i&&at-tail[i-1].timestamp<=5*M)rate=tail[i-1].fundingRate;}if(rate!==undefined)ss.push({at,rate,mark:d.bar(at-M).close});}
 return ss;
}
function receipt(s,f){const i=f.side===1?0:1,dq=f.side*(f.kind==='open'?1:-1)*f.qty;s.q[i]+=dq;s.cash[i]-=dq*f.price+f.fee;if(Math.abs(s.q[i])<1e-8)s.q[i]=0;}
function audit(cs,fills,ss,start,end){
 const funds=new Map(ss.map(r=>[r.at,r])),s={q:[0,0],cash:[0,0]},clone=x=>({q:x.q.slice(),cash:x.cash.slice()});
 const names=['longAccount','shortAccount','netAccount'],peaks={},first={},failed=new Set(),badCloses={full:0,partial:0,excessQty:0},insufficientOwners={},months={};
 let i=0,maxGross=0,maxNet=0,overlapMinutes=0,closeCount=0,last=0;
 function requireAt(j,margin,e,at,reason){
  const k=names[j],need=margin-e;if(!peaks[k]||need>peaks[k].seed)peaks[k]={seed:need,at:iso(at),reason};
  if(need>(j===2?seed:seed/2)+1e-6&&!first[k])first[k]={at:iso(at),reason,shortfall:need-(j===2?seed:seed/2)};
  return need;
 }
 function check(x,p,at,im=null,f=null){
  const eq=x.q.map((q,j)=>x.cash[j]+q*p),net=x.q[0]+x.q[1];
  const qty=[x.q[0],x.q[1],net];for(let j=0;j<3;j++){
   const entry=im&&im[j],mr=entry?.1:.05,e=j===2?eq[0]+eq[1]:eq[j];
   const need=requireAt(j,Math.abs(qty[j])*p*mr,e,at,entry?'entry IM':'held MM');
   if(entry&&need>(j===2?seed:seed/2)+1e-6){const key=names[j]+'/'+at+'/'+f.owner+'/'+f.id;if(!failed.has(key)){failed.add(key);const k=names[j]+'/'+f.owner;insufficientOwners[k]=(insufficientOwners[k]||0)+1;}}
  }
  maxGross=Math.max(maxGross,(qty[0]-qty[1])*p);maxNet=Math.max(maxNet,Math.abs(net)*p);
 }
 function fill(x,f,count){const pre=x.q[0]+x.q[1];if(count&&f.kind==='close'){
   closeCount++;const cover=Math.max(0,f.side*pre);
   if(cover<f.qty-1e-7){badCloses[cover<=1e-7?'full':'partial']++;badCloses.excessQty+=f.qty-cover;}
  }
  receipt(x,f);assert(x.q[0]>=-1e-7&&x.q[1]<=1e-7);
  const post=x.q[0]+x.q[1],im=[f.side===1&&f.kind==='open',f.side===-1&&f.kind==='open',Math.abs(post)>Math.abs(pre)+1e-8||pre*post< -1e-8];
  check(x,f.price,f.at,im,f);
 }
 for(const b of cs){if(b.ts<start||b.ts>=end)continue;const t=b.ts,r=funds.get(t);if(r)for(let j=0;j<2;j++)s.cash[j]-=s.q[j]*r.mark*r.rate;
  check(s,b.open,t);while(fills[i]?.at===t&&!fills[i].phase)fill(s,fills[i++],true);
  const rest=[];while(fills[i]?.at===t)rest.push(fills[i++]);
  if(rest.length){
   for(const path of [[b.open,b.low,b.high,b.close],[b.open,b.high,b.low,b.close]]){const x=clone(s),p=rest.slice();for(let n=0;n<path.length;n++){
    const from=n?path[n-1]:path[0],to=path[n],up=to>=from,tr=f=>f.triggerPrice??f.price;
    const matched=p.filter(f=>n===0?(f.trigger==='up'?to>=tr(f):to<=tr(f)):f.trigger===(up?'up':'down')&&tr(f)>=Math.min(from,to)&&tr(f)<=Math.max(from,to)).sort((a,b)=>up?tr(a)-tr(b):tr(b)-tr(a));
    for(const f of matched){check(x,n?tr(f):to,t);fill(x,f,false);p.splice(p.indexOf(f),1);}check(x,to,t);
   }assert.equal(p.length,0);}
   for(const f of rest)fill(s,f,true);
  }else{check(s,b.low,t);check(s,b.high,t);}
  if(s.q[0]>0&&s.q[1]<0)overlapMinutes++;
  last=s.cash[0]+s.cash[1]+(s.q[0]+s.q[1])*b.close-(s.q[0]-s.q[1])*b.close*.00045;
  months[iso(b.endTs).slice(0,7)]=last;
 }
 assert.equal(i,fills.length);assert(maxGross<2e7);
 const lo=Math.max(0,peaks.longAccount.seed),hi=seed-Math.max(0,peaks.shortAccount.seed);
 return {peaks,firstFailure:first,insufficientAtOpen:insufficientOwners,staticSplit:{minLongSeed:lo,maxLongSeed:hi,extraSeedNeeded:Math.max(0,lo-hi),feasible:lo<=hi},singleNetReduceOnly:{closeCount,...badCloses},overlapHours:overlapMinutes/60,maxGross,maxNet,netAfterFunding:last,months};
}
function main(scope){
 const vc=sealed('backtests/portfolio-venue-cost/vc01/'+scope,'results.json'),a=Date.parse(vc.start),b=Date.parse(vc.end);
 const {d,templates,ref,expected}=parent(scope),br=K.capitalBroker(d);const p=K.replayManagement(d,'resting_touch',templates,{broker:br.broker});
 for(const k of ['decisions','requests','fills'])assert.deepEqual(JSON.parse(JSON.stringify(p[k])),ref[k]);
 const native=K.jointLedger(d.cs,p.fills,d.ss,{start:d.start,end:d.end,fee:d.fee,seed});assert.deepEqual(native.summary,expected.summary);
 const chosen=p.fills.filter(f=>f.at>=a&&f.at<b),reprice=(mk,tk)=>chosen.map(f=>({...f,fee:f.qty*f.price*(maker(f)?mk:tk)}));
 const ss=rates(d,a,b),fills=reprice(.00015,.00045),ledger=(f,s,fee)=>K.jointLedger(d.cs,f,s,{start:a,end:b,fee,seed});
 const hl=ledger(fills,ss,.00045),bb=ledger(reprice(.0002,.00055),d.ss,.00055);
 for(const [l,ref] of [[hl,vc.rule],[bb,vc.control]])for(const k of ['fundedNet','funding','fees','fundedDd'])K.near(l.summary[k],ref[k],k);
 assert.equal(ss.length,vc.reach.hyperliquidSettlements);assert.equal(chosen.length,vc.reach.fills);
 const result=audit(d.cs,fills,ss,a,b);K.near(result.netAfterFunding,hl.summary.fundedNet);
 for(let i=0;i<hl.monthly.length;i++)K.near(Object.values(result.months)[i]-(Object.values(result.months)[i-1]||0),hl.monthly[i].fundedNet);
 const dir=out+'/'+scope;fs.mkdirSync(dir,{recursive:true});save(dir+'/results.json',{scope,card:sha(card),driver:sha(__filename),vc:sha('backtests/portfolio-venue-cost/vc01/'+scope+'/complete.json'),period:[vc.start,vc.end],seed,control:bb.summary.fundedNet,identicalFillHL:hl.summary.fundedNet,parity:true,...result});seal(dir,['results.json']);console.log(JSON.stringify({scope,...result,months:undefined}));
}
if(require.main===module){assert(['history','modern'].includes(process.argv[2]));main(process.argv[2]);}
module.exports={audit};
