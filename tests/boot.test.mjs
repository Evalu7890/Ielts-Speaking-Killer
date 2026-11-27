import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../web/boot.js', import.meta.url), 'utf8');
function run(protocol, hash = '') {
  const events = new Map(), documentEvents = new Map(), buttons = new Map();
  const banner = { hidden: true }, retry = { addEventListener: (event, fn) => buttons.set(event, fn) };
  let destination, reloaded = false, ready = false;
  const context = {
    URL,
    window: { location: { protocol, hash, replace: url => { destination = url; }, reload: () => { reloaded = true; } }, addEventListener: (event, fn) => events.set(event, fn) },
    document: { getElementById: id => ready ? id === 'startup-error' ? banner : id === 'reload-page' ? retry : null : null, addEventListener: (event, fn) => documentEvents.set(event, fn) },
  };
  vm.runInNewContext(source, context);
  return { banner, events, get destination() { return destination; }, get reloaded() { return reloaded; }, ready() { ready = true; documentEvents.get('DOMContentLoaded')?.(); }, retry() { buttons.get('click')(); } };
}
const localFile = run('file:', '#history');
assert.equal(localFile.destination, 'http://localhost:8765/#history');
for (const protocol of ['http:', 'https:']) {
  const normal = run(protocol); normal.ready();
  assert.equal(normal.destination, undefined); assert.equal(normal.banner.hidden, true);
  normal.events.get('error')({ target: { id: 'unrelated-media' } }); assert.equal(normal.banner.hidden, true);
  normal.events.get('error')({ target: { id: 'app-styles' } }); assert.equal(normal.banner.hidden, false);
  normal.retry(); assert.equal(normal.reloaded, true);
}
const earlyFailure = run('http:');
earlyFailure.events.get('error')({ target: { id: 'app-entry' } }); earlyFailure.ready();
assert.equal(earlyFailure.banner.hidden, false);
console.log('PASS: local-file entry redirects to the app, HTTP entry stays in place, failed styles/modules show a retry message, including early failures.');
