# Spade Haven — online Spades (Vite + React + TypeScript)

A complete Spades game with a marketing landing page, installable web app (Windows, macOS, iPad), and native Android/iOS shells (Capacitor) for Google Play and the App Store.

## What's inside

| Area | Features |
|---|---|
| Landing page (`/`) | Hero, Play-in-browser, Google Play / App Store buttons, install button, features, game modes, weekly leaders, platforms, rules |
| Sign-in | Facebook / Google Play Games buttons (local profile until you add keys), Continue as guest, name + avatar |
| Lobby | Coins + store, BUY COINS, level/XP, VIP carousel, +100 coins (rewarded-ad slot), VIP Club, **Play Now**, **Online Lobby**, **Private Game**, Leaders, Trophy, daily bonus wheel, Gifts, Friends, Settings |
| Game modes | **Solo** (4 players, each for themselves) and **Partners** (2 v 2) |
| Tables | City tiers by bet (New York → Monaco), bet slider, game-ending min/max points, prize per winner, filters by room type and points |
| Gameplay | Full rules: bidding 1–13 and Nil, follow suit, spades breaking, trick winner, 10 bags = −100, nil ±100, game-end at max/min points, round summary, victory/defeat, prize payout, XP |
| Bots | Bid estimation, nil protection, covering partner's nil, ducking bags — fill any empty seat |
| Chat | Table chat with quick phrases, emoji, free text, speech bubbles on seats, bots that reply; gifts you can send to players |
| Leaderboard | Global / Friends / Haven’s Fame, rank rewards (50K, 25K, 10K, …), countdown to week end, last-week results + reward claim |
| Multiplayer | WebSocket server: quick-match public tables, live table list, private tables with 5-letter invite codes, server-side rules, turn timer (auto-play on timeout), disconnected players replaced by bots |
| Offline | Everything except online/private multiplayer works offline against bots (service worker caches the app) |

## Run it

```bash
npm install
npm run server      # multiplayer server on :8787 (ws path /ws)
npm run dev         # app on http://localhost:5173 (proxies /ws to :8787)
```

Open `http://localhost:5173/` for the landing page or `/#/play` to jump into the game. Without the server, the game runs in offline mode with bots.

Other scripts:

- `npm run build` — type-check and build to `dist/`
- `npm run sim` — plays 4,000 bot games to check the engine
- `npm run icons` — re-render the PNG app icons from `public/icons/icon.svg` (needs Playwright Chromium)

## Project layout

```
shared/        engine.ts (rules + scoring), bot.ts (AI), runtime.ts (a live table: bots, timers, chat), protocol.ts
server/        index.ts — WebSocket server + static hosting of dist/
src/screens/   Landing, Login, Lobby, OnlineLobby, Table, modals (leaderboard, store, VIP, gifts, friends, trophies, settings, create table, private game)
src/lib/       profile (wallet, XP, stats, leaderboard), controller (local vs online table), net, sound
public/        manifest.webmanifest, sw.js, icons
android/ ios/  Capacitor native projects
```

The same `shared/` engine runs in the browser (offline play) and on the server (online play), so rules are identical everywhere.

## Running free ($0) on Render

The live service runs on Render's free plan with two settings:

- `KEEP_AWAKE=1` makes the server visit its own `/health` page every 10 minutes, so Render never puts it to sleep. One service running all month fits inside Render's 750 free hours.
- `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` store the leaderboard, Haven’s Fame and purchases in a free Upstash Redis database, so restarts don't wipe them. Without these two settings the server saves to files in `DATA_DIR`, which is fine on your own computer or with a paid Render disk.

Free-plan limit: Render still restarts free services now and then, and on every deploy. Games in progress at that moment are interrupted, but saved data is kept.

## Put it on a website

**Full version (multiplayer + private tables): Render, one click.** Push this folder to a GitHub repo, then in Render choose *New → Blueprint* and pick the repo. `render.yaml` + `Dockerfile` build the site and start the server on one URL. Add your own domain under *Settings → Custom Domains*.

