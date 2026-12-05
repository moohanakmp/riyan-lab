'use strict';
// ATLAS weekly learning and trader calls. Runs the unchanged browser engine (kmrSmartScan,
// kmrTradePlan) in a DOM-free sandbox, like scanner.cjs. No network, no credentials, no
// order or broker code: it only reads candles, paper results and the news schedule it is
// given, and returns numbers and plain-language text.
//
//   review: walks the last week of closed 15m bars for gold, silver and bitcoin, tags every
//           paper trade and every engine setup with its situation (session, 1H/4H alignment,
//           stretch from EMA20, volatility multiple, quality score, news distance), checks how
//           each one played out (1R before the stop = won), and suggests rule changes where
//           the evidence is clear. Suggestions do nothing until Kalai approves them.
//   calls:  a trader-style read for each asset right now (bias, why, what cancels it, and
//           entry/SL/targets only when a setup qualifies). Paper and analysis only.
const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const {extract}=require('./scanner.cjs');
const root=process.env.SCANNER_STATIC||path.resolve(__dirname,'../static');
const FUNCTIONS=['ema','rsi','atr','swingLevels','emaSeries','macd','kmrAdx','kmrPivots','kmrStructure','kmrVolumePressure','kmrSweep','kmrTfBias','kmrTfFlat','kmrSession','kmrVolMultiple','kmrLessonValue','kmrSmartScan','ev2txt','kmrTradePlan','kmrIstHour'];
let engine=null;
function load(){
  if(engine)return engine;
  const source=fs.readFileSync(path.join(root,'trading-core.js'),'utf8')+'\n'+fs.readFileSync(path.join(root,'market-context.js'),'utf8')+'\n'+
    ['ASSETS','SIG_TUNE','KMR_LESSON_BOUNDS'].map(n=>extract(n,'const')).join('\n')+'\n'+FUNCTIONS.map(n=>extract(n)).join('\n')+
    '\n;globalThis.__e={ASSETS,SIG_TUNE,kmrSmartScan,kmrTradePlan,kmrSession,kmrVolMultiple,kmrTfBias,kmrIstHour,ema,rsi,atr};';
  const ctx=vm.createContext({Math,Number,JSON,Date,Intl,console:{warn(){}}});ctx.globalThis=ctx;
  vm.runInContext(source,ctx,{timeout:5000});
  return engine=ctx.__e;
}

const SYMS=['XAUUSD','XAGUSD','BTCUSD'],NAMES={XAUUSD:'Gold',XAGUSD:'Silver',BTCUSD:'Bitcoin'};
const M15=900000,H1=3600000,H4=14400000;
const MIN_N=5;                 // decided trades a bucket needs before ATLAS suggests anything
const HORIZON=32;              // 15m bars (8 h) a setup gets to reach 1R or the stop
const SESSIONS=['Asia','London','London / New York overlap','New York','Rollover'];
const LOOSEN_OK=new Set(['ext','adx']);  // only these gates may ever be loosened, and only inside KMR_LESSON_BOUNDS

function clean(bars,ms,now){
  if(!Array.isArray(bars))return [];
  const out=bars.filter(k=>k&&Number.isFinite(k.t)&&k.t+ms<=now&&['o','h','l','c'].every(p=>Number.isFinite(k[p])&&k[p]>0)).sort((a,b)=>a.t-b.t);
  return out.filter((k,i)=>i===0||k.t>out[i-1].t);
}
function upTo(bars,ms,t){let lo=0,hi=bars.length;while(lo<hi){const m=(lo+hi)>>1;if(bars[m].t+ms<=t)lo=m+1;else hi=m;}return bars.slice(Math.max(0,lo-300),lo);}
const isMetal=sym=>sym!=='BTCUSD';
function metalsOpen(t){
  const d=new Date(t),ny=new Date(d.toLocaleString('en-US',{timeZone:'America/New_York'})),day=ny.getDay(),h=ny.getHours();
  return day!==6&&!(day===0&&h<18)&&!(day===5&&h>=17)&&h!==17;
}
function scanAt(E,sym,c15,h1,h4,i,events,lessons){
  const win=c15.slice(Math.max(0,i-299),i+1),t=c15[i].t+M15;
  return E.kmrSmartScan(win,upTo(h1,H1,t),upTo(h4,H4,t),{tune:E.SIG_TUNE[sym],obs:[],events,newsReady:true,now:t,istHour:E.kmrIstHour(t),isMetal:isMetal(sym),dec:E.ASSETS[sym].dec,lessons:lessons||null});
}
const newsMinutes=(events,t)=>{let best=null;for(const ev of events){const m=Math.abs(ev.ts-t)/60000;if(best==null||m<best)best=m;}return best;};
function features(E,s,c15,i,events){
  const t=c15[i].t+M15;
  return{session:E.kmrSession(t),align:s.led4h?'4H-led':s.dir?'1H+4H aligned':'no direction',ext:s.extension,volx:s.volx,score:s.score,news:newsMinutes(events,t)};
}
/** Follows a plan forward on closed 15m bars: 'won' = 1R (TP1) before the stop, 'lost' = stop first
 *  (a bar touching both counts as lost), 'open' = neither within 8 h or out of data, 'unfilled' = limit never reached. */
