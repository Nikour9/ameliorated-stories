# IG Story Watchlist Add-on

A lightweight, passive Violentmonkey userscript that adds a manual **Story Watchlist** notifier to Instagram's DMs inbox (`/direct/inbox/`). It is designed to run alongside the auto-updating [Instagram Ameliorated (Mobile)](https://greasyfork.org/) userscript without modifying or breaking it.

## Why This Exists

`Instagram Ameliorated (Mobile)` keeps Instagram distraction-free by redirecting the Home feed (`/`) straight to DMs (`/direct/inbox/`). That also hides the Stories tray. This add-on bridges the gap with a tiny floating **Stories** pill on your inbox: tap **↻** to briefly scan Instagram's own story-tray payload behind a dark shield, then automatically bounce back to DMs with a badge showing which accounts on your watchlist have unseen stories.

## Features

- **Completely separate add-on:** Leaves `Instagram Ameliorated (Mobile)` untouched so it can continue auto-updating from Greasy Fork.
- **Zero background polling:** Makes zero custom API requests, runs no background timers, and keeps zero `fetch`/`XHR` hooks active during normal browsing.
- **Manual, passive capture:** Only inspects Instagram's own story-tray JSON (`xdt_api__v1__feed__reels_tray` / `latest_reel_media`) when you explicitly tap **↻**.
- **Feed-shielded checks:** Covers the Home page with a dark overlay while checking so you never see posts or Reels.
- **Mobile-friendly & lean:** Uses the Navigation API (`window.navigation`) and a shallow `document.body` observer (no `subtree: true`) on normal pages to minimize CPU and battery usage on Android.
- **Safe links:** Tapping a username in the popup opens their profile page rather than auto-advancing through random stories.

## Requirements

- **Browser:** Any browser supporting the Navigation API (tested for **Vivaldi for Android** with extension support).
- **Userscript Manager:** [Violentmonkey](https://violentmonkey.github.io/) (MV3 builds on Chromium require **Allow User Scripts** enabled under Manage Extensions → Violentmonkey → Details).
- **Companion Script:** `Instagram Ameliorated (Mobile)` from Greasy Fork.

## Installation & Setup

1. Install the script (`ig-story-watchlist-addon.user.js`) in Violentmonkey.
2. Edit the `WATCHLIST` array near the top of the script with the usernames you want to track (case-insensitive, with or without `@`):
   ```javascript
   const WATCHLIST = [
     "friend_one",
     "friend_two",
   ];
   ```
3. In Violentmonkey's dashboard, **drag `IG Story Watchlist Add-on` ABOVE `Instagram Ameliorated (Mobile)`**. This ensures the add-on's Navigation API listener registers before the main script redirects `/` to `/direct/inbox/`.
4. Open Instagram DMs (`/direct/inbox/`). You should see a small **Stories | ↻** pill in the bottom-right corner.

## Troubleshooting

Tap **Stories** to view the status line if an orange `!` badge appears:

- **`Redirect ran before this add-on`:** Make sure this script is ordered **above** `Instagram Ameliorated (Mobile)` in Violentmonkey, and confirm **Allow User Scripts** is turned on in extension details.
- **`No story tray data detected`:** Instagram may have skipped sending the tray payload on that load or updated its JSON structure. The script automatically returns to DMs after 9 seconds so you won't get stuck on Home.
- **`This browser lacks the Navigation API`:** Update your browser to a version that supports `window.navigation`.

## Limitations & Safety Notes

- **Stories only:** Because the Home feed is ranked and paginated, new **Posts** are not reliably included in a single tray load. For regular posts from must-see accounts, use Instagram's native per-account notification bell on the mobile app.
- **Use responsibly:** This script only reads data your browser naturally loads when you tap **↻**, mimicking a normal visit to Home followed by returning to DMs. Avoid tapping **↻** rapidly back-to-back.
- **Disclaimer:** This project is an unofficial personal utility and is not affiliated with Meta or Instagram. Use at your own risk.

## License

GPL-3.0 (compatible with `Instagram Ameliorated (Mobile)`).