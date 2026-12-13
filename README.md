# NSFW Guard Bot (VPS edition)

Telegram group moderation bot. Runs on your own VPS with **Node.js + ffmpeg**, so videos and GIFs
are really split into frames (not just a thumbnail).

## What it checks

| Content | How it is checked |
|---|---|
| Photo | image sent to the moderation API |
| Text / caption | text sent to the moderation API |
| Static sticker | the sticker image |
| Animated sticker (.tgs) | rendered to frames with rlottie (up to `MAX_FRAMES`) |
| Video sticker (.webm) | split into frames with ffmpeg |
| GIF / video / video note | split into frames with ffmpeg (up to `MAX_FRAMES`, spread evenly over the clip) |
| Custom emoji | looked up with `getCustomEmojiStickers`, then checked like stickers (`EMOJI_FRAMES` frames) |
| New member profile photo | up to `PROFILE_PHOTOS` photos; flagged members are restricted and the group owner gets Approve / Reject buttons |
| Edited messages | every edit is checked again (`edited_message`), with duplicate protection |
| Location / live location | deleted, sender warned (`/location on\|off`, `LOCATION_WHITELIST`) |
| Links | adult sites + your blacklist (`/link`, `/blacklist`) |
| Mentions | too many mentions / blocked usernames (`/mention`, off by default) |

NSFW = OpenAI `omni-moderation-latest` returns `sexual` or `sexual/minors` (the endpoint is free to call).
When NSFW is found: message deleted, sender muted (`MUTE_SECONDS`, default 24 h), warning with Unmute / Ban buttons for the group owner.

## Install on an Ubuntu / Debian VPS

```bash
unzip nsfw-guard-bot.zip && cd nsfw-guard-bot
sudo bash deploy/install.sh          # ffmpeg, python+rlottie, Node 22, systemd service
nano .env                            # BOT_TOKEN, OPENAI_API_KEY, BOT_OWNER_ID
npm run check                        # every line should show a tick
sudo systemctl start nsfw-guard
sudo journalctl -u nsfw-guard -f     # live logs
```

### Or with Docker

```bash
cp .env.example .env && nano .env
docker compose up -d --build
docker compose logs -f
```

## Telegram setup

1. Add the bot to your group as **admin** with **Delete messages** and **Ban users** permissions
   (admin is also needed to receive `chat_member` join updates).
2. Group owner / admins use the commands below. `BOT_OWNER_ID` can use `/stats` and `/broadcast`.

### Moving from TGCloud

Telegram allows only one way of receiving updates. When this bot starts it calls `deleteWebhook`,
which switches TGCloud's handlers off for this bot. Do not run both at the same time.

## Commands

| Command | Who | What |
|---|---|---|
| `/location on\|off` | group admin | location moderation |
| `/link on\|off` | group admin | adult / blacklisted link moderation (default on) |
| `/blacklist add\|del\|list <domain>` | group admin | your blocked domains |
| `/mention on\|off`, `/mention limit N`, `/mention block\|unblock @name` | group admin | mention moderation (default off, limit 5) |
| `/stop`, `/start` | group owner | pause / resume moderation in the group |
| `/help` | anyone | list of features |
| `/stats`, `/broadcast` | bot owner | statistics / broadcast |

Group admins are exempt from link and mention rules. NSFW rules apply to everyone.

## Settings (`.env`)

See `.env.example`. The important ones:

* `MAX_FRAMES` (8): frames checked per video / GIF / animated sticker. More = safer but slower.
* `STRICT_MODE` (false): `true` deletes media that could **not** be fully checked.
* `NOTIFY_PARTIAL` (true): tell the group when only a preview frame could be checked.

## Honest limits

* **Frames, not every frame.** Frames are spread evenly over the clip. A single NSFW frame
  that falls between two sampled frames can slip through. Raise `MAX_FRAMES` to reduce that.
* **20 MB file limit.** The Telegram cloud Bot API cannot download bigger files. For those the bot checks Telegram's
  preview frame only and says so (or deletes them with `STRICT_MODE=true`).
* **Animated profile photos (video avatars)** are not exposed by the Bot API. Only the still photo is checked.
* **Animated stickers need `rlottie-python`** (installed by `install.sh` / Docker). If rendering fails, the bot falls back to the
  preview frame. Run `npm run check` to confirm it works on your server.
* If the OpenAI API is down the bot never deletes anything; it posts one notice per 10 minutes.
* Not checked: polls, stories, link-preview pictures, files that are not image/video.
* AI moderation can make mistakes. The owner can press **Unmute** in the warning message.

## Tests

`npm test` starts a mock Telegram server and a mock OpenAI server, generates test videos / GIFs / stickers with ffmpeg
and checks the whole flow (38 checks). It needs only Node 22 and ffmpeg.

## Data

Everything is stored in `data/bot.sqlite` (back this file up). Nothing is sent anywhere except Telegram and OpenAI.
