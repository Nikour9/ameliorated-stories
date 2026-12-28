const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../ig-story-watchlist.user.js');
const { homeHtml, reel } = require('./fixtures.js');

const HOME = 'https://www.instagram.com/';
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;
const read = (html, watchlist = ['ana', 'ben'], extra = {}) => rules.readHome({ status: 200, url: HOME, html, ...extra }, watchlist);

test('usernames: accepts names, links, lists and pasted v1 code', () => {
  const names = (t) => rules.parseUsernames(t).names;
  assert.deepEqual(names('@Ana'), ['ana']);
  assert.deepEqual(names('ana, ben;c.d_e\nana'), ['ana', 'ben', 'c.d_e']);
  assert.deepEqual(names('https://www.instagram.com/Ana/?igsh=abc'), ['ana']);
  assert.deepEqual(names('instagram.com/stories/ben/123'), ['ben']);
  assert.deepEqual(names('https://www.instagram.com/_u/ana'), ['ana']);
  assert.deepEqual(names('https://www.instagram.com/share/BAxyz'), []);
  assert.deepEqual(names('const WATCHLIST = [\n  "ana",\n  "@ben",\n];'), ['ana', 'ben']);
});

test('usernames: rejects what cannot be a person', () => {
  const { names, rejected } = rules.parseUsernames('bad!name https://instagram.com/reels/ <b>');
  assert.deepEqual(names, []);
  assert.equal(rejected.length, 3);
});

test('paths: tells profiles and stories from Instagram pages', () => {
  assert.equal(rules.profileFromPath('/Ana/'), 'ana');
  assert.equal(rules.profileFromPath('/ana/reels/'), 'ana');
  assert.equal(rules.profileFromPath('/ana/p/123/'), null);
  assert.equal(rules.profileFromPath('/explore/'), null);
  assert.equal(rules.profileFromPath('/'), null);
  assert.equal(rules.storyOwnerFromPath('/stories/ana/123/'), 'ana');
  assert.equal(rules.storyOwnerFromPath('/stories/highlights/123/'), null);
  assert.equal(rules.storyOwnerFromPath('/ana/'), null);
});

test('home: reads the list and forgets everyone not watched', () => {
  const out = read(homeHtml([reel('Ana', 200, 100), reel('stranger', 300, 0)]));
  assert.equal(out.code, 'ok');
  assert.equal(out.total, 2);
  assert.deepEqual(out.stories, { ana: { latest: 200_000, seen: 100_000, muted: false, count: null, closeFriends: false } });
  assert.doesNotMatch(JSON.stringify(out), /stranger/);
});

test('home: reads story counts and Close Friends, and reports whether Instagram sends them', () => {
  const out = read(homeHtml([reel('ana', 200, 0, { media_count: 3, has_besties_media: true }), reel('ben', 200, 0, { media_count: 'x' })]));
  assert.equal(out.stories.ana.count, 3);
  assert.equal(out.stories.ana.closeFriends, true);
  assert.equal(out.stories.ben.count, null);
  assert.deepEqual([out.facts.counts, out.facts.closeFriends], [true, true]);
  const plain = read(homeHtml([reel('ana', 200, 0)]));
  assert.deepEqual([plain.facts.counts, plain.facts.closeFriends], [false, false]);
});

test('home: an empty list is fine, a missing one is a problem', () => {
  assert.equal(read(homeHtml([])).code, 'ok');
  assert.equal(read(homeHtml(null)).code, 'no_tray');
  assert.equal(read('<html>"xdt_api__v1__feed__reels_tray"').code, 'no_tray');
});

test('home: a list it cannot understand is a problem, not "no stories"', () => {
  assert.equal(read(homeHtml([{ someone: 'else' }])).code, 'bad_tray');
});

test('home: one stray story record elsewhere does not count as a check', () => {
  const stray = `<script type="application/json">${JSON.stringify({ feed: [reel('ana', 200, 0)] })}</script>`;
  assert.equal(read(stray).code, 'no_tray');
});

test('home: skips broken blocks and keeps looking', () => {
  const broken = '<script type="application/json">{"xdt_api__v1__feed__reels_tray": oops</script>';
  assert.equal(read(broken + homeHtml([reel('ana', 200, 0)])).code, 'ok');
});

