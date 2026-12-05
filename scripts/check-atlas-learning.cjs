'use strict';
// ATLAS weekly learning and trader calls: outcomes, suggestions, lesson gates, the scanner
// hand-off and the Agents tab wiring. Paper and analysis only.
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const root=path.join(__dirname,'..'),res=p=>path.join(root,'src/main/resources',p);
const WR=require(res('background/weekly-review.cjs'));
const {extract}=require(res('background/scanner.cjs'));

// 1) Outcome of a plan on later bars: 1R first = won, stop first = lost, both in one bar = lost.
const bar=(t,o,h,l,c)=>({t:t*900000,o,h,l,c,v:1});
const plan={dir:'BUY',entryType:'MARKET',entry:100,sl:99,tp1:101};
assert.equal(WR.outcome([bar(0,100,100,100,100),bar(1,100,101.2,99.5,101)],0,plan),'won');
assert.equal(WR.outcome([bar(0,100,100,100,100),bar(1,100,100.5,98.9,99)],0,plan),'lost');
assert.equal(WR.outcome([bar(0,100,100,100,100),bar(1,100,101.5,98.5,100)],0,plan),'lost','a bar that touches both counts as the stop');
assert.equal(WR.outcome([bar(0,100,100,100,100),bar(1,100,100.5,99.5,100)],0,plan),'open');
assert.equal(WR.outcome([bar(0,102,102,102,102),bar(1,102,103,101.5,102)],0,{...plan,entryType:'LIMIT'}),'unfilled','a limit that is never reached is not a trade');

