/* ATLAS CRM and integrations: pure logic for the admin Integrations tab and the bid "Start from a CRM opportunity" panel (ATL-120/122).
   No DOM, no network. UMD so node tests cover it. Everything that reaches the page is a short plain string; the UI sets it with
   textContent. Setting NAMES and short error codes are the only server text ever shown: never a value, a URL, a body or a reason. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.AtlasCrm=api;})(typeof globalThis!=='undefined'?globalThis:this,()=>{
'use strict';
const str=v=>typeof v==='string'?v:'';
const arr=v=>Array.isArray(v)?v:[];
const obj=v=>v&&typeof v==='object'&&!Array.isArray(v)?v:null;
const line=v=>str(v).replace(/\s+/g,' ').trim();

// ---- state machine: idle -> loading -> ok | error -> idle. A start while loading is ignored. Abort (navigate away, new query) goes back to idle.
const STATES=['idle','loading','ok','error'];
const asyncInitial=()=>({status:'idle'});
function asyncTransition(state,event){
 const status=state&&state.status,type=event&&event.type;
 const illegal=()=>({ok:false,ignored:false,state,effects:[],rejection:{atlas_metric:'crm_async',illegal:true,status:status||'unknown',event:type||'unknown'}});
 if(!STATES.includes(status))return illegal();
 if(type==='start'){
  if(status==='loading')return {ok:true,ignored:true,state,effects:[]};
  return {ok:true,ignored:false,state:{status:'loading'},effects:['fetch']};}
 if(type==='succeed'&&status==='loading')return {ok:true,ignored:false,state:{status:'ok',result:event.result},effects:['show_result']};
 if(type==='fail'&&status==='loading')return {ok:true,ignored:false,state:{status:'error',code:safeCode(event.code)},effects:['show_error']};
 if(type==='abort'&&status==='loading')return {ok:true,ignored:false,state:{status:'idle'},effects:['cancel']};
 if(type==='reset'&&status!=='loading')return {ok:true,ignored:false,state:{status:'idle'},effects:[]};
 return illegal();}

// ---- codes and names
const CODE=/^[a-z][a-z0-9_]{1,31}$/;
const safeCode=v=>typeof v==='string'&&CODE.test(v)?v:'upstream';
const NAME=/\b[A-Z][A-Z0-9_]{2,63}\b/g;
// Setting names only: UPPER_SNAKE tokens pulled out of whatever the server listed. Prose, hostnames and anything that looks like a value drop out.
function settingNames(needs){
 if(!Array.isArray(needs))return [];
 const out=[];
 for(const n of needs)for(const m of str(n).match(NAME)||[])if(/_/.test(m)&&!out.includes(m))out.push(m);
 return out.slice(0,12);}
const PROVIDERS={dynamics:'Dynamics 365',salesforce:'Salesforce',hubspot:'HubSpot',odoo:'Odoo',rest:'Generic REST'};
const refOk=r=>{const x=obj(r);return !!x&&typeof x.provider==='string'&&typeof x.id==='string'&&!!x.provider&&!!x.id;};
const providerLabel=id=>Object.prototype.hasOwnProperty.call(PROVIDERS,id)?PROVIDERS[id]:'';
function testResultText(body){
 const b=obj(body);
 if(b&&b.ok===true)return typeof b.ms==='number'&&Number.isFinite(b.ms)&&b.ms>=0?'ok · '+Math.round(b.ms)+' ms':'ok';
 return b&&b.ok===false?safeCode(b.code):'upstream';}

// ---- Integrations rows: one per connector the server reported, nothing invented.
const WORD={on:'On',off:'Off',needs_it:'Needs IT',error:'Error'};
function statusOf(s){const v=str(s);return v==='on'?'on':v==='off'?'off':v==='BLOCKED_EXTERNAL'?'needs_it':'error';}
function row(id,label,detail,src){
 const s=obj(src);if(!s)return null;
 const status=statusOf(s.status);
 return {id,label,detail,status,word:WORD[status],needs:status==='needs_it'?settingNames(s.needs):[],code:status==='error'?safeCode(s.code):'',test:false,writeLabel:''};}
function integrationRows(report){
 const r=obj(report);if(!r)return [];
 const rows=[];
 const crm=row('crm','CRM',providerLabel(obj(r.crm)&&r.crm.provider),r.crm);
 if(crm){
  crm.test=crm.status==='on';
  if(crm.status==='on'||crm.status==='needs_it')crm.writeLabel=arr(r.crm.capabilities).includes('notes.write')?'write on, approval per note':crm.status==='on'?'write off':'';
  rows.push(crm);}
 const teams=row('teams','Microsoft Teams','Bot and tab',r.teams);if(teams)rows.push(teams);
 const dir=obj(r.directory);
 if(dir){
  const push=row('dir-push','Directory','Push from DNA',dir.push),pull=row('dir-pull','Directory','Pull from DNA',dir.pull);
  if(push)rows.push(push);if(pull)rows.push(pull);}
 return rows;}

// ---- Who sees the prefill button and how the page learns CRM status
const canUseCrm=role=>role==='presales'||role==='reviewer'||role==='admin';
const showPrefill=(role,crmStatus)=>canUseCrm(role)&&crmStatus==='on';
// A person who is not an admin cannot read the integrations report, so the page asks the read route once. Not connected or not allowed hides the button.
function probeStatus(httpStatus,body){
 if(httpStatus>=200&&httpStatus<300)return 'on';
 if(httpStatus===403||httpStatus===404)return 'off';
 const b=obj(body)||{};
 if(httpStatus===503)return 'off';
 if(b.status==='BLOCKED_EXTERNAL'||b.code==='not_configured')return 'off';
 if(httpStatus===429||httpStatus===502||httpStatus===504)return 'on';
 return 'unknown';}

// ---- Search
const MIN_Q=2,MAX_Q=100,MAX_RESULTS=10;
const queryOk=q=>{const t=str(q).trim();return t.length>=MIN_Q&&t.length<=MAX_Q;};
const clampQuery=q=>str(q).slice(0,MAX_Q);
function opportunityLine(o){
 const x=obj(o);if(!x)return '';
 return [line(x.name),line(x.accountName),line(x.stage),line(x.closeDate)].filter(Boolean).join(' · ');}
function cleanResults(body){
 const b=obj(body);if(!b)return [];
 return arr(b.items).filter(o=>obj(o)&&refOk(o.ref)&&line(o.name)).slice(0,MAX_RESULTS);}
const searchErrorText=code=>'CRM is not reachable right now ('+safeCode(code)+'). Type the brief instead.';

// ---- Prefill: only the reference is kept on the draft; the rest lands in editable fields.
function prefillFromOpportunity(o){
 const x=obj(o);if(!x||!refOk(x.ref)||!line(x.name))return null;
 const desc=str(x.description).trim(),close=line(x.closeDate);
 const brief=[desc,close?'Expected close date: '+close+'.':''].filter(Boolean).join(desc&&close?'\n\n':'');
 const label=providerLabel(x.ref.provider)||'CRM';
 return {brief,prospect:line(x.accountName),closeDate:close,opportunityRef:{provider:x.ref.provider.slice(0,40),id:x.ref.id.slice(0,200)},opportunityName:line(x.name).slice(0,200),
  banner:'Prefilled from '+label+' opportunity '+line(x.name)+'. Check before saving.'};}
const mergeBrief=(existing,add)=>{const a=str(existing).trim(),b=str(add).trim();return a&&b?a+'\n\n'+b:a||b;};

// ---- Keyboard on the results list. Pure: the caller moves focus.
function keyNav(index,key,count){
 const n=Number.isInteger(count)&&count>0?count:0,i=Number.isInteger(index)?index:-1;
 if(key==='Escape')return {index:-1,action:'close'};
 if(!n)return {index:-1,action:'none'};
 if(key==='ArrowDown')return {index:i<0||i>=n-1?0:i+1,action:'move'};
 if(key==='ArrowUp')return {index:i<=0?n-1:i-1,action:'move'};
 if(key==='Enter')return i>=0&&i<n?{index:i,action:'select'}:{index:-1,action:'none'};
 return {index:i,action:'none'};}

// ---- ATL-122: link a story's client to a CRM account. Only {provider,id} is kept; the name may prefill an empty client field and stays editable.
const showClientLink=showPrefill;
const cleanAccounts=cleanResults;
const accountLine=a=>{const x=obj(a);return x?[line(x.name),line(x.industry),line(x.country)].filter(Boolean).join(' · '):'';};
const linkLabel=(ref,name)=>refOk(ref)?'Linked to '+(providerLabel(ref.provider)||'CRM')+' account'+(line(name)?' '+line(name):''):'';
function linkFromAccount(a,currentName){
 const x=obj(a);if(!x||!refOk(x.ref)||!line(x.name))return null;
 const name=line(x.name).slice(0,120),ref={provider:x.ref.provider.slice(0,40),id:x.ref.id.slice(0,128)};
 return {ref,name,prefillName:line(currentName)?'':name,label:linkLabel(ref,name)};}

return {asyncInitial,asyncTransition,safeCode,settingNames,providerLabel,testResultText,integrationRows,canUseCrm,showPrefill,probeStatus,
 queryOk,clampQuery,opportunityLine,cleanResults,searchErrorText,prefillFromOpportunity,mergeBrief,keyNav,showClientLink,cleanAccounts,accountLine,linkLabel,linkFromAccount,MIN_Q,MAX_Q,MAX_RESULTS};
});
