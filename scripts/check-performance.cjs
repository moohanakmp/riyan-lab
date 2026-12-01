'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),{performance}=require('node:perf_hooks');
const html=fs.readFileSync('src/main/resources/static/index.html','utf8');
function extract(a,b){const i=html.indexOf(a),j=html.indexOf(b,i);assert(i>=0&&j>i);return html.slice(i,j);}
function fixture(){
 const values=new Map();let reads=0,writes=0;
 const ctx=vm.createContext({currentUser:{username:'bench',role:'user'},console:{warn(){}},riyanFingerprint:s=>s,
  localStorage:{getItem:k=>{reads++;return values.get(k)||null;},setItem:(k,v)=>{writes++;values.set(k,v);}}});
 vm.runInContext(extract('function riyanQueue(type,id,obj){','let riyanSyncing='),ctx);
 return {ctx,values,counts:()=>({reads,writes})};
}
(async()=>{
 const f=fixture(),items=Array.from({length:1000},(_,i)=>({type:'low-profit',id:String(i),obj:{id:i,status:'CLOSED',reason:'performance fixture',pnl:1}}));
 const t=performance.now();f.ctx.riyanQueueMany(items);const elapsed=performance.now()-t;
 assert.deepEqual(f.counts(),{reads:2,writes:1});
 assert.equal(Object.keys(JSON.parse(f.values.get('riyan_pending_bench'))).length,1000,'all records are durable before return');
 f.ctx.riyanQueueMany(items);assert.equal(f.counts().writes,1,'unchanged pending records do not rewrite storage');
 f.ctx.riyanQueue('low-profit','1',{id:1,status:'CLOSED',pnl:2});assert.equal(JSON.parse(f.values.get('riyan_pending_bench'))['low-profit|1'].value,'{"id":1,"status":"CLOSED","pnl":2}');
 const bad={};bad.self=bad;f.ctx.riyanQueueMany([{type:'analysis',id:'bad',obj:bad},{type:'analysis',id:'valid',obj:{ok:true}}]);
 assert(JSON.parse(f.values.get('riyan_pending_bench'))['analysis|valid'],'one malformed record must not discard other records');
 f.ctx.currentUser={username:'other',role:'user'};f.ctx.riyanQueue('analysis','own',{ok:true});
 assert.equal(Object.keys(JSON.parse(f.values.get('riyan_pending_other'))).length,1,'owners remain isolated');
 f.ctx.currentUser={username:'guest',role:'guest'};f.ctx.riyanQueueMany(items);assert(!f.values.has('riyan_pending_guest'));
 const sent=fixture();sent.values.set('riyan_sent_bench',JSON.stringify({'analysis|done':JSON.stringify({ok:true})}));
 sent.ctx.riyanQueue('analysis','done',{ok:true});assert.equal(sent.counts().writes,0,'acknowledged payload is not requeued');
 console.log('PASS 1,000 durable records: '+elapsed.toFixed(1)+' ms; 2 reads / 1 write; dedup, updates, malformed records, owner and guest isolation');
 for(const [start,end,name] of [
  ['let ohlcSyncPromise=null;','async function performOhlcSync(){','resyncOHLC'],
  ['let metalQuotePromise=null;','async function performMetalQuotes(){','fetchLiveMetals']]){
  let calls=0,release;
  const ctx=vm.createContext({performOhlcSync:()=>{calls++;return new Promise(r=>{release=r;});},performMetalQuotes:()=>{calls++;return new Promise(r=>{release=r;});}});
  vm.runInContext(extract(start,end),ctx);
  const a=ctx[name](),b=ctx[name]();assert.equal(a,b);assert.equal(calls,1);release();await a;
  const c=ctx[name]();assert.equal(calls,2);release();await c;
  // Failure must release the slot and permit recovery.
  ctx.performOhlcSync=ctx.performMetalQuotes=()=>Promise.reject(Error('offline'));
  await assert.rejects(ctx[name]());
  ctx.performOhlcSync=ctx.performMetalQuotes=()=>Promise.resolve();await ctx[name]();
 }
 let releaseNews,newsCalls=0;
 const a=vm.createContext({Date,analysisAsset:'XAUUSD',analysisCache:{},analysisLoading:{},ANALYSIS_CACHE_MS:60000,
  computeMTFTrend(){},volumeTrapLoadMinute:async()=>{},renderAnalysis(){},fetchNews:()=>{newsCalls++;return new Promise(r=>{releaseNews=r;});},fetchEconCalendar:async()=>[],
  recordHeadlines(){},currentUser:null,console:{warn(){}}});
 vm.runInContext(extract('async function refreshAnalysis(force){','// ═══ P&L DASHBOARD'),a);
 const first=a.refreshAnalysis(false);await a.refreshAnalysis(false);assert.equal(newsCalls,1);releaseNews([]);await first;
 a.fetchNews=async()=>{throw Error('offline');};await a.refreshAnalysis(true);assert.equal(a.analysisLoading.XAUUSD,false);
 a.fetchNews=async()=>[];await a.refreshAnalysis(true);assert.equal(a.analysisLoading.XAUUSD,false);
 const events=[],pending=[];
 const boot=vm.createContext({Promise,fetchLiveCrypto:()=>{events.push('crypto');return Promise.resolve();},fetchLiveMetals:()=>{events.push('metals');return Promise.resolve();},
  loadCandles:()=>{events.push('history');return new Promise(r=>pending.push(r));},fetchMetalOHLC:()=>{events.push('history');return new Promise(r=>pending.push(r));},
  setSbar(){},calibrateMetal(){},Date,renderFeedStatus(){},SYMS:[],freshQuote:()=>false,signalHistory:[],scalpHist:[],evaluateSignals(){},document:{getElementById:()=>({style:{display:'none'}})}});
 vm.runInContext(extract('async function bootstrapAll(){','async function manualRefresh(){'),boot);
 const startup=boot.bootstrapAll();assert.deepEqual(events.slice(0,2),['crypto','metals'],'prices start before history completes');pending.forEach(r=>r());await startup;
 let widgets=0,frame=null,timers=[];
 const mkFrame=()=>{const f={style:{},listeners:{},addEventListener(t,cb){this.listeners[t]=cb;}};return f;};
 const host={querySelector:()=>frame,set innerHTML(value){frame=null;}},loading={style:{},innerHTML:''};
 const chart=vm.createContext({ASSETS:{XAUUSD:{tvSym:'OANDA:XAUUSD'},XAGUSD:{tvSym:'OANDA:XAGUSD'}},selAsset:'XAUUSD',curTF:'60',
  document:{getElementById:id=>id==='tvWidgetWrap'?host:loading},setTimeout(cb,ms){timers.push(cb);return timers.length;},clearTimeout(){},Date,
  window:{TradingView:{widget:function(){widgets++;frame=mkFrame();this.iframe=frame;this.ready=cb=>{frame.ready=cb;};}}}});
 vm.runInContext(extract("let tvCount=0,tvKey='',tvState=''",'// ═══ OHLC SOURCES'),chart);
 const loaded=()=>{frame.ready();};
 chart.loadTVChart();assert.equal(frame.style.visibility,'hidden','unloaded TradingView frame is hidden, never a blank white box');
 assert.equal(loading.style.display,'flex','loading overlay stays up until the frame loads');
 loaded();assert.equal(frame.style.visibility,'');assert.equal(loading.style.display,'none','overlay drops once the frame loads');
 chart.loadTVChart();assert.equal(widgets,1,'tab revisit reuses the loaded iframe');
 chart.curTF='5';chart.loadTVChart();loaded();assert.equal(widgets,2,'timeframe change reloads chart');
 chart.selAsset='XAGUSD';chart.loadTVChart();loaded();assert.equal(widgets,3,'instrument change reloads chart');
 chart.loadTVChart(true);loaded();assert.equal(widgets,4,'explicit manual refresh reloads chart');
 frame=null;chart.loadTVChart();loaded();assert.equal(widgets,5,'missing iframe can recover');
 // A frame that never loads: one automatic rebuild, then a Retry button; stale timers are ignored.
 timers=[];chart.curTF='15';chart.loadTVChart();timers.at(-1)();assert.equal(widgets,7,'never-loaded frame is rebuilt once');
 timers.at(-1)();assert.equal(widgets,7,'no endless rebuild loop');assert.match(loading.innerHTML,/Retry/);assert.equal(loading.style.display,'flex');
 timers[0]();assert.equal(widgets,7,'an old timer cannot rebuild a newer chart');
 chart.loadTVChart();assert.equal(widgets,8,'a failed chart rebuilds when shown again');loaded();
 assert.equal(frame.listeners.load,undefined,'an iframe load alone (could be an error page) never reveals the chart');
 chart.loadTVChart();assert.equal(widgets,8);chart.tvStale=true;vm.runInContext('tvStale=true',chart);chart.loadTVChart();assert.equal(widgets,9,'chart dropped while the app was away is rebuilt on next open');loaded();
 chart.loadTVChart();assert.equal(widgets,9,'stale flag clears after rebuild');
 console.log('PASS shared refresh recovery, analysis coalescing/retry, early quote startup and chart reuse/refresh');
})().catch(e=>{console.error(e);process.exitCode=1;});
