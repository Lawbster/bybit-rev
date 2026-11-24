// Standalone PUBLIC market data only. Never loads dotenv, trading config, private
// endpoints, account state, or the trading owner. One bounded run; no PM2 needed.
const fs=require('node:fs'),path=require('node:path'),z=require('node:zlib'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const defs={bybit:['bybit','perp','HYPEUSDT','HYPE','USDT'],hyperliquid:['hyperliquid','perp','HYPE','HYPE','USDC'],fx:['bybit','spot','USDCUSDT','USDC','USDT']};
function main(folder,seconds,rest=false){
 assert(path.isAbsolute(folder)&&Number.isInteger(seconds)&&seconds>=15&&seconds<=86400,'absolute NEW folder, duration 15..86400 seconds');
 const {BookDecoder}=fs.existsSync(path.join(__dirname,'feeds.js'))?require('./feeds.js'):(require('ts-node/register/transpile-only'),require('./data-arena/feeds.ts'));
 const WS=require('ws'),max=128*1024*1024;fs.mkdirSync(folder,{recursive:false});
 const counts={},sockets=[],timers=new Set(),recent={},pairs={rawFresh:0,withFx:0,usingRest:0},start=Date.now();
 const restStats={enabled:rest,requests:0,ok:0,errors:0,rateLimited:0},restRing=[];let nextRest=0,requesting=false,errors=0,controller;
 let buffer=[],bytes=0,index=0,stopped=false,samples=0,sampler,deadline;
 function flush(){if(!buffer.length)return;const body=z.gzipSync(buffer.join('\n')+'\n',{level:1}),name=path.join(folder,'part-'+String(index++).padStart(5,'0')+'.jsonl.gz');
  if(bytes+body.length>max)throw Error('compressed byte cap');fs.writeFileSync(name+'.partial',body,{flag:'wx'});fs.renameSync(name+'.partial',name);bytes+=body.length;buffer=[];}
 function stop(reason){if(stopped)return;stopped=true;clearInterval(sampler);clearTimeout(deadline);for(const t of timers){clearInterval(t);clearTimeout(t);}for(const ws of sockets)ws.terminate();
  controller?.abort();let failure=null;try{flush();}catch(e){failure=e.message;}const result={publicOnly:true,start,end:Date.now(),reason,failure,samples,compressedBytes:bytes,counts,pairs,restStats};
  try{fs.writeFileSync(path.join(folder,'summary.json'),JSON.stringify(result,null,2),{flag:'wx'});}finally{console.log(JSON.stringify(result));}
  if(failure||reason==='storage_error')process.exitCode=1;
 }
 for(const [key,[venue,market,nativeSymbol,base,quote]] of Object.entries(defs)){
  const id=venue+':'+market+':'+nativeSymbol,m={id,venue,market,nativeSymbol,base,quote},hl=venue==='hyperliquid',dec=new BookDecoder(m);
  counts[key]={connections:0,books:0,errors:0,disconnects:0};let attempts=0;
  function connect(){
   if(stopped)return;const ss=crypto.randomUUID(),url=hl?'wss://api.hyperliquid.xyz/ws':'wss://stream.bybit.com/v5/public/'+(market==='spot'?'spot':'linear');
   const clock=()=>({sessionId:ss,receivedAt:Date.now(),monotonicNs:process.hrtime.bigint().toString()});
   recent[key]=[];let watermark=0;dec.invalidate(clock());const ws=new WS(url,{handshakeTimeout:8000,perMessageDeflate:false});sockets.push(ws);
   let seen=Date.now();const heartbeat=setInterval(()=>{if(Date.now()-seen>30000)return ws.terminate();if(ws.readyState===WS.OPEN)ws.send(JSON.stringify(hl?{method:'ping'}:{op:'ping'}));},10000);timers.add(heartbeat);
   ws.on('open',()=>{counts[key].connections++;ws.send(JSON.stringify(hl?{method:'subscribe',subscription:{type:'l2Book',coin:'HYPE'}}:{op:'subscribe',args:['orderbook.'+(market==='spot'?'1':'50')+'.'+nativeSymbol]}));});
   ws.on('message',raw=>{if(stopped)return;const c=clock();seen=c.receivedAt;try{const r=JSON.parse(raw);if(r.error||r.success===false)throw Error('subscription rejected');if(hl?r.channel!=='l2Book':!r.topic?.startsWith('orderbook.'))return;
     const b=dec.apply(r,c);if(!b?.valid){recent[key]=[];ws.terminate();return;}attempts=0;
     watermark=hl||r.type==='snapshot'?b.exchangeAt:Math.max(watermark,b.exchangeAt);
     recent[key].push({valid:true,receivedAt:b.receivedAt,exchangeAt:b.exchangeAt,availableAt:Math.max(b.receivedAt,watermark),sessionId:ss,bids:b.bids.slice(0,20),asks:b.asks.slice(0,20)});
     while(recent[key].length>1&&(c.receivedAt-recent[key][0].receivedAt>5500||recent[key].length>700))recent[key].shift();counts[key].books++;
    }catch{counts[key].errors++;recent[key]=[];ws.terminate();}});
   ws.on('error',()=>{counts[key].errors++;recent[key]=[];});
   ws.on('close',()=>{clearInterval(heartbeat);timers.delete(heartbeat);sockets.splice(sockets.indexOf(ws),1);counts[key].disconnects++;recent[key]=[];if(!stopped){const t=setTimeout(()=>{timers.delete(t);connect();},Math.min(30000,1000*2**Math.min(attempts++,5)));timers.add(t);}});
  }connect();
 }
 if(rest){const dec=new BookDecoder({id:'hyperliquid:perp:HYPE',venue:'hyperliquid',market:'perp',nativeSymbol:'HYPE',base:'HYPE',quote:'USDC'});const timer=setInterval(async()=>{
  const t=Date.now(),ws=recent.hyperliquid?.findLast(x=>x.availableAt<t);
  if(stopped||requesting||t<nextRest||(ws&&t-ws.exchangeAt<900&&t-ws.receivedAt<900))return;
  requesting=true;nextRest=t+2000;restStats.requests++;controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),3500);
  try{const r=await fetch('https://api.hyperliquid.xyz/info',{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:'{"type":"l2Book","coin":"HYPE"}',signal:controller.signal});
   if(r.status===429)restStats.rateLimited++;if(!r.ok)throw Error('public book unavailable');const data=await r.json(),at=Date.now();
   if(stopped)return;const b=dec.apply({channel:'l2Book',data},{sessionId:'public-rest',receivedAt:at,monotonicNs:process.hrtime.bigint().toString()});if(!b?.valid||!Number.isFinite(b.exchangeAt))throw Error('invalid book');
   restRing.push({valid:true,receivedAt:at,exchangeAt:b.exchangeAt,availableAt:Math.max(at,b.exchangeAt),sessionId:'public-rest',bids:b.bids,asks:b.asks});if(restRing.length>6)restRing.shift();errors=0;restStats.ok++;
  }catch{if(!stopped){restStats.errors++;nextRest=Date.now()+Math.min(60000,2000*2**Math.min(++errors,5));}}finally{clearTimeout(timeout);requesting=false;}
 },500);timers.add(timer);}
 sampler=setInterval(()=>{try{const t=Date.now(),row={t};for(const k of Object.keys(defs)){let b=recent[k]?.findLast(x=>x.availableAt<t);
   if(k==='hyperliquid'&&rest){const r=restRing.findLast(x=>x.availableAt<t);if(r&&(!b||r.exchangeAt>b.exchangeAt))b=r;}
   row[k]=b?{...b,sampledAt:t}:null;}
   const fresh=(b,n)=>b&&[b.exchangeAt,b.receivedAt].every(v=>Number.isFinite(v)&&v<=t&&t-v<=n);
   if(fresh(row.bybit,2000)&&fresh(row.hyperliquid,2000)){pairs.rawFresh++;if(fresh(row.fx,5000))pairs.withFx++;if(row.hyperliquid.sessionId==='public-rest')pairs.usingRest++;}
   buffer.push(JSON.stringify(row));samples++;if(buffer.length>=60)flush();
  }catch{stop('storage_error');}},1000);
 deadline=setTimeout(()=>stop('duration'),seconds*1000);process.once('SIGINT',()=>stop('operator'));process.once('SIGTERM',()=>stop('operator'));
}
if(require.main===module){assert(process.argv[4]===undefined||process.argv[4]==='--rest-fallback');main(process.argv[2],Number(process.argv[3]),process.argv[4]==='--rest-fallback');}
