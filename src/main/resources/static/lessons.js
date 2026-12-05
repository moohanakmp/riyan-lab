'use strict';
// ATLAS trader calls and weekly lessons on the Agents tab (section #atlasLearn).
// Reads /api/v1/agents/learning and keeps the engine's approved-lesson map fresh from
// /api/v1/agents/lessons/active. The only writes are an admin's decision on one lesson and
// an admin's "Run review now". Nothing here can place, close or change a trade.
(function(root){
  // Page globals through typeof (the CSP has no unsafe-eval).
  const G={currentUser:()=>typeof currentUser!=='undefined'?currentUser:undefined,riyanApi:()=>typeof riyanApi!=='undefined'?riyanApi:undefined,
    setAgentLessons:()=>typeof setAgentLessons!=='undefined'?setAgentLessons:undefined,showToast:()=>typeof showToast!=='undefined'?showToast:undefined};
  const g=n=>{try{return G[n]();}catch(e){return undefined;}};
  const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const NAMES={XAUUSD:'Gold',XAGUSD:'Silver',BTCUSD:'Bitcoin'};
  const STATUS={SIGNAL:'Signal · paper',LEAN:'Lean · wait',CLOSED:'Market closed','STAND ASIDE':'Stand aside','NO DATA':'No data'};
  const state={data:null,at:0,busy:false,error:'',activeAt:0};
  const hhmm=ms=>{const d=new Date(+ms);return Number.isFinite(d.getTime())?d.toLocaleString('en-IN',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit',hour12:false,timeZone:'Asia/Kolkata'}):'';};
  const px=(v,dec)=>Number.isFinite(+v)?(+v).toLocaleString('en-US',{minimumFractionDigits:dec,maximumFractionDigits:dec}):'—';
  const signedIn=()=>{const u=g('currentUser');return !!u&&['admin','user'].includes(u.role);};

  async function loadActive(force=false){
    if(!g('currentUser')||(!force&&Date.now()-state.activeAt<5*60e3))return;
    state.activeAt=Date.now();
    try{const m=await g('riyanApi')('/api/v1/agents/lessons/active');g('setAgentLessons')?.(m);}catch(e){/* keep the last map; the engine's own rules apply without one */}
  }
  async function load(force=false){
    if(state.busy||!signedIn()||(!force&&Date.now()-state.at<60e3))return;
    state.busy=true;
    try{state.data=await g('riyanApi')('/api/v1/agents/learning');state.error='';if(state.data?.active)g('setAgentLessons')?.(state.data.active);}
    catch(e){state.error=String(e?.message||e).slice(0,80);}
    finally{state.at=Date.now();state.busy=false;render();}
  }

  function callCard(sym,c){
    const dec=c.dec??2,p=c.plan;
    const planRows=p?`<div class="al-plan"><p class="al-plan-ttl">${p.type==='qualifies'?'Setup qualifies (paper)':'Plan only if it triggers'} · ${esc(p.entryType)}</p>
      <dl><dt>Entry</dt><dd>${px(p.entry,dec)}</dd><dt>Stop</dt><dd>${px(p.sl,dec)}</dd><dt>TP1</dt><dd>${px(p.tp1,dec)}</dd><dt>TP2</dt><dd>${px(p.tp2,dec)}</dd><dt>TP3</dt><dd>${px(p.tp3,dec)}</dd><dt>R:R</dt><dd>${esc(p.rr)}</dd></dl>
      <p class="al-small">${esc(p.entryWhy)}. TP2: ${esc(p.tp2Why)}.</p></div>`:'';
    const cls=String(c.status||'').replace(/\s+/g,'-').toLowerCase();
    return `<article class="al-call al-${esc(cls)}" data-sym="${esc(sym)}">
      <header><b>${esc(c.name||NAMES[sym]||sym)}</b><span class="al-chip">${esc(STATUS[c.status]||c.status)}${c.bias?' · '+esc(c.bias):''}</span><span class="al-px">${c.price!=null?px(c.price,dec):''}</span></header>
      <p class="al-head">${esc(c.headline)}</p>
      ${c.why?.length?`<ul class="al-why">${c.why.map(w=>`<li>${esc(w)}</li>`).join('')}</ul>`:''}
      ${c.invalidation?`<p class="al-small"><b>Cancels if:</b> ${esc(c.invalidation)}</p>`:''}
      ${c.watch?`<p class="al-small"><b>Wait for:</b> ${esc(c.watch)}</p>`:''}
      ${planRows}
      ${c.lessons?.length?`<p class="al-small al-lz">Approved lessons in use: ${esc(c.lessons.join(' · '))}</p>`:''}
    </article>`;
  }
  function lessonRow(l,canDecide){
    const name=NAMES[l.symbol]||l.symbol,btn=(d,t)=>`<button type="button" class="ag-btn" data-lesson-id="${esc(l.id)}" data-decision="${d}">${t}</button>`;
    const actions=!canDecide?'':l.status==='SUGGESTED'?btn('APPROVE','Approve')+btn('REJECT','Reject'):l.status==='APPROVED'?btn('RETIRE','Retire'):'';
    const when=l.status==='SUGGESTED'?'Week of '+l.week:(l.decidedBy?(l.status.toLowerCase()+' by '+l.decidedBy+' · '+hhmm(l.decidedAt)):l.status.toLowerCase());
    return `<li class="al-l al-l-${esc(l.status)}"><span class="ag-st al-st-${esc(l.status)}">${esc(l.status)}</span>
      <span><b>${esc(name)}</b> ${esc(l.title)}${l.kind==='loosen'?' <span class="al-warn">loosens a gate: more trades, more risk</span>':''}</span>
      <span class="ag-ev">${esc(l.evidence)} · ${esc(when)}</span>
      ${actions?`<span class="al-act">${actions}</span>`:''}</li>`;
  }
  function render(){
    const box=document.getElementById('atlasLearn');if(!box)return;
    box.hidden=!signedIn();if(box.hidden)return;
    const d=state.data,calls=d?.calls;
    document.getElementById('atlasCallsAt').textContent=calls?.at?'Updated '+hhmm(calls.at)+' IST':state.error?'Unavailable':'Waiting for Atlas';
    document.getElementById('atlasCalls').innerHTML=calls?.assets?['XAUUSD','XAGUSD','BTCUSD'].filter(s=>calls.assets[s]).map(s=>callCard(s,calls.assets[s])).join(''):
      `<p class="sc-dim">${state.error?'Could not load: '+esc(state.error):'Atlas writes the first calls a few minutes after the server starts.'}</p>`;
    document.getElementById('atlasCallsNote').textContent=(calls?.note||'Analysis and paper only.')+(d?.lastError?' Last problem: '+d.lastError:'');
    const rv=d?.review;
    document.getElementById('atlasWeek').textContent=d?.week?'Week of '+d.week:'No review yet';
    const lines=[];
    if(rv){lines.push(`Reviewed ${hhmm(rv.from)} to ${hhmm(rv.to)} IST.`);for(const a of ['XAUUSD','XAGUSD','BTCUSD'].map(k=>rv.assets?.[k]).filter(Boolean))lines.push(...(a.lines||(a.note?[a.name+': '+a.note]:[])));lines.push(...(rv.notes||[]));}
    else lines.push(d?'ATLAS has not reviewed a week yet. '+(d.schedule||''):'Loading…');
    document.getElementById('atlasReview').innerHTML=lines.map(x=>`<li>${esc(x)}</li>`).join('');
    const lessons=d?.lessons||[];
    document.getElementById('atlasLessons').innerHTML=lessons.length?lessons.map(l=>lessonRow(l,!!d.canDecide)).join(''):`<li class="sc-dim">No suggested lessons right now.</li>`;
    const run=document.getElementById('atlasRunBtn');if(run)run.hidden=!d?.canDecide;
    document.getElementById('atlasLearnNote').textContent=(d?.note||'')+' '+(d?.schedule?'Review: '+d.schedule+'.':'');
  }

  async function decide(id,decision,btn){
    const api=g('riyanApi');if(!api)return;
    btn.disabled=true;
    try{await api('/api/v1/agents/lessons/'+encodeURIComponent(id),{method:'POST',body:JSON.stringify({decision})});
      g('showToast')?.(decision==='APPROVE'?'Lesson approved. The engine uses it from the next scan.':decision==='RETIRE'?'Lesson retired.':'Lesson rejected.','var(--grn)');
      await loadActive(true);await load(true);}
    catch(e){btn.disabled=false;g('showToast')?.('Could not save the decision: '+(e.detail||e.message||e),'var(--red)');}
  }
  async function runNow(btn){
    const api=g('riyanApi');if(!api)return;
    btn.disabled=true;btn.textContent='Reviewing…';
    try{const r=await api('/api/v1/agents/learning/run',{method:'POST',body:'{}'});g('showToast')?.('Weekly review done: '+(r?.suggestions||0)+' suggestion(s).','var(--grn)');await load(true);}
    catch(e){g('showToast')?.('Review not run: '+(e.detail||e.message||e),'var(--red)');}
    finally{btn.disabled=false;btn.textContent='Run review now';}
  }
  function wire(){
    const box=document.getElementById('atlasLearn');
    if(box&&!box.dataset.wired){box.dataset.wired='1';
      box.addEventListener('click',e=>{const b=e.target.closest('[data-lesson-id]');if(b){decide(b.dataset.lessonId,b.dataset.decision,b);return;}
        if(e.target.id==='atlasRunBtn')runNow(e.target);});}
    setInterval(()=>{if(document.hidden)return;loadActive();if(document.getElementById('tag')?.style.display!=='none')load();},3000);
    loadActive();
  }
  if(typeof document!=='undefined'){if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',wire);else wire();}
  root.KmrLessons={load,loadActive,render,_test:{state,callCard,lessonRow}};
})(typeof window==='undefined'?globalThis:window);
