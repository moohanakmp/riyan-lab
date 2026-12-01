'use strict';
// Ichimoku cloud check: line math, per-timeframe reading, multi-timeframe call and page wiring.
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const dir=__dirname+'/../src/main/resources/static/';
const src=fs.readFileSync(dir+'ichimoku.js','utf8'),html=fs.readFileSync(dir+'index.html','utf8');
assert(!/\beval\s*\(|new Function/.test(src),'no eval (CSP)');
for(const bad of ['/paper/','/broker/','method:','localStorage'])assert(!src.includes(bad),'Ichimoku must stay read-only: found '+bad);
assert(html.includes('data-tab="ichimoku"')&&html.includes('<div id="tic" style="display:none">')&&html.includes('ichimoku.js?v='),'Ichimoku tab, panel and script');
assert(html.includes("if(n==='ichimoku'&&!hasAccess('analysis'))return showNoAccess('analysis');"),'Ichimoku uses the analysis permission');
assert(html.includes("ichimoku:'tic'"),'panel map');
assert(/riyanApi\('\/api\/v1\/market\/metals\/spot\?/.test(src),'metals use the USD spot index endpoint first');
const ctx={Math,Number,String,Array,Object,JSON,Date,Error,Set,Promise};ctx.globalThis=ctx;vm.createContext(ctx);
vm.runInContext(src,ctx);const I=ctx.KmrIchimoku;assert(I&&I.analyseFrame&&I.predict);

// Line math against hand values.
const flat=n=>Array.from({length:n},(_,i)=>({t:i*60000,ms:60000,o:10,h:11,l:9,c:10}));
const b=flat(120);b[119]={...b[119],h:20,c:19};
const L=I.lines(b,119);
assert.equal(L.tenkan,(20+9)/2);assert.equal(L.kijun,(20+9)/2);assert.equal(L.spanB,(20+9)/2);
const cl=I.cloudAt(b,119);assert.equal(cl.top,10);assert.equal(cl.bottom,10); // computed 25 bars back, before the spike
console.log('PASS Tenkan/Kijun/Span B midpoints and 25-bar cloud shift');

// Trend with pullbacks (3 up, 2 down) keeps RSI near 60/40; 'run' has no pullbacks (RSI extreme).
const series=(n,ms,dir,end,run=false)=>{const out=[];const t0=Math.floor(end/ms)*ms-n*ms;let c=100;
  for(let i=0;i<n;i++){const o=c;c+=run?dir*0.6:(i%5<3?dir*1:-dir*0.9);out.push({t:t0+i*ms,ms,o,h:Math.max(o,c)+0.3,l:Math.min(o,c)-0.3,c});}return out;};
const now=Date.UTC(2026,11,1,12,0,30);
const frames=(dir,run)=>Object.fromEntries(I.FRAMES.map(f=>[f.tf,I.analyseFrame(series(160,f.ms,dir,now,run))]));
const up=frames(1),down=frames(-1),dump=frames(-1,true),pump=frames(1,true);
for(const f of I.FRAMES){assert.match(up[f.tf].trend,/BULL/);assert.match(down[f.tf].trend,/BEAR/);
  assert(up[f.tf].rsi>50&&up[f.tf].rsi<70,'pullback trend RSI '+up[f.tf].rsi);assert(dump[f.tf].rsi<30);}
let r=I.predict(up,now);assert.equal(r.call,'BUY',r.reason);
for(const p of r.scenarios){assert(p.stop<p.entry,'buy stop below');assert(p.tps.length===3&&p.tps[0]>p.entry&&p.tps[1]>p.tps[0]&&p.tps[2]>p.tps[1],'buy targets ascend');}
r=I.predict(down,now);assert.equal(r.call,'SELL',r.reason);assert(r.scenarios.length>=1);
for(const p of r.scenarios){assert(p.stop>p.entry);assert(p.tps[0]<p.entry&&p.tps[1]<p.tps[0]&&p.tps[2]<p.tps[1]);}
assert(Number.isFinite(r.flip)&&/No BUY/.test(r.flipText));
// Chat example (XAU, Dec 1): price ~3605 after a $40 drop, M5/M1 Tenkan/Kijun 3612–3620 above it.
// Option 1 must enter at the NEAREST line (3612), with a tight stop just above the zone, not at a far Kijun.
{
  const ex=JSON.parse(JSON.stringify(down));
  const set=(f,o)=>Object.assign(ex[f],o);
  set('1m',{close:3605,tenkan:3612,kijun:3616,recent:[]});set('5m',{close:3605,tenkan:3617,kijun:3620,atr:4,swingLow:3587,swingHigh:3645,pivLows:[3587,3575],pivHighs:[]});
  set('15m',{close:3605,atr:12,dayLow:3587,dayHigh:3684,pivLows:[3590,3575,3550],pivHighs:[]});set('1h',{pivLows:[3560,3550],cloud:{top:3655,bottom:3640,a:3640,b:3655}});
  const res=I.predict(ex,now);assert.equal(res.call,'SELL',res.reason);
  const o1=res.scenarios.find(x=>/Option 1/.test(x.label)),o2=res.scenarios.find(x=>/Option 2/.test(x.label));
  assert.equal(o1.entry,3612);assert.deepEqual([Math.min(...o1.zone),Math.max(...o1.zone)],[3612,3620]);
  assert(o1.stop>3620&&o1.stop<=3630,'tight stop just above the zone: '+o1.stop);
  assert.deepEqual([...o1.tps],[3590,3575,3560]);
  assert.equal(o2.entry,3587);assert(o2.stop>3587&&o2.stop<3600);assert.deepEqual([...o2.tps].slice(0,2),[3575,3560]);
  assert.equal(res.flip,3655);assert(res.chase);
}
console.log('PASS chat example: Option 1 sells the nearest M5/M1 Tenkan/Kijun retest (3612–3620, SL ~3627), swing targets, Option 2 breakdown below 3587');
console.log('PASS clean H1-led trend with normal RSI gives BUY/SELL bias, stop on the right side');

r=I.predict(dump,now);assert.equal(r.call,'DO NOT SELL',r.reason);assert.equal(r.scenarios.length,2);
const [A,B]=r.scenarios;assert.equal(A.side,'BUY');assert(A.stop<r.day.lo&&A.stop<A.entry);assert.equal(B.side,'SELL');assert.equal(B.entry,r.day.lo);assert(B.stop>B.entry);
assert.equal(I.predict(pump,now).call,'DO NOT BUY');
console.log('PASS RSI oversold/overbought across timeframes says DO NOT chase, with bounce and breakdown scenarios');

r=I.predict({...down,'5m':up['5m'],'1m':up['1m']},now);assert.equal(r.call,'CAUTION',r.reason);
assert(r.scenarios.every(x=>x.dir>0?x.stop<x.entry:x.stop>x.entry));
assert.equal(I.predict({...up,'30m':down['30m']},now).call,'CAUTION');
const side=Object.fromEntries(I.FRAMES.map(f=>[f.tf,I.analyseFrame(series(160,f.ms,0,now))]));
assert.equal(I.predict(side,now).call,'WAIT');
// H1 below the cloud but its other lines bullish (score 0) is NEUTRAL: no direction.
const h1n={...down['1h'],score:0,trend:'NEUTRAL'};r=I.predict({...down,'1h':h1n},now);assert.equal(r.call,'WAIT');assert.match(r.reason,/NEUTRAL/);
r=I.predict({...up,'5m':down['5m'],'1m':down['1m']},now);assert.equal(r.call,'CAUTION');assert.match(r.scenarios[0].when,/45–50/);
console.log('PASS bounce against H1 or 30m against H1 is a CAUTION ZONE; flat or NEUTRAL H1 is WAIT');
// A new low made after the last closed 15m bar must move the day low.
const m1low={...down['1m'],recent:[{t:down['15m'].t+down['15m'].ms+60000,ms:60000,h:0,l:down['15m'].dayLow-50}]};
assert.equal(I.predict({...down,'1m':m1low},now).day.lo,down['15m'].dayLow-50);
console.log('PASS day low/high include 5m and 1m bars closed after the last 15m bar');

// Sharp drop, small rebound, slow drift to a lower low: price lower low with higher RSI = bullish divergence.
const mk=moves=>{let c=200;return moves.map((m,i)=>{const o=c;c+=m;return {t:i*60000,ms:60000,o,h:Math.max(o,c)+0.05,l:Math.min(o,c)-0.05,c};});};
const moves=[...Array(100).fill(0).map((_,i)=>i%2?0.1:-0.1),...Array(8).fill(-1),...Array(6).fill(0.5),...Array(10).fill(-0.4)];
assert.equal(I.analyseFrame(mk(moves)).divergence,1);assert.equal(I.analyseFrame(mk(moves.map(x=>-x))).divergence,-1);
assert.equal(I.analyseFrame(series(160,60000,1,now)).divergence,0);
console.log('PASS RSI divergence: bullish and bearish cases found, quiet on a plain trend');

assert.equal(I.predict(up,now+3*3600000).call,'DATA STALE');
assert.equal(I.analyseFrame(series(50,60000,1,now)).ok,false);
assert.equal(I.predict({...up,'1m':{ok:false,reason:'x'}},now).call,'NO DATA');
console.log('PASS stale 1H/30m, short history and missing frames give no call');

// Kalai's shared chat examples, replayed on real OKX XAU/USD spot index candles (fixtures).
{
  const ms={'1m':60000,'5m':300000,'15m':900000,'30m':1800000,'1h':3600000};
  const load=f=>{const raw=JSON.parse(fs.readFileSync(__dirname+'/fixtures/'+f,'utf8'));const out={};for(const tf in raw)out[tf]=raw[tf].map(([t,o,h,l,c])=>({t,ms:ms[tf],o,h,l,c,complete:true}));return out;};
  const at=(H,iso)=>{const T=Date.parse(iso),fr={};for(const f of I.FRAMES)fr[f.tf]=I.analyseFrame(H[f.tf].filter(k=>k.t+k.ms<=T).slice(-160));return I.predict(fr,T);};
  const within=(v,lo,hi,what)=>assert(v>=lo&&v<=hi,what+' '+v+' not in '+lo+'–'+hi);
  const jun=load('ichimoku-xau-2026-06-24.json'),dec=load('ichimoku-xau-2026-12-01.json');
  const opt=(r,re)=>r.scenarios.find(x=>re.test(x.label));
  // Chat check 1 (~4094): SELL bias, sell the bounce 4096–4098, SL 4102–4105, targets 4075 then 4067 (day low).
  let c=at(jun,'2026-06-24T01:40:00Z');assert.equal(c.call,'SELL',c.reason);
  let o=opt(c,/Option 1/);within(o.entry,4090,4100,'check1 entry');within(o.stop,4098,4106,'check1 SL');assert(o.tps.some(v=>Math.abs(v-4067.3)<1),'check1 day-low target');
  // Chat check 2 (~4057, day low 4052): DO NOT SELL; A = BUY scalp, SL below 4050; B = SELL on M5 close below 4052, SL 4065.
  c=at(jun,'2026-06-24T02:45:00Z');assert.equal(c.call,'DO NOT SELL',c.reason);
  o=opt(c,/Scenario A/);assert.equal(o.side,'BUY');within(o.stop,4045,4052,'check2 A SL');
  o=opt(c,/Scenario B/);within(o.entry,4050,4053,'check2 B trigger');within(o.stop,4060,4068,'check2 B SL');
  // Chat check 3 (~4013, day low 3964): CAUTION ZONE; A = BUY pullback 4005–4008, SL below 3995, T 4025; B = SELL 4020–4025, SL 4035.
  c=at(jun,'2026-06-24T13:45:00Z');assert.equal(c.call,'CAUTION',c.reason);
  o=opt(c,/Scenario A/);assert.equal(o.side,'BUY');within(o.entry,4003,4012,'check3 A entry');within(o.stop,3994,4003,'check3 A SL');within(o.tps[0],4020,4030,'check3 A T1');
  o=opt(c,/Scenario B/);within(Math.min(...o.zone),4013,4026,'check3 B zone');within(o.stop,4030,4040,'check3 B SL');
  // Dec 1 (~3606): SELL bias; sell the bounce near 3612, tight SL; breakdown below 3587–3588 with SL ~3598.
  c=at(dec,'2026-12-01T16:00:00Z');assert.equal(c.call,'SELL',c.reason);
  o=opt(c,/Option 1/);within(o.entry,3605,3616,'dec1 entry');within(o.stop,3612,3630,'dec1 SL');
  o=opt(c,/Option 2/);within(o.entry,3586,3590,'dec1 breakdown');within(o.stop,3595,3601,'dec1 breakdown SL');
}
console.log('PASS chat examples on real spot candles: Jun 24 SELL / DO NOT SELL / CAUTION and Dec 1 SELL give the chat\'s calls and nearby levels');
// The chat's calls must hold across the minutes around each example, not just one pinned minute.
{
  const ms={'1m':60000,'5m':300000,'15m':900000,'30m':1800000,'1h':3600000};
  const load=f=>{const raw=JSON.parse(fs.readFileSync(__dirname+'/fixtures/'+f,'utf8'));const out={};for(const tf in raw)out[tf]=raw[tf].map(([t,o,h,l,c])=>({t,ms:ms[tf],o,h,l,c,complete:true}));return out;};
  const jun=load('ichimoku-xau-2026-06-24.json'),dec=load('ichimoku-xau-2026-12-01.json');
  const hold=(H,from,to,call)=>{let n=0,ok=0;for(let T=Date.parse(from);T<=Date.parse(to);T+=60000){const fr={};for(const f of I.FRAMES)fr[f.tf]=I.analyseFrame(H[f.tf].filter(k=>k.t+k.ms<=T).slice(-160));n++;if(I.predict(fr,T).call===call)ok++;}
    assert(ok/n>=0.9,call+' held only '+ok+'/'+n+' minutes from '+from);};
  hold(jun,'2026-06-24T01:30:00Z','2026-06-24T01:50:00Z','SELL');
  hold(jun,'2026-06-24T02:40:00Z','2026-06-24T02:49:00Z','DO NOT SELL');
  hold(jun,'2026-06-24T13:45:00Z','2026-06-24T14:00:00Z','CAUTION');
  hold(dec,'2026-12-01T16:00:00Z','2026-12-01T16:00:00Z','SELL');
}
console.log('PASS chat calls hold for at least 90% of the minutes around each Jun 24 example');