test('home: recognises login, account confirmation and refusals', () => {
  const at = (path, status = 200) => read('', [], { url: HOME + path, status }).code;
  assert.equal(at('accounts/login/?next=%2F'), 'login');
  assert.equal(at('challenge/123/'), 'challenge');
  assert.equal(at('accounts/suspended/'), 'challenge');
  assert.equal(at('', 429), 'rate_limited');
  assert.equal(at('', 403), 'blocked');
  assert.equal(at('', 503), 'server');
  assert.equal(read('{"is_logged_out_user":true}').code, 'login');
  assert.equal(read('{"routePath":"\\/accounts\\/suspended\\/"}').code, 'challenge');
});

test('gate: one minute between checks, ten an hour', () => {
  assert.equal(rules.gateStatus({}, NOW).open, true);
  assert.equal(rules.gateStatus({ starts: [NOW - 59_000] }, NOW).reason, 'cooldown');
  assert.equal(rules.gateStatus({ starts: [NOW - 60_000] }, NOW).open, true);
  const ten = Array.from({ length: 10 }, (_, i) => NOW - (i + 2) * 5 * MIN);
  assert.equal(rules.gateStatus({ starts: ten }, NOW).reason, 'hourly');
  assert.equal(rules.gateStatus({ starts: ten }, NOW + 6 * MIN).open, true);
});

test('gate: pauses grow after refusals, respect Retry-After, and reset after a good check', () => {
  const first = rules.gateAfter({}, 'rate_limited', 0, NOW);
  assert.equal(first.lockUntil, NOW + HOUR);
  const second = rules.gateAfter(first, 'blocked', 0, NOW);
  assert.equal(second.lockUntil, NOW + 2 * HOUR);
  assert.equal(rules.gateAfter({}, 'rate_limited', 7200, NOW).lockUntil, NOW + 2 * HOUR);
  assert.equal(rules.gateAfter({ strikes: 40 }, 'blocked', 0, NOW).lockUntil, NOW + DAY);
  assert.equal(rules.gateStatus(first, NOW + HOUR - 1).reason, 'locked');
  assert.equal(rules.gateStatus(rules.gateAfter(second, 'ok', 0, NOW), NOW).open, true);
});

test('gate: account confirmation stops checks until resumed; a clock change cannot', () => {
  assert.equal(rules.gateStatus(rules.gateAfter({}, 'challenge', 0, NOW), NOW + 30 * DAY).reason, 'challenge');
  assert.equal(rules.gateStatus({ lockUntil: NOW + 400 * DAY, starts: [NOW + 5 * DAY] }, NOW).open, true);
});

test('automatic: off by default, and waits 3 hours after any check', () => {
  const on = { on: true };
  assert.equal(rules.autoDue({}, {}, null, NOW), false);
  assert.equal(rules.autoDue(on, {}, null, NOW), true);
  assert.equal(rules.autoDue(on, { last: NOW - 3 * HOUR + 1 }, null, NOW), false);
  assert.equal(rules.autoDue(on, { last: NOW - 3 * HOUR }, null, NOW), true);
  assert.equal(rules.autoDue(on, {}, { at: NOW - HOUR }, NOW), false); // checked with v2.0, which saved no "last"
  assert.equal(rules.autoDue(on, { last: NOW + DAY }, null, NOW), true); // clock changed
});

test('automatic: at most 6 a day, and never while checks are paused', () => {
  const starts = Array.from({ length: 6 }, (_, i) => NOW - (i + 1) * 3.5 * HOUR);
  assert.equal(rules.autoDue({ on: true, starts }, {}, null, NOW), false);
  assert.equal(rules.autoDue({ on: true, starts: starts.slice(1) }, {}, null, NOW), true);
  assert.equal(rules.autoDue({ on: true }, { confirm: true }, null, NOW), false);
  assert.equal(rules.autoDue({ on: true }, { lockUntil: NOW + HOUR }, null, NOW), false);
});

