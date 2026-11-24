/** Historical message-order book. Event-time diagnostics only, no order queue model. */
const assert=require('node:assert/strict');
class HistoricalBook {
 constructor(){this.bids=new Map();this.asks=new Map();this.ready=false;this.at=null;this.u=null;this.seq=null;this.lastRaw=null;this.reason='no_snapshot';this.stats={snapshots:0,deltas:0,duplicates:0,updateGaps:0,regressions:0,invalidLevels:0,conflictingUpdates:0};}
 invalidate(reason){this.ready=false;this.reason=reason;}
 apply(row,raw=JSON.stringify(row)){
  assert(row.data?.s==='HYPEUSDT'&&row.topic==='orderbook.200.HYPEUSDT','unexpected market/depth');
  const at=Number(row.ts),u=Number(row.data.u),seq=Number(row.data.seq),snapshot=row.type==='snapshot';
  assert(Number.isSafeInteger(at)&&Number.isSafeInteger(u)&&Number.isSafeInteger(seq),'invalid native clocks/IDs');assert(snapshot||row.type==='delta');
  if(this.at!==null&&at<this.at){this.stats.regressions++;this.invalidate('time_regression');return;}
  if(!snapshot&&this.u===u){if(raw===this.lastRaw){this.stats.duplicates++;return;}this.stats.conflictingUpdates++;this.invalidate('conflicting_update');this.at=at;return;}
  if(snapshot){this.bids.clear();this.asks.clear();this.ready=true;this.reason=null;this.stats.snapshots++;}
  else {this.stats.deltas++;if(this.u!==null&&(u<this.u||seq<this.seq)){this.stats.regressions++;this.invalidate('sequence_regression');}
   if(this.u!==null&&u>this.u+1){this.stats.updateGaps+=u-this.u-1;this.invalidate('update_gap');}}
  for(const [field,book] of [['b',this.bids],['a',this.asks]])for(const [p,q] of row.data[field]){
   const price=Number(p),qty=Number(q);if(!Number.isFinite(price)||price<=0||!Number.isFinite(qty)||qty<0){this.stats.invalidLevels++;this.invalidate('invalid_level');continue;}
   if(qty===0)book.delete(price);else book.set(price,qty);
  }
  if(this.bids.size>800||this.asks.size>800)this.invalidate('unbounded_book');
  this.at=at;this.u=u;this.seq=seq;this.lastRaw=raw;
 }
 view(queryAt,maxAge=1000){
  assert(this.at===null||this.at<queryAt,'future/same timestamp book in query');
  if(!this.ready||this.at===null)return{valid:false,reason:this.reason||'no_snapshot',eventAt:this.at};
  if(queryAt-this.at>maxAge)return{valid:false,reason:'stale_book',eventAt:this.at,ageMs:queryAt-this.at};
  const bids=[...this.bids].sort((a,b)=>b[0]-a[0]).slice(0,200),asks=[...this.asks].sort((a,b)=>a[0]-b[0]).slice(0,200);
  if(!bids.length||!asks.length||bids[0][0]>=asks[0][0])return{valid:false,reason:'crossed_or_empty',eventAt:this.at};
  const bid=bids[0][0],ask=asks[0][0],mid=(bid+ask)/2;
  const depths={};for(const n of [1,5,20,50,200]){const b=bids.slice(0,n).reduce((s,x)=>s+x[1],0),a=asks.slice(0,n).reduce((s,x)=>s+x[1],0);depths[n]={bidQty:b,askQty:a,imbalance:(b-a)/(b+a)};}
  return{valid:true,eventAt:this.at,ageMs:queryAt-this.at,u:this.u,seq:this.seq,bid,ask,mid,spreadBps:10000*(ask-bid)/mid,depths,bids,asks};
 }
}
function walkQuantity(levels,qty,depth=200){assert(qty>0&&Number.isFinite(qty));let left=qty,cost=0,used=0;for(const [p,q] of levels.slice(0,depth)){const take=Math.min(left,q);cost+=take*p;left-=take;used++;if(left<=1e-10*Math.max(1,qty))return{vwap:cost/qty,notional:cost,levels:used};}return null;}
/** Advance queries BEFORE the next update, so equal timestamps cannot leak. */
function consumeRow(book,row,raw,queries,cursor,emit){while(cursor<queries.length&&queries[cursor]<=row.ts){emit(queries[cursor],book);cursor++;}book.apply(row,raw);return cursor;}
module.exports={HistoricalBook,walkQuantity,consumeRow};
