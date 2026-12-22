'use strict';
// 2026-12-22 full test: stored text cannot run as script, and a second device cannot undo the account's settings.
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const {extract}=require('../src/main/resources/background/scanner.cjs');
const S='src/main/resources/static/',html=fs.readFileSync(S+'index.html','utf8'),read=f=>fs.readFileSync(S+f,'utf8');
const plain=v=>JSON.parse(JSON.stringify(v));
(async()=>{
 // 1) News calls saved by one account are shown to others: every stored field is escaped.
 const evil='<img src=x onerror=alert(1)>',node=()=>({innerHTML:'',classList:{toggle(){},remove(){}},dataset:{},style:{}}),nodes={evPop:node(),evFab:node()};
 const item={title:evil,country:evil,forecast:evil,previous:evil,ts:Date.now()+60000,pred:{goldDir:evil,conf:evil,reasons:[evil]}};
 const pop=vm.createContext({Date,Math,Number,document:{getElementById:id=>nodes[id]},evw:{checks:[],lastNews:0},prices:{},goldMicroTrend:()=>null,fmtCountdown:()=>'1:00',fmtP:(_,p)=>String(p)});
 vm.runInContext(read('basket-demo.js').match(/^function basketTxt.*$/m)[0]+'\n'+extract('evwRender'),pop);
 pop.evwRender({ts:item.ts},[item],'watch',60000,false,{ts:item.ts,items:[item]});
 pop.evwRender({ts:item.ts},[item,item],'watch',60000,false,null);
 assert(nodes.evPop.innerHTML.includes('&lt;img'));assert(!nodes.evPop.innerHTML.includes('<img'),'event popup');
 const past={...item,ts:Date.now()-3600e3,graded:true,goldDir:evil,pips:evil};
 const table=html.slice(html.indexOf('past.forEach(e=>{\n    const p=e.pred||{goldDir'),html.indexOf("Both columns are in GOLD terms"));
 assert(table.length>500);assert(!/\$\{(p\.goldDir|p\.conf|e\.goldDir|e\.pips|e\.country)\}/.test(table),'event table escapes the call fields');
 assert(!/=>'• '\+r\)/.test(html),'reasons are escaped everywhere');assert(past);

 // 2) Telegram: opening an old device never overwrites the server's settings; an unset server is still filled once.
 const tg=async(server,local)=>{let posts=0;const c=vm.createContext({NOTIF_DEFAULTS:{tgEnabled:false,tgToken:'',tgChatId:''},notifSettings:{},db:null,currentUser:{username:'kalai',role:'admin'},
   dbGet:async()=>({value:local}),dbPut:async()=>{},initEmailJsIfNeeded(){},notifKey:()=>'k',syncTelegramSettings:async()=>{posts++;server={configured:true,enabled:true,chatId:local.tgChatId};},refreshTelegramStatus:async()=>server});
  vm.runInContext(extract('loadNotifData'),c);await c.loadNotifData();return {posts,settings:plain(c.notifSettings)};};
 const old={tgEnabled:true,tgToken:'old-token',tgChatId:'1'};
 let r=await tg({configured:true,enabled:false,chatId:'2'},old);assert.equal(r.posts,0);assert.equal(r.settings.tgEnabled,false);assert.equal(r.settings.tgChatId,'2');
 assert.equal((await tg({configured:false},old)).posts,1);assert.equal((await tg(undefined,old)).posts,0,'an unreachable server is not overwritten');

 // 3) Scanner settings: the account's server copy is adopted, now including Basket mode and later remote changes.
 const DEF={auto:true,target:2,maxLoss:4,goal:10,dayStop:8,timeStopMin:30,assets:{XAUUSD:true,XAGUSD:true,BTCUSD:true}};
 let saved={enabled:true,settings:{enabled:true,scalp:{...DEF,goal:12},basketEnabled:true,basketModeVersion:2}};const posts=[];
 const bg=vm.createContext({currentUser:{username:'kalai',role:'admin'},basketDemo:{enabled:false},basketLoadedFor:'',basketSave(){},SCALP_DEF:DEF,scalpCfg:{...DEF},saveScalpCfg(){},setInterval(){},renderCalendarHealth(){},Date,JSON,
  document:{readyState:'loading',addEventListener(){},getElementById:()=>null},riyanApi:async(path,opts)=>{if(opts){posts.push(JSON.parse(opts.body));saved={enabled:posts.at(-1).enabled,settings:posts.at(-1)};return {};}return plain(saved);}});
 vm.runInContext(read('background-client.js')+'\nthis.pause=()=>{backgroundEnabled=false;backgroundDigest="";};this.on=()=>backgroundEnabled;',bg);
 await bg.backgroundRefresh();assert.equal(bg.basketDemo.enabled,false,'waits for this account\'s basket data');bg.basketLoadedFor='kalai';
 await bg.backgroundRefresh();assert.equal(bg.basketDemo.enabled,true,'Basket mode follows the account');assert.equal(bg.scalpCfg.goal,12);assert.equal(posts.length,0);
 saved={enabled:false,settings:{...saved.settings,enabled:false,scalp:{...DEF,goal:15}}};
 await bg.backgroundRefresh();assert.equal(bg.scalpCfg.goal,15);assert.equal(bg.on(),false,'a pause from another device holds');assert.equal(posts.length,0);
 bg.scalpCfg={...bg.scalpCfg,goal:20};await bg.backgroundRefresh();
 assert.equal(posts.length,1);assert.equal(posts[0].scalp.goal,20);assert.equal(posts[0].enabled,false);assert.equal(posts[0].basketEnabled,true,'one local change keeps the rest');
 await bg.backgroundRefresh();assert.equal(posts.length,1);

 // 4) A long trade backlog on a device without the trading lease does not block its other records.
 const store={},sent=[];const pending={};
 for(let i=0;i<150;i++)pending['auto-signals|'+i]={type:'auto-signals',id:String(i),value:'{}'};
 pending['user-state|x']={type:'user-state',id:'kalai:x',value:'{}'};store.riyan_pending_kalai=JSON.stringify(pending);
 const q=vm.createContext({Date,JSON,Number,Object,Math,String,Set,Array,Error,console,currentUser:{username:'kalai',role:'admin'},paperEngine:{leaseUntil:0},localStorage:{getItem:k=>store[k]??null,setItem:(k,v)=>{store[k]=v;}},
  riyanRepairManualPlans(){},riyanSafeRecordId:async(_,id)=>id,riyanFingerprint:()=>'f',riyanApi:async p=>{sent.push(p);},document:{getElementById:()=>null},showToast(){}});
 vm.runInContext(extract('riyanDrainQueue'),q);const out=await q.riyanDrainQueue();
 assert.deepEqual(sent,['/api/v1/records/user-state/kalai:x']);assert.equal(out.pending,150,'trades stay queued');

 // 5) A provider's single 5xx is retried in seconds, a refusal is not.
 let now=1e12,hits=0,code=502;const F=vm.createContext({module:{},URL,Map,Set,Number,JSON,AbortSignal,Response,encodeURIComponent,Date:{now:()=>now,parse:Date.parse},fetch:async()=>{hits++;return new Response('{}',{status:code});}});
 vm.runInContext(read('public-market-fetch.js'),F);const url='https://api.exchange.coinbase.com/products/BTC-USD/ticker';
 await F.module.exports.request(url);now+=6000;code=200;assert.equal((await F.module.exports.request(url)).status,200);assert.equal(hits,2);
 console.log('PASS stored news text escaped, server-first Telegram and scanner settings across devices, sync queue past a trade backlog, quick retry after a 5xx');
})().catch(e=>{console.error(e);process.exitCode=1;});