function outcome(c15,i,plan){
  const sgn=plan.dir==='BUY'?1:-1;let f=i;
  if(plan.entryType==='LIMIT'){f=-1;for(let j=i+1;j<=Math.min(i+4,c15.length-1);j++){const k=c15[j];if(k.l<=plan.entry&&k.h>=plan.entry){f=j;break;}}if(f<0)return 'unfilled';}
  for(let j=f+1;j<c15.length&&j<=f+HORIZON;j++){
    const k=c15[j],stop=sgn>0?k.l<=plan.sl:k.h>=plan.sl,tp=sgn>0?k.h>=plan.tp1:k.l<=plan.tp1;
    if(stop)return 'lost';if(tp)return 'won';
  }
  return 'open';
}
const bucket={
  session:f=>f.session,
  align:f=>f.align,
  ext:f=>f.ext==null?null:f.ext<0.5?'under 0.5× ATR':f.ext<1.0?'0.5–1.0× ATR':f.ext<=1.6?'1.0–1.6× ATR':'over 1.6× ATR',
  volx:f=>f.volx==null?null:f.volx<0.8?'quiet (under 0.8×)':f.volx<1.2?'normal (0.8–1.2×)':f.volx<1.5?'busy (1.2–1.5×)':'wild (1.5× or more)',
  score:f=>f.score==null?null:f.score<70?'under 70':f.score<78?'70–77':f.score<84?'78–83':'84+',
  news:f=>f.news==null?'no news on file':f.news<=60?'within 60 min of news':'away from news',
};
const DIM_LABEL={session:'session',align:'1H/4H alignment',ext:'stretch from EMA20',volx:'volatility',score:'quality score',news:'news distance'};
// Bucket -> the stand-aside rule that would have avoided it. Buckets without a rule are reported only.
function ruleFor(dim,b){
  if(dim==='session')return{rule:'skipSession',value:b,title:`Skip Auto entries in the ${b} session`};
  if(dim==='align'&&b==='4H-led')return{rule:'requireAligned',value:'true',title:'Turn off 4H-led entries (1H and 4H must agree)'};
  if(dim==='ext'&&b==='1.0–1.6× ATR')return{rule:'maxExt',value:'1.0',title:'Tighter no-chase: skip entries more than 1.0× ATR from EMA20 (now 1.6×)'};
  if(dim==='volx'&&b==='wild (1.5× or more)')return{rule:'maxVolx',value:'1.5',title:'Stand aside when volatility is 1.5× normal or more'};
  if(dim==='volx'&&b==='busy (1.2–1.5×)')return{rule:'maxVolx',value:'1.2',title:'Stand aside when volatility is 1.2× normal or more'};
  if(dim==='score'&&b==='70–77')return{rule:'minScore',value:'78',title:'Raise the minimum quality score from 70 to 78'};
  if(dim==='score'&&b==='78–83')return{rule:'minScore',value:'84',title:'Only take HIGH setups (quality 84+)'};
  if(dim==='news'&&b==='within 60 min of news')return{rule:'newsBuffer',value:'60',title:'Stand aside 60 min either side of high-impact USD news'};
  return null;
}
const pct=(w,n)=>n?Math.round(w/n*100):0;
const tally=list=>{const t={n:list.length,won:0,lost:0,open:0};for(const x of list){if(x.result==='won')t.won++;else if(x.result==='lost')t.lost++;else t.open++;}return t;};
function alreadyHas(lessons,sym,rule,value){
  const l=lessons?.[sym]||{};
  if(rule==='skipSession')return (l.skipSessions||[]).includes(value);
  if(rule==='requireAligned')return !!l.requireAligned;
  return l[rule]!=null&&String(l[rule])===String(value);
}