**Static version (vs computer players): Vercel or Netlify.** Import the repo; `vercel.json` sets the build. Set `VITE_SERVER_URL=wss://<your-render-app>.onrender.com/ws` in the project's environment variables to switch on multiplayer from the Render server, or `VITE_OFFLINE=1` for bots only. Vercel can't run the websocket server itself.

## Deploy the web version (Windows, MacBook, iPad)

1. `npm run build`
2. Run the server on any Node 18+ host (Render, Railway, Fly.io, a VPS): `PORT=8787 npm run server`. It serves `dist/` and the websocket on the same origin, so no extra config is needed. Put it behind HTTPS (required for installing the app).
3. Players open your URL and install it:
   - **Windows / MacBook (Chrome or Edge):** the install icon in the address bar, or *Settings → Install app* in the game. Safari on Mac: *File → Add to Dock*.
   - **iPad / iPhone (Safari):** *Share → Add to Home Screen*. It opens full-screen in landscape.
   - **Android (Chrome):** *Install app*.

If you host the web build somewhere else (e.g. Netlify) and the server separately, set `VITE_SERVER_URL=wss://your-server/ws` in `.env` before building.

## Google Play (Android)

Every push to `main` builds the Android app on GitHub (Actions → **Android app**):

- **spade-haven-android** — a test APK you can install straight onto a phone.
- **spade-haven-play-bundle** — the signed `.aab` to upload to the Play Console. It is built once these four repository secrets exist (GitHub → Settings → Secrets and variables → Actions → New repository secret): `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. Keep the upload key file safe — Play App Signing lets you reset a lost upload key, but it takes a support request.

The version code is GitHub's build number, so each new bundle can be uploaded as an update.

**Purchases in the app:** Google requires Google Play Billing for coins, Chat Passes and VIP inside an Android app, so buying is switched off in the app build (the store shows "coming soon"; free coins still work). Once the Play developer account exists and the products are created in the Play Console, connect Google Play Billing (for example with RevenueCat) and turn the store back on.

Publishing checklist: Google Play developer account ($25 one-time) → create the app (package `com.spadehaven.app`) → enroll in Play App Signing → upload the `.aab` to Internal / Closed testing → store listing, privacy policy `https://play.sedigitaltransformation.com/#privacy`, content rating (simulated gambling with virtual coins, 18+), data safety → production. New personal accounts may need a closed test with 12+ testers for 14 days first.

## Apple App Store (iPhone / iPad)

Requirements: a Mac with Xcode, an Apple Developer account ($99/year).

```bash
npm run cap:ios                 # builds, syncs and opens Xcode
```

1. In Xcode select the *App* target → *Signing & Capabilities* → choose your team; set the bundle id to match `appId`.
2. Generate icons (`npx @capacitor/assets generate --ios`).
3. *Product → Archive* → *Distribute App* → App Store Connect.
4. In App Store Connect add screenshots (iPhone and iPad), description, age rating, then submit for review.

Landscape-only and full-screen are set in `ios/App/App/Info.plist`.

## Privacy Policy and Terms

The site has a Privacy Policy (`#privacy`) and Terms of Service (`#terms`), linked from the landing-page footer and from Settings. Before you publish to Google Play or the App Store, add two environment variables in Render so the pages show who runs the game and how to reach you:

- `VITE_OPERATOR_NAME` — your name or business name (default: SE Digital Transformation)
- `VITE_SUPPORT_EMAIL` — the email players should use for help and data-deletion requests (default: spades@sedigitaltransformation.com)

Then redeploy. The text is a sensible starting point, not legal advice — have it reviewed for your country. The store listings ask for the privacy page URL: `https://play.sedigitaltransformation.com/#privacy`.

## Computer players with pictures

