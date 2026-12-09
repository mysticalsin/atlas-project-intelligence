const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const vm=require('node:vm');
const src=fs.readFileSync(__dirname+'/../src/voice-client.js','utf8');
function slice(signature){const at=src.indexOf(signature);assert.notEqual(at,-1,signature);const end=src.indexOf('\n}',at);assert.notEqual(end,-1,signature);return src.slice(at,end+2);}
function load(){
 const warns=[],posts=[];let resumes=0,failed=null;
 const audio={state:'running',sampleRate:24000,resume(){resumes++;return Promise.resolve();}};
 const context={console:{warn:m=>warns.push(m)},document:{hidden:false},Promise,Math};
 vm.createContext(context);
 vm.runInContext('let boot={provider:"workers"},audio=null,node=null,phase="live",halted=false,droppedTotal=0;function fail(m){__failed(m);}\n'
  +slice('function noteDropped(')+'\n'+slice('function resumeAudio(')+'\n'+slice('function onAudioState(')+'\n'+slice('function onVisibility(')
  +'\nthis.api={noteDropped,resumeAudio,onAudioState,onVisibility,set(k,v){eval(k+"=v")},get(k){return eval(k)}};',Object.assign(context,{__failed:m=>{failed=m;}}));
 return{api:context.api,context,audio,warns,posts,resumes:()=>resumes,failed:()=>failed,node:{port:{postMessage:m=>posts.push(m)}}};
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
