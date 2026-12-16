'use strict';
var quoteAt={},lastQuoteAt={}; // lastQuoteAt: provider time of the last accepted quote, kept after quoteAt expires (display only)
var paperEngine={id:crypto.randomUUID(),user:null,until:0,leaseUntil:0,busy:false,lastCheck:0,reason:'Connecting to paper engine'};
// Quote age is measured on the server's clock, so a phone clock that is minutes off cannot pause (or extend) the
// 30 s gate. The offset comes from the paper lease reply (round-trip midpoint); it stays 0 until measured.
var serverClock={offset:0,rtt:Infinity,at:0};
function marketNow(){return Date.now()+serverClock.offset;}
function noteServerTime(serverTime,sentAt,receivedAt){
  const rtt=receivedAt-sentAt;if(!Number.isFinite(serverTime)||!(rtt>=0)||rtt>5000)return;
  // Prefer the tightest recent sample; re-measure at least every 10 minutes.
  if(rtt<=serverClock.rtt||receivedAt-serverClock.at>600000)Object.assign(serverClock,{offset:Math.round(serverTime-(sentAt+receivedAt)/2),rtt,at:receivedAt});
}
function freshQuote(sym){const now=marketNow();return PaperMath.positive(prices[sym])&&now-(quoteAt[sym]||0)<30000&&now>=(quoteAt[sym]||0);}
function paperReady(){return !!currentUser&&currentUser.role!=='guest'&&paperEngine.user===currentUser.username&&Date.now()<paperEngine.until;}
// Lease renewal is independent of slow queue/ledger restoration.
async function paperRenewLease(){
  const user=currentUser?.username;
  if(!user||currentUser.role==='guest')return false;
  if(paperEngine.user!==user){paperEngine.until=0;paperEngine.leaseUntil=0;paperEngine.lastLeaseAttempt=0;}
  if(paperEngine.leaseBusy)return paperEngine.user===user&&Date.now()<paperEngine.leaseUntil;
  if(Date.now()-(paperEngine.lastLeaseAttempt||0)<10000&&Date.now()<paperEngine.leaseUntil)return true;
  paperEngine.leaseBusy=true;paperEngine.lastLeaseAttempt=Date.now();
  try{
    const sentAt=Date.now(),result=await riyanApi('/api/v1/paper/lease',{method:'POST'});
    noteServerTime(+result.serverTime,sentAt,Date.now());
    if(currentUser?.username!==user)return false;
    if(!result.owned){paperEngine.until=0;paperEngine.leaseUntil=0;paperEngine.reason='Another engine owns this account';return false;}
    paperEngine.user=user;paperEngine.leaseUntil=Date.now()+30000;return true;
  }finally{paperEngine.leaseBusy=false;}
}
async function paperHeartbeat(){
  if(!currentUser||currentUser.role==='guest')return;
  try{if(!await paperRenewLease())return;}
  catch(e){if(Date.now()>=paperEngine.leaseUntil){paperEngine.until=0;paperEngine.reason='Paper engine paused: '+e.message;}return;}
  if(paperEngine.busy||Date.now()-paperEngine.lastCheck<10000)return;
  paperEngine.busy=true;paperEngine.lastCheck=Date.now();
  const user=currentUser.username,wasReady=paperReady();
  try{
    if(!wasReady){
      paperEngine.reason='Synchronizing paper ledger';
      if(typeof riyanRepairManualPlans==='function')riyanRepairManualPlans(user);
      if(paperPendingTrades(user)){
        const sync=await riyanProcessQueue(true);
        if(!sync||sync.error||paperPendingTrades(user))throw Error(paperSyncReason(user));
      }
      paperLedgerCache=null;
      if(!await riyanRestore())throw Error('Trade history unavailable');
      if(!await basketDbRestore())throw Error('Basket restoration unavailable');
    }
    if(currentUser?.username!==user||Date.now()>=paperEngine.leaseUntil)throw Error('Ownership changed while restoring');
    paperEngine.until=Math.min(Date.now()+20000,paperEngine.leaseUntil);
    paperEngine.reason='Paper engine active';
  }catch(e){paperEngine.until=0;paperEngine.reason='Paper engine paused: '+e.message;}
  finally{paperEngine.busy=false;}
}
var paperLedgerCache=null;
// Rows already downloaded for this account. Re-syncs ask the server only for rows changed since the last read,
// so a paused engine retrying every 10 s no longer downloads the whole trade history each time.
var paperLedgerStore=null;
const PAPER_LEDGER_FULL_MS=30*60000,PAPER_LEDGER_OVERLAP_MS=5*60000;
async function paperReadLedger(){
  const user=currentUser?.username;
  if(!user||currentUser.role==='guest')throw Error('Authenticated ledger required');
  if(paperLedgerCache?.user===user&&Date.now()-paperLedgerCache.at<5000)return paperLedgerCache.promise;
  const entry={user,at:Date.now(),promise:null};
  entry.promise=(async()=>{
    const store=paperLedgerStore?.user===user&&Date.now()-paperLedgerStore.fullAt<PAPER_LEDGER_FULL_MS?paperLedgerStore:null;
    const rows=store?new Map(store.rows):new Map();
    // A small overlap re-reads rows whose transaction committed after a later row was already seen.
    const since=store?Math.max(1,store.latest-PAPER_LEDGER_OVERLAP_MS):0;
    let latest=store?store.latest:0;
    for(let offset=0;;offset+=1000){
      const page=await riyanApi('/api/v1/paper/ledger?limit=1000&offset='+offset+(since?'&since='+since:''));
      if(currentUser?.username!==user||!Array.isArray(page))throw Error('Ledger owner changed or response invalid');
      for(const row of page){rows.set(row.record_type+'|'+row.source_id,row);latest=Math.max(latest,Number(row.updated_ms)||0);}
      if(page.length<1000)break;
    }
    paperLedgerStore={user,rows,latest,fullAt:store?store.fullAt:Date.now()};
    const grouped={};
    for(const row of rows.values())(grouped[row.record_type]||(grouped[row.record_type]=[])).push(row);
    entry.at=Date.now();return grouped;
  })().catch(e=>{if(paperLedgerCache===entry)paperLedgerCache=null;throw e;});
  paperLedgerCache=entry;return entry.promise;
}
async function paperSaveEntry(type,id,record){
  if(!paperReady())return false;
  const user=currentUser.username;
  try{
    const safe=await riyanSafeRecordId(type,id);
    const data=safe===String(id)?record:{...record,originalSourceId:String(id)};
    await riyanApi('/api/v1/records/'+type+'/'+safe,{method:'PUT',body:JSON.stringify(data)});
    // Do not attach an accepted response to a different logged-in account.
    if(currentUser?.username!==user)return false;
    paperEngine.lastEntryError='';return true;
  }catch(e){
    paperEngine.lastEntryError=e.detail||e.message;
    // An uncertain response may already be committed. Reconcile before another entry.
    paperEngine.until=0;
    paperEngine.reason='Entry paused: '+(e.detail||e.message)+' — reconciling server ledger';
    showToast(paperEngine.reason,'var(--acc)');return false;
  }
}

