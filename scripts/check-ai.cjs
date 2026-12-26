'use strict';
// AI tab: past-years maths, structure rules without look-ahead, combined plan and page wiring.
const assert=require('node:assert/strict'),fs=require('node:fs');
const dir=__dirname+'/../src/main/resources/static/',src=fs.readFileSync(dir+'ai.js','utf8'),html=fs.readFileSync(dir+'index.html','utf8');
assert(!/\beval\s*\(|new Function/.test(src),'no eval (CSP)');
for(const bad of ['/paper/','/broker/','method:','localStorage'])assert(!src.includes(bad),'AI tab must stay read-only: found '+bad);
assert(html.includes('data-tab="ai"')&&html.includes('<div id="tai" style="display:none">')&&html.includes('ai.js?v='),'tab, panel and script');
assert(html.includes("if(n==='ai'&&!hasAccess('analysis'))return showNoAccess('analysis');")&&html.includes("if(t==='ichimoku'||t==='ai')visible=hasAccess('analysis');"),'analysis permission');
assert.equal(html.split("'tic','tai','tre'").length-1,2,'both page switchers hide the AI panel');
const A=require(dir+'ai.js'),near=(a,b,e=1e-9)=>assert(Math.abs(a-b)<e,a+' vs '+b);

// Dates
assert.equal(A.iso(A.shiftYears(A.parseDay('2028-02-29'),1)),'2027-02-28');
assert.equal(A.iso(A.shiftYears(A.parseDay('2028-02-29'),4)),'2024-02-29');
assert.equal(A.iso(A.shiftYears(A.parseDay('2026-12-28'),3)),'2023-12-28');
for(const bad of ['2026-02-30','','x',null])assert(Number.isNaN(A.parseDay(bad)));
const w=A.wilson(7,10);near(w[0],.397,.002);near(w[1],.892,.002);
console.log('PASS dates, leap days and Wilson interval');

// Weekday bars 2005-2026. `move(year,month,day)` is that day's percentage change.
const D=t=>A.parseDay(t);
function daily(move,from='2005-01-03',to='2026-12-24'){
  const out=[];let c=1000;
  for(let d=D(from);d<=D(to);d++){const x=new Date(d*864e5);if([0,6].includes(x.getUTCDay()))continue;
    const o=c;c*=1+move(x.getUTCFullYear(),x.getUTCMonth()+1,x.getUTCDate());out.push([d,o,Math.max(o,c)*1.001,Math.min(o,c)*.999,c]);}
  return out;
}
const noise=(y,m,d)=>(((y*37+m*101+d*57)%21)-10)/5000;
const opt={from:D('2027-03-01'),to:D('2027-03-31'),today:D('2026-12-25'),years:15,cost:.0005};
let s=A.seasonal(daily((y,m,d)=>noise(y,m,d)+(m===3?.004:0)),opt);
assert.equal(s.verdict,'LEAN BUY',JSON.stringify(s.checks));assert.equal(s.n,15);assert.equal(s.ups,15);assert.equal(s.buy.wins,15);assert.equal(s.sell.wins,0);
assert.deepEqual(s.rows.map(r=>r.year),Array.from({length:15},(_,i)=>2026-i));
assert.equal(A.seasonal(daily((y,m,d)=>noise(y,m,d)-(m===3?.004:0)),opt).verdict,'LEAN SELL');
assert.equal(A.seasonal(daily((y,m,d)=>noise(y,m,d)+(m===3?.004:0)),{...opt,maxLean:1}).verdict,'WEAK LEAN BUY','Bitcoin is capped');
// An asset that simply rises all year has no seasonal edge in March.
s=A.seasonal(daily((y,m,d)=>noise(y,m,d)+.002),opt);assert.equal(s.ups,15);assert.equal(s.verdict,'NO CLEAR EDGE');
// A pattern that stopped halfway is not a pattern.
assert.equal(A.seasonal(daily((y,m,d)=>noise(y,m,d)+(m===3?(y>2018?-.004:.004):0)),opt).verdict,'NO CLEAR EDGE');
assert.equal(A.seasonal(daily(noise),{...opt,years:5}).verdict,'NOT ENOUGH HISTORY');
// Year labels in the graph never overlap, keep their order and stay inside the chart.
const spots=A.spreadOut([50,52,51,199,200],14,12,200),sorted=[...spots].sort((a,b)=>a-b);
assert(sorted.every((y,i)=>y>=12&&y<=200&&(!i||y-sorted[i-1]>=14-1e-9)));assert(spots[0]<spots[2]&&spots[2]<spots[1]&&spots[3]<spots[4]);
assert.equal(A.pathAt([[0,0],[2,.01],[5,.03]],4),.01);assert.equal(A.pathAt([[0,0],[2,.01]],9),.01);
// Leap years stay on the calendar: no line leaves the graph and its last value is that year's move.
for(const [from,to] of [['2026-02-16','2026-03-20'],['2024-02-16','2024-03-20'],['2026-12-21','2027-03-05']]){
  const z=A.seasonal(daily(noise),{...opt,from:D(from),to:D(to),today:D('2027-12-01')});assert(z.ok&&z.rows.length>5);
  for(const r of z.rows){assert(r.path.every((p,i)=>p[0]<=z.length+1&&(!i||p[0]>=r.path[i-1][0])),r.year+' leaves the graph');near(A.pathAt(r.path,z.length+1),r.ret);}
}
console.log('PASS lean only for a seasonal move beyond normal drift, stable in both halves, with enough years');

// Entry = close before the range, exit = last close inside it, excursions from highs and lows.
const flat=daily(()=>0).map(b=>[b[0],100,100,100,100]),put=(day,...v)=>{const b=flat.find(b=>b[0]===D(day));[b[1],b[2],b[3],b[4]]=v;};
put('2026-02-27',100,100,100,200);put('2026-03-10',200,230,150,210);put('2026-03-31',210,215,205,220);
const m=A.measure(flat,D('2026-03-01'),D('2026-03-31'));near(m.ret,.1);near(m.up,.15);near(m.down,-.5);
// New Year range, unfinished ranges and look-ahead.
s=A.seasonal(daily(noise),{...opt,from:D('2026-12-21'),to:D('2027-01-08'),years:10});
assert.deepEqual(s.rows.slice(0,2).map(r=>[r.year,A.iso(r.end)]),[[2025,'2026-01-08'],[2024,'2025-01-08']]);assert.equal(s.actual,null);
const past={...opt,from:D('2020-03-01'),to:D('2020-03-31')};
s=A.seasonal(daily(noise),past);assert(s.rows.every(r=>r.year<2020),'a past range only uses earlier years');assert(s.actual&&s.actual.end===past.to);
const later=daily((y,m,d)=>noise(y,m,d)+(y>=2020?.01:0));near(A.seasonal(later,past).median,s.median);near(A.seasonal(later,past).baseUp,s.baseUp);
const holed=daily(noise).filter(b=>!(b[0]>=D('2015-02-01')&&b[0]<=D('2015-04-30')));
assert.deepEqual(A.seasonal(holed,opt).skipped,[2015]);
for(const bad of [{to:opt.from+2},{to:opt.from+400},{from:NaN}])assert.equal(A.seasonal(flat,{...opt,...bad}).ok,false);
near(s.grid[0].mid,0);near(s.grid[s.grid.length-1].mid,s.median);
// A running range starts from the spot close before it and ends at the live price.
const live=A.progress(flat,D('2026-12-21'),D('2026-12-24'),103);near(live.ret,.03);near(live.entry,100);assert.deepEqual(live.path.map(p=>p[0]),[0,1,2,3,4]);near(live.up,.03);
near(A.progress(flat,D('2026-12-21'),D('2026-12-21'),103).ret,.03);assert.equal(A.progress(flat,D('2026-12-21'),D('2026-12-24'),NaN),null);
console.log('PASS range entry/exit, excursions, New Year ranges, gaps skipped and no look-ahead');

// Structure on seeded pseudo-random candles.
let seed=12345;const rnd=()=>{seed=(Math.imul(seed^seed>>>15,seed|1)^(seed+Math.imul(seed^seed>>>7,seed|61)))>>>0;seed=(seed+0x6D2B79F5)>>>0;return ((seed^seed>>>14)>>>0)/4294967296;};
function walk(n){let c=1000;const out=[];for(let i=0;i<n;i++){const o=c,k=rnd()<.12?4:1;c+=(rnd()-.5)*6*k;out.push({t:i*36e5,ms:36e5,o,h:Math.max(o,c)+rnd()*2,l:Math.min(o,c)-rnd()*2,c});}return out;}
const bars=walk(300),full=A.structure(bars);assert(full.ok);
assert(full.swings.length>10&&full.breaks.length>3&&full.zones.length>3&&full.gaps.length>1&&full.sweeps.length>0);
const key=(list,t)=>JSON.stringify(list.filter(v=>v.at<=t).map(v=>[v.at,v.type,v.dir,v.price,v.label,v.kind,v.low,v.high]));
for(let t=60;t<299;t+=7){const cut=A.structure(bars.slice(0,t+1));
  for(const name of ['swings','breaks','zones','gaps','sweeps','pools'])assert.equal(key(cut[name],t),key(full[name],t),name+' changed after bar '+t);}
for(const v of full.swings)assert.equal(v.at,v.i+5);
console.log('PASS every swing, break, zone, gap, sweep and equal level is fixed on the bar it became known');

// Mirror image: buy and sell rules are symmetric.
const mir=A.structure(bars.map(b=>({...b,o:2000-b.o,h:2000-b.l,l:2000-b.h,c:2000-b.c})));
assert.deepEqual(mir.breaks.map(b=>[b.at,b.type,-b.dir]),full.breaks.map(b=>[b.at,b.type,b.dir]));
assert.equal(mir.zones.length,full.zones.length);assert.equal(mir.trend,-full.trend||0);

// Hand-built shapes.
const quiet=n=>Array.from({length:n},(_,i)=>({o:100+(i%2?.2:-.2),c:100-(i%2?.2:-.2),h:101,l:99}));
const mk=list=>list.map((b,i)=>({t:i*36e5,ms:36e5,...b}));
{ // Drop, base, strong rally: a demand zone, its FVG, then touched, then broken by a close.
  const list=[...quiet(70),{o:100,c:98,h:100.2,l:97.8},{o:98,c:96,h:98.2,l:95.8},{o:96,c:94,h:96.2,l:93.8},
    {o:94,c:94.3,h:94.8,l:93.6},{o:94.3,c:94,h:94.8,l:93.6},{o:94,c:99,h:99.2,l:93.9},{o:99,c:100,h:100.4,l:98.6}];
  let x=A.structure(mk(list)),z=x.zones.find(z=>z.kind==='SD');assert(z,'zone found');assert.equal(z.pattern,'Drop-Base-Rally');assert.equal(z.dir,1);near(z.near,94.3);near(z.far,93.6);assert.equal(A.zoneState(z),'untouched');
  const g=x.gaps.find(g=>g.dir===1&&g.at===76);assert(g);near(g.low,94.8);near(g.high,98.6);
  x=A.structure(mk([...list,{o:100,c:96,h:100,l:94.2}]));assert.equal(A.zoneState(x.zones.find(z=>z.kind==='SD')),'touched 1×');assert(x.gaps.find(g=>g.at===76).filled);
  x=A.structure(mk([...list,{o:100,c:93,h:100,l:92.8}]));assert.equal(A.zoneState(x.zones.find(z=>z.kind==='SD')),'broken');
}
{ // A wick above a swing high that closes back is a sweep, a close above is a break.
  const base=quiet(70);base[60]={o:100,c:100.2,h:104,l:99.5};
  let x=A.structure(mk([...base,{o:100,c:100.5,h:104.5,l:99.8}]));assert(x.sweeps.some(v=>v.type==='high'&&v.price===104&&v.dir===-1));assert(!x.breaks.some(v=>v.price===104));
  x=A.structure(mk([...base,{o:100,c:105,h:105.5,l:99.8}]));assert(x.breaks.some(v=>v.price===104&&v.dir===1));assert(!x.sweeps.some(v=>v.price===104));
  base[66]={o:100,c:100.2,h:104.05,l:99.5};
  x=A.structure(mk([...base,...quiet(4)]));assert(x.pools.some(v=>v.type==='high'&&v.live&&v.price===104.05),'equal highs');assert(x.swings.some(v=>v.label==='EQH'));
}
{ // An order block that price already came back to before the break is not untouched, and only the open part of a gap counts.
  const base=quiet(60);base[50]={o:100,c:100.2,h:104,l:99.5};
  const leg=[{o:100,c:97,h:100.2,l:96.8},{o:97,c:99,h:99.4,l:96.9},{o:99,c:102,h:102.2,l:98.9}],back={o:102,c:101.9,h:102.3,l:99.8},out={o:102,c:103,h:103.2,l:101},brk={o:103,c:105,h:105.4,l:102.8};
  const ob=list=>A.structure(mk(list)).zones.filter(z=>z.kind==='OB'&&z.dir===1).pop();
  assert.equal(A.zoneState(ob([...base,...leg,out,brk])),'untouched');assert.equal(A.zoneState(ob([...base,...leg,out,back,out,brk])),'touched 1×');
  const x={last:10,atr:10,gaps:[{dir:1,at:5,low:90,high:100,fill:.6,filled:false}],zones:[{kind:'OB',dir:1,at:5,low:95,high:99,near:99,far:95,touches:0,dead:false}]};
  assert.equal(A.zonesFor(x,1,101)[0].points,20,'the filled part of a gap adds nothing');
  x.gaps[0].fill=.2;assert.equal(A.zonesFor(x,1,101)[0].points,30);near(A.zonesFor(x,1,101)[0].entryHigh,98);
}
assert.equal(A.structure(mk(quiet(20))).ok,false);
console.log('PASS demand zone, FVG, mitigation states, sweep versus break, equal highs, buy/sell symmetry');

// Costs: the worked example in docs/ai-tab.md.
let c=A.netRatio({order:'MARKET',entry:100,sl:90,tp:120},{spread:.3,slip:.1});near(c.gross,2);near(c.net,19.6/10.5);near(c.breakeven,1/(1+c.net));
c=A.netRatio({order:'LIMIT',entry:100,sl:90,tp:120},{spread:.3,slip:.1});near(c.net,19.7/10.4);
let calls=0;
for(let k=0;k<60;k++){
  const x=A.structure(walk(300)),h=A.structure(walk(120)),r=A.decide(x,h,x.close,{cost:{spread:.05,slip:.02},season:k%3-1});assert(r.ok);
  for(const p of [r.long,r.short]){assert(p.score>=0&&p.score<=100&&p.factors.reduce((a,f)=>a+f.max,0)===100);
    if(!p.plan)continue;assert((p.plan.entry-p.plan.sl)*p.dir>0,'stop on the losing side');assert((p.plan.tp-p.plan.entry)*p.dir>0,'target on the winning side');
    if(p.plan.order==='LIMIT')assert((x.close-p.plan.entry)*p.dir>0,'limit waits for a better price');
    if(p.plan.order==='STOP')assert((p.plan.entry-x.close)*p.dir>0,'stop order waits for a break');}
  if(r.call!=='NO TRADE'){calls++;assert(r.lead.open&&r.lead.score>=60&&r.lead.costs.net>=1.5&&h.direction===r.lead.dir&&!r.missing.length);}else assert(r.missing.length);
}
assert(calls>0,'some calls exist');
assert.equal(A.decide({ok:false,reason:'x'},full,1).ok,false);
console.log('PASS one combined call only when every gate, the score and the lead agree; levels on the right side; costs charged');
