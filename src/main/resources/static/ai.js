/* AI tab: "same dates in past years" comparison plus one combined price-structure reading.
   Read-only analysis. It reads completed candles and never opens, closes or stores trades.
   Rules are fixed in advance and documented in docs/ai-tab.md; the score counts agreeing rules
   and is not a probability of profit. */
(function(root){
  'use strict';
  const DAY=86400000;

  // ── Dates (epoch days, so no time zone can move a date) ─────────────────
  const dayOf=(y,m,d)=>Math.floor(Date.UTC(y,m-1,d)/DAY);
  function parseDay(text){
    const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text||''));if(!m)return NaN;
    const day=dayOf(+m[1],+m[2],+m[3]);return iso(day)===text?day:NaN;
  }
  const iso=day=>new Date(day*DAY).toISOString().slice(0,10);
  // Same calendar date k years earlier; 29 Feb becomes 28 Feb.
  function shiftYears(day,k){
    const d=new Date(day*DAY),y=d.getUTCFullYear()-k,m=d.getUTCMonth()+1,date=d.getUTCDate();
    return m===2&&date===29&&new Date(Date.UTC(y,1,29)).getUTCMonth()!==1?dayOf(y,2,28):dayOf(y,m,date);
  }

  // ── Small statistics ────────────────────────────────────────────────────
  function quantile(values,q){
    if(!values.length)return NaN;
    const a=[...values].sort((x,y)=>x-y),p=(a.length-1)*q,i=Math.floor(p);
    return a[i]+(a[Math.min(i+1,a.length-1)]-a[i])*(p-i);
  }
  const median=v=>quantile(v,.5),mean=v=>v.reduce((s,x)=>s+x,0)/v.length;
  // 95% Wilson interval: the plausible true rate behind k successes in n tries.
  function wilson(k,n){
    if(!n)return [0,1];
    const z=1.96,p=k/n,d=1+z*z/n,c=(p+z*z/(2*n))/d,h=z*Math.sqrt(p*(1-p)/n+z*z/(4*n*n))/d;
    return [Math.max(0,c-h),Math.min(1,c+h)];
  }

  // ── Same dates in past years ────────────────────────────────────────────
  // bars: ascending [epoch day, open, high, low, close]. Entry is the last close before the range,
  // exit is the last close inside it. Only ranges that ended before `from` are used.
  const MIN_YEARS=8,GAP=6;
  function lastBefore(bars,day){ // index of the last bar with bar day < day, or -1
    let lo=0,hi=bars.length;while(lo<hi){const m=(lo+hi)>>1;if(bars[m][0]<day)lo=m+1;else hi=m;}return lo-1;
  }
  function measure(bars,start,end){
    const e=lastBefore(bars,start),x=lastBefore(bars,end+1);
    if(e<0||x<=e||start-bars[e][0]>GAP||end-bars[x][0]>GAP)return null;
    const entry=bars[e][4];let hi=0,lo=0;const path=[[0,0]];
    for(let i=e+1;i<=x;i++){hi=Math.max(hi,bars[i][2]/entry-1);lo=Math.min(lo,bars[i][3]/entry-1);path.push([bars[i][0]-start+1,bars[i][4]/entry-1]);}
    return {start,end,entry,exit:bars[x][4],ret:bars[x][4]/entry-1,up:hi,down:lo,path};
  }
  function seasonal(bars,o){
    const {from,to,years=10,cost=0,today,maxLean=2}=o,length=to-from;
    if(!Number.isFinite(from)||!Number.isFinite(to)||length<4)return {ok:false,reason:'Choose a range of at least 5 days.'};
    if(length>365)return {ok:false,reason:'Choose a range of one year or less, so past years do not overlap.'};
    if(!Array.isArray(bars)||bars.length<300)return {ok:false,reason:'Not enough daily history.'};
    const rows=[],skipped=[];
    for(let k=1;k<=60&&rows.length<years;k++){
      const start=shiftYears(from,k),end=shiftYears(to,k);
      if(start<=bars[0][0])break;
      if(end>=from||end>=today)continue;
      const m=measure(bars,start,end),label=new Date(start*DAY).getUTCFullYear();
      if(!m){skipped.push(label);continue;}
      // Place each close on the same calendar date of the chosen range, so 29 February never shifts the days after it.
      const path=m.path.map(([d,v])=>[d?Math.max(1,Math.min(length+1,shiftYears(start+d-1,-k)-from+1)):0,v]);
      rows.push({...m,path,year:label});
    }
    if(!rows.length)return {ok:false,reason:'No complete past range for these dates.',skipped};
    // Baseline: every range of the same length in the same span of years, whatever the season.
    const base=[],first=lastBefore(bars,rows[rows.length-1].start);
    for(let i=first;i<bars.length;i++){
      const end=bars[i][0]+1+length;if(end>rows[0].end)break;
      const x=lastBefore(bars,end+1);if(x>i)base.push(bars[x][4]/bars[i][4]-1);
    }
    const rets=rows.map(r=>r.ret),n=rows.length,ups=rets.filter(r=>r>0).length,range=wilson(ups,n);
    const baseUp=base.filter(r=>r>0).length/base.length,baseMedian=median(base),med=median(rets);
    // rows are newest first
    const cut=Math.floor(n/2),newer=rets.slice(0,cut),older=rets.slice(cut);
    const sorted=[...rets].sort((a,b)=>a-b);
    const test=dir=>{
      const flip=a=>a.map(r=>r*dir),rate=dir>0?range[0]:1-range[1],normal=dir>0?baseUp:1-baseUp;
      return [
        {label:'At least '+MIN_YEARS+' past years',ok:n>=MIN_YEARS},
        {label:'Win rate clearly beats a normal window',ok:rate>normal},
        {label:'Typical move beats normal by more than costs',ok:med*dir>cost&&(med-baseMedian)*dir>cost},
        {label:'Older and newer years agree',ok:cut>0&&median(flip(newer))>0&&median(flip(older))>0},
        {label:'Holds without the best year',ok:n>1&&mean(flip(dir>0?sorted.slice(0,-1):sorted.slice(1)))>0}];
    };
    const side=ups*2>n?1:ups*2<n?-1:med>=0?1:-1,checks=test(side),lean=checks.every(c=>c.ok)?side:0;
    const strong=lean!==0&&maxLean>1&&n>=15;
    const verdict=n<MIN_YEARS?'NOT ENOUGH HISTORY':!lean?'NO CLEAR EDGE':(strong?'':'WEAK ')+'LEAN '+(lean>0?'BUY':'SELL');
    const grid=[];
    for(let d=0;d<=length+1;d++){
      const at=rows.map(r=>pathAt(r.path,d));
      grid.push({d,lo:Math.min(...at),q25:quantile(at,.25),mid:median(at),q75:quantile(at,.75),hi:Math.max(...at)});
    }
    const excursion=dir=>{const bad=rows.map(r=>dir>0?-r.down:r.up),good=rows.map(r=>dir>0?r.up:-r.down);
      return {wins:rets.filter(r=>r*dir-cost>0).length,typical:median(bad),wide:quantile(bad,.8),worst:Math.max(...bad),worstYear:rows[bad.indexOf(Math.max(...bad))].year,best:median(good)};};
    // A range that is already over has a real result to compare with.
    const actual=to<today?measure(bars,from,to):null;
    return {ok:true,from,to,length,n,ups,range,rows,skipped,baseUp,baseMedian,baseCount:base.length,median:med,mean:mean(rets),
      side,checks,lean,verdict,grid,buy:excursion(1),sell:excursion(-1),actual,cost};
  }
  // A range in progress: spot moves from the last daily close before it up to the live price.
  // The start price comes from the same spot source as the live price, never from futures.
  function progress(bars,from,today,price){
    const e=lastBefore(bars,from);if(e<0||from-bars[e][0]>GAP||!Number.isFinite(price))return null;
    const entry=bars[e][4],path=[[0,0]];let up=0,down=0;
    for(let i=e+1;i<bars.length&&bars[i][0]<today;i++){path.push([bars[i][0]-from+1,bars[i][4]/entry-1]);up=Math.max(up,bars[i][2]/entry-1);down=Math.min(down,bars[i][3]/entry-1);}
    const ret=price/entry-1;path.push([today-from+1,ret]);
    return {entry,ret,up:Math.max(up,ret),down:Math.min(down,ret),path};
  }

  // ── Price structure ─────────────────────────────────────────────────────
  // One forward pass over closed candles. Everything is created on the bar where it became
  // knowable (a swing N bars after its candle), so past readings never change.
  const S={N:5,MIN_BARS:60,MAX_ZONE_AGE:100,SWEEP_BARS:10,EQ:0.1};
  function structure(bars){
    if(!Array.isArray(bars)||bars.length<S.MIN_BARS)return {ok:false,reason:'Need '+S.MIN_BARS+' closed candles, have '+(bars?.length||0)};
    const n=bars.length,N=S.N,tr=[],atr=[],atrLong=[];
    let sum14=0,sum200=0;
    for(let i=0;i<n;i++){
      const b=bars[i],p=i?bars[i-1].c:b.o;tr.push(Math.max(b.h-b.l,Math.abs(b.h-p),Math.abs(b.l-p)));
      sum14+=tr[i]-(i>=14?tr[i-14]:0);sum200+=tr[i]-(i>=200?tr[i-200]:0);
      atr.push(sum14/Math.min(i+1,14));atrLong.push(sum200/Math.min(i+1,200));
    }
    const range=b=>b.h-b.l,body=b=>Math.abs(b.c-b.o),ratio=b=>range(b)>0?body(b)/range(b):0;
    const swings=[],levels=[],breaks=[],zones=[],gaps=[],sweeps=[],pools=[];
    let bias=0,refHigh=null,refLow=null;
    const lastSwing=type=>{for(let k=swings.length-1;k>=0;k--)if(swings[k].type===type)return swings[k];return null;};
    function confirmSwing(i,type,t){
      const price=type==='high'?bars[i].h:bars[i].l,tol=S.EQ*atrLong[t],prev=lastSwing(type);
      const diff=prev?price-prev.price:0;
      const label=!prev?(type==='high'?'H':'L'):Math.abs(diff)<=tol?(type==='high'?'EQH':'EQL'):type==='high'?(diff>0?'HH':'LH'):(diff>0?'HL':'LL');
      const s={i,t:bars[i].t,at:t,type,price,label};swings.push(s);
      // Levels are where stops rest: every confirmed swing not yet closed through or swept.
      const level={i,at:t,type,price,closed:false,swept:false};
      for(let k=i+1;k<=t;k++){if(type==='high'?bars[k].c>price:bars[k].c<price)level.closed=true;}
      const twin=levels.filter(l=>l.type===type&&!l.closed&&!l.swept&&i-l.i>=3&&Math.abs(l.price-price)<=tol).pop();
      if(twin&&!level.closed)pools.push({type,at:t,price:type==='high'?Math.max(twin.price,price):Math.min(twin.price,price),a:twin,b:level});
      levels.push(level);
      if(type==='high')refHigh={...s,broken:level.closed};else refLow={...s,broken:level.closed};
    }
    function addZone(z,t){zones.push({touches:0,inside:false,...z,at:t,dead:false,deadAt:null});}
    function orderBlock(dir,from,t){
      // The leg that broke structure starts at its extreme; the order block is the last
      // opposite candle at (or up to 5 bars before) that extreme, else the extreme candle.
      let origin=from;for(let k=from;k<t;k++)if(dir>0?bars[k].l<bars[origin].l:bars[k].h>bars[origin].h)origin=k;
      let pick=origin;
      for(let k=origin;k>=Math.max(0,origin-5);k--)if((bars[k].c-bars[k].o)*dir<0&&range(bars[k])<2*atr[k]){pick=k;break;}
      const near=dir>0?bars[pick].h:bars[pick].l,far=dir>0?Math.min(bars[pick].l,bars[origin].l):Math.max(bars[pick].h,bars[origin].h);
      // Price may have left the block and come back before the break: those returns count as touches.
      let touches=0,inside=true;for(let k=origin+1;k<=t;k++){const now=dir>0?bars[k].l<=near:bars[k].h>=near;if(now&&!inside)touches++;inside=now;}
      addZone({kind:'OB',dir,i:pick,low:bars[pick].l,high:bars[pick].h,near,far,touches,inside},t);
    }
    function supplyDemand(t){
      const leg=bars[t],a=atr[t-1];if(!(ratio(leg)>=.7&&range(leg)>=1.5*a))return;
      const dir=leg.c>leg.o?1:-1;let k=t-1,hi=-Infinity,lo=Infinity,count=0;
      while(k>=0&&count<6&&ratio(bars[k])<.5){
        const h=Math.max(hi,bars[k].h),l=Math.min(lo,bars[k].l);if(h-l>1.5*a)break;hi=h;lo=l;count++;k--;
      }
      if(!count||k<5||(dir>0?leg.c<=hi:leg.c>=lo))return;
      let into=0;for(let m=2;m<=5;m++){const move=bars[k].c-bars[k-m].c;if(Math.abs(move)>=a&&Math.abs(move)>Math.abs(into))into=move;}
      if(!into)return;
      const pattern=(into>0?'Rally':'Drop')+'-Base-'+(dir>0?'Rally':'Drop');
      let edge=dir>0?-Infinity:Infinity;for(let m=k+1;m<t;m++)edge=dir>0?Math.max(edge,bars[m].o,bars[m].c):Math.min(edge,bars[m].o,bars[m].c);
      const far=dir>0?Math.min(lo,leg.l):Math.max(hi,leg.h);
      addZone({kind:'SD',dir,i:k+1,pattern,low:dir>0?far:edge,high:dir>0?edge:far,near:edge,far},t);
    }
    for(let t=1;t<n;t++){
      const b=bars[t];
      // Zones made earlier: first touch, further touches, or broken by a close.
      for(const z of zones){
        if(z.dead)continue;
        const inside=z.dir>0?b.l<=z.near:b.h>=z.near;
        if(inside&&!z.inside){z.touches++;}
        z.inside=inside;
        if(z.dir>0?b.c<z.far:b.c>z.far){z.dead=true;z.deadAt=t;}
      }
      for(const g of gaps){
        if(g.filled)continue;
        const depth=g.dir>0?(g.high-b.l)/(g.high-g.low):(b.h-g.low)/(g.high-g.low);
        if(depth>g.fill)g.fill=Math.min(1,depth);if(g.fill>=1){g.filled=true;g.filledAt=t;}
      }
      // Liquidity: a wick beyond a resting level that closes back is a sweep, a close beyond breaks it.
      // A poke within the equal-high/low tolerance is neither: that is how equal highs and lows form.
      for(const l of levels){
        if(l.closed||l.swept)continue;
        const over=l.type==='high'?b.h-l.price:l.price-b.l;if(over<=0)continue;
        if(l.type==='high'?b.c>=l.price:b.c<=l.price)l.closed=true;
        else if(over>S.EQ*atrLong[t]){l.swept=true;if(over<=atr[t])sweeps.push({at:t,t:b.t,type:l.type,price:l.price,dir:l.type==='high'?-1:1,equal:pools.some(p=>p.a===l||p.b===l)});}
      }
      // Three-candle gap (FVG / imbalance).
      if(t>=2){
        const a=bars[t-2],m=bars[t-1],min=.1*atr[t];
        if(b.l-a.h>=min&&m.c>a.h)gaps.push({dir:1,i:t-1,at:t,low:a.h,high:b.l,fill:0,filled:false});
        else if(a.l-b.h>=min&&m.c<a.l)gaps.push({dir:-1,i:t-1,at:t,low:b.h,high:a.l,fill:0,filled:false});
      }
      supplyDemand(t);
      // Structure breaks need a close beyond the latest confirmed swing.
      for(const dir of [1,-1]){
        const ref=dir>0?refHigh:refLow;if(!ref||ref.broken||!(dir>0?b.c>ref.price:b.c<ref.price))continue;
        ref.broken=true;
        const strong=ratio(b)>=.7&&range(b)>=1.5*atr[t-1],swept=sweeps.some(s=>s.dir===dir&&t-s.at<=S.SWEEP_BARS);
        const type=bias===-dir?(strong&&swept?'MSS':'CHoCH'):'BOS';
        breaks.push({type,dir,at:t,t:b.t,price:ref.price});bias=dir;orderBlock(dir,ref.i,t);
      }
      // The swing that became knowable with this close.
      const i=t-N;
      if(i>=N){
        let high=true,low=true;
        for(let k=1;k<=N;k++){
          if(!(bars[i].h>bars[i-k].h&&bars[i].h>=bars[i+k].h))high=false;
          if(!(bars[i].l<bars[i-k].l&&bars[i].l<=bars[i+k].l))low=false;
        }
        if(high)confirmSwing(i,'high',t);if(low)confirmSwing(i,'low',t);
      }
    }
    const last=n-1,highs=swings.filter(s=>s.type==='high').slice(-2),lows=swings.filter(s=>s.type==='low').slice(-2);
    const lh=highs[highs.length-1]?.label,ll=lows[lows.length-1]?.label;
    const trend=lh==='HH'&&ll==='HL'?1:lh==='LH'&&ll==='LL'?-1:0;
    // Direction is the last structure break, unless both swing sequences already contradict it.
    const direction=trend&&trend!==bias?0:bias;
    const top=Math.max(...highs.map(s=>s.price),bars[last].h),bottom=Math.min(...lows.map(s=>s.price),bars[last].l);
    return {ok:true,n,last,t:bars[last].t,ms:bars[last].ms,close:bars[last].c,bar:bars[last],prev:bars[last-1],atr:atr[last],swings,levels,breaks,zones,gaps,sweeps,
      pools:pools.map(p=>({type:p.type,at:p.at,price:p.price,live:!p.a.closed&&!p.b.closed&&!p.a.swept&&!p.b.swept})),
      bias,trend,direction,top,bottom,middle:(top+bottom)/2};
  }

  // ── One combined plan ───────────────────────────────────────────────────
  const overlap=(a,b)=>{const low=Math.max(a.low,b.low),high=Math.min(a.high,b.high);return high>low?{low,high}:null;};
  // The part of a gap price has not traded back into yet.
  const openGap=g=>g.dir>0?{low:g.low,high:g.high-g.fill*(g.high-g.low)}:{low:g.low+g.fill*(g.high-g.low),high:g.high};
  const zoneState=z=>z.dead?'broken':z.touches===0?'untouched':'touched '+z.touches+'×';
  function zonesFor(x,dir,price){
    const live=x.zones.filter(z=>z.dir===dir&&!z.dead&&x.last-z.at<=S.MAX_ZONE_AGE&&(dir>0?price>=z.far:price<=z.far)&&Math.abs(price-z.near)<=8*x.atr);
    const gaps=x.gaps.filter(g=>g.dir===dir&&!g.filled&&x.last-g.at<=S.MAX_ZONE_AGE);
    return live.map(z=>{
      const gap=gaps.map(g=>({g,o:overlap(z,openGap(g))})).filter(v=>v.o).pop();
      const points=(z.touches===0?20:z.touches===1?10:0)+(gap?10:0);
      return {...z,gap:gap?.g||null,entryLow:gap?gap.o.low:z.low,entryHigh:gap?gap.o.high:z.high,points,distance:Math.max(0,dir>0?price-z.high:z.low-price)};
    }).sort((a,b)=>b.points-a.points||a.distance-b.distance);
  }
  // Costs: full spread on both sides of the sum; slippage only on fills that can slip
  // (market and stop entries, and the stop loss). A limit entry and the target do not slip.
  function netRatio(p,cost){
    const risk=Math.abs(p.entry-p.sl),reward=Math.abs(p.tp-p.entry),slipIn=p.order==='LIMIT'?0:cost.slip;
    const riskNet=risk+cost.spread+slipIn+cost.slip,rewardNet=reward-cost.spread-slipIn;
    const net=rewardNet/riskNet;
    return {risk,reward,gross:reward/risk,riskNet,rewardNet,net,breakeven:net>0?1/(1+net):1};
  }
  function sidePlan(dir,x,h,price,cost,season){
    const zone=zonesFor(x,dir,price)[0]||null,lastBreak=x.breaks[x.breaks.length-1];
    const sweep=x.sweeps.filter(s=>s.dir===dir&&x.last-s.at<=S.SWEEP_BARS).pop();
    let order=null,entry=NaN,sl=NaN,why='';
    const pad=Math.max(.25*x.atr,2*cost.spread);
    if(zone){
      const near=dir>0?zone.entryHigh:zone.entryLow,inside=dir>0?price<=near+.25*x.atr:price>=near-.25*x.atr;
      sl=zone.far-dir*pad;
      const confirmed=(x.bar.c-x.bar.o)*dir>0&&(x.bar.c-(x.bar.h+x.bar.l)/2)*dir>0;
      if(inside){order='MARKET';entry=price;why=confirmed?'Price is in the zone and the last candle closed '+(dir>0?'up':'down')+'.':'Price is in the zone. Wait for a candle to close '+(dir>0?'up':'down')+' before entering.';}
      else{order='LIMIT';entry=near;why='Price is away from the zone. Wait for it to come back.';}
      order==='MARKET'&&!confirmed&&(zone.wait=true);
    }else{
      const ref=x.levels.filter(l=>l.type===(dir>0?'high':'low')&&!l.closed&&(l.price-price)*dir>0&&(l.price-price)*dir<=.5*x.atr).pop();
      const back=x.swings.filter(s=>s.type===(dir>0?'low':'high')&&(price-s.price)*dir>0).pop();
      if(ref&&back){order='STOP';entry=ref.price+dir*(.1*x.atr+cost.spread);sl=back.price-dir*pad;why='No fresh zone, but price is close to a level. Enter only if it breaks.';}
    }
    // Targets: resting stops on the other side, nearest first, set slightly in front of the level.
    const start=order?(dir>0?Math.max(entry,price):Math.min(entry,price)):price;
    const marks=[...new Set(x.levels.filter(l=>l.type===(dir>0?'high':'low')&&!l.closed&&!l.swept&&(l.price-start)*dir>.25*x.atr).map(l=>l.price))].sort((a,b)=>(a-b)*dir);
    const risk=Math.abs(entry-sl),targets=marks.slice(0,2).map(v=>v-dir*.05*x.atr);
    const measured=!targets.length&&order;if(measured)targets.push(entry+dir*2*risk);
    const plan=order?{order,entry,sl,tp:targets[0],tp2:targets[1]??null,measured,zone,why}:null;
    const costs=plan?netRatio(plan,cost):null;
    const best=h.direction===dir;
    const factors=[
      {label:'Bigger timeframe trend',max:25,got:best?25:0},
      {label:'Latest break (BOS / MSS / CHoCH)',max:20,got:lastBreak&&lastBreak.dir===dir?{BOS:20,MSS:15,CHoCH:10}[lastBreak.type]:0},
      {label:'Order block or supply/demand zone',max:20,got:zone?(zone.touches===0?20:zone.touches===1?10:0):0},
      {label:'FVG overlaps the zone',max:10,got:zone&&zone.gap?10:0},
      {label:'Recent liquidity sweep',max:10,got:sweep?10:0},
      {label:dir>0?'Buying in the lower half of the range':'Selling in the upper half of the range',max:10,got:plan&&(dir>0?plan.entry<x.middle:plan.entry>x.middle)?10:0},
      {label:'Same dates in past years',max:5,got:season===dir?5:0}];
    const gates=[
      {label:'Bigger timeframe agrees',fail:'the bigger timeframe does not agree',ok:best},
      {label:'There is a zone or a level to trade from',fail:'there is no zone or level to trade from',ok:!!plan},
      {label:'Reward is at least 1.5× risk after costs',needsPlan:true,fail:'reward is below 1.5× risk after costs',ok:!!costs&&costs.net>=1.5},
      {label:'Stop is at least 5× the spread',needsPlan:true,fail:'the stop is too close for the spread',ok:!!costs&&costs.risk>=5*cost.spread}];
    return {dir,plan,costs,factors,score:factors.reduce((s,f)=>s+f.got,0),gates,open:gates.every(g=>g.ok),sweep:sweep||null};
  }
  function decide(x,h,price,o={}){
    const cost=o.cost||{spread:0,slip:0},season=o.season||0;
    if(!x?.ok||!h?.ok)return {ok:false,reason:x?.ok?h?.reason:x?.reason};
    const long=sidePlan(1,x,h,price,cost,season),short=sidePlan(-1,x,h,price,cost,season);
    const lead=long.score===short.score?(h.direction>=0?long:short):long.score>short.score?long:short,other=lead===long?short:long;
    const gap=lead.score-other.score,go=lead.open&&lead.score>=60&&gap>=20;
    const missing=[...lead.gates.filter(g=>!g.ok&&(lead.plan||!g.needsPlan)).map(g=>g.fail),...(lead.score<60?['the score is '+lead.score+' and needs 60']:[]),...(gap<20?['the lead over the other side is '+gap+' and needs 20']:[])];
    return {ok:true,price,long,short,lead,call:go?(lead.dir>0?'BUY':'SELL'):'NO TRADE',missing};
  }

  // Value of a year's path on day d: the last close on or before it.
  function pathAt(path,d){let v=0;for(const p of path){if(p[0]>d)break;v=p[1];}return v;}
  // Moves label positions apart to at least `gap`, keeping their order and staying within min..max.
  function spreadOut(at,gap,min,max){
    const order=at.map((y,i)=>[y,i]).sort((a,b)=>a[0]-b[0]),out=[];let last=min-gap;
    for(const o of order){o[0]=Math.max(o[0],last+gap);last=o[0];}
    let next=max+gap;
    for(const o of order.reverse()){o[0]=Math.min(o[0],next-gap);next=o[0];out[o[1]]=o[0];}
    return out;
  }
  root.KmrAi={pathAt,spreadOut,parseDay,iso,shiftYears,wilson,quantile,seasonal,measure,progress,structure,netRatio,decide,zoneState,zonesFor,S,MIN_YEARS};
  if(typeof module!=='undefined')module.exports=root.KmrAi;
  if(typeof document==='undefined')return;

  // ── Panel ───────────────────────────────────────────────────────────────
  const NAMES={XAUUSD:'Gold (XAU)',XAGUSD:'Silver (XAG)',BTCUSD:'Bitcoin (BTC)'};
  // Editable starting points, not measured broker costs.
  const SPREADS={XAUUSD:.35,XAGUSD:.03,BTCUSD:35};
  const FRAMES={'15m':{ms:900000,up:'1h',label:'15m, trend from 1H'},'1h':{ms:3600000,up:'4h',label:'1H, trend from 4H'},'4h':{ms:14400000,up:'1d',label:'4H, trend from 1D'},'1d':{ms:DAY}};
  // Result of scripts/replay-ai.cjs on past candles; see docs/ai-tab.md. Update it when a rule changes.
  const REPLAY='Tested on about a year of past 1H candles (Nov 2025 to Dec 2026), these chart rules lost money: 34 wins in 193 trades, average −0.29R after costs. Use for paper practice only.';
  const $=id=>document.getElementById(id);
  const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const DEC={XAUUSD:2,XAGUSD:3,BTCUSD:0};
  const money=(sym,v)=>Number.isFinite(v)?'$'+v.toLocaleString('en-US',{minimumFractionDigits:DEC[sym],maximumFractionDigits:DEC[sym]}):'—';
  const pct=(v,d=1)=>Number.isFinite(v)?(v>0?'+':v<0?'−':'')+Math.abs(v*100).toFixed(d)+'%':'—';
  const share=v=>Math.round(v*100)+'%';
  const tone=v=>v>0?'ai-up':v<0?'ai-dn':'';
  const niceDay=day=>new Date(day*DAY).toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'});
  const shortDay=day=>new Date(day*DAY).toLocaleDateString('en-GB',{day:'numeric',month:'short',timeZone:'UTC'});
  const todayIst=()=>parseDay(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()));
  function preset(name,today){
    const d=new Date(today*DAY),y=d.getUTCFullYear(),m=d.getUTCMonth(),monday=today-(d.getUTCDay()+6)%7,first=k=>Math.floor(Date.UTC(y,m+k,1)/DAY);
    return {week:[monday,monday+6],nextWeek:[monday+7,monday+13],month:[first(0),first(1)-1],nextMonth:[first(1),first(2)-1],days30:[today,today+29]}[name];
  }
  let ready=false,busy=false,result=null,run=0;

  async function candles(sym,tf){
    const now=Date.now(),limit=300,done=bars=>bars.filter(k=>k.t+k.ms<=now);
    if(sym==='BTCUSD')return {bars:done(await root.BtcFeed.candles(tf,limit)),source:'Coinbase BTC-USD'};
    // Trading hours only: the index prints flat candles while spot metals are closed.
    const open=k=>tf==='1d'?![0,6].includes(new Date(k.t).getUTCDay()):typeof root.isMetalsMarketOpen!=='function'||[...Array(Math.ceil(k.ms/3600000)).keys()].some(h=>root.isMetalsMarketOpen(k.t+h*3600000));
    let last;
    for(let attempt=0;attempt<2;attempt++){
      try{
        const bars=await root.riyanApi('/api/v1/market/metals/spot?symbol='+sym+'&interval='+tf+'&limit='+limit);
        if(!Array.isArray(bars)||bars.some((k,i)=>!(k.l>0&&k.h>=k.l&&k.complete===true)||i>0&&k.t<=bars[i-1].t))throw Error('Invalid spot candles');
        return {bars:done(bars).filter(open),source:'OKX '+sym.slice(0,3)+'/USD spot index'};
      }catch(e){last=e;await new Promise(r=>setTimeout(r,800));}
    }
    throw last;
  }
  const histories={};
  async function history(sym){
    const saved=histories[sym];if(saved&&Date.now()-saved.at<3600000)return saved.data;
    const data=await root.riyanApi('/api/v1/market/history/daily?symbol='+sym);
    if(!Array.isArray(data?.bars)||data.bars.some((b,i)=>b.length!==5||i>0&&b[0]<=data.bars[i-1][0]))throw Error('Invalid daily history');
    if(!data.stale)histories[sym]={at:Date.now(),data};return data;
  }
  function readForm(){
    const sym=$('aiSym').value,num=id=>Number($(id).value);
    return {sym,from:parseDay($('aiFrom').value),to:parseDay($('aiTo').value),years:num('aiYears'),tf:$('aiTf').value,spread:num('aiSpread'),slip:num('aiSlip')};
  }
  async function analyse(){
    if(busy)return;const q=readForm(),out=$('aiResult'),today=todayIst();
    if(!Number.isFinite(q.from)||!Number.isFinite(q.to)||q.to<q.from){out.innerHTML='<p class="ai-msg" role="alert">Choose a From date and a later To date.</p>';return;}
    if(![q.spread,q.slip].every(v=>Number.isFinite(v)&&v>=0)||$('aiSpread').value===''||$('aiSlip').value===''){out.innerHTML='<p class="ai-msg" role="alert">Spread and slippage must be 0 or more.</p>';return;}
    busy=true;const id=++run;$('aiRun').disabled=true;$('aiRun').textContent='Analysing…';
    out.innerHTML='<p class="ai-msg" role="status">Reading past years and the latest closed candles…</p>';
    try{
      const f=FRAMES[q.tf],fail=e=>({error:(e&&e.message)||'Request failed'});
      // One provider request at a time, as on the other analysis pages.
      const hist=await history(q.sym).catch(fail),main=await candles(q.sym,q.tf).catch(fail),big=await candles(q.sym,f.up).catch(fail);
      const small=q.tf==='15m'?main:await candles(q.sym,'15m').catch(fail);
      const tick=(small.bars?.length?small:main).bars?.at(-1),price=tick?tick.c:NaN;
      const ref=Number.isFinite(price)?price:hist.bars?.length?hist.bars[hist.bars.length-1][4]:NaN;
      const season=hist.error?{ok:false,reason:'Past years are unavailable: '+hist.error}:seasonal(hist.bars,{from:q.from,to:q.to,years:q.years,today,cost:(q.spread+2*q.slip)/ref,maxLean:q.sym==='BTCUSD'?1:2});
      let live=null;
      if(season.ok&&q.from<=today&&q.to>=today){
        const spot=q.sym==='BTCUSD'?hist.bars:(f.up==='1d'?big:await candles(q.sym,'1d').catch(fail)).bars?.map(k=>[Math.floor(k.t/DAY),k.o,k.h,k.l,k.c]);
        live=spot?progress(spot,q.from,today,price):null;
      }
      // Projection prices start from the live price, or from the spot price at the start of a running
      // range. A finished range, or one with no known start price, is shown in percent only.
      const base=q.from>today?price:live?live.entry:NaN;
      const x=main.error?{ok:false,reason:main.error}:structure(main.bars),h=big.error?{ok:false,reason:big.error}:structure(big.bars);
      const near=q.from<=today+7&&q.to>=today,plan=decide(x,h,price,{cost:{spread:q.spread,slip:q.slip},season:season.ok&&near?season.lean:0});
      // A closed market or old candles never give a call.
      let blocked='';
      if(q.sym!=='BTCUSD'&&typeof root.isMetalsMarketOpen==='function'&&!root.isMetalsMarketOpen())blocked='spot '+(q.sym==='XAUUSD'?'gold':'silver')+' is closed now';
      else if(x.ok&&Date.now()-(x.t+x.ms)>2*f.ms)blocked='the latest '+q.tf+' candle is old';
      else if(h.ok&&Date.now()-(h.t+h.ms)>(f.up==='1d'?4*DAY:3*FRAMES[f.up]?.ms))blocked='the latest '+f.up+' candle is old';
      else if(!tick||Date.now()-(tick.t+tick.ms)>45*60000)blocked='the latest price is old';
      if(plan.ok&&blocked){plan.call='NO TRADE';plan.missing.unshift(blocked);}
      if(id===run)result={q,today,hist,season,live,base,x,h,plan,price,near,sources:[main.source,hist.source].filter(Boolean),at:Date.now()};
    }catch(e){result=null;out.innerHTML='<p class="ai-msg" role="alert">Analysis failed: '+esc((e&&e.message)||'error')+'. Try again.</p>';return;}
    finally{busy=false;$('aiRun').disabled=false;$('aiRun').textContent='Analyse';}
    show();
  }

  // ── Rendering ───────────────────────────────────────────────────────────
  const tile=(label,value,cls='')=>'<div class="ai-tile"><small>'+esc(label)+'</small><b class="'+cls+'">'+value+'</b></div>';
  const ticks=list=>'<ul class="ai-checks">'+list.map(c=>'<li class="'+(c.ok?'ok':'no')+'"><span aria-hidden="true">'+(c.ok?'✓':'✗')+'</span> '+esc(c.label)+'<span class="ai-sr">'+(c.ok?' (passed)':' (not passed)')+'</span></li>').join('')+'</ul>';
  function pastLine(s){
    const up=s.side>0,k=up?s.ups:s.n-s.ups;
    return (up?'BUY':'SELL')+' was the better side in '+k+' of '+s.n+' past years';
  }
  function answerHtml(r){
    const {q,season:s,plan:p}=r,sym=q.sym;let h='';
    if(p.ok){
      const L=p.lead,t=L.plan,go=p.call!=='NO TRADE',cls=p.call==='BUY'?'ai-buy':p.call==='SELL'?'ai-sell':'ai-none',wait=go&&t.zone?.wait;
      h+='<div class="ai-call '+cls+'"><span class="ai-big">'+(p.call==='BUY'?'BUY (long)':p.call==='SELL'?'SELL (short)':'NO TRADE')+(wait?' <small>after a confirming candle</small>':'')+'</span><span>Rules agreeing: buy '+p.long.score+' · sell '+p.short.score+' of 100</span></div>';
      if(!go)h+='<p class="ai-text">Why: '+esc(p.missing.join('; '))+'.</p>';
      if(t){
        h+='<p class="ai-text">'+(go?'':'<b>'+(L.dir>0?'Buy':'Sell')+' side for reference, not a signal.</b> ')+esc(t.why)+'</p><div class="ai-tiles">'+
          tile('Order',t.order.toLowerCase()+' '+(L.dir>0?'buy':'sell'))+tile('Entry',money(sym,t.entry))+tile('Stop loss',money(sym,t.sl))+tile('Take profit',money(sym,t.tp))+tile('R:R after costs',L.costs.net>0?'1 : '+L.costs.net.toFixed(1):'none')+tile('Price now',money(sym,r.price))+'</div>';
      }
    }else h+='<div class="ai-call ai-none"><span class="ai-big">NO CHART READING</span></div><p class="ai-text">'+esc(p.reason||'Candles are unavailable')+'</p>';
    if(s.ok)h+='<p class="ai-text"><b>Past years:</b> '+esc(pastLine(s))+' for '+esc(shortDay(q.from)+' to '+shortDay(q.to))+'. Typical move '+pct(s.median)+'. Verdict: <b>'+esc(s.verdict)+'</b>.'+
      (s.lean&&p.ok&&p.lead.dir!==s.lean?' This is against the chart side above.':'')+(r.near?'':' The range is not near today, so it adds no points to the chart score.')+'</p>';
    else h+='<p class="ai-text"><b>Past years:</b> '+esc(s.reason)+'</p>';
    return '<section class="ai-card"><h2>Combined result · '+NAMES[sym]+'</h2>'+h+'<p class="ai-warn">'+esc(REPLAY)+'</p></section>';
  }
  // One line per past year. Last year keeps its own colour, a tapped year turns white, the rest stay grey.
  const lastYear=r=>new Date(r.season.from*864e5).getUTCFullYear()-1;
  const lineKind=(r,year)=>year===r.pick?'pick':year===lastYear(r)?'last':'old';
  function fan(r){
    const s=r.season,g=s.grid,n=s.rows.length,W=Math.max(280,Math.min(900,($('aiResult').clientWidth||340)-30)),H=Math.max(300,n*14+50),L=6,R=88,T=12,B=24;
    const sf=r.live||s.actual,days=s.length+1;
    const vals=[...g.flatMap(p=>[p.lo,p.hi]),...(sf?sf.path.map(p=>p[1]):[])],lo=Math.min(0,...vals),hi=Math.max(0,...vals),span=hi-lo||.01;
    const x=d=>L+d/days*(W-L-R),y=v=>T+(hi-v)/span*(H-T-B),pt=(d,v)=>x(d).toFixed(1)+','+y(v).toFixed(1);
    const line=pts=>'M'+pts.map(p=>pt(p[0],p[1])).join('L');
    const area=(a,b)=>'M'+g.map(p=>pt(p.d,p[a])).join('L')+'L'+[...g].reverse().map(p=>pt(p.d,p[b])).join('L')+'Z';
    const at=spreadOut(s.rows.map(z=>y(z.ret)),14,T,H-B),rank={old:0,last:1,pick:2};
    const years=s.rows.map((z,i)=>({z,at:at[i],kind:lineKind(r,z.year)})).sort((a,b)=>rank[a.kind]-rank[b.kind]);
    let v='<svg class="ai-fan" id="aiFan" width="'+W+'" height="'+H+'" viewBox="0 0 '+W+' '+H+'" role="img" aria-label="Price move over these dates, one line for each of '+n+' past years. '+s.rows.map(z=>z.year+' '+pct(z.ret)).join(', ')+'.">';
    v+='<path class="ai-wide" d="'+area('hi','lo')+'"/><path class="ai-half" d="'+area('q75','q25')+'"/><line class="ai-zero" x1="'+L+'" x2="'+(W-R)+'" y1="'+y(0).toFixed(1)+'" y2="'+y(0).toFixed(1)+'"/>';
    v+=years.filter(o=>o.kind==='old').map(o=>yearLine(o)).join('')+'<path class="ai-mid" d="'+line(g.map(p=>[p.d,p.mid]))+'"/>'+years.filter(o=>o.kind!=='old').map(o=>yearLine(o)).join('');
    if(sf)v+='<path class="ai-now" d="'+line(sf.path)+'"/>';
    v+=years.map(o=>'<path class="ai-lead" d="M'+(W-R)+','+y(o.z.ret).toFixed(1)+'L'+(W-R+8)+','+o.at.toFixed(1)+'"/><text class="ai-end-'+o.kind+'" data-ai-year="'+o.z.year+'" x="'+(W-R+11)+'" y="'+(o.at+4).toFixed(1)+'">'+o.z.year+' '+pct(o.z.ret)+'</text>').join('');
    v+='<text x="'+L+'" y="'+(H-6)+'">'+esc(shortDay(s.from))+'</text><text x="'+(W-R)+'" y="'+(H-6)+'" text-anchor="end">'+esc(shortDay(s.to))+'</text><line class="ai-cross" id="aiCross" y1="'+T+'" y2="'+(H-B)+'" x1="-9" x2="-9"/></svg>';
    fan.at=px=>{r.day=Math.max(0,Math.min(days,Math.round((px-L)/(W-L-R)*days)));readDay();};
    fan.mark=()=>{const c=$('aiCross');if(c&&r.day!=null){c.setAttribute('x1',x(r.day));c.setAttribute('x2',x(r.day));}};
    return v;
    function yearLine(o){return '<path class="ai-year ai-'+o.kind+'" d="'+line([...o.z.path,[days,o.z.ret]])+'"/>';}
  }
  // Every value for one day: the tapped year (or last year), this year, and the middle of all years.
  function dayHtml(r){
    const s=r.season,d=r.day==null?s.length+1:r.day,p=s.grid[d],sf=r.live||s.actual,years=[r.pick,lastYear(r)].filter((y,i,a)=>a.indexOf(y)===i).map(y=>s.rows.find(z=>z.year===y)).filter(Boolean);
    const cell=(k,name,v,price)=>'<div><i class="k-'+k+'"></i><span>'+name+'</span><b class="'+tone(v)+'">'+pct(v)+'</b><em>'+price+'</em></div>';
    let h='<h4>'+(d?esc(shortDay(s.from+d-1)):'Start')+'</h4>';
    h+=years.map(z=>{const v=pathAt(z.path,d);return cell(lineKind(r,z.year),z.year,v,money(r.q.sym,z.entry*(1+v))+' then');}).join('');
    if(sf){const reached=sf.path[sf.path.length-1][0]>=d||!r.live,v=pathAt(sf.path,d);h+=reached?cell('now',r.live?'This year':'Chosen',v,money(r.q.sym,sf.entry*(1+v))):'<div><i class="k-now"></i><span>This year</span><b>—</b><em>not reached yet</em></div>';}
    return h+cell('mid','Median',p.mid,Number.isFinite(r.base)?'would be '+money(r.q.sym,r.base*(1+p.mid)):'middle of '+s.n+' years');
  }
  function readDay(){const el=$('aiDay');if(!el||!result)return;el.innerHTML=dayHtml(result);if(fan.mark)fan.mark();}
  function pickYear(year){
    if(!result||!result.season.ok)return;
    result.pick=result.pick===year?null:year;
    $('aiFan').outerHTML=fan(result);readDay();
    document.querySelectorAll('#aiYearPick button').forEach(b=>b.setAttribute('aria-pressed',String(+b.dataset.aiYear===result.pick)));
  }
  function pastHtml(r){
    const s=r.season,q=r.q;if(!s.ok)return '';
    const end=s.grid[s.grid.length-1],base=r.base,sf=r.live||s.actual,at=v=>Number.isFinite(base)?money(q.sym,base*(1+v)):pct(v);
    let h='<section class="ai-card"><h2>Same dates in past years</h2><p class="ai-text">'+esc(niceDay(q.from)+' to '+niceDay(q.to))+', compared with the same dates in '+s.n+' past year'+(s.n===1?'':'s')+(s.skipped.length?' (no complete data for '+esc(s.skipped.join(', '))+')':'')+'.</p>';
    h+='<div class="ai-tiles">'+tile('BUY won',s.buy.wins+' of '+s.n)+tile('SELL won',s.sell.wins+' of '+s.n)+tile('Typical move',pct(s.median),tone(s.median))+tile('Normal '+(s.length+1)+'-day move',pct(s.baseMedian),tone(s.baseMedian))+'</div>';
    h+='<p class="ai-text">Price rose in '+s.ups+' of '+s.n+' years. With so few years the true rate could be anywhere from '+share(s.range[0])+' to '+share(s.range[1])+'. Any '+(s.length+1)+'-day window in those years rose '+share(s.baseUp)+' of the time.</p>';
    const last=s.rows.find(z=>z.year===lastYear(r));
    h+='<h3>Every past year on one graph</h3><div class="ai-legend">'+(sf?'<span><i class="k-now"></i>'+(r.live?'This year so far':'What happened')+'</span>':'')+(last?'<span><i class="k-last"></i>'+last.year+' (year before)</span>':'')+'<span><i class="k-old"></i>Older years</span><span><i class="k-mid"></i>Median</span><span><i class="k-half"></i>Middle half of years</span><span><i class="k-wide"></i>Full range</span></div>'+fan(r);
    h+='<p class="ai-hint">Tap a year to highlight it. Touch the graph to read a day.</p><div class="ai-ranges" id="aiYearPick" role="group" aria-label="Highlight a year">'+s.rows.map(z=>'<button type="button" data-ai-year="'+z.year+'" aria-pressed="'+(z.year===r.pick)+'">'+z.year+'</button>').join('')+'</div><div class="ai-day" id="aiDay" aria-live="polite">'+dayHtml(r)+'</div>';
    h+='<p class="ai-text">By '+esc(niceDay(q.to))+', half of the years ended between '+at(end.q25)+' and '+at(end.q75)+', and all of them between '+at(end.lo)+' and '+at(end.hi)+'. Every line starts at 0% from the last close before '+esc(shortDay(q.from))+' and follows the same calendar dates. The median mixes '+s.n+' years; it is not a forecast.</p>';
    h+='<h3>Is it a real pattern? <b>'+esc(s.verdict)+'</b></h3><p class="ai-text">A '+(s.side>0?'buy':'sell')+' lean needs all of these:</p>'+ticks(s.checks);
    h+='<h3>How far it went against the trade</h3><div class="ai-scroll"><table><thead><tr><th>Side</th><th>Typical</th><th>8 of 10 years within</th><th>Worst year</th><th>Typical best gain</th></tr></thead><tbody>'+
      [['BUY',s.buy],['SELL',s.sell]].map(([n,e])=>'<tr><th>'+n+'</th><td>'+share1(e.typical)+'</td><td>'+share1(e.wide)+'</td><td>'+share1(e.worst)+' ('+e.worstYear+')</td><td>'+share1(e.best)+'</td></tr>').join('')+'</tbody></table></div>';
    h+='<details><summary>Every year</summary><div class="ai-scroll"><table><thead><tr><th>Year</th><th>Move</th><th>Better side</th><th>Highest</th><th>Lowest</th></tr></thead><tbody>'+
      (sf?'<tr><th>'+(r.live?'So far':'Chosen')+'</th><td class="'+tone(sf.ret)+'">'+pct(sf.ret)+'</td><td>'+(r.live?'not finished':sideOf(sf.ret,s.cost))+'</td><td>'+pct(sf.up)+'</td><td>'+pct(sf.down)+'</td></tr>':'')+
      s.rows.map(y=>'<tr><th>'+y.year+'</th><td class="'+tone(y.ret)+'">'+pct(y.ret)+'</td><td>'+sideOf(y.ret,s.cost)+'</td><td>'+pct(y.up)+'</td><td>'+pct(y.down)+'</td></tr>').join('')+'</tbody></table></div></details>';
    h+='<p class="ai-foot">'+esc(r.hist.source)+'. '+(r.hist.closesOnly?'One rate a day: real highs and lows were wider, and each day can lag the market by about a day. ':'')+(r.hist.futures?'Futures history is used for percentage moves only; contract changes can add or remove about 1% around some month ends. ':'')+(r.hist.stale?'This copy is more than 6 hours old. ':'')+'Entry is the last close before the range and exit is the last close inside it.</p></section>';
    return h;
  }
  const sideOf=(ret,cost)=>ret>cost?'BUY':-ret>cost?'SELL':'neither';
  const share1=v=>(v*100).toFixed(1)+'%';
  // The 16 items in the order Kalai listed them.
  function itemsHtml(r){
    const {x,h,plan:p,q}=r,sym=q.sym;if(!x.ok||!h.ok||!p.ok)return '';
    const m=v=>money(sym,v),band=z=>m(z.low)+' – '+m(z.high),ago=at=>{const n=x.last-at;return n===0?'on the last candle':n+' candle'+(n===1?'':'s')+' ago';};
    const live=(kind,dir)=>x.zones.filter(z=>z.kind===kind&&z.dir===dir&&!z.dead&&x.last-z.at<=S.MAX_ZONE_AGE).pop();
    const zoneText=(name,z)=>name+': '+(z?band(z)+' ('+zoneState(z)+')':'none live');
    const base=x.zones.filter(z=>z.kind==='SD').pop(),L=p.lead,poi=[1,-1].map(d=>zonesFor(x,d,r.price)[0]).filter(Boolean);
    const recent=x.zones.filter(z=>x.last-z.at<=S.MAX_ZONE_AGE),count=f=>recent.filter(f).length;
    const swings=x.swings.slice(-6).map(s=>s.label).join(' → ')||'none',word=d=>d>0?'up':d<0?'down':'mixed';
    const brk=type=>x.breaks.filter(b=>type.includes(b.type)).pop(),brkText=b=>b?b.type+' '+(b.dir>0?'up through ':'down through ')+m(b.price)+', '+ago(b.at):'none in this history';
    const gaps=x.gaps.filter(g=>!g.filled&&x.last-g.at<=S.MAX_ZONE_AGE),gapText=d=>{const g=gaps.filter(v=>v.dir===d).pop();return (d>0?'Buy side':'Sell side')+': '+(g?band(openGap(g))+(g.fill>0?' still open ('+Math.round(g.fill*100)+'% filled)':' (untouched)'):'none open');};
    const sweep=x.sweeps[x.sweeps.length-1],above=x.levels.filter(l=>l.type==='high'&&!l.closed&&!l.swept&&l.price>r.price).sort((a,b)=>a.price-b.price)[0],below=x.levels.filter(l=>l.type==='low'&&!l.closed&&!l.swept&&l.price<r.price).sort((a,b)=>b.price-a.price)[0];
    const eq=t=>x.pools.filter(v=>v.type===t&&v.live).pop(),t=L.plan,c=L.costs,side=L.dir>0?'Buy':'Sell';
    const rows=[
      ['Supply & demand zones',[zoneText('Demand',live('SD',1)),zoneText('Supply',live('SD',-1))]],
      ['Order block (OB)',[zoneText('Buy side',live('OB',1)),zoneText('Sell side',live('OB',-1))]],
      ['Base / rally / drop',[base?base.pattern+', '+ago(base.at)+' ('+zoneState(base)+')':'No clean pattern in this history']],
      ['POI (point of interest)',poi.length?poi.map(z=>(z.dir>0?'Buy':'Sell')+' interest at '+band(z)+' ('+(z.kind==='OB'?'order block':'supply/demand')+(z.gap?' with an FVG':'')+')'):['No live zone near price']],
      ['Mitigation',['Of '+recent.length+' recent zones: '+count(z=>!z.dead&&!z.touches)+' untouched, '+count(z=>!z.dead&&z.touches)+' touched, '+count(z=>z.dead)+' broken']],
      ['HH / HL / LH / LL',[swings,'Trend: '+word(x.trend)+'. Bigger timeframe: '+word(h.direction)]],
      ['BOS (break of structure)',[brkText(brk(['BOS']))]],
      ['CHoCH / MSS',[brkText(brk(['CHoCH','MSS']))]],
      ['FVG / imbalance',[gapText(1),gapText(-1)]],
      ['Liquidity / sweep',[sweep?'Last sweep '+(sweep.dir>0?'below ':'above ')+m(sweep.price)+', '+ago(sweep.at):'No recent sweep','Stops likely above '+(above?m(above.price):'—')+' and below '+(below?m(below.price):'—')]],
      ['EQH / EQL',['Equal highs: '+(eq('high')?m(eq('high').price):'none'),'Equal lows: '+(eq('low')?m(eq('low').price):'none')]],
      ['Market / limit / stop order',[t?t.order.charAt(0)+t.order.slice(1).toLowerCase()+' order. '+t.why:'No order: there is no zone or level to trade from']],
      ['Long / short',[p.call==='BUY'?'Long (buy)':p.call==='SELL'?'Short (sell)':'Neither now. '+side+' side scores higher']],
      ['SL & TP',t?['Stop loss '+m(t.sl)+', take profit '+m(t.tp)+(t.tp2!=null?', second target '+m(t.tp2):''),t.measured?'No resting level ahead, so the target is 2× the risk':'Target sits just before the next swing level']:['No trade to protect']],
      ['R:R (risk to reward)',c?['1 : '+c.gross.toFixed(2)+' before costs, '+(c.net>0?'1 : '+c.net.toFixed(2):'no reward left')+' after costs',c.net>0?'Needs to win '+share(c.breakeven)+' of the time to break even':'Costs are larger than the target']:['—']],
      ['Slippage & spread',['Spread '+m(q.spread)+', slippage '+m(q.slip)+' per market or stop fill',c?'Costs add '+m(c.riskNet-c.risk)+' to the risk and take '+m(c.reward-c.rewardNet)+' from the reward':'']]];
    let out='<section class="ai-card"><h2>All 16 readings · '+esc(FRAMES[q.tf].label)+'</h2><ol class="ai-items">'+rows.map(([k,v])=>'<li><b>'+esc(k)+'</b>'+v.filter(Boolean).map(z=>'<span>'+esc(z)+'</span>').join('')+'</li>').join('')+'</ol>';
    out+='<details><summary>How the score adds up</summary><div class="ai-scroll"><table><thead><tr><th>Rule</th><th>Buy</th><th>Sell</th></tr></thead><tbody>'+p.long.factors.map((f,i)=>'<tr><th>'+esc(i===5?'Entry in the better half of the range':f.label)+'</th><td>'+f.got+' / '+f.max+'</td><td>'+p.short.factors[i].got+' / '+f.max+'</td></tr>').join('')+
      '<tr><th>Total</th><td><b>'+p.long.score+'</b></td><td><b>'+p.short.score+'</b></td></tr></tbody></table></div><p class="ai-text">A call also needs a score of 60, a 20-point lead and all of these on the '+side.toLowerCase()+' side:</p>'+ticks(L.gates)+'</details>';
    return out+'<p class="ai-foot">Closed candles only. '+esc(r.sources.join(' · '))+'. Checked '+new Date(r.at).toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Kolkata'})+' IST.</p></section>';
  }
  function show(){const el=$('aiResult');if(el&&result)el.innerHTML=answerHtml(result)+pastHtml(result)+itemsHtml(result);}
  function setCosts(){const v=SPREADS[$('aiSym').value];$('aiSpread').value=v;$('aiSlip').value=v/2;}
  function setRange(name){const [a,b]=preset(name,todayIst());$('aiFrom').value=iso(a);$('aiTo').value=iso(b);markPreset(name);}
  function markPreset(name){document.querySelectorAll('[data-ai-range]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.aiRange===name)));}
  function open(){
    if(!ready){
      ready=true;setCosts();setRange('week');
      $('aiSym').addEventListener('change',setCosts);$('aiFrom').addEventListener('change',()=>markPreset(''));$('aiTo').addEventListener('change',()=>markPreset(''));
      $('aiForm').addEventListener('submit',e=>{e.preventDefault();analyse();});
      $('aiForm').addEventListener('click',e=>{const b=e.target.closest('[data-ai-range]');if(b)setRange(b.dataset.aiRange);});
      const move=e=>{const svg=e.target.closest&&!e.target.closest('[data-ai-year]')&&e.target.closest('#aiFan');if(svg&&fan.at)fan.at(e.clientX-svg.getBoundingClientRect().left);};
      $('aiResult').addEventListener('pointermove',move);$('aiResult').addEventListener('pointerdown',move);
      $('aiResult').addEventListener('click',e=>{const y=e.target.closest('[data-ai-year]');if(y)pickYear(+y.dataset.aiYear);});
      let width=root.innerWidth;root.addEventListener('resize',()=>{if(root.innerWidth!==width){width=root.innerWidth;if($('tai').style.display!=='none')show();}});
    }
  }
  root.KmrAi.open=open;root.KmrAi.analyse=analyse;
})(typeof window!=='undefined'?window:globalThis);
