/* Kill switches (ATL-46): the admin "Kill switches" tab. Plain JavaScript; every string is set with textContent. Reads GET /api/admin/switches and writes PUT /api/admin/switches
   (verified admin of the operator tenant; the server checks both again). A switch the deployment forces on (an environment variable) shows locked: storage can only add a stop,
   never lift one. Each change goes through a confirm step that says what stops. Nothing is stored in the browser. */
(function(){'use strict';
const $=id=>document.getElementById(id);
function h(tag,attrs,children){const n=document.createElement(tag);if(attrs)for(const [k,v] of Object.entries(attrs)){if(k==='text')n.textContent=v;else if(v!=null)n.setAttribute(k,v);}(children||[]).forEach(c=>n.append(c));return n;}
const app=()=>window.ATLAS_APP;
async function csrf(){try{const b=await app().bootInfo();return b&&typeof b.csrf==='string'?b.csrf:'';}catch{return '';}}
const banner=text=>h('p',{class:'pill warn',role:'alert',text});
const LABELS={read_only:'Read-only mode',ai_off:'AI off',external_off:'External confirmations off',inbound_off:'Inbound integrations off',egress_off:'Outbound connections off',blocked_subs:'Blocked accounts'};
const SOURCES={env:'Set by the deployment.',stored:'Set here.',both:'Set by the deployment and here.',off:'Off.'};
const clean=v=>Array.isArray(v)?v.filter(x=>typeof x==='string'):[];
// The server answer as the panel reads it. Anything unexpected is dropped, so a bad answer paints nothing rather than something wrong.
function parse(d){
 if(!d||!Array.isArray(d.switches))return null;
 const list=[];
 for(const s of d.switches){
  if(!s||typeof s.key!=='string'||!LABELS[s.key])continue;
  const base={key:s.key,name:String(s.name||''),stops:String(s.stops||''),source:SOURCES[s.source]?s.source:'off',locked:s.locked===true};
  if(s.kind==='list')list.push({...base,kind:'list',env:clean(s.env),stored:clean(s.stored),effective:clean(s.effective),known:clean(s.known)});
  else list.push({...base,kind:'flag',env:s.env===true,stored:s.stored===true,effective:s.effective===true});
 }
 return {switches:list,ttl:Number.isFinite(d.ttlSeconds)?d.ttlSeconds:15,updatedAt:Number.isSafeInteger(d.updatedAt)?d.updatedAt:null};
}
function panel(){
 const out=h('div',{id:'switchOut'}),status=h('p',{id:'switchStatus',class:'tiny',role:'status','aria-live':'polite'});
 let view=null,loading=false,busy=false;
 async function api(path,opts){
  const o=opts||{};
  const r=await window.AtlasAuth.fetch(path,{...o,headers:{Accept:'application/json','Content-Type':'application/json',...(o.headers||{})}});
  const d=await r.json().catch(()=>null);
  if(!r.ok){const e=Error(d&&typeof d.error==='string'?d.error.slice(0,240):r.status===503?'The switch store cannot be reached right now. Nothing was changed.':'The kill switches could not be read.');e.status=r.status;e.code=d&&typeof d.code==='string'?d.code:'';throw e;}
  return d;}
 async function load(){
  if(loading)return;loading=true;
  if(!view)out.replaceChildren(h('p',{role:'status',text:'Loading…'}));
  try{const p=parse(await api('/api/admin/switches'));if(!p)throw Error('The server sent an answer this page does not understand.');view=p;paint();}
  catch(e){out.replaceChildren(banner(e.message||'The kill switches could not be read.'));}
  finally{loading=false;}}
 async function save(key,value,note){
  if(busy)return;busy=true;status.textContent='Saving…';
  try{
   const d=await api('/api/admin/switches',{method:'PUT',headers:{'X-Atlas-CSRF':await csrf()},body:JSON.stringify({[key]:value,updatedAt:view.updatedAt})});
   const p=parse(d);if(!p)throw Error('The server sent an answer this page does not understand.');
   view=p;paint();status.textContent=(note||'Saved.')+' It takes effect for everyone within '+p.ttl+' seconds.';
  }catch(e){
   // 409 stale: another admin saved since this page loaded. Say so and show what is stored now; the change is not retried for the admin.
   if(e.code==='stale'){status.textContent=e.message;await load();return;}
   status.textContent='';const card=out.querySelector('[data-switch="'+key+'"]');(card||out).append(banner(e.message||'The change was not saved.'));}
  finally{busy=false;}}
 // The confirm step: says what happens, then Confirm or Cancel. Nothing is sent before Confirm.
 function confirmBox(text,onYes,onNo){
  const box=h('div',{class:'switch-confirm',role:'group','aria-label':'Confirm this change'});
  const yes=h('button',{type:'button',class:'btn switch-yes',text:'Confirm'}),no=h('button',{type:'button',class:'btn switch-no',text:'Cancel'});
  yes.addEventListener('click',()=>{yes.disabled=true;no.disabled=true;onYes();});no.addEventListener('click',onNo);
  box.append(h('p',{class:'switch-warn',text}),h('div',{class:'ai-row'},[yes,no]));
  return box;}
 function head(s){
  const on=s.kind==='flag'?s.effective:s.effective.length>0;
  return h('div',{class:'ai-head'},[h('h3',{text:LABELS[s.key]}),h('span',{class:'pill switch-word'+(on?' warn':''),role:'status',text:(on?'● ':'— ')+(on?(s.kind==='list'?'On ('+s.effective.length+')':'On'):'Off')})]);}
 function flagCard(s){
  const card=h('section',{class:'switch-card','data-switch':s.key,'data-effective':s.effective?'on':'off','data-source':s.source});
  const slot=h('div',{class:'switch-slot'});
  const want=!s.stored,btn=h('button',{type:'button',class:'btn switch-toggle',text:want?'Turn on':'Turn off'});
  if(s.locked){btn.disabled=true;btn.textContent='Set by deployment';}
  btn.addEventListener('click',()=>{
   btn.disabled=true;
   const text=want?'Turn on '+LABELS[s.key]+'? This will stop: '+s.stops+' It takes effect for everyone within '+view.ttl+' seconds.'
    :'Turn off '+LABELS[s.key]+' here? What it stops resumes within '+view.ttl+' seconds'+(s.env?', unless the deployment still sets it.':'.');
   slot.replaceChildren(confirmBox(text,()=>save(s.key,want,want?LABELS[s.key]+' is on.':LABELS[s.key]+' is off here.'),()=>{slot.replaceChildren();btn.disabled=s.locked;}));});
  card.append(head(s),h('p',{class:'ai-source',text:SOURCES[s.source]}),h('p',{class:'tiny muted',text:s.stops}),
   ...(s.locked?[h('p',{class:'tiny switch-locked',text:'Locked: the deployment forces this on. Remove '+s.name+' from the deployment settings and redeploy to lift it.'})]:[]),
   h('div',{class:'ai-row'},[btn]),slot);
  return card;}
 function listCard(s){
  const card=h('section',{class:'switch-card','data-switch':s.key,'data-effective':s.effective.length?'on':'off','data-source':s.source});
  const slot=h('div',{class:'switch-slot'});
  let draft=[...s.stored];
  const rows=h('ul',{class:'switch-list'});
  const saveBtn=h('button',{type:'button',class:'btn switch-save',text:'Save'});
  const changed=()=>draft.length!==s.stored.length||draft.some(x=>!s.stored.includes(x));
  function paintRows(){
   rows.replaceChildren();
   for(const e of s.env)rows.append(h('li',{class:'switch-entry','data-locked':'1'},[h('code',{text:e}),h('span',{class:'tiny muted',text:' set by deployment'})]));
   if(s.key==='egress_off'){
    for(const name of s.known){
     if(s.env.includes(name))continue;
     const cb=h('input',{type:'checkbox',id:'sw-eg-'+name,'data-name':name});cb.checked=draft.includes(name);
     cb.addEventListener('change',()=>{draft=cb.checked?[...new Set([...draft,name])].sort():draft.filter(x=>x!==name);saveBtn.disabled=!changed();});
     rows.append(h('li',{class:'switch-entry'},[cb,h('label',{for:'sw-eg-'+name,text:' '+name})]));
    }
   }else{
    for(const e of draft){
     const rm=h('button',{type:'button',class:'btn switch-remove',text:'Remove','aria-label':'Remove '+e});
     rm.addEventListener('click',()=>{draft=draft.filter(x=>x!==e);paintRows();saveBtn.disabled=!changed();});
     rows.append(h('li',{class:'switch-entry'},[h('code',{text:e}),rm]));
    }
   }
   if(!rows.firstChild)rows.append(h('li',{class:'tiny muted',text:'None.'}));}
  paintRows();saveBtn.disabled=true;
  const add=s.key==='blocked_subs'?(()=>{
   const input=h('input',{type:'text',class:'switch-add','aria-label':'Subject key to block',placeholder:'subject key, 12 to 64 hex characters',autocomplete:'off',spellcheck:'false'});
   const b=h('button',{type:'button',class:'btn switch-add-btn',text:'Add'});
   b.addEventListener('click',()=>{
    const v=input.value.trim().toLowerCase();
    if(!/^[0-9a-f]{12,64}$/.test(v)){input.classList.add('studio-invalid');status.textContent='A subject key is 12 to 64 hexadecimal characters.';return;}
    input.classList.remove('studio-invalid');status.textContent='';
    if(!draft.includes(v)&&!s.env.includes(v))draft=[...draft,v].sort();input.value='';paintRows();saveBtn.disabled=!changed();});
   return h('div',{class:'ai-row'},[input,b]);})():null;
  saveBtn.addEventListener('click',()=>{
   saveBtn.disabled=true;
   const added=draft.filter(x=>!s.stored.includes(x)),removed=s.stored.filter(x=>!draft.includes(x));
   const text=(added.length?'Add '+added.length+' to '+LABELS[s.key]+': '+added.join(', ')+'. This will stop: '+s.stops+' ':'')+(removed.length?'Remove '+removed.length+': '+removed.join(', ')+'. ':'')+'It takes effect for everyone within '+view.ttl+' seconds.';
   slot.replaceChildren(confirmBox(text,()=>save(s.key,draft,LABELS[s.key]+' saved.'),()=>{slot.replaceChildren();saveBtn.disabled=!changed();}));});
  card.append(head(s),h('p',{class:'ai-source',text:SOURCES[s.source]}),h('p',{class:'tiny muted',text:s.stops}),rows,...(add?[add]:[]),h('div',{class:'ai-row'},[saveBtn]),slot);
  return card;}
 function paint(){
  const list=h('div',{class:'switch-grid',id:'switchList'});
  for(const s of view.switches)list.append(s.kind==='list'?listCard(s):flagCard(s));
  out.replaceChildren(list,h('p',{class:'tiny muted',text:'A switch set by the deployment cannot be turned off here. Everything set here is recorded in the audit log, and the security log notes the name and on or off, never the entries.'}));}
 const refresh=h('button',{class:'btn',type:'button',text:'Refresh'});
 refresh.addEventListener('click',()=>{status.textContent='';load();});
 return {el:h('div',{},[h('div',{class:'filters'},[refresh]),status,out]),show:load,parse};}
window.AtlasSwitchesUI={panel,parse};
})();
