// Imitates the shape of Instagram's Home page: story data inside a JSON script block.
const reel = (username, latest, seen, extra = {}) => ({ user: { username }, latest_reel_media: latest, seen, muted: false, ...extra });

function homeHtml(tray) {
  const data = tray ? { xdt_api__v1__feed__reels_tray: { tray } } : { something_else: 1 };
  const block = { require: [['ScheduledServerJS', 'handle', null, [{ __bbox: { require: [
    ['RelayPrefetchedStreamCache', 'next', [], ['adp_x', { __bbox: { complete: true, result: { data } } }]],
  ] } }]]] };
  const json = JSON.stringify(block).replace(/</g, '\\u003C');
  return `<!doctype html><html><head><script type="application/json">{"other":1}</script></head><body>
    <main>FEED</main><script type="application/json" data-sjs>${json}</script></body></html>`;
}

module.exports = { reel, homeHtml };