// 2) Bucket -> rule mapping. Only stand-aside rules come from losing buckets.
assert.equal(WR.ruleFor('session','Asia').rule,'skipSession');
assert.equal(WR.ruleFor('align','4H-led').rule,'requireAligned');
assert.equal(WR.ruleFor('align','1H+4H aligned'),null,'the normal path is never switched off');
assert.equal(WR.ruleFor('news','within 60 min of news').value,'60');
assert.equal(WR.ruleFor('news','away from news'),null);
const src=fs.readFileSync(res('background/weekly-review.cjs'),'utf8');
assert.match(src,/const LOOSEN_OK=new Set\(\['ext','adx'\]\)/,'only the no-chase and trend gates may be loosened');
assert(!/require\(['"](?:node:)?(?:https?|net|child_process|dgram)['"]\)|fetch\(/.test(src),'the review sandbox has no network or process access');

// 3) A week where gold's Asia trades all lost and the rest mostly won -> one suggestion, with evidence.
const start=Date.UTC(2026,10,23,0,0);                       // Monday 23 Nov 2026 00:00 UTC
const flat=(n,ms,from)=>Array.from({length:n},(_,i)=>({t:from+i*ms,ms,o:100,h:100.01,l:99.99,c:100,v:10}));
const now=start+5*864e5;                                   // Saturday
const c15=flat(700,900000,now-700*900000),feeds={};
for(const s of ['XAUUSD','XAGUSD','BTCUSD'])feeds[s]={bars:{'15m':c15,'1h':flat(300,3600000,now-300*3600000),'4h':flat(300,14400000,now-300*14400000)}};
const trades=[];
const add=(day,hourUtc,pnl,extra={})=>trades.push({kind:'Auto',sym:'XAUUSD',dir:'BUY',ts:start+day*864e5+hourUtc*3600e3,pnl,...extra});
for(let d=0;d<5;d++)add(d,3,-1.2);                          // Asia: 5 losses
for(let d=0;d<5;d++)add(d,9,d<4?1.5:-1);                     // London: 4 won, 1 lost
add(0,13,1);add(1,13,1);                                    // overlap: 2 won
add(0,3,-1.2);                                              // same entry from a second account: counted once
trades.push({kind:'Low Profit',sym:'XAUUSD',dir:'SELL',ts:start+864e5,pnl:0.8});
const r=WR.review({now,from:now-7*864e5,feeds,events:[],trades,lessons:{}});
const gold=r.assets.XAUUSD;
assert.equal(gold.actual,12,'duplicate account entries are counted once');
assert.equal(gold.summary.won,6);assert.equal(gold.summary.lost,6);
assert.equal(gold.lowProfit.n,1,'Low Profit is reported separately');
const sug=r.suggestions.find(s=>s.sym==='XAUUSD'&&s.rule==='skipSession');
assert(sug,'Asia losses produce a suggestion: '+JSON.stringify(r.suggestions));
assert.equal(sug.value,'Asia');assert.equal(sug.kind,'tighten');
assert.match(sug.evidence,/5 decided trades .* won 0 and lost 5 \(0%\)\. The other 7 won 86%/);
assert(gold.lines[0].startsWith('Gold: 12 Auto trade(s)'),gold.lines[0]);
assert(!r.suggestions.some(s=>s.sym!=='XAUUSD'),'no evidence, no suggestion for silver or bitcoin');
// Already approved -> not suggested again. Too few trades -> nothing.
const again=WR.review({now,from:now-7*864e5,feeds,events:[],trades,lessons:{XAUUSD:{skipSessions:['Asia']}}});
assert(!again.suggestions.some(s=>s.rule==='skipSession'&&s.value==='Asia'),'an approved lesson is not suggested twice');
const few=WR.review({now,from:now-7*864e5,feeds,events:[],trades:trades.slice(0,3),lessons:{}});
assert.equal(few.suggestions.length,0);assert.match(few.notes[0],/No rule change this week/);

// 4) Trader calls: one per asset, paper only, metals closed at the weekend.
const calls=WR.calls({now,feeds,events:[]});
for(const s of ['XAUUSD','XAGUSD','BTCUSD']){assert(calls.assets[s],s);assert.equal(calls.assets[s].paper,true);}
assert.equal(calls.assets.XAUUSD.status,'CLOSED','Saturday: metals closed');
assert.notEqual(calls.assets.BTCUSD.status,'SIGNAL','flat market gives no signal');
assert.match(calls.note,/paper only/i);

// 5) Lesson gates inside the real kmrSmartScan (indicators stubbed, as in check-htf-lead).
const ctx=vm.createContext({Math,Number,Date,MarketContext:undefined});
vm.runInContext(['SIG_TUNE','KMR_LESSON_BOUNDS'].map(n=>extract(n,'const')).join('\n')+'\n'+['ema','atr','kmrTfFlat','kmrSession','kmrVolMultiple','kmrLessonValue','kmrSmartScan','ev2txt'].map(n=>extract(n)).join('\n'),ctx);
const base=n=>Array.from({length:n},(_,i)=>({t:i*900000,o:100,h:100.6,l:99.4,c:100,v:100}));
function scan({lessons,led=false,ext=0.2,events=[],at=Date.UTC(2026,11,1,9),weak=false}){
  Object.assign(ctx,{kmrTfBias:c=>c.tag==='1h'?(led?'BEAR':'BULL'):'BULL',atr:()=>0.3,kmrTfFlat:c=>({flat:led,gap:led?0.05:0.9}),
    rsi:()=>weak?45:58,macd:()=>({hist:weak?-1:1,prevHist:0}),kmrAdx:()=>({adx:28,pdi:30,mdi:10}),kmrStructure:()=>({state:'BULL',H:[],L:[]}),
    kmrVolumePressure:()=>({ok:true,buyPct:weak?53:65,sellPct:weak?47:35,obvUp:true,divergence:null}),kmrSweep:()=>!weak,ema:(C,p)=>p===20?100.1-ext*0.3:99});
  const c=base(80);Object.assign(c.at(-1),{o:99.7,c:100.1,h:100.15,l:99.65});
  return ctx.kmrSmartScan(c,Object.assign(base(60),{tag:'1h'}),Object.assign(base(60),{tag:'4h'}),{tune:vm.runInContext('SIG_TUNE.XAUUSD',ctx),obs:[],events,newsReady:true,now:at,istHour:14,isMetal:true,dec:2,lessons});
}
let s=scan({});assert.equal(s.gatesOk,true,s.reason);assert(s.tier,'clean setup trades without lessons');assert.equal(s.session,'London');
s=scan({lessons:{skipSessions:['London']}});assert.equal(s.tier,null);assert.match(s.reason,/ATLAS lesson: no Auto entries in the London session/);
s=scan({lessons:{skipSessions:['Asia']}});assert(s.tier,'a lesson for another session does nothing');
s=scan({lessons:{requireAligned:true},led:true});assert.equal(s.tier,null);assert.match(s.reason,/4H-led entries are off/);
s=scan({lessons:{requireAligned:true}});assert(s.tier,'aligned setups are not affected');
s=scan({lessons:{minScore:99}});assert.equal(s.minScore,90,'minScore is clamped to its bound');
const weak=scan({weak:true});assert(weak.tier&&weak.score<90,'weaker setup still trades by default: '+weak.score);s=scan({weak:true,lessons:{minScore:90}});const clean=weak.score;assert.equal(s.tier,null,'score '+clean+' is under the raised floor');assert.match(s.reason,/ATLAS lesson needs \d+\+/);
s=scan({lessons:{newsBuffer:60},events:[{ts:Date.UTC(2026,11,1,9,50),title:'US CPI'}]});assert.equal(s.tier,null);assert.match(s.reason,/stands aside 60 min/);
s=scan({ext:1.8});assert.equal(s.gates.find(g=>g.key==='ext').ok,false,'1.8x is chasing by default');
s=scan({ext:1.8,lessons:{maxExt:2.0}});assert.equal(s.gates.find(g=>g.key==='ext').ok,true,'an approved loosen lesson moves the no-chase gate');
s=scan({ext:2.4,lessons:{maxExt:9}});assert.equal(s.gates.find(g=>g.key==='ext').ok,false,'but never past 2.0x');
s=scan({lessons:{newsBuffer:5}});assert(s.gates.every(g=>g.key!=='news'||g.ok),'no lesson can loosen the news gate');

// 6) The server scanner hands approved lessons to the same engine; the Agents tab can only decide lessons.
const scanner=fs.readFileSync(res('background/scanner.cjs'),'utf8'),html=fs.readFileSync(res('static/index.html'),'utf8');
assert(scanner.includes("let AGENT_LESSONS=job.lessons&&typeof job.lessons==='object'?job.lessons:{};"),'scanner reads job.lessons');
assert(html.includes('lessons:AGENT_LESSONS[sym]||null'),'kmrScan passes the asset\'s lessons');
const java=fs.readFileSync(path.join(root,'src/main/java/com/riyanlab/BackgroundScanner.java'),'utf8');
assert(java.includes('job.set("lessons",AtlasLearning.activeLessons(jdbc,json));')&&java.includes('"background/weekly-review.cjs"'),'server scanner job carries the lessons and ships the review script');
const ui=fs.readFileSync(res('static/lessons.js'),'utf8');
assert(!/\beval\s*\(|new Function/.test(ui),'no eval (CSP)');
for(const bad of ['/paper/','/broker/','/settings','method:\'PUT\'','method:\'DELETE\''])assert(!ui.includes(bad),'lessons.js stays away from trading: '+bad);
const posts=ui.split('\n').filter(l=>l.includes("method:'POST'")).map(l=>l.match(/api\('([^']+)'/)?.[1]);
assert.equal((ui.match(/method:/g)||[]).length,posts.length,'every write is on a line this check reads');
assert.deepEqual(posts.sort(),['/api/v1/agents/learning/run','/api/v1/agents/lessons/'].sort(),'only lesson decisions and the review run are written');
assert(html.includes('id="atlasLearn"')&&html.includes('lessons.js?v=')&&html.includes('id="atlasLessons"')&&html.includes('id="atlasCalls"'),'Agents tab section and script');
const mig=fs.readdirSync(res('db/migration')).find(f=>/__atlas_weekly_lessons\.sql$/.test(f));
assert(mig,'migration present');const sql=fs.readFileSync(res('db/migration/'+mig),'utf8');
assert(sql.includes("DEFAULT 'SUGGESTED'"),'lessons start as suggestions');
console.log('PASS ATLAS learning: outcomes, suggestions with evidence, trader calls, bounded lesson gates, scanner hand-off, approval-only UI');
