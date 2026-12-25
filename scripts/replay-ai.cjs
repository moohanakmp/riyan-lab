'use strict';
// Walk-forward check of the AI tab rules on real candles (not part of CI: it needs downloaded data).
//   node scripts/replay-ai.cjs structure bars-1h.json XAUUSD      [{t,ms,o,h,l,c}] closed 1H candles
//   node scripts/replay-ai.cjs season    bars-1d.json XAUUSD      [[epochDay,o,h,l,c]]
// Every decision sees only candles closed before it. Costs are the tab's defaults.
const fs=require('node:fs'),path=require('node:path');
const A=require(process.env.AI_JS||path.join(__dirname,'../src/main/resources/static/ai.js'));
const [mode,file,sym]=process.argv.slice(2),bars=JSON.parse(fs.readFileSync(file,'utf8'));
const spread={XAUUSD:.35,XAGUSD:.03,BTCUSD:35}[sym],cost={spread,slip:spread/2},H=3600000;
const mean=a=>a.reduce((s,x)=>s+x,0)/a.length;
if(mode==='structure'){
  const four=new Map();for(const b of bars){const k=Math.floor(b.t/(4*H))*4*H,f=four.get(k);if(f){f.h=Math.max(f.h,b.h);f.l=Math.min(f.l,b.l);f.c=b.c;}else four.set(k,{t:k,ms:4*H,o:b.o,h:b.h,l:b.l,c:b.c});}
  const htf=[...four.values()];let hk=0,trade=null,order=null;const done=[],calls={};
  for(let i=300;i<bars.length;i++){
    const b=bars[i];
    if(order){
      const p=order.plan,d=order.dir;let filled=false;
      if(p.order==='LIMIT')filled=d>0?b.l<=p.entry-spread:b.h>=p.entry+spread;
      else if(p.order==='STOP')filled=d>0?b.h>=p.entry:b.l<=p.entry;
      else filled=true;
      if(filled){trade=order;order=null;}
      else if(i-order.i>=20||(d>0?b.c<p.sl:b.c>p.sl))order=null;
    }
    if(trade){
      const p=trade.plan,d=trade.dir,stop=d>0?b.l<=p.sl:b.h>=p.sl,target=d>0?b.h>=p.tp:b.l<=p.tp;
      if(stop||target){const n=trade.costs;done.push({r:stop?-1:n.rewardNet/n.riskNet,dir:d,type:p.order,be:n.breakeven});trade=null;}
      continue; // one position at a time, no new order on the bar that ended one
    }
    if(order)continue;
    while(hk<htf.length&&htf[hk].t+4*H<=b.t+H)hk++;
    const x=A.structure(bars.slice(i-299,i+1)),h=A.structure(htf.slice(Math.max(0,hk-300),hk));
    const r=A.decide(x,h,b.c,{cost});if(!r.ok)continue;calls[r.call]=(calls[r.call]||0)+1;
    if(r.call!=='NO TRADE'&&!r.lead.plan.zone?.wait)order={...r.lead,i};
  }
  const rs=done.map(x=>x.r),m=mean(rs),se=Math.sqrt(mean(rs.map(r=>(r-m)**2))/rs.length);
  const wins=rs.filter(r=>r>0).length;
  console.log(sym,'1H/4H structure:',bars.length,'bars, readings',JSON.stringify(calls));
  console.log('  trades',rs.length,'wins',wins,'('+(100*wins/rs.length).toFixed(1)+'%), break-even needs',(100*mean(done.map(d=>d.be))).toFixed(1)+'%, average',m.toFixed(3)+'R after costs, 95% range',(m-1.96*se).toFixed(3),'to',(m+1.96*se).toFixed(3));
  for(const [k,f] of [['buy',d=>d.dir>0],['sell',d=>d.dir<0],['limit',d=>d.type==='LIMIT'],['market',d=>d.type==='MARKET'],['stop',d=>d.type==='STOP']]){const a=done.filter(f).map(d=>d.r);if(a.length)console.log('  ',k,a.length,'trades, average',mean(a).toFixed(3)+'R');}
}else{
  const last=bars[bars.length-1][0],first=bars[0][0]+Math.round(10.1*365.25);
  for(const [name,len,step] of [['week',6,7],['month',29,30]]){
    const lean=[],tendency=[];let n=0;
    for(let from=first;from+len<last;from+=step){
      const known=bars.slice(0,bars.findIndex(b=>b[0]>=from)),s=A.seasonal(known,{from,to:from+len,today:from,years:20,cost:2*spread/known[known.length-1][4]});
      const m=A.measure(bars,from,from+len);if(!s.ok||!m)continue;n++;
      tendency.push(m.ret*s.side);if(s.lean)lean.push(m.ret*s.lean);
    }
    const line=a=>a.length?a.length+' calls, right '+(100*a.filter(r=>r>0).length/a.length).toFixed(0)+'%, average '+(100*mean(a)).toFixed(2)+'%':'0 calls';
    const base=[];for(let from=first;from+len<last;from+=step){const m=A.measure(bars,from,from+len);if(m)base.push(m.ret);}
    console.log(sym,name,'ranges',n,'| lean:',line(lean),'| simple majority of years:',line(tendency),'| always buy:',line(base));
  }
}