function review(input){
  const E=load(),now=input.now||Date.now(),from=input.from||now-7*864e5;
  const events=(input.events||[]).filter(e=>Number.isFinite(e.ts));
  const out={from,to:now,assets:{},suggestions:[],notes:[]};
  for(const sym of SYMS){
    const f=input.feeds?.[sym]?.bars||{},c15=clean(f['15m'],M15,now),h1=clean(f['1h'],H1,now),h4=clean(f['4h'],H4,now);
    const lessons=input.lessons?.[sym]||null,dec=E.ASSETS[sym].dec;
    const a={name:NAMES[sym],bars:c15.length,taken:[],blocked:[],lessonBlocks:[],lowProfit:{n:0,won:0,lost:0},actual:0,replayed:0};
    out.assets[sym]=a;
    if(c15.length<80||h1.length<55){a.note='Not enough candle history for a weekly replay';continue;}
    // 1) The engine, bar by bar over the week, with the lessons that were live.
    const last={};
    for(let i=60;i<c15.length;i++){
      const t=c15[i].t+M15;if(t<from)continue;
      if(isMetal(sym)&&!metalsOpen(t))continue;
      const s=scanAt(E,sym,c15,h1,h4,i,events,lessons);if(!s.dir)continue;
      const fails=s.gates.filter(g=>!g.ok&&!g.advisory);
      let kind=null;
      if(s.tier)kind='engine';
      else if(fails.length===1&&s.score>=70)kind=fails[0].key==='lesson'?'lesson':'blocked';
      if(!kind)continue;
      const key=kind+s.dir;if(last[key]!=null&&i-last[key]<=4)continue;last[key]=i;
      const plan=E.kmrTradePlan(s,dec),result=outcome(c15,i,plan);if(result==='unfilled')continue;
      const row={t,dir:s.dir,result,f:features(E,s,c15,i,events),gate:fails[0]?.key||null,label:fails[0]?.label||null,source:'replay'};
      if(kind==='engine')a.taken.push(row);else if(kind==='lesson')a.lessonBlocks.push(row);else a.blocked.push(row);
    }
    // 2) The real paper trades, deduplicated across accounts, tagged with the situation at entry.
    const seen=new Set();
    for(const tr of (input.trades||[]).filter(x=>x.sym===sym&&x.ts>=from&&x.ts<=now)){
      const k=tr.kind+'|'+tr.dir+'|'+Math.floor(tr.ts/M15);if(seen.has(k))continue;seen.add(k);
      const result=tr.pnl>0.005?'won':tr.pnl<-0.005?'lost':'breakeven';
      if(tr.kind!=='Auto'){a.lowProfit.n++;if(result==='won')a.lowProfit.won++;if(result==='lost')a.lowProfit.lost++;continue;}
      let j=-1;{let lo=0,hi=c15.length;while(lo<hi){const m=(lo+hi)>>1;if(c15[m].t+M15<=tr.ts)lo=m+1;else hi=m;}j=lo-1;}
      if(j<60)continue;
      const s=scanAt(E,sym,c15,h1,h4,j,events,null),feat=features(E,s,c15,j,events);
      if(tr.score!=null)feat.score=tr.score;
      if(tr.led4h!=null)feat.align=tr.led4h?'4H-led':'1H+4H aligned';
      a.actual++;
      // The replayed signal for the same entry is the same trade: keep the real result.
      a.taken=a.taken.filter(r=>!(r.dir===tr.dir&&Math.abs(r.t-tr.ts)<=30*60000));
      a.taken.push({t:tr.ts,dir:tr.dir,result:result==='breakeven'?'open':result,f:feat,source:'paper'});
    }
    a.replayed=a.taken.filter(r=>r.source==='replay').length;
    // 3) Which situations lost, which blocks were wrong, and what to change.
    const decided=a.taken.filter(r=>r.result==='won'||r.result==='lost'),all=tally(decided);
    a.summary={...tally(a.taken),winRate:pct(all.won,all.won+all.lost)};
    a.dims={};
    for(const dim of Object.keys(bucket)){
      const groups={};for(const r of decided){const b=bucket[dim](r.f);if(b==null)continue;(groups[b]||(groups[b]={won:0,lost:0})).won+=r.result==='won'?1:0;groups[b].lost+=r.result==='lost'?1:0;}
      a.dims[dim]=groups;
      for(const [b,g] of Object.entries(groups)){
        const n=g.won+g.lost,restW=all.won-g.won,restN=all.won+all.lost-n,rate=pct(g.won,n),restRate=pct(restW,restN);
        if(n<MIN_N||g.lost<3||rate>34||restN<3||restRate<rate+20)continue;
        const r=ruleFor(dim,b);if(!r||alreadyHas(input.lessons,sym,r.rule,r.value))continue;
        out.suggestions.push({sym,...r,kind:'tighten',dimension:dim,bucket:b,
          evidence:`${NAMES[sym]}: ${n} decided trades with ${DIM_LABEL[dim]} "${b}" won ${g.won} and lost ${g.lost} (${rate}%). The other ${restN} won ${restRate}%.`,
          stats:{n,won:g.won,lost:g.lost,winRate:rate,restN,restWinRate:restRate}});
      }
    }
    // Missed signals: setups blocked by one gate only. Only the no-chase and trend-strength gates
    // can ever be loosened, and only inside KMR_LESSON_BOUNDS; news, rollover and price gates never.
    const byGate={};for(const r of a.blocked){(byGate[r.gate]||(byGate[r.gate]=[])).push(r);}
    a.missed={};
    for(const [gate,rows] of Object.entries(byGate)){
      const t=tally(rows);a.missed[gate]={...t,winRate:pct(t.won,t.won+t.lost)};
      if(!LOOSEN_OK.has(gate))continue;
      const near=rows.filter(r=>gate==='ext'?r.f.ext!=null&&r.f.ext<=2.0:/ADX (1[89])\b/.test(r.label||'')),nt=tally(near),n=nt.won+nt.lost;
      if(n<MIN_N||pct(nt.won,n)<65)continue;
      const r=gate==='ext'?{rule:'maxExt',value:'2.0',title:'Looser no-chase: allow entries up to 2.0× ATR from EMA20 (now 1.6×)'}:{rule:'adxMin',value:'18',title:'Allow trend entries from ADX 18 (now 20)'};
      if(alreadyHas(input.lessons,sym,r.rule,r.value))continue;
      out.suggestions.push({sym,...r,kind:'loosen',dimension:'missed',bucket:gate,
        evidence:`${NAMES[sym]}: ${n} setups were blocked only by ${gate==='ext'?'the no-chase gate (1.6–2.0× ATR)':'the trend gate (ADX 18–20)'}; ${nt.won} would have reached 1R first and ${nt.lost} would have been stopped (${pct(nt.won,n)}%). Loosening means more trades and more risk.`,
        stats:{n,won:nt.won,lost:nt.lost,winRate:pct(nt.won,n)}});
    }
    if(a.lessonBlocks.length){const t=tally(a.lessonBlocks);a.lessonCheck={...t,line:`Approved lessons blocked ${t.n} setup(s): ${t.won} would have won, ${t.lost} would have lost.`};}
    a.lines=lines(a,sym);
  }
  if(!out.suggestions.length)out.notes.push(`No rule change this week: no situation had ${MIN_N}+ decided trades with a clearly worse result than the rest. Small samples are noise, so ATLAS waits for more evidence.`);
  out.notes.push('Replay uses the same engine on closed 15m bars without order blocks or account limits, so it is evidence, not a promise. Paper results only.');
  // Keep the stored review small: rows only for the latest 40 per asset.
  for(const a of Object.values(out.assets)){a.taken=a.taken.slice(-40);a.blocked=a.blocked.slice(-40);a.lessonBlocks=a.lessonBlocks.slice(-20);}
  return out;
}
function lines(a,sym){
  const out=[],s=a.summary,n=s.won+s.lost;
  out.push(`${a.name}: ${s.n} Auto trade(s) in the week (${a.actual} paper, ${a.replayed} replayed engine setups): ${s.won} won, ${s.lost} lost${s.open?`, ${s.open} still open or breakeven`:''}${n?` (${s.winRate}% of decided)`:''}.`);
  const best=[],worst=[];
  for(const [dim,groups] of Object.entries(a.dims))for(const [b,g] of Object.entries(groups)){const m=g.won+g.lost;if(m<3)continue;const r=pct(g.won,m);(r>=60?best:r<=34?worst:[]).push(`${DIM_LABEL[dim]} ${b} ${g.won}/${m}`);}
  if(best.length)out.push(`${a.name} worked best: ${best.slice(0,3).join('; ')}.`);
  if(worst.length)out.push(`${a.name} struggled: ${worst.slice(0,3).join('; ')}.`);
  const missed=Object.entries(a.missed).filter(([,t])=>t.won+t.lost>0).sort((x,y)=>y[1].n-x[1].n).slice(0,3);
  if(missed.length)out.push(`${a.name} missed setups (blocked by one gate): `+missed.map(([g,t])=>`${g} ${t.won} would have won, ${t.lost} lost`).join('; ')+'.');
  if(a.lowProfit.n)out.push(`${a.name} Low Profit: ${a.lowProfit.n} paper trade(s), ${a.lowProfit.won} won, ${a.lowProfit.lost} lost.`);
  if(a.lessonCheck)out.push(a.name+': '+a.lessonCheck.line);
  return out;
}

