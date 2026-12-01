'use strict';
// Ichimoku cloud check: line math, per-timeframe reading, multi-timeframe call and page wiring.
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const dir=__dirname+'/../src/main/resources/static/';
const src=fs.readFileSync(dir+'ichimoku.js','utf8'),html=fs.readFileSync(dir+'index.html','utf8');
assert(!/\beval\s*\(|new Function/.test(src),'no eval (CSP)');
for(const bad of ['/paper/','/broker/','method:','localStorage','riyanApi'])assert(!src.includes(bad),'Ichimoku must stay read-only: found '+bad);
assert(html.includes('data-tab="ichimoku"')&&html.includes('<div id="tic" style="display:none">')&&html.includes('ichimoku.js?v='),'Ichimoku tab, panel and script');
assert(html.includes("if(n==='ichimoku'&&!hasAccess('analysis'))return showNoAccess('analysis');"),'Ichimoku uses the analysis permission');
assert(html.includes("ichimoku:'tic'"),'panel map');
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
let r=I.predict(up,now);assert.equal(r.call,'BUY',r.reason);assert.equal(r.scenarios.length,1);
let p=r.scenarios[0];assert(p.stop<p.entry&&p.tp1>p.entry&&p.tp2>p.tp1);
r=I.predict(down,now);assert.equal(r.call,'SELL',r.reason);p=r.scenarios[0];assert(p.stop>p.entry&&p.tp2<p.tp1);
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
