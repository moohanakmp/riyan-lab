/* Ichimoku cloud check (Tools). Read-only analysis: it reads closed candles from the app's
   existing sources and never opens, closes or stores trades. The output is analysis, not a
   probability or a promise of profit. */
(function(root){
  'use strict';
  const P={tenkan:9,kijun:26,spanB:52,shift:26};
  // TradingView draws Senkou spans 25 bars ahead and Chikou 25 bars back (displacement 26
  // counts the current bar), so the cloud under bar i was computed at bar i-25.
  const OFF=P.shift-1;
  const FRAMES=[{tf:'1m',label:'1m',ms:60000,w:1},{tf:'5m',label:'5m',ms:300000,w:1.5},{tf:'15m',label:'15m',ms:900000,w:2},
    {tf:'30m',label:'30m',ms:1800000,w:2.5},{tf:'1h',label:'1H',ms:3600000,w:3}];
  const MIN_BARS=P.spanB+2*OFF+1; // Chikou needs the cloud 25 bars back, which needs 52 bars before that
  const LIMIT=160;

  function mid(bars,end,len){
    if(end-len+1<0)return NaN;
    let hi=-Infinity,lo=Infinity;
    for(let i=end-len+1;i<=end;i++){if(bars[i].h>hi)hi=bars[i].h;if(bars[i].l<lo)lo=bars[i].l;}
    return (hi+lo)/2;
  }
  function lines(bars,i){
    const tenkan=mid(bars,i,P.tenkan),kijun=mid(bars,i,P.kijun);
    return {tenkan,kijun,spanA:(tenkan+kijun)/2,spanB:mid(bars,i,P.spanB)};
  }
  function cloudAt(bars,i){
    const src=lines(bars,i-OFF);
    if(!Number.isFinite(src.spanA)||!Number.isFinite(src.spanB))return null;
    return {a:src.spanA,b:src.spanB,top:Math.max(src.spanA,src.spanB),bottom:Math.min(src.spanA,src.spanB)};
  }
  // Wilder RSI(14) as on the chart; ATR(14) is a simple mean of true range the method was read from.
  function rsiSeries(bars,len=14){
    const out=new Array(bars.length).fill(NaN);if(bars.length<=len)return out;
    let g=0,l=0;for(let k=1;k<=len;k++){const ch=bars[k].c-bars[k-1].c;if(ch>0)g+=ch;else l-=ch;}
    g/=len;l/=len;const val=()=>l===0?(g===0?50:100):100-100/(1+g/l);out[len]=val();
    for(let k=len+1;k<bars.length;k++){const ch=bars[k].c-bars[k-1].c;g=(g*(len-1)+Math.max(ch,0))/len;l=(l*(len-1)+Math.max(-ch,0))/len;out[k]=val();}
    return out;
  }
  function atr(bars,i,len=14){let s=0;for(let k=i-len+1;k<=i;k++){const p=bars[k-1].c,b=bars[k];s+=Math.max(b.h-b.l,Math.abs(b.h-p),Math.abs(b.l-p));}return s/len;}
  // Regular RSI divergence: the last 5 bars make a new low (high) beyond bars 6-30 back, but RSI
  // at that low (high) is higher (lower) than at the earlier one. +1 bullish, -1 bearish, 0 none.
  function divergence(bars,r,i){
    const ext=(from,to,lo)=>{let best=-1;for(let k=from;k<=to;k++)if(best<0||(lo?bars[k].l<bars[best].l:bars[k].h>bars[best].h))best=k;return best;};
    const nl=ext(i-4,i,true),ol=ext(i-30,i-5,true),nh=ext(i-4,i,false),oh=ext(i-30,i-5,false);
    // Only a divergence out of a real extreme counts (earlier low oversold / earlier high overbought).
    if(bars[nl].l<bars[ol].l&&r[ol]<30&&r[nl]>r[ol]+2)return 1;
    if(bars[nh].h>bars[oh].h&&r[oh]>70&&r[nh]<r[oh]-2)return -1;
    return 0;
  }
  function side(price,cloud){return price>cloud.top?1:price<cloud.bottom?-1:0;}

  // One timeframe: five standard Ichimoku checks, each +1 bull / -1 bear / 0 neutral.
  function analyseFrame(bars){
    if(!Array.isArray(bars)||bars.length<MIN_BARS)return {ok:false,reason:'Need '+MIN_BARS+' closed candles, have '+(bars?.length||0)};
    const i=bars.length-1,close=bars[i].c,L=lines(bars,i),cloud=cloudAt(bars,i),past=bars[i-OFF],pastCloud=cloudAt(bars,i-OFF);
    if(!cloud||!pastCloud||![L.tenkan,L.kijun,L.spanA,L.spanB].every(Number.isFinite))return {ok:false,reason:'Not enough history for the cloud'};
    const priceCloud=side(close,cloud);
    const tk=L.tenkan>L.kijun?1:L.tenkan<L.kijun?-1:0;
    const priceKijun=close>L.kijun?1:close<L.kijun?-1:0;
    // Chikou (today's close drawn 25 bars back) must clear that bar's range and the cloud there.
    const chikou=close>past.h&&close>pastCloud.top?1:close<past.l&&close<pastCloud.bottom?-1:0;
    const future=L.spanA>L.spanB?1:L.spanA<L.spanB?-1:0;
    const checks=[
      {key:'cloud',label:'Price vs cloud',v:priceCloud,text:priceCloud>0?'Above cloud':priceCloud<0?'Below cloud':'Inside cloud'},
      {key:'tk',label:'Tenkan vs Kijun',v:tk,text:tk>0?'Tenkan above Kijun':tk<0?'Tenkan below Kijun':'Tenkan = Kijun'},
      {key:'kijun',label:'Price vs Kijun',v:priceKijun,text:priceKijun>0?'Above Kijun':priceKijun<0?'Below Kijun':'On Kijun'},
      {key:'chikou',label:'Chikou',v:chikou,text:chikou>0?'Chikou clear above':chikou<0?'Chikou clear below':'Chikou in price/cloud'},
      {key:'future',label:'Future cloud',v:future,text:future>0?'Green ahead':future<0?'Red ahead':'Flat ahead'}];
    const score=checks.reduce((s,c)=>s+c.v,0);
    // Most recent Tenkan/Kijun cross and cloud break within the last 5 closed bars.
    let cross=null,breakout=null;
    for(let k=i;k>i-5&&k>0;k--){
      const a=lines(bars,k),b=lines(bars,k-1);
      if(!cross&&Math.sign(a.tenkan-a.kijun)!==Math.sign(b.tenkan-b.kijun)&&a.tenkan!==a.kijun)cross={dir:a.tenkan>a.kijun?1:-1,barsAgo:i-k};
      const ca=cloudAt(bars,k),cb=cloudAt(bars,k-1);
      if(!breakout&&ca&&cb){const s1=side(bars[k].c,ca),s0=side(bars[k-1].c,cb);if(s1!==0&&s1!==s0)breakout={dir:s1,barsAgo:i-k};}
    }
    const k5=lines(bars,i-5).kijun;
    const rsiArr=rsiSeries(bars),rsi=rsiArr[i];
    const dayStart=Math.floor(bars[i].t/86400000)*86400000;let dayHigh=-Infinity,dayLow=Infinity;
    for(let k=i;k>=0&&bars[k].t>=dayStart;k--){if(bars[k].h>dayHigh)dayHigh=bars[k].h;if(bars[k].l<dayLow)dayLow=bars[k].l;}
    let swingHigh=-Infinity,swingLow=Infinity;for(let k=i;k>i-12;k--){swingHigh=Math.max(swingHigh,bars[k].h);swingLow=Math.min(swingLow,bars[k].l);}
    // Swing pivots (2 bars each side) over the last 100 closed bars, newest first: used as targets.
    const pivLows=[],pivHighs=[];
    for(let k=i-2;k>=Math.max(2,i-100);k--){
      const b=bars[k];
      if(b.l<bars[k-1].l&&b.l<bars[k-2].l&&b.l<=bars[k+1].l&&b.l<=bars[k+2].l)pivLows.push(b.l);
      if(b.h>bars[k-1].h&&b.h>bars[k-2].h&&b.h>=bars[k+1].h&&b.h>=bars[k+2].h)pivHighs.push(b.h);
    }
    const trend=priceCloud>0&&score>=4?'STRONG BULL':priceCloud>0&&score>=2?'BULL':priceCloud<0&&score<=-4?'STRONG BEAR':priceCloud<0&&score<=-2?'BEAR':'NEUTRAL';
    return {ok:true,close,t:bars[i].t,ms:bars[i].ms,tenkan:L.tenkan,kijun:L.kijun,spanA:L.spanA,spanB:L.spanB,cloud,priceCloud,
      checks,score,trend,cross,breakout,kijunFlat:Math.abs(L.kijun-k5)<1e-9,thickness:cloud.top-cloud.bottom,
      recent:bars.slice(-20).map(k=>({t:k.t,ms:k.ms,h:k.h,l:k.l})),rsi,atr:atr(bars,i),divergence:divergence(bars,rsiArr,i),dayHigh,dayLow,swingHigh,swingLow,pivLows,pivHighs,
      rsiMin8:Math.min(...rsiArr.slice(-8)),rsiMax8:Math.max(...rsiArr.slice(-8))};
  }

  const bull=f=>f&&f.ok&&f.priceCloud>0&&f.score>=2,bear=f=>f&&f.ok&&f.priceCloud<0&&f.score<=-2;
  const sgn=x=>x>0?1:x<0?-1:0;

  // Method from Kalai's shared chat (XAUUSD, Jun 24): H1 is the big picture (price vs cloud),
  // M15/M5 show the swing, M1 is the entry. RSI 30/70 decides whether the move is exhausted:
  // with RSI oversold across timeframes "DO NOT SELL HERE" and offer Scenario A (bounce scalp)
  // and Scenario B (continue after a break of the day low). When the lower timeframes bounce
  // against H1 (RSI divergence, 5m/1m turning) it is a "CAUTION ZONE" with pullback and fade
  // scenarios. Only a clean line-up gives a SELL/BUY bias with entry on an M1 rejection.
  // Alignment % is how much of the weighted Ichimoku checks agree, not a win rate.
  function predict(frames,now=Date.now()){
    const by={};FRAMES.forEach(f=>{by[f.tf]=frames[f.tf];});
    const missing=FRAMES.filter(f=>!by[f.tf]?.ok).map(f=>f.label);
    if(missing.length)return {call:'NO DATA',bias:0,alignment:0,scenarios:[],factors:[],reason:'Missing '+missing.join(', ')+' — '+(FRAMES.map(f=>by[f.tf]).find(x=>x&&!x.ok)?.reason||'no candles')};
    const stale=FRAMES.filter(f=>now-(by[f.tf].t+by[f.tf].ms)>2*f.ms+120000).map(f=>f.label);
    if(stale.includes('1H')||stale.includes('30m'))return {call:'DATA STALE',bias:0,alignment:0,scenarios:[],factors:[],reason:'Last closed '+stale.join(', ')+' candle is old (market closed or feed paused). No call.'};
    const total=FRAMES.reduce((s,f)=>s+f.w,0);
    const bias=FRAMES.reduce((s,f)=>s+f.w*by[f.tf].score/5,0)/total;
    const alignment=Math.round(Math.abs(bias)*100);
    const h1=by['1h'],m30=by['30m'],m15=by['15m'],m5=by['5m'],m1=by['1m'];
    const price=m1.close,atr5=m5.atr,atr15=m15.atr;
    // Day range from closed 15m bars, extended by the 5m and 1m bars closed after the last 15m bar.
    const day={hi:m15.dayHigh,lo:m15.dayLow},dayStart=Math.floor(m15.t/86400000)*86400000;
    for(const [f,after] of [[m5,m15.t+m15.ms],[m1,Math.max(m15.t+m15.ms,m5.t+m5.ms)]])for(const k of f.recent||[])
      if(k.t>=after&&Math.floor(k.t/86400000)*86400000===dayStart){day.hi=Math.max(day.hi,k.h);day.lo=Math.min(day.lo,k.l);}
    const rsiTxt=f=>Number.isFinite(f.rsi)?'RSI '+Math.round(f.rsi):'RSI —';
    const factors=[['H1 trend',h1.trend+' ('+(h1.priceCloud>0?'above':h1.priceCloud<0?'below':'inside')+' cloud, '+rsiTxt(h1)+')'],
      ['30m',m30.trend+', '+rsiTxt(m30)],['M15',m15.trend+', '+rsiTxt(m15)+(m15.divergence?', '+(m15.divergence>0?'bullish':'bearish')+' RSI divergence':'')],
      ['M5',m5.trend+', '+rsiTxt(m5)+(m5.divergence?', '+(m5.divergence>0?'bullish':'bearish')+' RSI divergence':'')],['M1',m1.trend+', '+rsiTxt(m1)]];
    const out={bias,alignment,stale,factors,price,day};
    const d=bull(h1)?1:bear(h1)?-1:0;
    if(d===0)return {...out,call:'WAIT',lean:0,scenarios:[],reason:h1.priceCloud===0?'1H price is inside the cloud: no big-picture direction. Wait for a 1H close outside the cloud.':
      '1H is '+(h1.priceCloud>0?'above':'below')+' the cloud but its Tenkan/Kijun/Chikou disagree (H1 NEUTRAL). Wait for H1 to line up.'};
    const up=d>0,trendName=up?'BUY':'SELL',counterName=up?'SELL':'BUY';
    // 28/72 (not 30/70): RSI sitting right at 30 after a fresh break stayed a SELL bias in the chat (Dec 1).
    const extreme=f=>Number.isFinite(f.rsi)&&(up?f.rsi>72:f.rsi<28);
    const dayEdge=up?day.hi:day.lo;
    const nearEdge=Number.isFinite(dayEdge)&&atr15>0&&Math.abs(price-dayEdge)<=0.5*atr15;
    const exhausted=[h1,m15,m5].filter(extreme).length>=2||(extreme(m5)&&nearEdge);
    // Targets are the next swing lows (SELL) / highs (BUY) on M5, M15 and H1, the day low/high and the
    // M5/M15/H1 Kijun/Tenkan lines,
    // at least 1R away (the chat's first targets were 1.2–3.5R) and spaced half a 15m ATR apart; R multiples fill any gap.
    const targets=(dir,entry,risk)=>{
      const pool=[...m5[dir<0?'pivLows':'pivHighs'],...m15[dir<0?'pivLows':'pivHighs'],...h1[dir<0?'pivLows':'pivHighs'],dir<0?day.lo:day.hi,
        m5.kijun,m15.tenkan,m15.kijun,h1.tenkan,h1.kijun]
        .filter(v=>Number.isFinite(v)&&(entry-v)*-dir>=risk).sort((a,b)=>(a-b)*dir);
      const out=[];for(const v of pool)if(!out.length||Math.abs(v-out[out.length-1])>=0.5*atr15)out.push(v);
      for(let k=1;out.length<3;k++){const v=entry+dir*k*risk;if(!out.length||(v-out[out.length-1])*dir>=0.5*atr15)out.push(v);}
      return out.slice(0,3);
    };
    const plan=(dir,entry,stop,label,when,extra)=>{
      if(!Number.isFinite(entry)||!Number.isFinite(stop)||(dir>0?stop>=entry:stop<=entry))return null;
      // A stop closer than half a 15m ATR is inside normal noise: widen it to that minimum.
      if(Math.abs(entry-stop)<0.5*atr15)stop=entry-dir*0.5*atr15;
      const risk=Math.abs(entry-stop);
      if(!(risk>0))return null;
      const far=atr15>0&&Math.abs(entry-price)>3*atr15;
      const tps=targets(dir,entry,risk);
      return {dir,side:dir>0?'BUY':'SELL',label:label+(far?' (far from price)':''),when,entry,stop,tps,tp1:tps[0],tp2:tps[1],...(extra||{})};
    };
    // Ichimoku lines on the far side of price, nearest first (dir>0: below price, dir<0: above).
    const linesBeyond=(dir,cands)=>cands.filter(v=>Number.isFinite(v)&&(price-v)*dir>0.1*atr5).sort((x,y)=>(y-x)*dir);
    const zoneOf=(dir,cands)=>{const l=linesBeyond(dir,cands);if(!l.length)return null;const near=l[0];return [near,l.filter(v=>Math.abs(v-near)<=atr15).at(-1)];};
    // Counter-trend scalps keep a tight stop: beyond the recent swing, but between 0.5 and 1 x ATR15.
    const tightStop=(dir,entry,swing)=>{const raw=Math.abs(entry-(swing-dir*0.3*atr5));return entry-dir*Math.min(Math.max(raw,0.5*atr15),atr15);};
    const stretched=[['H1',h1],['M5',m5]].filter(([,f])=>Number.isFinite(f.rsi)&&(up?f.rsi>65:f.rsi<35)).map(x=>x[0]);
    const warn=stretched.length?' RSI is stretched on '+stretched.join(' and ')+': avoid over-leveraging.':'';
    const swingEdge=up?m5.swingHigh:m5.swingLow;
    if(exhausted){
      const a=plan(-d,price,tightStop(-d,price,swingEdge),'Scenario A — '+counterName+' bounce scalp only','Only if M1 holds '+(up?'below the day high':'above the day low')+' and M1 RSI turns back '+(up?'below 70':'above 30')+'. Micro scalp, not a trend reversal.');
      const b=plan(d,dayEdge,dayEdge-d*atr15,'Scenario B — continue '+trendName+' (wait)','Only after an M5 candle closes '+(up?'above the day high':'below the day low')+'.');
      return {...out,call:'DO NOT '+trendName,lean:d,scenarios:[a,b].filter(Boolean),
        reason:'H1 is '+(up?'bullish':'bearish')+' but RSI is '+(up?'overbought':'oversold')+' on '+[['H1',h1],['M15',m15],['M5',m5]].filter(x=>extreme(x[1])).map(x=>x[0]).join(', ')+(nearEdge?' near the day '+(up?'high':'low'):'')+'. A bounce is likely before the next leg: don\'t chase here.'};
    }
    const div=[m15,m5].some(f=>f.divergence===-d);
    // M5 and M1 turning only counts once M5 has left its cloud on the trend side (chat check 1:
    // "weak bounce, not a confirmed reversal" stayed a SELL bias).
    const lowerAgainst=sgn(m5.score)===-d&&sgn(m1.score)===-d&&m5.priceCloud!==d;
    const m30Against=m30.priceCloud===-d;
    // Chat check 3: after M15 RSI hit an extreme (<20 / >80), price bounced more than 2.5 x ATR15 off the day edge.
    const bounce=Number.isFinite(dayEdge)&&atr15>0&&(price-dayEdge)*-d>2.5*atr15&&(up?m15.rsiMax8>80:m15.rsiMin8<20);
    // A divergence is only a warning (chat check 1 stayed a SELL bias on a weak bounce); the active
    // bounce of chat check 3 is caught by the 'bounce' rule below.
    const divNote=div?' '+(up?'Bearish':'Bullish')+' RSI divergence on '+[['M15',m15],['M5',m5]].filter(x=>x[1].divergence===-d).map(x=>x[0]).join('/')+': a '+(up?'pullback':'bounce')+' may come, keep size small.':'';
    if(lowerAgainst||m30Against||bounce){
      const az=zoneOf(-d,[m1.tenkan,m1.kijun,m5.tenkan,m5.kijun]);
      const aEntry=az?az[0]:price;
      const a=plan(-d,aEntry,tightStop(-d,aEntry,az?az[1]:swingEdge),'Scenario A — '+counterName+' the pullback',(up?'Wait for M1 RSI to recover to 45–50, then ':'Wait for M1 RSI to cool back to 50–55, then ')+counterName+' near the 5m Tenkan/Kijun.');
      const bz=zoneOf(d,[m5.kijun,up?m5.cloud.top:m5.cloud.bottom,m15.tenkan,m15.kijun,up?m5.swingLow:m5.swingHigh]);
      const b=bz&&plan(d,bz[0],bz[1]-d*0.6*atr15,'Scenario B — '+trendName+' the rejection (risky)','Only if price fails at this resistance and M5 RSI rolls back '+(up?'up':'down')+'. Against the short-term move.',{zone:bz});
      const why=[lowerAgainst?'M5 and M1 have turned '+(up?'down':'up'):'',bounce?'price has '+(up?'dropped':'bounced')+' more than 2.5 ATR off the day '+(up?'high':'low')+' after M15 RSI was extreme':'',m30Against?'30m is on the other side of its cloud':''].filter(Boolean).join('; ');
      return {...out,call:'CAUTION',lean:d,scenarios:[a,b].filter(Boolean),reason:'H1 is '+(up?'bullish':'bearish')+' but a '+(up?'pullback':'bounce')+' is active: '+why+'.'+divNote+warn};
    }
    const m5With=m5.priceCloud===d||sgn(m5.score)===d;
    if(m5With&&!(up?bear(m15):bull(m15))){
      // Option 1 (chat: "sell the bounce"): retest of the nearest M5/M1 Tenkan/Kijun on the far side of
      // price. The zone runs from the nearest line to the next ones within one 15m ATR of it; the stop
      // sits just beyond the zone, not beyond the whole leg.
      // When price has bounced through every M1/M5 line, the retest is at the next resistance
      // (M5 cloud edge, M15 Tenkan/Kijun, M5 swing), as in chat check 1 (sell at the prior S/R).
      const z=zoneOf(d,[m1.tenkan,m1.kijun,m5.tenkan,m5.kijun])||zoneOf(d,[up?m5.cloud.top:m5.cloud.bottom,m15.tenkan,m15.kijun,up?m5.swingLow:m5.swingHigh]),lines=z?[z[0]]:[];
      const scen=[];
      if(z){
        const [near,farLine]=z;
        const stop=farLine-d*0.6*atr15;
        const o1=plan(d,near,stop,'Option 1 (preferred) — '+trendName+' the '+(up?'pullback':'bounce'),
          'Entry zone is a retest of the M5/M1 Tenkan/Kijun. Wait for an M1 rejection candle there; an M5 close beyond the stop cancels it.',{zone:[near,farLine]});
        if(o1)scen.push(o1);
      }
      // Option 2 (chat: "sell the breakdown"): M5 close beyond the recent M5 low/high.
      // Chat used the day low/high as the breakdown level; fall back to the last hour's M5 extreme when
      // the day edge is far away.
      const recentEdge=up?m5.swingHigh:m5.swingLow;
      const trig=Number.isFinite(dayEdge)&&Math.abs(dayEdge-price)<=2*atr15?dayEdge:recentEdge;
      const o2=plan(d,trig,trig-d*0.8*atr15,'Option 2 — '+trendName+' the '+(up?'breakout':'breakdown'),
        'Only after an M5 candle closes '+(up?'above ':'below ')+(trig===dayEdge?'the day '+(up?'high':'low'):'the recent M5 '+(up?'high':'low'))+'.',{trigger:true});
      if(o2&&(trig-price)*d>0&&Math.abs(trig-price)<=2*atr15)scen.push(o2); // skip a trigger price has already passed
      if(!scen.length)return {...out,call:'WAIT',lean:d,scenarios:[],reason:'H1 and M5 agree but there is no clean retest level or stop. Wait for a pullback.'};
      const gap=lines.length?Math.abs(lines[0]-price):0;
      const chase=atr15>0&&gap>0.5*atr15;
      const flip=up?h1.cloud.bottom:h1.cloud.top;
      return {...out,call:trendName,lean:d,chase,scenarios:scen,
        reason:'H1 '+(up?'above':'below')+' the cloud, M5 agrees, M15 not against, RSI not exhausted.'+divNote+(chase?' Price has run away from the Tenkan/Kijun: '+(up?'buying':'selling')+' right now is a poor entry, wait for the '+(up?'pullback':'bounce')+' or the '+(up?'breakout':'break')+'.':'')+warn,
        flip,flipText:'No '+counterName+' for now. Only worth a look once H1 closes back '+(up?'below':'above')+' '};
    }
    return {...out,call:'WAIT',lean:d,scenarios:[],reason:'H1 is '+(up?'bullish':'bearish')+' but M5/M15 are not confirming yet. Wait for M5 to line up with H1.'};
  }

  root.KmrIchimoku={P,FRAMES,MIN_BARS,analyseFrame,predict,lines,cloudAt};
  if(typeof document==='undefined')return;

  // ── Panel ───────────────────────────────────────────────────────────────
  const NAMES={XAUUSD:'Gold (XAU)',XAGUSD:'Silver (XAG)',BTCUSD:'Bitcoin (BTC)'};
  const state={},busy={};
  const $=id=>document.getElementById(id);
  const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const fmt=(sym,v)=>Number.isFinite(v)?(typeof root.fmtP==='function'?root.fmtP(sym,v):v.toFixed(sym==='XAGUSD'?3:2)):'—';
  const closed=(bars,now)=>bars.filter(k=>k.t+k.ms<=now);
  async function candles(sym,tf){
    const now=Date.now();
    if(sym==='BTCUSD')return {bars:closed(await root.BtcFeed.candles(tf,LIMIT),now),source:'Coinbase BTC-USD'};
    // USD spot index first (the price on the broker chart), one retry. The USDT perp trades a few
    // dollars above spot, so it is only a labelled fallback.
    const m=sym==='XAUUSD'?'XAU':'XAG';
    const spot=typeof root.riyanApi==='function'?[{name:'OKX '+m+'/USD spot index',fn:async(iv,lim)=>{
      const bars=await root.riyanApi('/api/v1/market/metals/spot?symbol='+sym+'&interval='+encodeURIComponent(iv)+'&limit='+lim);
      if(!Array.isArray(bars)||bars.some((k,i)=>!(k.l>0&&k.h>=k.l&&k.complete===true)||i>0&&k.t<=bars[i-1].t))throw Error('Invalid spot candles');
      return bars;}}]:[];
    const okx=typeof root.fetchOkxMetal==='function'?[{name:'OKX '+m+'/USDT perp (not spot, trades above it)',fn:(iv,lim)=>root.fetchOkxMetal(sym,iv,lim)}]:[];
    const sources=[...spot,...spot,...okx,...(typeof root.metalHistorySources==='function'?root.metalHistorySources(sym).filter(s=>!s.reference).map(s=>({...s,name:s.name+' (not spot)'})):[])];
    let last;
    for(const s of sources){try{const bars=closed(await s.fn(tf,LIMIT),now);if(bars.length>=MIN_BARS)return {bars,source:s.name};}catch(e){last=e;await new Promise(r=>setTimeout(r,800));}}
    throw last||Error('No metal candle source');
  }
  async function check(sym){
    if(busy[sym])return;busy[sym]=true;render();
    const frames={},sources=new Set();
    try{
      for(const f of FRAMES){ // one request at a time keeps us under the providers' rate limits
        try{const r=await candles(sym,f.tf);sources.add(r.source);frames[f.tf]=analyseFrame(r.bars);}
        catch(e){frames[f.tf]={ok:false,reason:(e&&e.message)||'Candle fetch failed'};}
      }
      let result=predict(frames);
      // OKX/Binance metal perps trade 24/7, so their candles stay fresh when spot gold/silver is shut.
      if(sym!=='BTCUSD'&&typeof root.isMetalsMarketOpen==='function'&&!root.isMetalsMarketOpen())
        result={...result,call:'MARKET CLOSED',lean:0,scenarios:[],entryZone:null,reason:'Spot '+(sym==='XAUUSD'?'gold':'silver')+' is closed. The table is for reference only; no call.'};
      state[sym]={at:Date.now(),frames,sources:[...sources],result};
    }catch(e){state[sym]={at:Date.now(),frames,sources:[...sources],result:{call:'NO DATA',bias:0,alignment:0,scenarios:[],reason:'Check failed: '+((e&&e.message)||'error')}};}
    finally{busy[sym]=false;render();}
  }
  const tone=v=>v>0?'ich-up':v<0?'ich-dn':'ich-flat';
  function frameRow(f,r){
    if(!r||!r.ok)return '<tr><th>'+f.label+'</th><td colspan="7" class="ich-flat">'+esc(r?.reason||'—')+'</td></tr>';
    const ev=[r.cross?(r.cross.dir>0?'TK bull cross':'TK bear cross')+' '+r.cross.barsAgo+'b ago':'',r.breakout?(r.breakout.dir>0?'Broke above cloud':'Broke below cloud')+' '+r.breakout.barsAgo+'b ago':'',r.kijunFlat?'Kijun flat':'',r.divergence?(r.divergence>0?'Bullish':'Bearish')+' RSI divergence':''].filter(Boolean).join(' · ');
    return '<tr><th>'+f.label+'</th><td class="'+tone(r.priceCloud===0?0:r.score)+'"><b>'+r.trend+'</b>'+(ev?'<small>'+esc(ev)+'</small>':'')+'</td>'+
      r.checks.map(c=>'<td class="'+tone(c.v)+'" title="'+esc(c.label)+'">'+esc(c.text)+'</td>').join('')+
      '<td class="'+(r.rsi<30?'ich-dn':r.rsi>70?'ich-up':'ich-flat')+'">'+(Number.isFinite(r.rsi)?Math.round(r.rsi):'—')+'</td></tr>';
  }
  function resultHtml(sym,s){
    const r=s.result,cls=r.call==='BUY'?'ich-up':r.call==='SELL'?'ich-dn':r.call==='CAUTION'||r.call.startsWith('DO NOT')?'ich-warn':'ich-flat';
    const lean=r.call==='WAIT'&&r.lean?(r.lean>0?' · H1 bullish':' · H1 bearish'):'';
    let h='<div class="ich-call '+cls+'"><span class="ich-big">'+esc(r.call==='CAUTION'?'CAUTION ZONE':r.call==='BUY'||r.call==='SELL'?r.call+' bias'+(r.chase?' — don\'t chase':''):r.call)+lean+'</span><span>Alignment '+r.alignment+'% '+(r.bias>0?'bullish':r.bias<0?'bearish':'')+'</span></div>';
    h+='<p class="ich-why">'+esc(r.reason)+'</p>';
    if(r.day&&Number.isFinite(r.day.lo))h+='<p class="ich-lv">Price <b>'+fmt(sym,r.price)+'</b> · day low <b>'+fmt(sym,r.day.lo)+'</b> · day high <b>'+fmt(sym,r.day.hi)+'</b> (UTC day)</p>';
    for(const p of r.scenarios||[]){
      const zone=p.zone&&Math.abs(p.zone[0]-p.zone[1])>0?fmt(sym,Math.min(...p.zone))+' – '+fmt(sym,Math.max(...p.zone)):fmt(sym,p.entry);
      h+='<div class="ich-scn"><b class="'+(p.dir>0?'ich-up':'ich-dn')+'">'+esc(p.label)+'</b><p>'+esc(p.when)+'</p><p>'+p.side+' '+(p.trigger?'on close beyond <b>':'entry <b>')+zone+'</b>'+
        ' · SL <b>'+fmt(sym,p.stop)+'</b> · '+(p.tps||[p.tp1,p.tp2]).map((v,k)=>'T'+(k+1)+' <b>'+fmt(sym,v)+'</b>').join(' · ')+'</p></div>';
    }
    if(r.flipText&&Number.isFinite(r.flip))h+='<p class="ich-lv"><b>'+esc(r.flipText)+fmt(sym,r.flip)+'</b> (H1 cloud edge).</p>';
    h+='<div class="ich-tbl"><table><thead><tr><th>TF</th><th>Trend</th><th>Cloud</th><th>TK</th><th>Kijun</th><th>Chikou</th><th>Future</th><th>RSI</th></tr></thead><tbody>'+
      FRAMES.map(f=>frameRow(f,s.frames[f.tf])).join('')+'</tbody></table></div>';
    h+='<p class="ich-foot">Checked '+new Date(s.at).toLocaleTimeString()+' on closed candles · '+esc(s.sources.join(', ')||'no source')+(r.stale?.length?' · stale: '+esc(r.stale.join(', ')):'')+(s.sources.length>1?' · ⚠ timeframes came from different sources, levels may be offset':'')+'. Ichimoku 9/26/52 shift 26, RSI 14. Reference levels, not orders. Analysis only, not a promise of profit.</p>';
    return h;
  }
  function render(){
    const el=$('ichimokuContainer');if(!el)return;
    el.innerHTML=Object.keys(NAMES).map(sym=>{
      const s=state[sym];
      return '<div class="ic art-'+sym+'"><div class="it" style="display:flex;justify-content:space-between;align-items:center"><span>'+NAMES[sym]+'</span>'+
        '<button class="anal-refresh" data-ich-check="'+sym+'"'+(busy[sym]?' disabled':'')+'>'+(busy[sym]?'Checking…':'☁ Check now')+'</button></div>'+
        '<div class="ib">'+(s?resultHtml(sym,s):'<span style="color:var(--dim)">Tap Check now to read the 1m, 5m, 15m, 30m and 1H clouds.</span>')+'</div></div>';
    }).join('');
  }
  function open(){render();}
  document.addEventListener('click',e=>{
    const b=e.target.closest&&e.target.closest('[data-ich-check]');if(b)check(b.dataset.ichCheck);
    if(e.target.closest&&e.target.closest('#ichCheckAll'))(async()=>{for(const sym of Object.keys(NAMES))await check(sym);})();
  });
  root.KmrIchimoku.open=open;root.KmrIchimoku.check=check;
})(typeof window!=='undefined'?window:globalThis);