function paperSyncReason(user){
  try{
    const trade=r=>['auto-signals','manual-signals','low-profit','basket-positions','basket-sessions'].includes(r.type);
    const pending=Object.values(JSON.parse(localStorage.getItem('riyan_pending_'+user)||'{}')).filter(trade);
    const failed=Object.values(JSON.parse(localStorage.getItem('riyan_failed_'+user)||'{}')).filter(trade);
    return failed.length?failed.length+' rejected paper records require review in DB Sync':pending.length+' paper records awaiting synchronization; automatic retry active';
  }catch(e){return 'Local synchronization records could not be read';}
}
function paperPendingTrades(user){
  try{return ['riyan_pending_','riyan_failed_'].some(prefix=>Object.values(JSON.parse(localStorage.getItem(prefix+user)||'{}')).some(r=>['auto-signals','manual-signals','low-profit','basket-positions','basket-sessions'].includes(r.type)));}
  catch(e){return true;}
}
async function riyanReadAll(type){
  const all=[];
  for(let offset=0;;offset+=1000){
    const rows=await riyanApi('/api/v1/records/'+type+'?limit=1000&offset='+offset);
    if(!Array.isArray(rows))throw Error('Invalid ledger response');
    all.push(...rows);if(rows.length<1000)return all;
  }
}

async function paperReconcileConflict(item,user,reason=''){
  if(!['auto-signals','manual-signals','low-profit','basket-positions','basket-sessions'].includes(item.type))return false;
  try{
    const id=await riyanSafeRecordId(item.type,item.id);
    const row=await riyanApi('/api/v1/records/'+item.type+'/'+id);
    const remote=typeof row.payload==='string'?JSON.parse(row.payload):row.payload,local=JSON.parse(item.value);
    const oldState=local.outcome||local.status,newState=remote.outcome||remote.status;
    if((newState&&newState!=='OPEN'&&oldState==='OPEN')||(remote.updatedAt||0)>(local.updatedAt||0)){
      const key='riyan_conflicts_'+user,log=JSON.parse(localStorage.getItem(key)||'{}');
      log[item.type+'|'+item.id]={...item,remote,at:Date.now(),resolution:'Server state retained'};
      localStorage.setItem(key,JSON.stringify(log));return true;
    }
  }catch(e){
    // A definitive rejection plus a missing server record is safe to quarantine.
    // Keep the complete snapshot for audit; never discard a committed position.
    if(e.message==='HTTP 404'&&item.type==='basket-positions'&&
       /Basket entries retired|Basket mode is OFF/.test(reason)){
      try{
        const key='riyan_conflicts_'+user,log=JSON.parse(localStorage.getItem(key)||'{}');
        log[item.type+'|'+item.id]={...item,at:Date.now(),resolution:'Unaccepted basket entry quarantined; explicit mode opt-in and a new confirmed setup required',rejection:reason};
        localStorage.setItem(key,JSON.stringify(log));return true;
      }catch(storageError){}
    }
  }return false;
}
