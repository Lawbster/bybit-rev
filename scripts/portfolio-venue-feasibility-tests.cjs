const assert=require('node:assert/strict'),{audit}=require('./portfolio-venue-capacity.cjs'),{price,ready}=require('./portfolio-venue-quotes.cjs');
const M=60000,cs=Array.from({length:4},(_,i)=>({ts:i*M,endTs:(i+1)*M,open:100,close:100,high:110,low:90}));
const f=(i,side,kind,qty,fee=0)=>({at:i*M,side,kind,qty,price:100,phase:0,fee,id:'x'+i,owner:side===1?'main':'setup2'});
const a=audit(cs,[f(0,1,'open',100),f(1,-1,'open',70),f(2,1,'close',100),f(3,-1,'close',70)],[],0,4*M);
assert.equal(a.netAfterFunding,0);assert.equal(a.singleNetReduceOnly.partial,1);assert.equal(a.singleNetReduceOnly.full,0);assert.equal(a.singleNetReduceOnly.excessQty,70);assert(a.staticSplit.feasible);
const fall=audit([{ts:0,endTs:M,open:100,low:50,high:105,close:100}],[f(0,1,'open',100)],[],0,M);assert.equal(fall.peaks.longAccount.seed,5250); // OHLC maintenance, not just close-to-close
const stop={...f(0,1,'close',100),phase:1,trigger:'down',triggerPrice:90,price:90};
const stopped=audit([{ts:0,endTs:M,open:100,low:50,high:105,close:100}],[f(0,1,'open',100),stop],[],0,M);assert(stopped.peaks.longAccount.seed<1500);assert.equal(stopped.netAfterFunding,-1000);
const book={valid:true,exchangeAt:6990,receivedAt:6999,bids:[[99,3]],asks:[[101,3]]},row={type:'submitted_market',at:7000,qty:2,sign:1};
assert(ready(book,7000));assert(!ready({...book,exchangeAt:7001},7000));assert(!ready({...book,sampledAt:7000},7000));assert(!ready({...book,receivedAt:4999},7000));
assert.equal(price(row,book,book,null).parityCostDollars,0);assert.equal(price(row,book,book,null).fxMidCostBp,null);
assert(!price({...row,qty:4},book,book,book).priced);
console.log('VC02: split funding, reduce-only mismatch, intrabar stop ordering and causal quote checks passed.');
