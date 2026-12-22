# Earn Task Bot — Telegram Bot + Mini App

ഒരു Telegram **Task & Payment Bot** — ബാലൻസ്, ടാസ്കുകൾ, ഗിഫ്റ്റ് കോഡുകൾ, Quick Pay,
UPI/Bank/Amazon/Redeem withdraw, gateway payouts, Add Fund (UPI deposit), ഒരു അഡ്മിൻ പാനൽ
(bot-നും Mini App-നും), കൂടാതെ **Mini App** (Home / Task / Pay / Gift / Profile / History / AddFund / Verify).

> **v3.0.0 (2026 update):** Mini App API പൂർണ്ണമായി പുനർനിർമ്മിച്ചു — നേരത്തെ Mini App
> വിളിച്ചിരുന്ന ~35 API-കളിൽ ഭൂരിഭാഗവും ബാക്കെൻഡിൽ ഉണ്ടായിരുന്നില്ല (404). ഇനി എല്ലാം
> പ്രവർത്തിക്കും. വിശദാംശങ്ങൾക്ക് താഴെ **Changelog** കാണുക.

## Features

- grammY bot: `/start` (custom keyboard + admin panel), force-join channels, tasks with
  photo/refer submissions & approval, gift codes, Quick Pay (with tax, whitelist, unlimited mode),
  manual + gateway + Auto-UPI + Auto-Bank withdrawals, tax slabs, broadcast, ban system,
  live fund tracker, receipts (`/receipt/:id`), admin logs.
- Mini App (Express static + API in `bot.js`):
  - **Home** — balance, payment methods, recent activity, withdraw modal, Add Fund entry
  - **Task** — list tasks, submit screenshot (base64 → forwarded to alert channel/admin
    with Approve/Reject buttons) or refer ID
  - **Pay** — Quick Pay to another user (tax-aware, admin unlimited mode)
  - **Gift** — redeem gift codes instantly
  - **Profile** — stats, linked payment methods (editable), referral link, history
  - **History** — full balance history with filters
  - **AddFund** — UPI deposit by UTR (manual approval by default; see Security)
  - **Verify** — device verification page (`verification_enabled` config)
  - **Admin** — pending withdrawals / add-funds / submissions approve-reject, users list,
    limits, gateways, toggles, customise, settings, admin management
- The bot's `/start` message and the new **`/app`** command show an **“Open Mini App”**
  Web App button (needs an HTTPS public URL — see Setup).

## Setup

Requirements: Node.js ≥ 20, a MongoDB database (e.g. Atlas free tier).

```bash
npm install
cp .env.example .env   # then edit .env
npm start              # or: npm run dev
```

### Environment variables

