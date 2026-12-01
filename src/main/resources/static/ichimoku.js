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
    const trend=priceCloud>0&&score>=4?'STRONG BULL':priceCloud>0&&score>=2?'BULL':priceCloud<0&&score<=-4?'STRONG BEAR':priceCloud<0&&score<=-2?'BEAR':'NEUTRAL';
    return {ok:true,close,t:bars[i].t,ms:bars[i].ms,tenkan:L.tenkan,kijun:L.kijun,spanA:L.spanA,spanB:L.spanB,cloud,priceCloud,
      checks,score,trend,cross,breakout,kijunFlat:Math.abs(L.kijun-k5)<1e-9,thickness:cloud.top-cloud.bottom};
  }

  const bull=f=>f&&f.ok&&f.priceCloud>0&&f.score>=2,bear=f=>f&&f.ok&&f.priceCloud<0&&f.score<=-2;

  // Combine 1m..1H. Higher timeframes set direction (1H + 30m), 15m must not oppose,
  // 5m is the entry trigger. Alignment % is how much of the weighted checks agree, not a win rate.
  function predict(frames,now=Date.now()){
    const by={};FRAMES.forEach(f=>{by[f.tf]=frames[f.tf];});
    const missing=FRAMES.filter(f=>!by[f.tf]?.ok).map(f=>f.label);
    if(missing.length)return {call:'NO DATA',bias:0,alignment:0,reason:'Missing '+missing.join(', ')+' — '+(FRAMES.map(f=>by[f.tf]).find(x=>x&&!x.ok)?.reason||'no candles')};
    const stale=FRAMES.filter(f=>now-(by[f.tf].t+by[f.tf].ms)>2*f.ms+120000).map(f=>f.label);
    if(stale.includes('1H')||stale.includes('30m'))return {call:'DATA STALE',bias:0,alignment:0,reason:'Last closed '+stale.join(', ')+' candle is old (market closed or feed paused). No call.'};
    const total=FRAMES.reduce((s,f)=>s+f.w,0);
    const bias=FRAMES.reduce((s,f)=>s+f.w*by[f.tf].score/5,0)/total;
    const alignment=Math.round(Math.abs(bias)*100);
    const h1=by['1h'],m30=by['30m'],m15=by['15m'],m5=by['5m'],m1=by['1m'];
    const out={bias,alignment,stale};
    const levels=dir=>{
      const entry=m1.close;
      let stop=m15.kijun;
      if(dir>0&&!(stop<entry))stop=m15.cloud.bottom;
      if(dir<0&&!(stop>entry))stop=m15.cloud.top;
      const risk=Math.abs(entry-stop);
      if(!(risk>0)||(dir>0?stop>=entry:stop<=entry))return null;
      return {entry,stop,tp1:entry+dir*risk,tp2:entry+dir*2*risk,risk};
    };
    for(const dir of [1,-1]){
      const up=dir>0,name=up?'BUY':'SELL',htf=up?bull:bear,opp=up?bear:bull;
      if(!(htf(h1)&&htf(m30)))continue;
      if(opp(m15))return {...out,call:'WAIT',lean:dir,reason:'1H and 30m are '+(up?'bullish':'bearish')+' but 15m is against them. Wait for 15m to turn.'};
      const trigger=(up?m5.priceCloud>0&&m5.checks[1].v>0:m5.priceCloud<0&&m5.checks[1].v<0)&&!opp(m1);
      if(Math.abs(bias)<0.4||!trigger)return {...out,call:'WAIT',lean:dir,reason:name+' bias from 1H and 30m. Wait for 5m '+(up?'above':'below')+' the cloud with Tenkan '+(up?'above':'below')+' Kijun'+(opp(m1)?' and 1m to stop opposing':'')+'.'};
      return {...out,call:name,lean:dir,levels:levels(dir),reason:'1H and 30m '+(up?'above':'below')+' the cloud, 15m not opposing, 5m '+(up?'above':'below')+' the cloud with Tenkan '+(up?'above':'below')+' Kijun.'};
    }
    const lean=Math.abs(bias)>=0.2?Math.sign(bias):0;
    const why=!h1.ok?'':h1.priceCloud===0?'1H price is inside the cloud':m30.priceCloud===0?'30m price is inside the cloud':
      (bull(h1)&&bear(m30))||(bear(h1)&&bull(m30))?'1H and 30m disagree':'1H and 30m are not both clearly trending';
    return {...out,call:'WAIT',lean,reason:why+'. No clean Ichimoku direction.'};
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
    const sources=typeof root.metalHistorySources==='function'?root.metalHistorySources(sym).filter(s=>!s.reference):[];
    let last;
    for(const s of sources){try{const bars=closed(await s.fn(tf,LIMIT),now);if(bars.length>=MIN_BARS)return {bars,source:s.name};}catch(e){last=e;}}
    throw last||Error('No metal candle source');
  }
  async function check(sym){
    if(busy[sym])return;busy[sym]=true;render();
    const frames={},sources=new Set();
    await Promise.all(FRAMES.map(async f=>{
      try{const r=await candles(sym,f.tf);sources.add(r.source);frames[f.tf]=analyseFrame(r.bars);}
      catch(e){frames[f.tf]={ok:false,reason:(e&&e.message)||'Candle fetch failed'};}
    }));
    state[sym]={at:Date.now(),frames,sources:[...sources],result:predict(frames)};
    busy[sym]=false;render();
  }
  const tone=v=>v>0?'ich-up':v<0?'ich-dn':'ich-flat';
  function frameRow(f,r){
    if(!r||!r.ok)return '<tr><th>'+f.label+'</th><td colspan="6" class="ich-flat">'+esc(r?.reason||'—')+'</td></tr>';
    const ev=[r.cross?(r.cross.dir>0?'TK bull cross':'TK bear cross')+' '+r.cross.barsAgo+'b ago':'',r.breakout?(r.breakout.dir>0?'Broke above cloud':'Broke below cloud')+' '+r.breakout.barsAgo+'b ago':'',r.kijunFlat?'Kijun flat':''].filter(Boolean).join(' · ');
    return '<tr><th>'+f.label+'</th><td class="'+tone(r.priceCloud===0?0:r.score)+'"><b>'+r.trend+'</b>'+(ev?'<small>'+esc(ev)+'</small>':'')+'</td>'+
      r.checks.map(c=>'<td class="'+tone(c.v)+'" title="'+esc(c.label)+'">'+esc(c.text)+'</td>').join('')+'</tr>';
  }
  function resultHtml(sym,s){
    const r=s.result,cls=r.call==='BUY'?'ich-up':r.call==='SELL'?'ich-dn':'ich-flat';
    const lean=r.call==='WAIT'&&r.lean?(r.lean>0?' (leaning BUY)':' (leaning SELL)'):'';
    let h='<div class="ich-call '+cls+'"><span class="ich-big">'+esc(r.call)+lean+'</span><span>Alignment '+r.alignment+'% '+(r.bias>0?'bullish':r.bias<0?'bearish':'')+'</span></div>';
    h+='<p class="ich-why">'+esc(r.reason)+'</p>';
    if(r.levels)h+='<p class="ich-lv">Reference levels (not orders): entry ≈ <b>'+fmt(sym,r.levels.entry)+'</b> · invalidation <b>'+fmt(sym,r.levels.stop)+'</b> (15m Kijun/cloud) · 1R <b>'+fmt(sym,r.levels.tp1)+'</b> · 2R <b>'+fmt(sym,r.levels.tp2)+'</b></p>';
    h+='<div class="ich-tbl"><table><thead><tr><th>TF</th><th>Trend</th><th>Cloud</th><th>TK</th><th>Kijun</th><th>Chikou</th><th>Future</th></tr></thead><tbody>'+
      FRAMES.map(f=>frameRow(f,s.frames[f.tf])).join('')+'</tbody></table></div>';
    h+='<p class="ich-foot">Checked '+new Date(s.at).toLocaleTimeString()+' on closed candles · '+esc(s.sources.join(', ')||'no source')+(r.stale?.length?' · stale: '+esc(r.stale.join(', ')):'')+'. Ichimoku 9/26/52, shift 26. Analysis only, not a promise of profit.</p>';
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
    if(e.target.closest&&e.target.closest('#ichCheckAll'))Object.keys(NAMES).forEach(check);
  });
  root.KmrIchimoku.open=open;root.KmrIchimoku.check=check;
})(typeof window!=='undefined'?window:globalThis);