// ── Trader calls ──────────────────────────────────────────────────────────────
function fmt(v,dec){return Number.isFinite(v)?v.toFixed(dec):'—';}
function calls(input){
  const E=load(),now=input.now||Date.now(),events=(input.events||[]).filter(e=>Number.isFinite(e.ts)),out={at:now,assets:{}};
  for(const sym of SYMS){
    const feed=input.feeds?.[sym]||{},f=feed.bars||{},dec=E.ASSETS[sym].dec,name=NAMES[sym];
    const c15=clean(f['15m'],M15,now),h1=clean(f['1h'],H1,now),h4=clean(f['4h'],H4,now),open=!isMetal(sym)||metalsOpen(now);
    const lessons=input.lessons?.[sym]||null;
    if(c15.length<60||h1.length<22){out.assets[sym]={name,status:'NO DATA',headline:`${name}: not enough candle history for a read yet.`,why:[],paper:true};continue;}
    const i=c15.length-1,s=scanAt(E,sym,c15,h1,h4,i,events,lessons),price=Number.isFinite(feed.price)?feed.price:c15[i].c;
    const b1=s.bias1h,b4=s.bias4h,word=x=>x==='BULL'?'up':x==='BEAR'?'down':'sideways';
    const why=[];
    why.push(b1&&b4?(b1===b4&&b1!=='NEUTRAL'?`4H and 1H both point ${word(b4)}: ${b4==='BULL'?'buyers':'sellers'} are in control, so only ${b4==='BULL'?'buys':'sells'} are with the flow.`:s.led4h?`4H points ${word(b4)} and the 1H is flat: the 4H leads, but the 15m must confirm first.`:`4H is ${word(b4)} but 1H is ${word(b1)}: the timeframes disagree, which is where traders get chopped up.`):'Higher-timeframe trend not readable yet.');
    if(s.extension!=null){const x=s.extension;why.push(Math.abs(x)<0.6?`Price is sitting at EMA20 (${fmt(s.e20,dec)}), a value area.`:x>1.6?`Price is ${x.toFixed(1)}× ATR past EMA20 — stretched; chasing here gives a bad stop.`:x<0?`Price has pulled back ${Math.abs(x).toFixed(1)}× ATR against the trend, past EMA20 (${fmt(s.e20,dec)}): wait for it to turn back before joining.`:`Price is ${x.toFixed(1)}× ATR into the move from EMA20 (${fmt(s.e20,dec)}).`);}
    else if(s.e20&&s.atrV){const x=(price-s.e20)/s.atrV;why.push(`Price is ${Math.abs(x).toFixed(1)}× ATR ${x>0?'above':'below'} EMA20 (${fmt(s.e20,dec)}).`);}
    if(s.rsi!=null||s.adx)why.push(`${s.adx?`ADX ${s.adx.adx.toFixed(0)} (${s.adx.adx>=25?'strong trend':s.adx.adx>=20?'trend present':'ranging'})`:'ADX not ready'}, RSI ${s.rsi!=null?s.rsi.toFixed(0):'—'}${s.rsi>=70?' (overbought — no fresh buys)':s.rsi<=30?' (oversold — no fresh sells)':''}.`);
    if(open)why.push(`${s.session||E.kmrSession(now)} session, volatility ${s.volx!=null?s.volx.toFixed(1)+'× normal':'unknown'}${s.volx>=1.5?' — stops get hit faster':''}.`);
    const next=events.filter(e=>e.ts>=now-15*60000).sort((x,y)=>x.ts-y.ts)[0];
    if(next){const m=Math.round((next.ts-now)/60000);why.push(m<=120?`High-impact USD news ${m>=0?'in '+m+' min':Math.abs(m)+' min ago'}: ${next.title}. Stand aside around it.`:`Next high-impact USD news: ${next.title} in ${Math.round(m/60)} h.`);}
    const applied=[];if(lessons){if(lessons.skipSessions?.length)applied.push('no entries in '+lessons.skipSessions.join(', '));if(lessons.requireAligned)applied.push('1H and 4H must agree');for(const [k,l] of [['maxExt','max stretch '],['adxMin','min ADX '],['maxVolx','max volatility '],['minScore','min quality '],['newsBuffer','news buffer min ']])if(lessons[k]!=null)applied.push(l+lessons[k]);}
    const fail=s.gates.find(g=>!g.ok&&!g.advisory);
    let status,bias,headline,plan=null,invalidation,watch=null;
    const lean=s.dir||(b4==='BULL'&&b1!=='BEAR'?'BUY':b4==='BEAR'&&b1!=='BULL'?'SELL':null);
    if(lean){
      plan=E.kmrTradePlan({...s,dir:lean,price},dec);
      const pivot=lean==='BUY'?'below':'above';
      invalidation=`A 15m close ${pivot} ${fmt(plan.sl,dec)} (${plan.slWhy.charAt(0).toLowerCase()+plan.slWhy.slice(1)}) cancels the ${lean==='BUY'?'buy':'sell'} idea.`;
    }else invalidation=`No idea to cancel. Needs the 1H to turn ${b4==='BULL'?'up':b4==='BEAR'?'down':'one way'} with the 4H${s.e50?`; watch 15m EMA50 ${fmt(s.e50,dec)}`:''}.`;
    if(!open){status='CLOSED';bias=lean;headline=`${name}: market closed. ${lean?`Bias for the open: ${lean==='BUY'?'buy dips':'sell rallies'} while ${fmt(plan.sl,dec)} holds.`:'No clear bias for the open — wait for 1H and 4H to agree.'}`;}
    else if(s.tier){status='SIGNAL';bias=s.dir;headline=`${name}: ${s.dir} setup qualifies (${s.tier}, quality ${s.score}). Paper only.`;}
    else if(lean){status='LEAN';bias=lean;headline=`${name}: lean ${lean==='BUY'?'BUY':'SELL'}, but wait. ${fail?fail.label+'.':`Quality ${s.score}/100, needs ${s.minScore||70}+.`}`;watch=fail?.wait||s.wait||null;}
    else{status='STAND ASIDE';bias=null;headline=`${name}: stand aside. ${fail?fail.label+'.':'No clear direction.'}`;watch=fail?.wait||null;}
    out.assets[sym]={name,status,bias,price,headline,why,invalidation,watch,lessons:applied,score:s.score,tier:s.tier,
      plan:plan?{type:status==='SIGNAL'?'qualifies':'only if it triggers',entryType:plan.entryType,entry:plan.entry,sl:plan.sl,tp1:plan.tp1,tp2:plan.tp2,tp3:plan.tp3,rr:Math.round(plan.rr*10)/10,entryWhy:plan.entryWhy,tp2Why:plan.tp2Why}:null,
      dec,paper:true};
  }
  out.note='Trader-style read from the app engine. Analysis and paper only: no order is placed, and nothing here is a promise of profit.';
  return out;
}
module.exports={review,calls,outcome,bucket,ruleFor};
if(require.main===module){
  let input='';process.stdin.setEncoding('utf8');
  process.stdin.on('data',s=>{input+=s;if(input.length>16000000)throw Error('Review input too large');});
  process.stdin.on('end',()=>{try{const j=JSON.parse(input);process.stdout.write(JSON.stringify(j.mode==='calls'?calls(j):review(j)));}catch(e){process.stderr.write(e.stack+'\n');process.exitCode=1;}});
}
