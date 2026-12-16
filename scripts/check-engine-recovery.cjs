'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),{webcrypto}=require('node:crypto');
const P=require('../src/main/resources/static/trading-core.js');
(async()=>{
 const engine=fs.readFileSync('src/main/resources/static/paper-engine.js','utf8');let time=100000,leases=0,releaseRestore,restores=0,basket=0;
 const ctx=vm.createContext({crypto:webcrypto,PaperMath:P,Date:{now:()=>time},prices:{},currentUser:{username:'recovery',role:'user'},
  riyanApi:async(path)=>{if(path.includes('/lease')){leases++;return{owned:true};}return[];},
  riyanProcessQueue:async()=>({pending:0}),localStorage:{getItem:()=>null},
  riyanRestore:()=>{restores++;return new Promise(r=>releaseRestore=r);},basketDbRestore:async()=>{basket++;return true;}});
 vm.runInContext(engine,ctx);
 const ready=ctx.paperHeartbeat();await new Promise(r=>setImmediate(r));assert.equal(restores,1);assert.equal(ctx.paperReady(),false);
 time+=11000;await ctx.paperHeartbeat();assert.equal(leases,2,'lease must renew while ledger restoration is stalled');
 assert.equal(restores,1,'no duplicate concurrent restorations');
 releaseRestore(true);await ready;assert.equal(ctx.paperReady(),true);assert.equal(basket,1);
 time+=31000;assert.equal(ctx.paperReady(),false,'readiness still expires');
 // A fresh lease for account A must never authorize account B, including the renewal throttle.
 const oldUser=ctx.currentUser;ctx.currentUser={username:'second',role:'user'};
 ctx.paperEngine.until=time+20000;ctx.paperEngine.leaseUntil=time+30000;
 assert.equal(ctx.paperReady(),false,'readiness belongs to the lease account');
 const beforeSwitch=leases;await ctx.paperRenewLease();
 assert.equal(leases,beforeSwitch+1,'switching accounts must acquire a new server lease');
 assert.equal(ctx.paperEngine.user,'second');assert.equal(ctx.paperReady(),false,'new account still requires ledger restore');
 ctx.currentUser=oldUser;
 // A high setup score cannot turn a failed trigger into an approved entry.
 const qualityHtml=fs.readFileSync('src/main/resources/static/index.html','utf8');
 const quality=vm.createContext({});
 vm.runInContext(qualityHtml.slice(qualityHtml.indexOf('function signalQuality('),qualityHtml.indexOf('function waitCard(')),quality);
 const high={smart:{score:81,gatesOk:false,tier:null,dir:'SELL',gates:[{key:'trigger',ok:false}]}};
 const result=quality.signalQuality(high,'XAUUSD');assert.equal(result.score,49,'blocked setup headline is capped');assert.equal(result.setupScore,81);assert.equal(result.gatesOk,false);assert.match(result.label,/^BLOCKED · TRIGGER/);
 const meter=quality.qualityMeterHtml(high,'XAUUSD');
 assert(meter.includes('STAND ASIDE'));assert(meter.includes('not win probability'));assert(meter.includes('Entry blocked'));
 assert(!meter.includes('TRADE-READY'));assert(meter.includes('blocked by TRIGGER'));assert(meter.includes('49/100'));assert(!meter.includes('A+ CLEAN'));
 // Complete paginated owner snapshot is shared by signal and basket restoration.
 let calls=0;ctx.riyanApi=async()=>{calls++;return[{record_type:'low-profit',source_id:'one',payload:'{}'}];};
 ctx.paperLedgerCache=null;const [one,two]=await Promise.all([ctx.paperReadLedger(),ctx.paperReadLedger()]);assert.equal(calls,1);assert.equal(one,two);assert.equal(one['low-profit'].length,1);
 ctx.currentUser={username:'other',role:'user'};await ctx.paperReadLedger();assert.equal(calls,2,'cache is account scoped');
 { // Re-syncs ask only for rows changed since the last read and merge them into the kept copy.
   const urls=[];ctx.currentUser={username:'other',role:'user'};ctx.paperLedgerCache=null;
   ctx.riyanApi=async url=>{urls.push(url);return url.includes('since=')?[{record_type:'low-profit',source_id:'two',payload:'{}',updated_ms:900000}]:[{record_type:'low-profit',source_id:'one',payload:'{}',updated_ms:800000}];};
   ctx.paperLedgerStore=null;await ctx.paperReadLedger();assert(!urls[0].includes('since='),'first read is complete');
   ctx.paperLedgerCache=null;const merged=await ctx.paperReadLedger();
   assert(urls[1].includes('since='+(800000-5*60000)),'second read asks only for changes: '+urls[1]);
   assert.equal(merged['low-profit'].length,2,'changed rows merge with the kept copy');
 }
 ctx.currentUser={username:'guest',role:'guest'};await assert.rejects(ctx.paperReadLedger());
 // A blocked candle download must not enqueue the live BTC ticker behind it.
 let releaseHistory,requests=[];
 const btc=vm.createContext({PaperMath:P,Date,Map,Promise,setTimeout,
  liveFetch:async url=>{requests.push(url);if(url.includes('/candles'))return new Promise(r=>releaseHistory=r);return{ok:true,json:async()=>({price:'82500',time:new Date().toISOString()})};}});
 vm.runInContext(fs.readFileSync('src/main/resources/static/btc-feed.js','utf8'),btc);
 const history=btc.BtcFeed.candles('5m',1);await new Promise(r=>setImmediate(r));
 const quote=await btc.BtcFeed.ticker();assert.equal(quote.price,82500);assert(requests.some(x=>x.endsWith('/ticker')));
 releaseHistory({ok:true,json:async()=>[]});await history;
 // Boot loops are armed without waiting for historical providers to finish.
 const html=fs.readFileSync('src/main/resources/static/index.html','utf8');
 const code=html.slice(html.indexOf('let appLoopsStarted=false;'),html.indexOf('// ── FOREGROUND CATCH-UP'));
 let timers=0,bootstraps=0;const boot=vm.createContext({evwBackgroundFeeds(){},evwBackgroundNews(){},scalpLoop(){},pick:()=>{},bootstrapAll:()=>{bootstraps++;return new Promise(()=>{});},setInterval:()=>timers++,setTimeout:()=>timers++,console});
 vm.runInContext(code,boot);await boot.bootApp();assert(timers>=8);await boot.bootApp();assert.equal(bootstraps,1,'only one set of loops');
 // One failed metal request cannot suppress the other asset, or re-date old prices.
 let goldFails=true,goldAge=0,quoteCalls=[];
 const quotes=vm.createContext({PaperMath:P,Date,prices:{},prev:{},quoteAt:{},lastQuoteAt:{},dayOpen:{},metalTicks:{XAUUSD:[],XAGUSD:[]},
  appendLiveTick(){},updateCard(){},checkOutcome(sym){quoteCalls.push(sym);},
  liveFetch:async url=>{const code=url.endsWith('XAU-USD')?'XAU':'XAG';assert(url.startsWith('https://www.okx.com/api/v5/market/index-tickers?instId='),'metal quote is the OKX spot index');return{ok:code==='XAU'?!goldFails:true,status:503,json:async()=>({code:'0',data:[{instId:code+'-USD',idxPx:code==='XAU'?'4100':'57',ts:String(Date.now()-(code==='XAU'?goldAge:1000))}]})};}});
 vm.runInContext('function marketNow(){return Date.now();}function freshQuote(sym){return Date.now()-(quoteAt[sym]||0)<30000;}'+html.slice(html.indexOf('async function performMetalQuotes(){'),html.indexOf('async function bootstrapAll(){')),quotes);
 await quotes.performMetalQuotes();assert.equal(quotes.quoteAt.XAUUSD,0);assert(quotes.quoteAt.XAGUSD>0);assert.deepEqual(quoteCalls,['XAGUSD']);
 goldFails=false;goldAge=60000;await quotes.performMetalQuotes();assert.equal(quotes.quoteAt.XAUUSD,0,'old provider quote cannot become fresh on receipt');
 goldAge=2000;await quotes.performMetalQuotes();assert(quotes.quoteAt.XAUUSD<=Date.now()-2000);assert.equal(quotes.prices.XAUUSD,4100);
 const acceptedAt=quotes.quoteAt.XAUUSD;goldFails=true;await quotes.performMetalQuotes();
 assert.equal(quotes.quoteAt.XAUUSD,acceptedAt,'a failed refresh must retain a still-fresh validated quote without changing its timestamp');
 quotes.quoteAt.XAUUSD=Date.now()-31000;await quotes.performMetalQuotes();assert.equal(quotes.quoteAt.XAUUSD,0,'a failed refresh cannot keep an expired quote entry-eligible');
 goldFails=false;goldAge=2000;await quotes.performMetalQuotes();
 goldAge=-60000;await quotes.performMetalQuotes();assert.equal(quotes.quoteAt.XAUUSD,0,'future provider timestamp rejected');
 console.log('PASS lease renewal during blocked restore, full owner snapshot coalescing, guest isolation, ticker bypasses history queue, non-blocking single boot and independent provider-timed metal quotes');
})().catch(e=>{console.error(e);process.exitCode=1;});
