const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const vm=require('node:vm');
const src=fs.readFileSync(__dirname+'/../src/voice-client.js','utf8');
function slice(signature){const at=src.indexOf(signature);assert.notEqual(at,-1,signature);const end=src.indexOf('\n}',at);assert.notEqual(end,-1,signature);return src.slice(at,end+2);}
function line(signature){const at=src.indexOf(signature);assert.notEqual(at,-1,signature);const end=src.indexOf('\n',at);return src.slice(at,end);}
function load(){
 const warns=[],posts=[],sent=[];let resumes=0,failed=null;
 const els={};const el=id=>els[id]||(els[id]={id,hidden:true,textContent:'',value:0});['soundHelp','soundHelpPanel','soundHelpNote','voiceState','inputMeter','outputMeter'].forEach(el);
 const audio={state:'running',sampleRate:24000,resume(){resumes++;return Promise.resolve();}};
 const context={console:{warn:m=>warns.push(m)},document:{hidden:false},Promise,Math,performance:{now:()=>5000},window:{},$:el};
 vm.createContext(context);
 vm.runInContext('let boot={provider:"workers",playbackAck:true},audio=null,node=null,phase="live",halted=false,droppedTotal=0,socket={readyState:1,bufferedAmount:0,send:m=>__sent.push(m)},muted=false,micPeak=0,lastPlaybackAck=0;function fail(m){__failed(m);}function listOutputs(){}const providerName=()=>"ATLAS";\n'
  +slice('function onWorkletMessage(')+'\n'+line('function soundRunning(')+'\n'+line('function soundBlocked(')+'\n'+slice('function noteDropped(')+'\n'+slice('function resumeAudio(')+'\n'+slice('function onAudioState(')+'\n'+slice('function onVisibility(')
  +'\nthis.api={onWorkletMessage,noteDropped,resumeAudio,onAudioState,onVisibility,set(k,v){eval(k+"=v")},get(k){return eval(k)}};',Object.assign(context,{__failed:m=>{failed=m;},__sent:sent}));
 return{api:context.api,context,audio,warns,posts,sent,els,resumes:()=>resumes,failed:()=>failed,node:{port:{postMessage:m=>posts.push(m)}}};
}
test('a playback overflow is reported once and never ends the session',()=>{const h=load();h.api.set('audio',h.audio);assert.equal(h.api.noteDropped({droppedSamples:480}),480);assert.equal(h.warns.length,1);assert.equal(h.failed(),null);assert.equal(h.api.noteDropped({droppedSamples:0}),0);assert.equal(h.warns.length,1);});
test('PersonaPlex overflow handling is unchanged (ignored)',()=>{const h=load();h.api.set('boot',{provider:'personaplex'});assert.equal(h.api.noteDropped({droppedSamples:480}),0);assert.equal(h.warns.length,0);assert.equal(h.failed(),null);});
test('the old fatal overflow path is gone from the source',()=>{assert.ok(!/Playback buffer overflowed/.test(src));});
test('a suspended context is resumed when visible, and its stale queue is flushed once it runs again',async()=>{
 const h=load();h.api.set('audio',h.audio);h.api.set('node',h.node);
 h.audio.state='suspended';h.api.onAudioState();assert.equal(h.resumes(),1);assert.equal(h.posts.length,0);
 h.audio.state='running';h.api.onAudioState();assert.equal(JSON.stringify(h.posts),'[{"type":"flush"}]');
 h.api.onAudioState();assert.equal(h.posts.length,1,'running again with nothing halted: no second flush');});
test('an interrupted context is resumed too, but a hidden tab waits for visibility',()=>{
 const h=load();h.api.set('audio',h.audio);h.api.set('node',h.node);h.context.document.hidden=true;
 h.audio.state='interrupted';h.api.onAudioState();assert.equal(h.resumes(),0);
 h.context.document.hidden=false;h.api.onVisibility();assert.equal(h.resumes(),1);});
test('no resume attempt outside a live session',()=>{const h=load();h.api.set('audio',h.audio);h.api.set('phase','idle');h.audio.state='suspended';h.api.resumeAudio();assert.equal(h.resumes(),0);});
test('the statechange and visibilitychange handlers are installed',()=>{assert.match(src,/onstatechange\s*=\s*onAudioState/);assert.match(src,/addEventListener\('visibilitychange',onVisibility\)/);});

// The worklet's own message handler, called as the browser calls it (not only matched in the source).
test('a meter message with dropped samples reaches noteDropped: one warning, no failure, and the playback ack is still sent',()=>{
 const h=load();h.api.set('audio',h.audio);
 h.api.onWorkletMessage({type:'meter',mic:0,speaker:0,playedItem:'agent-1',playedMs:240,droppedSamples:480});
 assert.equal(h.warns.length,1);assert.equal(h.failed(),null);
 assert.deepEqual(h.sent.map(x=>JSON.parse(x)),[{type:'playback',item_id:'agent-1',played_ms:240}]);
 h.api.onWorkletMessage({type:'meter',mic:0,speaker:0,droppedSamples:0});assert.equal(h.warns.length,1);});
test('a pcm message is sent on while live and dropped otherwise',()=>{
 const h=load();h.api.onWorkletMessage({type:'pcm',buffer:'x'});assert.deepEqual(h.sent,['x']);
 h.api.set('phase','ending');h.api.onWorkletMessage({type:'pcm',buffer:'y'});assert.deepEqual(h.sent,['x']);});
// A halted AudioContext is visible to the person, and the notice goes when sound runs again.
test('a halt in a live session shows the sound notice (also in a hidden tab); running again hides it',()=>{
 const h=load();h.api.set('audio',h.audio);h.api.set('node',h.node);h.context.document.hidden=true;
 h.audio.state='suspended';h.api.onAudioState();
 assert.equal(h.els.soundHelp.hidden,false);assert.match(h.els.soundHelpNote.textContent,/paused sound/);assert.equal(h.resumes(),0);
 h.audio.state='running';h.api.onAudioState();assert.equal(h.els.soundHelp.hidden,true);assert.equal(h.els.soundHelpPanel.hidden,true);});
test('no sound notice for a halt outside a live session',()=>{const h=load();h.api.set('audio',h.audio);h.api.set('phase','connecting');h.audio.state='suspended';h.api.onAudioState();assert.equal(h.els.soundHelp.hidden,true);});
test('the worklet message handler is the one installed on the port',()=>{assert.match(src,/node\.port\.onmessage=e=>\{if\(token!==generation\)return;onWorkletMessage\(e\.data\);\}/);});
