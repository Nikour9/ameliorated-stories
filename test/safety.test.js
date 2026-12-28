// Holds the script to the safety promises in the README by reading its source.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../ig-story-watchlist.user.js'), 'utf8');
const [header, body] = source.split('// ==/UserScript==');
const code = body.replace(/^\s*\/\/.*$/gm, '');
const meta = (key) => [...header.matchAll(new RegExp(`^// @${key}\\s+(.+)$`, 'gm'))].map((m) => m[1].trim());

test('makes network requests in exactly one place, and only a plain GET of Home', () => {
  assert.equal(code.match(/\bfetch\(/g).length, 1);
  assert.match(code, /await fetch\(HOME_URL, \{/);
  assert.match(code, /const HOME_URL = 'https:\/\/www\.instagram\.com\/';/);
  for (const banned of [/XMLHttpRequest/, /sendBeacon/, /WebSocket/, /EventSource/, /GM_xmlhttpRequest/, /method:/, /new Image/, /import\(/]) {
    assert.doesNotMatch(code, banned);
  }
});

test('only starts a check from a tap, a menu command or the limited automatic check', () => {
  const uses = code.split('\n').filter((line) => /\brunCheck\b/.test(line)).map((line) => line.trim());
  assert.equal(uses.length, 5, uses.join('\n'));
  assert.ok(uses.some((l) => l.startsWith('async function runCheck(')));
  assert.ok(uses.includes('if (canAutoCheck()) runCheck({ automatic: true });'));
  assert.equal(uses.filter((l) => /onclick:/.test(l)).length, 2);
  assert.ok(uses.some((l) => l === "menuCommand('Check stories now', runCheck);"));
  assert.doesNotMatch(code, /setInterval/);
});

test('automatic checks keep their limits', () => {
  assert.match(code, /const AUTO_GAP = 3 \* HOUR;/);
  assert.match(code, /const AUTO_MAX_PER_DAY = 6;/);
  assert.match(code, /const AUTO_DELAY = 5 \* 1000;/);
  assert.match(code, /return isInbox\(\) && !document\.hidden && /);
});

test('never touches cookies, tokens, navigation or unsafe HTML', () => {
  for (const banned of [/document\.cookie/, /csrf/i, /fb_dtsg/, /innerHTML/, /insertAdjacentHTML/, /\beval\(/, /new Function/,
    /unsafeWindow/, /location\.(assign|replace)/, /location(\.href)? =/, /localStorage\.setItem/]) {
    assert.doesNotMatch(code, banned);
  }
});

test('reloads only an inbox that was restored from a frozen copy', () => {
  assert.equal(code.match(/reload\(/g).length, 1);
  assert.match(code, /if \(restored && isInbox\(\)\) \{\s+location\.reload\(\);/);
  assert.match(code, /if \(!event\.persisted\) return;\s+restored = true;/);
  assert.equal(code.match(/restored = true/g).length, 1);
});

test('loads no pictures, which would show Instagram who is on the list', () => {
  for (const banned of [/['"`<]img\b/, /profile_pic/, /url\(/, /\.src\b/, /<video/]) assert.doesNotMatch(code, banned);
});

test('asks for the least access it can', () => {
  assert.deepEqual(meta('match'), ['https://www.instagram.com/*']);
  assert.deepEqual(meta('inject-into'), ['content']);
  assert.deepEqual(meta('grant').sort(), ['GM_addValueChangeListener', 'GM_getValue', 'GM_registerMenuCommand', 'GM_setValue']);
  assert.deepEqual(meta('require'), []);
  assert.deepEqual(meta('connect'), []);
});

test('installs over v1 and updates from this repo', () => {
  // Violentmonkey identifies a script by name + namespace. Changing either would leave two copies running.
  assert.deepEqual(meta('name'), ['IG Story Watchlist Add-on (for Instagram Ameliorated)']);
  assert.deepEqual(meta('namespace'), ['local.ig.story.watchlist.addon']);
  assert.equal(meta('version')[0], /const VERSION = '(.+)'/.exec(code)[1]);
  assert.match(meta('downloadURL')[0], /^https:\/\/raw\.githubusercontent\.com\/Nikour9\/ameliorated-stories\/main\/ig-story-watchlist\.user\.js$/);
});
