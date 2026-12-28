// Runs the real script in Chromium against a fake Instagram. Nothing here can reach the internet.
// Needs a browser: npx playwright-core install chromium-headless-shell (or set CHROMIUM_PATH).
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { homeHtml, reel } = require('./fixtures.js');

const SCRIPT = fs.readFileSync(path.join(__dirname, '../ig-story-watchlist.user.js'), 'utf8');
const INBOX = 'https://www.instagram.com/direct/inbox/';
const ago = (hours) => Math.floor(Date.now() / 1000 - hours * 3600);

// Stands in for Instagram Ameliorated: redirects Home and rescans the page on every change.
// Set COMPANION_SCRIPT to a downloaded copy to test against the real one.
const COMPANION = process.env.COMPANION_SCRIPT ? fs.readFileSync(process.env.COMPANION_SCRIPT, 'utf8') : `
  const go = () => { if (location.pathname === '/') location.replace('${INBOX}'); };
  go(); new MutationObserver(go).observe(document.documentElement, { childList: true, subtree: true });`;

// Violentmonkey's storage, plus an open shadow root so the tests can see inside.
const SHIM = `
  const GM_getValue = (k, d) => { const v = localStorage.getItem('gm:' + k); return v === null ? d : JSON.parse(v); };
  const GM_setValue = (k, v) => localStorage.setItem('gm:' + k, JSON.stringify(v));
  const GM_addValueChangeListener = (k, f) => addEventListener('storage', (e) => e.key === 'gm:' + k && f(k, null, null, true));
  const GM_registerMenuCommand = (name, f) => { (window.menu ||= {})[name] = f; };
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function () { return attach.call(this, { mode: 'open' }); };`;

const HEADER = '<header style="display:flex"><b style="flex:1">me</b><div id="row" style="display:flex"><div><a href="/direct/new/" style="display:block;width:24px;height:24px">+</a></div></div></header>';

let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined }); });
after(() => browser?.close());