`shared/botphotos.ts` lists computer players who have a real picture. Put a square picture (about 360×360, `.webp` or `.jpg`) in `public/brand/bots/`, add a line with an id (`b3`, `b4`, …), a name and the file path, and redeploy. When a computer player sits down at a table there is an 80% chance it is one of these (while any are free); otherwise it is one of the drawn portraits.

## Avatars and profile photos

Players pick from 24 illustrated people (computer players always use one of these, with the matching name) or 24 animals and characters, or tap **Use my photo**. Photos are cropped and shrunk to a small 160×160 JPEG in the browser, then stored on the server (`/api/photo`, max 10 uploads per hour per address) and shown to the other players. Uploaded photos are not reviewed automatically — if you want to vet them, add a moderation service before going big.

## Table & card themes

Eight themes unlock as players level up: Royal Purple (1), Emerald (2), Ocean (4), Ruby (6), Sunset (9), Neon Night (12), Royal Gold (16) and Prism (20). Each changes the felt, rim, panels, card faces and card backs. Ocean, Sunset, Neon Night and Prism use four-color decks. Players switch themes in Settings or at the table (Menu → Table & cards). Players get the newest unlocked theme automatically until they choose one themselves, and a message announces each new unlock. Themes are defined in `src/lib/themes.ts`.

## How a game runs

1. When all four seats are filled the table counts down **10 seconds** ("Game will start in …"), then deals.
2. Cards arrive face down. On your turn choose **See cards** (then pick a bid 0–13, 0 = Nil) or **Bid Blind Nil** without looking (±200). The server keeps your cards hidden until you choose, so a blind nil really is blind.
3. After each hand the **Round** screen shows Team Red vs Team Blue: bids, books made, bags, nil bonuses, round points, 10-bag penalties and totals. The next hand starts when everyone taps **Continue** (or after 15 seconds).

## Online Lobby

The Online Lobby lists only public tables that have at least one real person at them, updated every few seconds. Waiting tables show who is sitting where and a green **PLAY** button for the free seat; games under way are marked **LIVE**. When nobody is playing, the lobby is empty apart from **Create table**. Each city has its own table colours and ring.

## Waiting for real players

Every seat on a public table gets its own countdown. When someone opens a table, player 2 has **12 seconds** to join; if no real person takes the seat, a computer player sits down and a shorter **6-second** countdown starts for player 3, then again for player 4, so an empty table is full in about 24 seconds. A real player joining also starts a fresh countdown for the next seat. The table shows "Waiting for player N · a computer player joins in Xs". Anyone seated can tap **Start now** to fill all empty seats at once. Each table runs its own timers. Change the length with the `FILL_MS` environment variable in Render (milliseconds, default `12000`; later seats use half of it, at least 2.5 s). Private tables never add computer players on their own — the host decides.

## Computer player skill

Computer players play at **expert** skill at tables with a bet of 100,000 coins or more, **high** skill from 50,000, and **medium** skill at smaller tables (they misjudge some bids and make the odd loose play). Expert players count the cards already played and, before each card, try every legal card against many possible deals of the cards still unseen, playing the rest of the round out each time and choosing the best average result. In testing, expert players win about 60% of games against high-skill ones, and high-skill players win about 64% against medium ones. Change the thresholds with `HIGH_SKILL_BET` and `EXPERT_SKILL_BET` in `shared/bot.ts`.

## Turn timer and inactivity

