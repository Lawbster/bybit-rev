// Read-only historical/forward quote joins; no trading or credentials.
const {fs,assert,sha,sealed,read,save,seal,root}=require('./portfolio-forward-parity-lib.cjs'),path=require('node:path'),z=require('node:zlib');
const {walkQuantity}=require('./data-arena/eca01-book.cjs');
const markets={bybit:{id:'bybit:perp:HYPEUSDT',venue:'bybit',market:'perp',nativeSymbol:'HYPEUSDT',base:'HYPE',quote:'USDT'},hyperliquid:{id:'hyperliquid:perp:HYPE',venue:'hyperliquid',market:'perp',nativeSymbol:'HYPE',base:'HYPE',quote:'USDC'},fx:{id:'bybit:spot:USDCUSDT',venue:'bybit',market:'spot',nativeSymbol:'USDCUSDT',base:'USDC',quote:'USDT'}};
const family='backtests/portfolio-venue-feasibility/vc02',state='data/HYPEUSDT_portfolio_state.json',iso=t=>new Date(t).toISOString(),sz=[8666.67,13333.33,20000,60000];
function ready(b,t,limit=2000){return !!(b?.valid&&[b.receivedAt,b.exchangeAt,b.sampledAt??b.receivedAt].every(n=>Number.isFinite(n)&&n<t&&t-n<=limit)&&b.bids?.length&&b.asks?.length&&b.bids[0][0]>0&&b.asks[0][0]>b.bids[0][0]);}
function price(e,b,h,fx){
 const err=[['Bybit',b],['HL',h]].filter(([,x])=>!ready(x,e.at)).map(([v])=>v+':stale_invalid_or_missing');
 if(err.length)return {...e,priced:false,tradeReason:e.reason,reason:err.join(';')};
 const mid=x=>(x.bids[0][0]+x.asks[0][0])/2,mb=mid(b),mh=mid(h),qty=e.qty??e.notional/mb;
 const side=e.sign===1?'asks':'bids',B=walkQuantity(b[side],qty),H=walkQuantity(h[side],qty);
 if(!B||!H)return {...e,qty,priced:false,reason:'insufficient_depth:'+(!B?'Bybit ':'')+(!H?'HL':'')};
 const bp=(a,b)=>(a/b-1)*10000,sg=e.sign,bCost=sg*bp(B.vwap,mb),hCost=sg*bp(H.vwap,mh);
 const validFx=ready(fx,e.at,5000),fxMid=validFx?mid(fx):null,fxRate=validFx?(sg===1?fx.asks[0][0]:fx.bids[0][0]):null;
 return {...e,qty,priced:true,bybitVwap:B.vwap,hlVwap:H.vwap,bybitMid:mb,hlMid:mh,bybitAge:e.at-b.receivedAt,hlAge:e.at-h.receivedAt,bybitCostBp:bCost,hlCostBp:hCost,extraLocalImpactBp:hCost-bCost,
  parityCostBp:sg*(H.vwap-B.vwap)/mb*10000,parityCostDollars:sg*(H.vwap-B.vwap)*qty,fxMid,
  fxMidCostBp:fxMid===null?null:sg*(H.vwap*fxMid-B.vwap)/mb*10000,
  fxTopCostBp:fxRate===null?null:sg*(H.vwap*fxRate-B.vwap)/mb*10000};
}
function orders(){const s=read(state).state,groups=new Map();
 for(const o of Object.values(s.orders)){const command=o.command,clocks=command?command.at:o.at,sign=command?(command.side==='Buy'?1:-1):o.side*(o.kind==='open'?1:-1);
  assert([1,-1].includes(sign)&&Number.isFinite(clocks)&&o.qty>0);
  const type=command?(command.orderType==='Market'?'submitted_market':'submitted_nonmarket'):'child_or_import_clock',key=command?o.link:[clocks,sign,o.source,o.reason,o.lotId].join('|');
  const a=groups.get(key)||{type,at:clocks,source:o.source,reason:o.reason,sign,qty:0,parts:0};a.qty+=o.qty;a.parts++;groups.set(key,a);
 }return [...groups.values()];}
function summarize(rows){const groups={};for(const r of rows){const k=r.type+(r.type==='grid'?'/'+r.notional:'');(groups[k]??=[]).push(r);}
 return Object.fromEntries(Object.entries(groups).map(([k,rs])=>{const x=rs.filter(r=>r.priced),vals=x.map(r=>r.extraLocalImpactBp).sort((a,b)=>a-b),q=p=>vals.length?vals[Math.ceil(vals.length*p)-1]:null;return [k,{events:rs.length,priced:x.length,shortfallEvents:rs.filter(r=>r.reason?.startsWith('insufficient_depth')).length,p50ExtraLocalImpactBp:q(.5),p95:q(.95),p99:q(.99),worst:q(1),fxPriced:x.filter(r=>r.fxMid!==null).length}];}));}
