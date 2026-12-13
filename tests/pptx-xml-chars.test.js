'use strict';
// The pptx writer must drop the same characters XML 1.0 forbids as the docx writer (cursor #155): C0 controls other
// than tab, line feed and carriage return, and the noncharacters U+FFFE and U+FFFF. Otherwise PowerPoint refuses the file.
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../src/pptx.js');

function entries(bytes) { // stored zip: read local file headers
  const out = {}; let i = 0; const b = Buffer.from(bytes);
  while (b.readUInt32LE(i) === 0x04034b50) {
    const size = b.readUInt32LE(i + 18), nameLen = b.readUInt16LE(i + 26), extra = b.readUInt16LE(i + 28);
    const name = b.toString('utf8', i + 30, i + 30 + nameLen), start = i + 30 + nameLen + extra;
    out[name] = b.toString('utf8', start, start + size); i = start + size;
  }
  return out;
}

test('noncharacters and C0 controls never reach the slide XML; tabs, new lines and ordinary text stay', () => {
  const bad = 'Queue￾ rewrite￿\u0001\u000B done';
  const bytes = P.build({ title: bad, subtitle: bad, summary: 'Tab\there', sections: [{ heading: bad, bullets: [{ text: bad, kind: 'fact' }] }], facts: {}, reference: { title: bad, revision: 1 } });
  const files = entries(bytes);
  for (const [name, xml] of Object.entries(files)) {
    assert.equal(/[￾￿\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(xml), false, name);
  }
  assert.match(files['ppt/slides/slide1.xml'], /Queue rewrite done/);
  assert.match(files['ppt/slides/slide1.xml'], /Tab\there/);
});