- Players have **15 seconds** to bid and **12 seconds** to play a card, at online tables and against computer players. A green ring and a countdown show the time left.
- When time runs out, the game bids or plays for them based on their cards, and shows a warning ("1/3").
- After **3 missed turns in the same game** (they don't need to be in a row) the player is disconnected from the table. A computer player takes the seat and the bet is lost. The count starts fresh with each new game.
- To change these on the server, set `TURN_MS` (milliseconds) and `MAX_MISSED_TURNS` in Render → Environment. For games against computer players, change `TURN_MS` and `MAX_MISSED` in `src/lib/controller.ts`.

## Sign-in (email, Google, Facebook)

Players can sign out and sign back in on any phone or computer and keep their coins, level and stats:

- **Email + password** — works now, no setup. Passwords are stored as scrypt hashes; accounts and progress are saved in Upstash. Guests can turn their guest into an account from **Settings → Save your progress** and keep everything.
- **Google** — create an OAuth client: Google Cloud Console → APIs & Services → Credentials → Create credentials → OAuth client ID → *Web application*, add `https://play.sedigitaltransformation.com` under *Authorized JavaScript origins*. Put the client ID in Render as `GOOGLE_CLIENT_ID`. The Google button appears on the sign-in screen automatically (website; Google doesn't allow its button inside Android app web views).
- **Facebook** — developers.facebook.com → Create app → *Authenticate and request data from users with Facebook Login*, add the website `https://play.sedigitaltransformation.com/`, then put `FACEBOOK_APP_ID` and `FACEBOOK_APP_SECRET` in Render. The button stays hidden from players until Meta business verification is done and you add `FACEBOOK_PUBLIC=1` in Render; you and testers can still use it any time at `https://play.sedigitaltransformation.com/?fb=1`. Switch the app to *Live* when ready.
- **Instagram** — Meta no longer offers Instagram sign-in for other apps; Facebook Login covers the same accounts.

Not yet included: "forgot password" emails (needs an email-sending service such as Resend).

## Guest accounts

"Continue as guest" gives each new guest an automatic, permanent name such as **Guest48213**. Guest names can't be changed.

- The guest is remembered on that device, even after "Sign out". The sign-in screen then shows **Continue as Guest48213**, and coins, level, stats and trophies are all still there.
- Progress is saved to the server automatically (in Upstash), a few seconds after each change.
- Settings shows a **guest code** (like `K7QM-4XPT`). Entering it under "Have a guest code?" on another phone or computer continues the same guest there.
- Leaderboard entries and table seats always use the guest's permanent name.

## Spade Bot (help chat)

A free, built-in help bot answers players' questions about rules, bidding, Nil, bags, scoring, private tables, coins, the Chat Pass, gifts, VIP, the leaderboard, accounts and installing the app. Players open it from the **?** button in the lobby, the **Ask Spade Bot** button in the table menu, or the "Questions? Ask Spade Bot" button on the landing page. Some answers include buttons that open the store or the full rules.

- Answers and keywords live in `src/lib/helpbot.ts`. To add a topic, copy an entry and change its `keys` and `answer`.
- `npx tsx scripts/test-helpbot.ts` checks that sample questions reach the right answer.
- Set `VITE_SUPPORT_EMAIL` (for example in Render → Environment) to show your support address in the bot's answers.

## Payments (coins and Chat Pass)

What players can buy is listed in `shared/products.ts`:

| Product | Price |
|---|---|
| 25,000 / 150,000 / 400,000 / 1M / 3M / 8M coins | $0.99 / $4.99 / $9.99 / $19.99 / $49.99 / $99.99 |
| Chat Pass: 1 day / 30 days / lifetime | $0.99 / $2.99 / $9.99 |
| VIP Club: 30 days / 90 days / 180 days | $1.99 / $3.99 / $6.99 |

- **Quick phrases and emoji are free; typed messages are paid.** Everyone can send the preset phrases (Hello, Good luck, Faster please…) and emoji, read chat and send gifts. Typing your own message needs a Chat Pass (VIP includes it). The server checks this too — the free list lives in `shared/chat.ts`. Players can switch other people's chat off with the CHAT switch.
- **Buying coins when short.** Whenever a player picks a table they can't afford, the store opens and says how many coins they're missing. It also shows a "Running low on coins" bar in the lobby and a "Buy coins to play again" button after a game.

**Taking real payments on the website (Stripe)**

1. Create a Stripe account at https://dashboard.stripe.com.
2. On your server (for example Render → *Environment*), set `STRIPE_SECRET_KEY` to your secret key (`sk_live_…`, or `sk_test_…` to try it with test cards). A restricted key (`rk_…`) with **Checkout Sessions: Write** permission also works and is safer.
3. Redeploy. Until a key is set, nothing can be bought on the live site (the Buy buttons say purchases are not available yet). With it, the store and VIP Club use Stripe Checkout. When the player comes back from paying, the server asks Stripe whether that checkout was paid, checks the amount, and delivers it once. Chat Pass and VIP are checked on the server, so they can't be unlocked by editing the browser.
4. Optional backup (delivers a purchase even if the player closes the page before coming back): *Developers → Webhooks → Add endpoint*, URL `https://YOUR-SITE/api/stripe-webhook`, event `checkout.session.completed`, then set `STRIPE_WEBHOOK_SECRET` to its signing secret (`whsec_…`). If both Stripe and PayPal keys are set, Stripe is used.

### PayPal (alternative to Stripe)

1. Open a free PayPal Business account, then go to https://developer.paypal.com → Apps & Credentials → **Live** → Create App.
2. Copy the app's **Client ID** and **Secret** into the Render service's Environment as `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET`, then Save and deploy.
3. To try it with fake money first, use the **Sandbox** tab's keys instead and add `PAYPAL_ENV=sandbox`; remove it (and switch to the Live keys) when you're ready.

No webhook is needed: after the player approves on PayPal, the server takes the payment itself, checks the amount, and delivers the item once. If both PayPal and Stripe are set, PayPal is used.

Purchases are stored in `DATA_DIR/purchases.json` next to the leaderboard, so keep the Render disk from `render.yaml`.

## Turning the demo hooks into production features

These are wired up in the UI but use placeholders until you add your own accounts and keys:

- **Sign-in**: the Facebook and Google Play Games buttons create a local profile. For real accounts, add Firebase Authentication (web) or `@capacitor-firebase/authentication` (native), then send the verified user id in the server `hello` message.
- **Payments in the phone apps**: Apple and Google require their own billing for coins and Chat Passes inside apps. Use Google Play Billing and StoreKit, for example through RevenueCat (`@revenuecat/purchases-capacitor`). Until then buying is switched off in the apps.
- **Rewarded ads**: the “+100 coins AD” slot is a 5-second placeholder. Use `@capacitor-community/admob` on mobile.
- **Losses on the boards**: when a real player loses a game their bet comes off both the weekly Global total and the all-time (Haven’s Fame) total; leaving or dropping out of a game in progress does the same. Winners are credited the full prize they collect (for example 90,000 for a 50,000 partners game), losers lose their bet. Totals never go below zero: a player who has lost more than they won stays on the board showing 0 and climbs again with their next wins (weekly rewards and the Haven’s Fame champion only go to players above 0). Games against computers are reported by the player's device (`/api/report`, `lost: true`), games at online tables are settled by the server.
- **Wallet security**: coins, XP and stats are stored on the device (`src/lib/profile.ts`). Before launch, move the wallet and leaderboard into a database on the server (for example Postgres or Firestore), and settle bets and prizes there. That way players can't edit their own balance.
- **Store policy**: coins are virtual and can't be cashed out. Google Play and Apple treat purchasable coins for card games as “simulated gambling”, so you'll need the matching age rating (17+ on iOS, an IARC rating on Play). Real-money tournaments like Skillz's need gambling licenses and a different integration.

## Rules implemented

- Partners: bids are combined. A side that makes its bid gets 10 × bid, plus 1 point for each overtrick (bag). A side that misses gets −10 × bid.
- Nil: +100 if that player takes no tricks, −100 if they take any. A failed nil's tricks still count toward the partner's bid.
- Every 10 bags costs 100 points.
- Spades can't be led until they're broken, unless you hold only spades.
- The game ends when any side reaches the max points or drops to the min points. The highest score wins, and a tie plays another round.
- Prize: Partners winners get 1.8× the bet each. The Solo winner gets 3× the bet. VIP adds 10%.

Live site: https://play.sedigitaltransformation.com

## Forgot password (email)

The sign-in screen has a "Forgot password?" link. It emails the player a link (valid for 30 minutes, works once). To turn it on, set ONE email service in the server's environment:

- **Resend** (resend.com): `RESEND_API_KEY`, or **Brevo** (brevo.com): `BREVO_API_KEY`
- `MAIL_FROM`, for example `Spade Haven <noreply@yourdomain.com>`. The address or domain must be verified with that service.
- Optional: `PUBLIC_URL` (the site address used in the link; defaults to Render's own address).

Without these, the link says reset isn't set up yet. For testing on your own computer, `MAIL_DEBUG=1` prints the email in the server log.

## Invite friends (referral rewards) and sharing
- **INVITE** chip in the lobby opens the invite screen: the player's own link (`/?ref=CODE`), buttons for the phone's share sheet, WhatsApp, Facebook, text message and email, and a count of friends joined.
- A friend who opens the link and plays their first game earns both players coins: 15,000 for the inviter, 10,000 for the friend plus 7 free Chat Pass days for the inviter for each friend (`INVITER_COINS` / `FRIEND_COINS` / `INVITER_CHAT_DAYS` in `server/referrals.ts`).
- Limits: one reward per new player, never your own code, 20 rewarded invites per player, 5 rewards per network per day, and the friend's account must be under a week old. Rewards are held on the server (`referrals` record) until each device collects them.
- Link previews (Messenger, WhatsApp, Facebook, X) use the tags in `index.html` and `public/og-image.png`. Search tags: title, description, canonical link, structured data, `robots.txt` and `sitemap.xml`. When the game moves to its own domain, replace `spade-haven.onrender.com` in `index.html`, `public/robots.txt` and `public/sitemap.xml`.

## Owner-only players list
`/admin` lists the players who signed up with an email (name, sign-in type, email, join date) and downloads them as a spreadsheet (CSV). It is locked by the `ADMIN_KEY` environment variable (16+ characters, set in Render, never in the code); without it the page and its `/api/admin/users` address answer "not found". Five wrong keys from one address lock that address out for 15 minutes. Passwords, secret keys and guest restore codes are never included. Use the list only to run the game and support players, and keep it private.
**Chat moderation:** typed chat passes through a foul-language filter (`server/profanity.ts`): bad words are starred out and the sender is warned. Three offences within 10 minutes turn that player's chat off automatically (they can still play) and add a "Foul language" report. The owner can also **Turn off chat** / **Give chat back** for anyone from Players, Find a player or Reports, and the **Chat off** tab lists everyone muted.

**Names and suspended browsers:** player names go through the same foul-language filter (a Google or Facebook name that fails becomes Player plus digits). Suspending an account also blocks its browser (a random `sh_dev` cookie) from making a new guest or email account, and a brand-new Google/Facebook account from it; existing accounts and sign-ins on that browser still work, and the block lifts when the owner lets the player back in. Clearing cookies or using another device gets around it, so it is a speed bump, not a wall.

**Account deletion and backups:** a player can delete their own account from Settings (open “Table & cards, guest code and more”, then “Delete my account”, and type DELETE). It removes the account, email login, guest code, name, friends, picture, leaderboard entries and chat mute; payment records, reports and suspensions are kept. The owner page has a **Download backup** button (`GET /api/admin/backup`, owner key needed): one JSON file with every stored record except profile photos (add `&photos=1` for those). It contains password hashes and account keys, so keep it private.

The same page lets the owner **suspend** a cheater (the account and its email can no longer sign in, connect to tables or sync progress; anyone playing is disconnected at once and sees "Account suspended"), **wipe winnings** (takes a player off the Global ranking and the Haven’s Fame), let a player back in, and read **reports** that players send from the player card ("⚑ REPORT PLAYER"). Coins are kept on each player's device, so they are not wiped.

