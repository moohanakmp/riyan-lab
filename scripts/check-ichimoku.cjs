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

const series=(n,ms,step,end)=>{const out=[];const t0=Math.floor(end/ms)*ms-n*ms;
  for(let i=0;i<n;i++){const c=100+step*i+(i%2?0.2:-0.2);out.push({t:t0+i*ms,ms,o:c-step/2,h:c+0.5,l:c-0.5,c});}return out;};
const now=Date.UTC(2026,11,1,12,0,30);
const frames=step=>Object.fromEntries(I.FRAMES.map(f=>[f.tf,I.analyseFrame(series(160,f.ms,step,now))]));
const up=frames(0.6),down=frames(-0.6);
for(const f of I.FRAMES){assert.equal(up[f.tf].trend,'STRONG BULL');assert.equal(down[f.tf].trend,'STRONG BEAR');assert.equal(up[f.tf].score,5);}
let r=I.predict(up,now);assert.equal(r.call,'BUY');assert.equal(r.alignment,100);assert(r.levels.stop<r.levels.entry&&r.levels.tp2>r.levels.tp1);
r=I.predict(down,now);assert.equal(r.call,'SELL');assert(r.levels.stop>r.levels.entry&&r.levels.tp2<r.levels.tp1);
console.log('PASS clean up/down trends give BUY/SELL with levels on the right side');

const mixed={...up,'15m':down['15m']};r=I.predict(mixed,now);assert.equal(r.call,'WAIT');assert.equal(r.lean,1);assert(/15m/.test(r.reason));
const noTrigger={...up,'5m':down['5m']};assert.equal(I.predict(noTrigger,now).call,'WAIT');
const htfSplit={...up,'30m':down['30m']};r=I.predict(htfSplit,now);assert.equal(r.call,'WAIT');assert(/disagree/.test(r.reason));
const side=Object.fromEntries(I.FRAMES.map(f=>[f.tf,I.analyseFrame(series(160,f.ms,0,now))]));
assert.equal(I.predict(side,now).call,'WAIT');
console.log('PASS 15m against, missing 5m trigger, split 1H/30m and flat market all WAIT');

assert.equal(I.predict(up,now+3*3600000).call,'DATA STALE');
assert.equal(I.analyseFrame(series(50,60000,1,now)).ok,false);
assert.equal(I.predict({...up,'1m':{ok:false,reason:'x'}},now).call,'NO DATA');
console.log('PASS stale 1H/30m, short history and missing frames give no call');