| Variable | Required | Description |
|---|---|---|
| `BOT_TOKEN` | ✅ | Token from [@BotFather](https://t.me/BotFather) |
| `MONGO_URI` | ✅ | MongoDB connection string |
| `ADMIN_ID` | optional | Owner Telegram user id (default built-in `8061612320`) |
| `PORT` | optional | Server port (default `3000`) |
| `MINIAPP_URL` | optional* | Public HTTPS base URL of this server, e.g. `https://your-bot.onrender.com` |
| `MINIAPP_STRICT_AUTH` | optional | `true` = require verified Telegram session on all Mini App APIs |
| `TG_ACCOUNT_ENCRYPTION_KEY` | optional | Stable secret used to encrypt owner-linked Telegram API hashes and user sessions in MongoDB. If omitted, a key is derived from `BOT_TOKEN`; set it once and keep it stable. |

\* The Mini App button only appears when a public **HTTPS** URL is known. On Render,
`RENDER_EXTERNAL_URL` is used automatically. You can also set the `miniapp_url` config
from the Mini App admin settings.

### Connect the Mini App in BotFather

1. Deploy the bot somewhere public over HTTPS (Render/Railway/VPS + domain).
2. Open [@BotFather](https://t.me/BotFather) → `/mybots` → your bot → **Bot Settings →
   Menu Button** (and/or use `/newapp`) → set the Web App URL to
   `https://YOUR-DOMAIN/miniapp`.
3. Set `MINIAPP_URL=https://YOUR-DOMAIN` in `.env` and restart — `/start` and `/app`
   will now show the Mini App button.

Mini App page URLs: `/miniapp` (home), `/miniapp/task`, `/miniapp/pay`, `/miniapp/gift`,
`/miniapp/profile`, `/miniapp/history`, `/miniapp/addfund`, `/miniapp/verify`, `/miniapp/admin`.
Health check: `/health`.

The owner-only **Telegram Account Manager** is inside the Admin Mini App under **TG Accounts**.
The private-chat `/admin` panel also shows a direct Web App button at the top, opening that tab.
Create API ID/Hash at `my.telegram.org`, save them there, then use phone + Telegram code
(and 2-Step Verification password/email code if prompted) or import a StringSession. Linked
sessions are encrypted in MongoDB and can be activated after a server restart from that tab.

## Security notes (v3.0.0)

- **Telegram initData verification** — every Mini App page now sends the signed
  `initData` (via `public/miniapp.js`); the server verifies the HMAC-SHA256 signature
  (`verifyTelegramInitData` in `bot.js`) and binds requests to that user. Admin APIs
  require an actual admin identity. Set `MINIAPP_STRICT_AUTH=true` to reject any
  request that arrives without a valid Telegram session.
- **UPI deposits are manual by default** — a submitted UTR is *not* auto-credited
  unless an admin explicitly enables `auto_upi_verify`. Duplicate UTRs (pending or
  approved) are rejected.
- **Removed leaked backend file** — `public/index.js` was an old full backend copy
  served publicly from the Mini App folder. It has been removed from `public/`
  (its Mini App APIs were ported into `bot.js`). Unused duplicate frontend files
  (`admin.js`, `verify.js`, `app.js`, `verify.css`) were also removed.
- Gateway URLs (which may contain API keys) are only returned to verified admins.
- **Telegram Account Manager** — available only to the signed-in `ADMIN_ID` owner in the Admin Mini App. Every account-manager API verifies fresh Telegram `initData`; API hashes and StringSessions are encrypted with AES-256-GCM before MongoDB storage. Set a stable `TG_ACCOUNT_ENCRYPTION_KEY` (recommended) before saving credentials; if omitted, the key is derived from `BOT_TOKEN`. Never share a Telegram login code, 2-Step Verification password, or StringSession.

## Project structure

```
bot.js            # Bot + Express server + ALL Mini App APIs (single entry point)
public/
  index.html      # Home (withdraw modal live here)
  task.html  pay.html  gift.html  profile.html  history.html
  addfund.html  verify.html  admin.html
  miniapp.js      # shared: Telegram init + signed headers on API calls
  style.css
```

## Changelog

### v3.0.0 (2026-12-21)
- **Mini App APIs restored & completed** (were missing → Mini App was broken):
  user history, profile-photo, payment-methods, update-payment, withdraw (tax slabs,
  limits, payout-channel notification), quick-pay, check-user, total-balance,
  upi-settings, upi/verify, submit-task (screenshot upload), submit-refer,
  gift/redeem, verify + verify/submit, gateways, and the full admin API set
  (pending lists, approve/reject for withdrawals/add-funds/submissions, settings,
  save-config, add/remove balance, gateway CRUD, admin list/add/remove,
  task create, broadcast).
- New **AddFund** + **Verification** models; bot UPI approve/reject now syncs AddFund.
- `/miniapp/addfund`, `/miniapp/gift`, `/miniapp/verify` routes added;
  `/miniapp/withdraw` now serves the home page (withdraw modal) instead of a missing file.
- Gift page fixed (`claimGift` was undefined; it loaded the wrong script).
- “Open Mini App” Web App button on `/start` + new `/app` command.
- initData HMAC verification + admin-gated APIs (see Security notes).
- Dependencies updated (express 4.22, grammy 1.48, mongoose 8.24, axios 1.22, dotenv 17).
- Added `.env.example`, `.gitignore`, this README; removed leaked/orphan files in `public/`.

### v2.3.1
Previous release: bot panels, gateways/Auto-UPI/Auto-Bank payouts, tax slabs, receipts.
