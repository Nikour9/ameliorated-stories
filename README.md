# IG Story Watchlist

A small userscript that tells you, from your Instagram DMs, whether the few people you care about have new Stories. You never open the Home feed.

It is made for people who use [Instagram Ameliorated (Mobile)](https://greasyfork.org/scripts/569333-instagram-ameliorated-mobile), which sends Home straight to DMs and so hides the Stories bar. It also works without it.

## Using it

Two icons sit beside the **New message** button in your inbox:

- **Ring:** opens your watchlist. A red number shows how many people have a Story you haven't seen.
- **Refresh:** checks now. You stay in your DMs, and a short message shows the result. An orange dot means the last check failed. Open the ring to see why.

Each person in the popup has a coloured initial with a ring: bright for new Stories, green for new Close Friends Stories, grey once seen. You may also see how many Stories they have, and "Ends in 2h" when new Stories are about to disappear.

In the popup:

- **Edit** adds or removes people. You can paste a username, a profile link or a whole list.
- Tapping someone's **ring** opens their Stories. This counts as a normal view, so they can see that you watched.
- Tapping anywhere else on the row opens their profile.
- A ring ignores taps for a moment after the list moves, to help you avoid opening the wrong person's Stories.
- **Copy list** makes a backup of your watchlist.
- **Check when I open my DMs** turns on automatic checks. It is off to begin with.

With automatic checks on, opening, refreshing or coming back to your inbox can start a check after about 5 seconds, but only if the last check was at least 3 hours ago. The popup shows when the next one can happen. They are quiet: only the red number changes. They can't tell you anything while Instagram is closed.

Violentmonkey's own menu has three more commands: check now, open the watchlist, and add or remove the profile you are viewing.

## Installing

You need [Violentmonkey](https://violentmonkey.github.io/) in a recent Chromium browser. It is made for Vivaldi on Android. If your browser shows an **Allow User Scripts** switch in Violentmonkey's extension details, turn it on.

1. **Coming from v1?** Copy the names out of the `WATCHLIST` in your old script first, because installing v2 replaces it.
2. Open [the script](https://raw.githubusercontent.com/Nikour9/ameliorated-stories/main/ig-story-watchlist.user.js) and confirm the install.
3. Open your Instagram inbox, tap the ring and add people. You can paste the old `WATCHLIST` lines as they are.

Script order in Violentmonkey does not matter. Updates keep your watchlist, but uninstalling deletes it.

## How it works

Each check downloads the Home page once in the background and reads the story list inside it. The page is never displayed and its scripts never run. Only the results for people on your watchlist are kept.

## Safety

- **One request per check.** Checks are never retried.
- **Automatic checks are your choice.** They are off unless you turn them on, run only while you are looking at your inbox, and happen at most every 3 hours and 6 times a day. They don't run when your browser's data saver is on.
- **Trouble turns them off.** If Instagram refuses a check, logs you out, wants account confirmation or changes its page, automatic checks stay off until you turn them back on.
- **Limits.** At least one minute between checks, and at most 10 an hour.
- **It backs off.** If Instagram says to slow down or refuses a check, checks pause for an hour, then longer each time. If Instagram wants you to confirm something about your account, checks stop until you resume them.
- **It only reads.** It never likes, follows, messages or marks Stories as seen by itself. It never reads your cookies, and it never uses or saves the login tokens inside the page.
- **Your list stays private.** It is stored inside Violentmonkey, where Instagram's scripts can't read it, and never in this repository. The popup shows initials instead of profile pictures, because loading pictures could show Instagram who is on your list.

Tests check these rules on every change.

This is an unofficial tool, not connected to Meta. Instagram can tell a background request from a normal page visit, and automated access may be against its terms. The limits above keep use light, but no tool like this is risk-free.

## Limits

- Results are as old as your last check. Stories drop off after 24 hours, and opening someone's Stories in the same browser clears them.
- It covers Stories only, not posts, and only people you follow. Anyone else always shows "No story".
- If Instagram changes its Home page, checks will say so instead of showing "No story". Tap **Copy report** and [open an issue](https://github.com/Nikour9/ameliorated-stories/issues). The report contains no usernames.

## Development

```
npm install
npx playwright-core install chromium-headless-shell
npm test
```

`npm run test:fast` skips the browser tests. Set `COMPANION_SCRIPT` to a downloaded copy of Instagram Ameliorated to test against the real one. To release, raise the version in both the script header and `VERSION`.

## License

[GPL-3.0](LICENSE)
