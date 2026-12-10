/* ATLAS story editor: "Link to CRM account" next to the confidential client fields (ATL-120 D8, ATL-122).
   Shown only when the CRM is connected for the role (same probe as the bid prefill). Only {provider,id} is kept on the project; the account name may
   prefill an EMPTY client name and stays editable. Nothing from the CRM becomes evidence or a customer claim. Saving never needs the CRM. */
(()=>{
'use strict';
const Crm=window.AtlasCrm,$=id=>document.getElementById(id),app=()=>window.ATLAS_APP;
if(!Crm)return;
const cel=(tag,attrs,kids)=>{const n=document.createElement(tag);for(const [k,v] of Object.entries(attrs||{})){if(k==='text')n.textContent=v;else if(v!=null)n.setAttribute(k,v);}for(const c of kids||[])n.append(c);return n;};
let ref=null,shownName='',mounted=null,statusP=null,paint=()=>{};
async function status(role){
 const A=window.AtlasAuth;
 try{
  if(role==='admin'){const r=await A.fetch('/api/admin/integrations',{headers:{Accept:'application/json'}});if(!r.ok)return 'unknown';
   const row=Crm.integrationRows(await r.json().catch(()=>null)).find(x=>x.id==='crm');return row&&row.status==='on'?'on':'off';}
  const r=await A.fetch('/api/crm/accounts?q=&limit=1',{headers:{Accept:'application/json'}});
  return Crm.probeStatus(r.status,await r.json().catch(()=>null));
 }catch{return 'unknown';}}
async function ensure(){
 const host=$('clientCrmLink');if(!host||mounted)return;
 let b;try{b=await app().bootInfo();}catch{return;}
 const role=b&&b.libraryRole;if(!Crm.canUseCrm(role))return;
 if(statusP===null)statusP=status(role);
 if(!Crm.showClientLink(role,await statusP)||mounted)return;
 mount(host);}
function mount(host){
 const open=cel('button',{class:'btn',type:'button',id:'clientCrmOpen','aria-expanded':'false','aria-controls':'clientCrmPanel',text:'Link to CRM account'});
 const linked=cel('p',{class:'crm-banner pill',id:'clientCrmLinked',role:'status',hidden:''});
 const unlink=cel('button',{class:'btn',type:'button',id:'clientCrmUnlink',hidden:'',text:'Unlink'});
 const label=cel('label',{class:'field-label',for:'clientCrmQ',text:'Search CRM accounts'});
 const q=cel('input',{id:'clientCrmQ',type:'search',maxlength:String(Crm.MAX_Q),autocomplete:'off',role:'combobox','aria-autocomplete':'list','aria-expanded':'false','aria-controls':'clientCrmList',placeholder:'Account name'});
 const hint=cel('p',{class:'hint',id:'clientCrmHint',text:'At least 2 characters. Up to 10 matches. Arrow keys and Enter to choose, Escape to close. The client name stays as you type it.'});
 const list=cel('ul',{class:'crm-results',id:'clientCrmList',role:'listbox','aria-label':'CRM accounts'});
 const msg=cel('p',{class:'tiny',id:'clientCrmMsg',role:'status','aria-live':'polite'});
 const close=cel('button',{class:'btn',type:'button',id:'clientCrmClose',text:'Close'});
 const panel=cel('div',{class:'crm-panel',id:'clientCrmPanel',hidden:''},[label,q,hint,list,msg,close]);
 host.replaceChildren(cel('div',{class:'crm-link-row'},[open,linked,unlink]),panel);host.hidden=false;mounted=host;
 let st=Crm.asyncInitial(),ctl=null,timer=null,items=[],idx=-1,seq=0;
 paint=()=>{const l=Crm.linkLabel(ref,shownName);linked.textContent=l;linked.hidden=!l;unlink.hidden=!l;open.textContent=l?'Change CRM account':'Link to CRM account';};
 const abort=()=>{clearTimeout(timer);if(ctl){ctl.abort();ctl=null;}if(st.status==='loading')st=Crm.asyncTransition(st,{type:'abort'}).state;};
 const paintList=()=>{list.replaceChildren(...items.map((o,i)=>cel('li',{role:'presentation'},[cel('button',{type:'button',role:'option',id:'clientCrmOpt'+i,'data-i':String(i),'aria-selected':i===idx?'true':'false',tabindex:'-1',text:Crm.accountLine(o)})])));
  q.setAttribute('aria-expanded',items.length?'true':'false');if(idx>=0)q.setAttribute('aria-activedescendant','clientCrmOpt'+idx);else q.removeAttribute('aria-activedescendant');};
 const setIdx=i=>{idx=i;for(const b of list.querySelectorAll('button'))b.setAttribute('aria-selected',Number(b.dataset.i)===i?'true':'false');if(i>=0){q.setAttribute('aria-activedescendant','clientCrmOpt'+i);list.querySelector('#clientCrmOpt'+i)?.scrollIntoView?.({block:'nearest'});}else q.removeAttribute('aria-activedescendant');};
 const closePanel=()=>{abort();seq++;panel.hidden=true;open.setAttribute('aria-expanded','false');items=[];idx=-1;paintList();};
 const fail=code=>{items=[];idx=-1;paintList();msg.className='tiny crm-error';msg.textContent='CRM is not reachable right now ('+Crm.safeCode(code)+'). Type the client name instead.';};
 async function search(){
  const text=q.value.trim();abort();
  if(!Crm.queryOk(text)){items=[];idx=-1;paintList();msg.className='tiny';msg.textContent=text?'Type at least 2 characters.':'';st=Crm.asyncInitial();return;}
  st=Crm.asyncTransition(st.status==='loading'?Crm.asyncInitial():st,{type:'start'}).state;
  const mine=++seq;ctl=new AbortController();msg.className='tiny';msg.textContent='Searching…';
  try{
   const r=await window.AtlasAuth.fetch('/api/crm/accounts?q='+encodeURIComponent(text)+'&limit='+Crm.MAX_RESULTS,{headers:{Accept:'application/json'},signal:ctl.signal});
   const body=await r.json().catch(()=>null);
   if(mine!==seq)return;
   if(!r.ok){st=Crm.asyncTransition(st,{type:'fail',code:body&&typeof body.code==='string'?body.code:r.status===503?'not_configured':'upstream'}).state;fail(st.code);st=Crm.asyncTransition(st,{type:'reset'}).state;return;}
   items=Crm.cleanAccounts(body);idx=-1;st=Crm.asyncTransition(st,{type:'succeed',result:items.length}).state;st=Crm.asyncTransition(st,{type:'reset'}).state;
   paintList();msg.className='tiny';msg.textContent=items.length?items.length+(items.length===1?' account.':' accounts.'):'No accounts match. Type the client name instead.';
  }catch(e){if(e&&e.name==='AbortError'||mine!==seq)return;st=Crm.asyncTransition(st,{type:'fail',code:'upstream'}).state;fail(st.code);st=Crm.asyncTransition(st,{type:'reset'}).state;}}
 function choose(i){
  const name=$('clientName'),l=Crm.linkFromAccount(items[i],name&&name.value);if(!l)return;
  ref=l.ref;shownName=l.name;
  if(l.prefillName&&name){name.value=l.prefillName;name.dispatchEvent(new Event('input',{bubbles:true}));}
  paint();closePanel();q.value='';msg.textContent='';(name||open).focus();}
 open.addEventListener('click',()=>{const show=panel.hidden;panel.hidden=!show;open.setAttribute('aria-expanded',show?'true':'false');if(show)q.focus();else closePanel();});
 close.addEventListener('click',()=>{closePanel();open.focus();});
 unlink.addEventListener('click',()=>{ref=null;shownName='';paint();open.focus();});
 q.addEventListener('input',()=>{clearTimeout(timer);abort();timer=setTimeout(search,300);});
 q.addEventListener('keydown',e=>{
  if(e.key==='Enter')e.preventDefault(); // never submit the project form from the search box
  const k=Crm.keyNav(idx,e.key,items.length);
  if(k.action==='close'){e.preventDefault();e.stopPropagation();closePanel();open.focus();}
  else if(k.action==='move'){e.preventDefault();setIdx(k.index);}
  else if(k.action==='select'){e.preventDefault();choose(k.index);}});
 list.addEventListener('click',e=>{const b=e.target.closest('button[data-i]');if(b)choose(Number(b.dataset.i));});
 window.addEventListener('hashchange',abort);
 paint();}
// app.js calls load() when the project dialog is filled and value() when it is saved. Without the CRM both are harmless: the ref just rides along.
window.AtlasClientLink={
 load(r){ref=r&&typeof r==='object'&&typeof r.provider==='string'&&typeof r.id==='string'&&r.provider&&r.id?{provider:r.provider,id:r.id}:null;shownName='';paint();ensure();},
 value(){return ref?{provider:ref.provider,id:ref.id}:null;}};
})();
