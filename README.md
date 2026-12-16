# Reel Poster

A small desktop app (Electron) that posts a video to many accounts on Instagram (Reels), TikTok, X,
Bluesky and Truth Social.

**Staggering:** if a post goes to several accounts on the *same* platform, the accounts are shuffled and
each one waits a random 30–60 minutes (you can change the range in Settings) after the one before it.
Different platforms post in parallel. Posts you queue later wait behind posts already queued on the same
platform. The app has to be running for scheduled posts to go out. If you close the window while posts are
queued, it keeps running in the tray, and launching it again brings the window back. If the app was off when
posts were due, it posts them when it restarts and keeps the gaps between them.

```bash
npm install
npm start          # run
npm test           # scheduler + platform-flow tests (no network)
npm run dist       # build an AppImage into dist/
```

Data is stored in `~/.config/reel-poster/`. Tokens and secrets are in `secrets.json`, encrypted with your
OS keychain when one is available.

## Platform setup

All of these use the platforms' own APIs, so each one needs some one-time setup on the platform's
developer site.

| Platform | What you need | How accounts are added |
|---|---|---|
| **Instagram** | A Meta app that uses *Facebook Login for Business*. Each IG account must be **Business/Creator** and linked to a **Facebook Page**. Meta only lets Facebook Login apps upload local video files. | Paste a user token (from the Graph API Explorer) with `instagram_basic, instagram_content_publish, pages_show_list, pages_read_engagement, business_management`. Every IG account linked to your Pages is imported. If you set the App ID and Secret in Settings, the tokens become long-lived Page tokens that don't expire. |
| **TikTok** | A developer app with **Login Kit (Desktop)** and **Content Posting API → Direct Post**, plus the scopes `user.info.basic, video.publish, video.upload`. Register the redirect URI shown in Settings. | Click "Connect" to authorize in your browser. To add another account, sign in to it in the browser first. **Until TikTok audits your app, posts can only be private (SELF_ONLY).** |
| **X** | A project/app at developer.x.com with OAuth 2.0 enabled, *Read and write* permission, and the callback URI from Settings. Posting with media needs a paid API plan or credits. | Click "Connect". To add another account, switch to it on x.com first. |
| **Bluesky** | Nothing to set up. | Your handle and an **app password**. |
| **Truth Social** | There's no official API. The app uses Truth Social's Mastodon-compatible endpoints with your own account's access token, which you copy from the browser dev tools. This is unofficial: Truth Social may block it or change it at any time. It also works with any Mastodon server. | Server URL + token. |

## Limits worth knowing

- Instagram allows 100 API-published posts per account per rolling 24 h. Reels must be 3 s–15 min and ≤ 300 MB.
- X allows 280 characters (you can set a separate X caption). Bluesky allows 300 characters and videos ≤ 3 min / 100 MB.
- TikTok's maximum duration and privacy options depend on the account. Use "Test" on an account to see them.
- If a post fails it is not retried automatically, so you never get a double post. Press **Retry** in the Queue
  and it is re-queued with a fresh gap.

## Website

`docs/` is the app's public site (homepage, terms of service, privacy policy), served by GitHub Pages
at https://paul-lupu.github.io/reel-poster/. TikTok's URL verification file also goes in `docs/`.