async function open({ home = () => ({ body: homeHtml([]) }), saved = {}, header = HEADER, bg = '#fff', url = INBOX } = {}) {
  const context = await browser.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });
  context.setDefaultTimeout(10_000);
  const homeRequests = [];
  await context.route('**/*', async (route) => {
    const request = route.request();
    const { pathname, hostname } = new URL(request.url());
    if (hostname !== 'www.instagram.com') return route.abort();
    if (pathname === '/') {
      homeRequests.push({ type: request.resourceType(), method: request.method() });
      const answer = await home(homeRequests.length);
      return route.fulfill({ contentType: 'text/html', ...answer }).catch(() => {});
    }
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html><head><meta name="viewport" content="width=device-width"><script>${COMPANION}</script></head>
        <body style="margin:0;background:${bg}">${header}<main style="height:600px">chats</main><script>${SHIM}\n${SCRIPT}</script></body></html>`,
    });
  });
  await context.addInitScript((data) => {
    if (localStorage.getItem('seeded')) return;
    localStorage.setItem('seeded', '1');
    for (const [k, v] of Object.entries(data)) localStorage.setItem(`gm:${k}`, JSON.stringify(v));
  }, saved);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  return {
    page, homeRequests, errors,
    ring: page.getByRole('button', { name: /^Story watchlist/ }),
    refresh: page.getByRole('button', { name: /^Check(ing)? stories/ }),
    panel: page.locator('.panel'), badge: page.locator('.badge'), toast: page.locator('.toast'), dot: page.locator('.dot'),
    get: (key) => page.evaluate((k) => JSON.parse(localStorage.getItem(`gm:${k}`)), key),
    done: async () => { assert.deepEqual(errors, []); await context.close(); },
  };
}

const goodResult = () => ({
  at: Date.now() - 600_000, total: 9, checked: ['ana', 'ben'],
  stories: { ana: { latest: ago(1) * 1000, seen: 0 }, ben: { latest: ago(2) * 1000, seen: 0 } },
});

describe('in the browser', { concurrency: 6 }, () => {
  test('first run: guides you to add people, and accepts a pasted v1 list', async () => {
    const t = await open();
    await t.ring.tap();
    await t.panel.getByText('Add the people whose Stories').waitFor();
    assert.equal(await t.panel.getByRole('button', { name: 'Check now' }).isDisabled(), true);
    await t.page.getByRole('textbox').fill('"ana", "@Ben", ');
    await t.page.getByRole('button', { name: 'Add', exact: true }).tap();
    await t.panel.getByText('Added 2 people.').waitFor();
    assert.deepEqual(await t.get('watchlist'), ['ana', 'ben']);
    assert.equal(t.homeRequests.length, 0);
    await t.done();
  });

  test('a check stays in DMs, sends one request, and shows who is new', async () => {
    const t = await open({
      saved: { watchlist: ['ana', 'ben', 'cy'] },
      home: () => ({ body: homeHtml([reel('ana', ago(1), 0), reel('ben', ago(2), ago(1)), reel('stranger', ago(1), 0)]) }),
    });
    await t.refresh.tap();
    await t.toast.getByText('New: @ana').waitFor();
    assert.equal(await t.badge.textContent(), '1');
    assert.equal(t.page.url(), INBOX);
    assert.deepEqual(t.homeRequests, [{ type: 'fetch', method: 'GET' }]);
    await t.ring.tap();
    assert.deepEqual(await t.panel.locator('.row').allInnerTexts().then((r) => r.map((x) => x.replace(/\s+/g, ' '))),
      ['@ana New, 1h ago', '@ben Seen', '@cy No story']);
    assert.doesNotMatch(JSON.stringify(await t.get('result')), /stranger/);
    await t.done();
  });

  test('shows counts, Close Friends, muted and Stories that end soon', async () => {
    const t = await open({
      saved: { watchlist: ['ana', 'ben', 'cy'] },
      home: () => ({ body: homeHtml([
        reel('ana', ago(22.5), 0, { media_count: 3, has_besties_media: true }),
        reel('ben', ago(1), 0, { media_count: 1, muted: true }), reel('cy', ago(22.5), ago(1))]) }),
    });
    await t.refresh.tap();
    await t.badge.waitFor();
    await t.ring.tap();
    assert.deepEqual(await t.panel.locator('.row').allInnerTexts().then((r) => r.map((x) => x.replace(/\s+/g, ' '))),
      ['@ben 1 story, Muted New, 1h ago', '@ana 3 stories, Close Friends New, 22h ago Ends in 1h', '@cy Seen']);
    assert.equal(await t.panel.locator('.new.close-friends').count(), 1);
    await t.done();
  });

  test('the ring opens Stories and the rest of the row opens the profile', async () => {
    const t = await open({ saved: { watchlist: ['ana', 'ben', 'cy'], result: { ...goodResult(), checked: ['ana', 'ben', 'cy'] } } });
    await t.ring.tap();
    const story = t.panel.getByRole('link', { name: "Watch ana's Stories" });
    const profile = t.panel.getByRole('link', { name: /@ana/ });
    const [a, b] = [await story.boundingBox(), await profile.boundingBox()];
    assert.ok(a.width >= 44 && a.height >= 44, 'big enough to hit');
    assert.ok(b.x - (a.x + a.width) >= 8, 'a gap between the two');
    await profile.tap();
    await t.page.waitForURL('https://www.instagram.com/ana/');

    await t.page.goto(INBOX);
    assert.equal(await t.badge.textContent(), '2');
    await t.ring.tap();
    await story.tap();
    await t.page.waitForURL('https://www.instagram.com/stories/ana/');
    await t.page.goto(INBOX);
    assert.equal(await t.badge.textContent(), '1');

    // No Stories: the initial is just part of the profile link.
    await t.ring.tap();
    assert.equal(await t.panel.getByRole('link', { name: /Watch cy/ }).count(), 0);
    await t.panel.locator('.none .face').tap();
    await t.page.waitForURL('https://www.instagram.com/cy/');
    assert.equal(t.homeRequests.length, 0);
    await t.done();
  });

  test('ignores a ring tap when the list has only just moved', async () => {
    const t = await open({
      saved: { watchlist: ['ana', 'ben'], result: goodResult() },
      home: () => ({ body: homeHtml([reel('ana', ago(3), 0), reel('ben', ago(1), 0)]) }),
    });
    await t.ring.tap();
    // Tap the top ring in the same moment that ben takes ana's place there.
    await t.panel.evaluate((panel) => { window.guarded = new Promise((resolve) => {
      new MutationObserver((_, observer) => {
        const top = panel.querySelector('.story');
        if (!top.href.includes('/ben/')) return;
        observer.disconnect();
        const click = new MouseEvent('click', { bubbles: true, cancelable: true });
        resolve(!top.dispatchEvent(click));
      }).observe(panel, { childList: true, subtree: true });
    }); });
    await t.panel.getByRole('button', { name: 'Check now' }).tap();
    assert.equal(await t.page.evaluate(() => window.guarded), true);
    assert.equal(t.page.url(), INBOX);
    await t.page.waitForTimeout(800);
    await t.panel.getByRole('link', { name: "Watch ben's Stories" }).tap();
    await t.page.waitForURL('https://www.instagram.com/stories/ben/');
    await t.done();
  });

  test('a long list scrolls, even on a page where Ameliorated blocks scrolling', async () => {
    const t = await open({ url: 'https://www.instagram.com/dora/', saved: { watchlist: Array.from({ length: 40 }, (_, i) => `p_${i}`), result: goodResult() } });
    await t.page.evaluate(() => {
      document.body.append(document.createElement('video'));
      addEventListener('touchmove', (e) => { if (document.querySelector('video')) e.preventDefault(); }, { passive: false });
      window.menu['Open story watchlist']();
    });
    await t.panel.waitFor();
    const cdp = await t.page.context().newCDPSession(t.page);
    const touch = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y ? [{ x: 180, y }] : [] });
    await touch('touchStart', 500);
    for (let y = 480; y >= 260; y -= 20) await touch('touchMove', y);
    await touch('touchEnd');
    await t.page.waitForTimeout(300);
    assert.ok(await t.panel.evaluate((p) => p.scrollTop) > 50);
    await t.done();
  });

  test('the popup stays open when the icons find their place, then they move there', async () => {
    const t = await open({ header: '<header id="late"></header>', saved: { watchlist: ['ana'] } });
    await t.page.evaluate(() => window.menu['Open story watchlist']());
    await t.panel.waitFor();
    await t.page.evaluate((html) => { document.getElementById('late').outerHTML = html; }, HEADER);
    await t.page.waitForTimeout(800);
    assert.equal(await t.panel.isVisible(), true);
    await t.panel.getByRole('button', { name: 'Close' }).tap();
    await t.ring.waitFor();
    assert.equal(await t.page.locator('.bar.floating').count(), 0);
    await t.done();
  });

  test('a restored copy of the inbox reloads, so it cannot use old limits', async () => {
    const t = await open({ saved: { watchlist: ['ana'] } });
    await t.ring.waitFor();
    const restore = () => t.page.evaluate(() => { window.old = true; dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    await Promise.all([t.page.waitForEvent('load'), restore()]);
    assert.equal(await t.page.evaluate(() => window.old), undefined);
    // Other pages are left alone until you go to the inbox, and don't check.
    await t.page.goto('https://www.instagram.com/direct/t/123/');
    await restore();
    await t.page.evaluate(() => window.menu['Check stories now']());
    await t.toast.getByText('Refresh this page first').waitFor();
    assert.equal(t.homeRequests.length, 0);
    await Promise.all([t.page.waitForEvent('load'), t.page.evaluate((u) => history.pushState({}, '', u), INBOX)]);
    assert.equal(await t.page.evaluate(() => window.old), undefined);
    await t.done();
  });

  test('leaving during a check is not reported as a problem', async () => {
    const t = await open({ saved: { watchlist: ['ana'] }, home: () => new Promise((r) => setTimeout(r, 2000, { body: homeHtml([]) })) });
    await t.refresh.tap();
    await t.page.waitForTimeout(300);
    await t.page.goto('https://www.instagram.com/ana/');
    assert.equal(await t.get('problem'), null);
    await t.done();
  });

  test('a refusal counts even when the rest of the answer is lost', async () => {
    const t = await open({ saved: { watchlist: ['ana'] } });
    await t.page.evaluate(() => {
      window.fetch = async () => ({ ok: false, status: 429, url: 'https://www.instagram.com/', headers: new Headers(), text: () => Promise.reject(new TypeError('lost')) });
    });
    await t.refresh.tap();
    await t.toast.getByText('asked to slow down').waitFor();
    assert.ok((await t.get('gate')).lockUntil > Date.now());
    await t.done();
  });

  test('a pause always shows its reason and the way out', async () => {
    const t = await open({ saved: { watchlist: ['ana'], gate: { confirm: true } } });
    await t.page.context().setOffline(true);
    await t.refresh.tap();
    await t.panel.getByRole('button', { name: /resume checks/ }).tap();
    assert.equal((await t.get('gate')).confirm, false);
    await t.done();
  });

  test('says who has Stories when Instagram leaves out what you have seen', async () => {
    const { seen, ...unknown } = reel('ana', ago(1), 0);
    const t = await open({ saved: { watchlist: ['ana'] }, home: () => ({ body: homeHtml([unknown]) }) });
    await t.refresh.tap();
    await t.toast.getByText('Stories: @ana').waitFor();
    await t.done();
  });

  test('says when the next automatic check can happen', async () => {
    const t = await open({ saved: { watchlist: ['ana'], auto: { on: true }, gate: { last: Date.now() - 60_000 } } });
    await t.ring.tap();
    await t.panel.getByText(/Next automatic check after \d+:\d\d/).waitFor();
    await t.panel.getByRole('switch').tap();
    await t.panel.getByText('At most every 3 hours').waitFor();
    await t.done();
  });

  test('nothing is requested until you tap', async () => {
    const t = await open({ saved: { watchlist: ['ana'], result: goodResult() } });
    await t.ring.tap();
    await t.page.waitForTimeout(1500);
    assert.equal(t.homeRequests.length, 0);
    await t.done();
  });

  test('tapping again too soon explains the wait instead of asking Instagram again', async () => {
    const t = await open({ saved: { watchlist: ['ana'] } });
    await t.refresh.tap();
    await t.toast.getByText('No new stories').waitFor();
    await t.refresh.tap();
    await t.panel.getByText(/Check again in \d+s/).waitFor();
    assert.equal(t.homeRequests.length, 1);
    await t.done();
  });

  const oldResult = () => ({ ...goodResult(), at: Date.now() - 4 * 3600_000 });
  const anaIsNew = () => ({ body: homeHtml([reel('ana', ago(1), 0)]) });
  const setHidden = (page, hidden) => page.evaluate((h) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

  test('automatic checks are off until switched on', async () => {
    const t = await open({ saved: { watchlist: ['ana'], result: oldResult() } });
    await t.page.waitForTimeout(6000);
    assert.equal(t.homeRequests.length, 0);
    await t.ring.tap();
    const toggle = t.panel.getByRole('switch');
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    await toggle.tap();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal((await t.get('auto')).on, true);
    await t.done();
  });

  test('automatic: one quiet check after staying in the inbox, and none on the next refresh', async () => {
    const t = await open({ saved: { watchlist: ['ana'], auto: { on: true } }, home: anaIsNew });
    await t.page.waitForTimeout(3000);
    assert.equal(t.homeRequests.length, 0);
    await t.badge.waitFor();
    assert.equal(t.homeRequests.length, 1);
    assert.equal(await t.toast.isVisible(), false);
    await t.page.reload();
    await t.page.waitForTimeout(6000);
    assert.equal(t.homeRequests.length, 1);
    await t.done();
  });

  test('automatic: leaving early cancels it, coming back starts the wait again', async () => {
    const t = await open({ saved: { watchlist: ['ana'], auto: { on: true } }, home: anaIsNew });
    await t.ring.waitFor();
    await setHidden(t.page, true);
    await t.page.waitForTimeout(6000);
    assert.equal(t.homeRequests.length, 0);
    await setHidden(t.page, false);
    await t.badge.waitFor();
    assert.equal(t.homeRequests.length, 1);
    await t.done();
  });

  test('automatic: moving to a chat cancels it, and other pages never check', async () => {
    const t = await open({ saved: { watchlist: ['ana'], auto: { on: true } } });
    await t.ring.waitFor();
    await t.page.evaluate(() => history.pushState({}, '', '/direct/t/123/'));
    await t.page.waitForTimeout(6000);
    assert.equal(t.homeRequests.length, 0);
    await t.done();
  });

  test('automatic: trouble switches it off and the popup says so', async () => {
    const t = await open({ saved: { watchlist: ['ana'], auto: { on: true } }, home: () => ({ status: 429, body: '' }) });
    await t.dot.waitFor();
    assert.equal(await t.toast.isVisible(), false);
    await t.ring.tap();
    await t.panel.getByText('Turned off after a problem').waitFor();
    assert.equal(await t.panel.getByRole('switch').getAttribute('aria-checked'), 'false');
    await t.done();
  });

  test('a failed check keeps the last results and says what went wrong', async () => {
    const t = await open({ saved: { watchlist: ['ana', 'ben'], result: goodResult() }, home: () => ({ body: homeHtml(null) }) });
    assert.equal(await t.badge.textContent(), '2');
    await t.refresh.tap();
    await t.toast.getByText('story list was missing').waitFor();
    assert.equal(await t.badge.textContent(), '2');
    assert.equal(await t.dot.isVisible(), true);
    await t.ring.tap();
    await t.panel.getByRole('button', { name: 'Copy report' }).waitFor();
    await t.done();
  });

  test('stops when Instagram says to slow down', async () => {
    const t = await open({ saved: { watchlist: ['ana'] }, home: () => ({ status: 429, body: '' }) });
    await t.refresh.tap();
    await t.toast.getByText('asked to slow down').waitFor();
    await t.ring.tap();
    await t.panel.getByText(/Check again in (59|60) min/).waitFor();
    await t.done();
  });

  test('stops until you resume when Instagram wants account confirmation', async () => {
    const t = await open({ saved: { watchlist: ['ana'] }, home: () => ({ body: '{"routePath":"\\/challenge\\/"}' }) });
    await t.refresh.tap();
    await t.toast.getByText('confirm something').waitFor();
    await t.ring.tap();
    await t.panel.getByRole('button', { name: 'Checks are paused' }).waitFor();
    await t.panel.getByRole('button', { name: /resume checks/ }).tap();
    assert.equal((await t.get('gate')).confirm, false);
    await t.done();
  });

  test('a running check can be cancelled', async () => {
    const t = await open({ saved: { watchlist: ['ana'], result: goodResult() }, home: () => new Promise((r) => setTimeout(r, 3000, { body: '' })) });
    await t.ring.tap();
    await t.panel.getByRole('button', { name: 'Check now' }).tap();
    await t.panel.getByRole('button', { name: /tap to cancel/ }).tap();
    await t.panel.getByText(/Check again in/).waitFor();
    assert.equal(await t.badge.textContent(), '1');
    assert.equal(await t.get('problem'), null);
    await t.done();
  });

  test('opening someone\'s story clears them without a new check', async () => {
    const t = await open({ saved: { watchlist: ['ana', 'ben'], result: goodResult() } });
    await t.page.evaluate(() => history.pushState({}, '', '/stories/ana/123/'));
    await t.page.waitForFunction(() => localStorage.getItem('gm:opened')?.includes('ana'));
    await t.page.evaluate((u) => history.pushState({}, '', u), INBOX);
    await t.badge.waitFor();
    assert.equal(await t.badge.textContent(), '1');
    assert.equal(t.homeRequests.length, 0);
    await t.done();
  });

  test('removing someone can be undone, and typing survives the countdown', async () => {
    const t = await open({ saved: { watchlist: ['ana', 'ben'], gate: { starts: [Date.now() - 5000] } } });
    await t.ring.tap();
    await t.panel.getByRole('button', { name: 'Edit' }).tap();
    await t.page.getByRole('textbox').pressSequentially('carol', { delay: 300 });
    assert.equal(await t.page.getByRole('textbox').inputValue(), 'carol');
    await t.panel.getByRole('button', { name: 'Remove ana' }).tap();
    assert.deepEqual(await t.get('watchlist'), ['ben']);
    await t.panel.getByRole('button', { name: 'Undo' }).tap();
    assert.deepEqual((await t.get('watchlist')).sort(), ['ana', 'ben']);
    await t.done();
  });

  test('the popup fits the screen, follows dark mode, and closes on an outside tap or Escape', async () => {
    const t = await open({ bg: '#000', saved: { watchlist: Array.from({ length: 40 }, (_, i) => `person_${i}`), result: goodResult() } });
    await t.ring.tap();
    const box = await t.panel.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 360 && box.y >= 0 && box.y + box.height <= 740, JSON.stringify(box));
    assert.equal(await t.page.locator('.root').getAttribute('data-theme'), 'dark');
    await t.page.touchscreen.tap(5, 735);
    await t.panel.waitFor({ state: 'hidden' });
    await t.ring.tap();
    await t.page.keyboard.press('Escape');
    await t.panel.waitFor({ state: 'hidden' });
    await t.done();
  });

  test('floats when the "New message" button is gone', async () => {
    const t = await open({ header: '<header>changed</header>', saved: { watchlist: ['ana'], result: goodResult() } });
    await t.page.locator('.bar.floating').waitFor({ timeout: 9000 });
    await t.ring.tap();
    await t.panel.getByText('@ana').waitFor();
    await t.done();
  });

  test('comes back when Instagram redraws the header, then floats if it keeps happening', async () => {
    const t = await open({ saved: { watchlist: ['ana'] } });
    await t.ring.waitFor();
    for (let i = 0; i < 6; i += 1) { // five times back into the header, then it gives up on it
      await t.page.evaluate(() => { const row = document.getElementById('row'); row.replaceChildren(row.lastElementChild); });
      await t.ring.waitFor({ state: 'visible' });
    }
    await t.page.locator('.bar.floating').waitFor();
    await t.done();
  });

  test('lines up with the "New message" icon, whatever the header layout', async () => {
    const middle = async (locator) => { const box = await locator.boundingBox(); return box.y + box.height / 2; };
    for (const align of ['center', 'stretch', 'flex-start']) {
      for (const other of ['', '<i id="other" style="align-self:center;width:24px;height:40px"></i>']) { // another add-on's icon
        const t = await open({ header: `<header style="display:flex;align-items:center;height:60px"><b style="flex:1">me</b>
          <div style="display:flex;align-items:${align}">${other}<div><a href="/direct/new/" style="display:block">
          <svg id="native" width="26" height="26" style="display:block"></svg></a></div></div></header>` });
        await t.ring.waitFor();
        const icons = [t.page.locator('#native'), t.ring.locator('svg'), t.refresh.locator('svg'), ...(other ? [t.page.locator('#other')] : [])];
        for (const icon of icons) assert.ok(Math.abs(await middle(icon) - 30) <= 1, `${align} ${other}`);
        assert.equal((await t.ring.locator('svg').boundingBox()).width, 26);
        await t.done();
      }
    }
  });

  test('menu commands work on a profile, away from the inbox', async () => {
    const t = await open({ url: 'https://www.instagram.com/dora/' });
    assert.equal(await t.ring.count(), 0);
    await t.page.evaluate(() => window.menu['Add or remove this profile']());
    await t.toast.getByText('Added @dora').waitFor();
    assert.deepEqual(await t.get('watchlist'), ['dora']);
    await t.page.evaluate(() => window.menu['Open story watchlist']());
    await t.panel.getByText('@dora').waitFor();
    await t.done();
  });

  test('removes the usernames v1 left where Instagram could read them', async () => {
    const t = await open();
    await t.page.evaluate(() => { localStorage.setItem('ig_story_addon_state', '{}'); localStorage.removeItem('gm:v1Removed'); });
    await t.page.reload();
    assert.equal(await t.page.evaluate(() => localStorage.getItem('ig_story_addon_state')), null);
    await t.done();
  });
});