test('automatic: says when the next one can happen', () => {
  const next = (auto, gate, result = null) => rules.autoNextAt(auto, gate, result, NOW);
  assert.ok(next({ on: true }, {}) <= NOW);
  assert.equal(next({ on: true }, { last: NOW - HOUR }), NOW + 2 * HOUR);
  assert.equal(next({ on: true }, { lockUntil: NOW + 5 * HOUR, last: NOW - HOUR }), NOW + 5 * HOUR);
  assert.equal(next({ on: true }, { confirm: true }), null);
  const starts = Array.from({ length: 6 }, (_, i) => NOW - (i + 1) * 3.5 * HOUR);
  assert.equal(next({ on: true, starts }, {}), NOW - 21 * HOUR + DAY);
});

test('automatic: trouble turns it off, a bad connection does not', () => {
  for (const code of ['rate_limited', 'blocked', 'login', 'challenge', 'no_tray', 'bad_tray']) {
    assert.deepEqual(rules.autoAfter({ on: true, starts: [1] }, code), { on: false, starts: [1], stoppedBy: code });
  }
  for (const code of ['ok', 'network', 'timeout', 'server']) assert.equal(rules.autoAfter({ on: true }, code).on, true);
  assert.deepEqual(rules.autoAfter({}, 'login'), {});
});

test('status: covers every state, and stories expire after 24 hours', () => {
  const story = (latest, seen) => ({ latest, seen, muted: false });
  const result = {
    checked: ['new', 'seen', 'unsure', 'old', 'none', 'opened'],
    stories: {
      new: story(NOW - HOUR, 0), seen: story(NOW - HOUR, NOW - HOUR), unsure: story(NOW - HOUR, null),
      old: story(NOW - DAY, 0), opened: story(NOW - HOUR, 0),
    },
  };
  const kind = (name) => rules.storyStatus(name, { result, opened: { opened: NOW } }, NOW).kind;
  assert.deepEqual(['new', 'seen', 'unsure', 'old', 'none', 'opened', 'later'].map(kind),
    ['new', 'seen', 'has', 'none', 'none', 'opened', 'unchecked']);
  assert.equal(rules.storyStatus('new', { result: null, opened: {} }, NOW).kind, 'unchecked');
});

test('status: usernames that are also built-in property names work', () => {
  const names = ['constructor', '__proto__'];
  const kinds = (result) => names.map((n) => rules.storyStatus(n, { result: { checked: names, ...result }, opened: {} }, NOW).kind);
  assert.deepEqual(kinds({ stories: {} }), ['none', 'none']);
  const { stories } = rules.readTray(names.map((n) => reel(n, NOW / 1000 - 60, 0)), names);
  assert.deepEqual(kinds({ stories: JSON.parse(JSON.stringify(stories)) }), ['new', 'new']);
});

test('status: new people come first, most recent on top', () => {
  const result = { checked: ['a', 'b', 'c'], stories: { b: { latest: NOW - HOUR, seen: 0 }, c: { latest: NOW - MIN, seen: 0 } } };
  assert.deepEqual(rules.listStatuses(['a', 'b', 'c'], { result, opened: {} }, NOW).map((s) => s.name), ['c', 'b', 'a']);
});

test('ends soon: only in the last 3 hours', () => {
  const left = (ms) => rules.formatLeft(NOW - DAY + ms, NOW);
  assert.equal(left(3 * HOUR), null);
  assert.equal(left(3 * HOUR - 1), '2h');
  assert.equal(left(59 * MIN), '59m');
  assert.equal(left(1000), '1m');
  assert.equal(left(0), null);
});

test('times read naturally', () => {
  assert.match(rules.formatClock(NOW + DAY, NOW), / tomorrow$/);
  assert.doesNotMatch(rules.formatClock(NOW, NOW), /tomorrow/);
  assert.equal(rules.formatAgo(NOW - 59 * MIN, NOW), '59m ago');
  assert.equal(rules.formatAgo(NOW - 119 * MIN, NOW), '1h ago');
  assert.equal(rules.formatWait(42_100), '43s');
  assert.equal(rules.formatWait(HOUR), '60 min');
  assert.equal(rules.formatWait(DAY), '24 hours');
});