function historical(){
 require('ts-node/register/transpile-only');const {BookDecoder}=require('./data-arena/feeds.ts');
 const raw='X:/VenzenData/capture',runs=fs.readdirSync(raw).filter(d=>fs.existsSync(path.join(raw,d,'manifest.json'))).map(d=>({d,m:read(path.join(raw,d,'manifest.json'))})).sort((a,b)=>a.m.startedAt-b.m.startedAt);
 const real=orders(),model=sealed(root+'/portfolio','path.json.gz').fills.filter(f=>!f.phase&&!['target','stop','tp','stale_tp'].includes(f.reason)).map(f=>({type:'replay_market_clock',at:f.at,sign:f.side*(f.kind==='open'?1:-1),qty:f.qty,source:f.owner,reason:f.reason??f.kind}));
 const rows=[],pins={},coverage=[],used=new Set();let totalMs=0,end=0;
 for(const {d,m} of runs){const folder=path.join(raw,d),start=m.startedAt,stop=m.captureEndedAt;assert(stop>start);totalMs+=Math.max(0,stop-Math.max(start,end));end=Math.max(end,stop);
  const ev=[...real,...model].filter(e=>e.at>=start&&e.at<stop&&!used.has(e));for(const e of ev)used.add(e);
  for(let t=Math.ceil(start/36e5)*36e5;t<stop;t+=36e5)for(const n of sz)for(const sign of [1,-1])ev.push({at:t,type:'grid',sign,notional:n});
  ev.sort((a,b)=>a.at-b.at);coverage.push([iso(start),iso(stop),ev.length]);if(!ev.length)continue;
  pins[d]=sha(path.join(folder,'manifest.json'));const views=[];
  for(const venue of ['bybit','hyperliquid']){const dec=new BookDecoder(markets[venue]),events=[];
   for(const seg of m.segments.filter(s=>s.stream===venue+'_perp_book'||s.stream===venue+'_perp_health')){
    if(seg.firstAt>ev.at(-1).at)continue;const file=path.join(folder,seg.file);assert.equal(sha(file),seg.sha256,file);
    const lines=z.gunzipSync(fs.readFileSync(file)).toString().trimEnd().split('\n');assert.equal(lines.length,seg.records);
    for(const l of lines){const r=JSON.parse(l);if(r.receivedAt>ev.at(-1).at)continue;
     if(r.channel==='book'||['connecting','closed','disconnected','socket_error','book_invalid','decode_error','transport_stale','book_resync_requested'].includes(r.kind??r.raw?.event))events.push(r);}
   }
   events.sort((a,b)=>a.ordinal-b.ordinal);const selected=[];let i=0,prev=0,session=null,water=0;let recent=[];
   for(const e of ev){while(i<events.length&&events[i].receivedAt<e.at){const r=events[i++];assert(r.receivedAt>=prev,'receipt clock regression');prev=r.receivedAt;
    if(session!==r.sessionId){session=r.sessionId;water=0;recent=[];}
    const b=r.channel==='book'?dec.apply(r.raw,{receivedAt:r.receivedAt,sessionId:r.sessionId,monotonicNs:r.monotonicNs}):dec.invalidate(r,r.kind);
    if(!b?.valid){recent=[];water=0;continue;}
    water=venue==='hyperliquid'||r.raw.type==='snapshot'?b.exchangeAt:Math.max(water,b.exchangeAt);
    if(r.receivedAt>=e.at-2000)recent.push({...b,availableAt:Math.max(water,b.receivedAt)});
   }recent=recent.filter(b=>e.at-b.receivedAt<=2000);selected.push(recent.findLast(b=>b.availableAt<e.at&&ready(b,e.at)));}views.push(selected);
  }
  ev.forEach((e,i)=>rows.push(price(e,views[0][i],views[1][i],null)));
 }
 const dir=family+'/books-v2';fs.mkdirSync(dir,{recursive:true});const result={runs:runs.length,intervals:coverage,coveredHours:totalMs/36e5,window:[coverage[0][0],coverage.at(-1)[1]],
 stateHash:sha(state),cards:['research-inputs/portfolio-venue-feasibility-vc02-2026-11-24.json','research-inputs/portfolio-venue-quotes-vc02-2026-11-24.json'].map(sha),driver:sha(__filename),pins,
 allActual:real.length,allSubmittedMarket:real.filter(e=>e.type==='submitted_market').length,allModeledMarket:model.length,summary:summarize(rows)};
 save(dir+'/results.json',result);save(dir+'/pairs.json',rows);seal(dir,['results.json','pairs.json']);
 console.log(JSON.stringify({coveredHours:result.coveredHours,summary:result.summary,actual:rows.filter(r=>!['grid','replay_market_clock'].includes(r.type))}).slice(0,3700));
}
// Join bounded public-probe segments against real local intents after normal sync. Never uses a later snapshot.
async function forward(folder){const rl=require('node:readline'),segments=fs.readdirSync(folder).filter(f=>/^part-\d+\.jsonl\.gz$/.test(f)).sort();
 assert(segments.length,'No completed probe segments');const sorted=orders().sort((a,b)=>a.at-b.at),rows=[];let i=0,lo=null,prev=null;
 for(const f of segments){const it=rl.createInterface({input:fs.createReadStream(path.join(folder,f)).pipe(z.createGunzip()),crlfDelay:Infinity});
  for await(const l of it){const s=JSON.parse(l);if(lo===null){lo=s.t;while(i<sorted.length&&sorted[i].at<lo)i++;}if(prev)assert(s.t>=prev.t);
   while(i<sorted.length&&sorted[i].at<=s.t){const e=sorted[i++];rows.push(price(e,prev?.bybit,prev?.hyperliquid,prev?.fx));}prev=s;}
 }return {window:[lo,prev?.t],summary:summarize(rows),rows};
}
if(require.main===module){if(process.argv[2]==='history')historical();else if(process.argv[2]==='forward')forward(process.argv[3]).then(r=>console.log(JSON.stringify(r)));else throw Error('history | forward FOLDER');}
module.exports={markets,ready,price,forward};
