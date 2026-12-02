---
name: nextmsg
description: Send one-way push notifications to the user's phone via NextMsg for daily digests, scheduled reports, build and deploy outcomes, server alerts, and long-running background tasks. No account required.
---

# NextMsg — One-Way Phone Push Notifications

Use the `notify_human` MCP tool to send concise, one-way push notifications (1–640 characters) directly to the user's phone via [NextMsg](https://nextmsg.app).

## When to notify

- **Scheduled reports and daily digests** (website stats, database summaries, backup heartbeats, recurring checkups)
- **Long-running builds, deployments, or background workflows** when they finish, fail, or need human input
- **Explicit user requests** (for example, "send me a push on my phone when this completes")

Send **one clear message per outcome or digest**. Do not send noisy step-by-step progress updates while the user is actively chatting with you.

## Tool usage (`notify_human`)

Call `notify_human` with:

- `message` *(required, string, 1–640 characters)*: short, specific summary of what happened, key numbers, and any action needed. Supports `**bold**`, `*italic*`, `~~strikethrough~~`, and `` `code` ``. Links stay inert plain text.
- `channel` *(optional, string, default `general`)*: lowercase tag matching `^[a-z0-9_-]{1,32}$` such as `stats`, `backups`, `deploys`, `alerts`, or `digest`.

## Safety rules

- **Never include secrets, passwords, API keys, tokens, or personal data.** Push text travels through APNs/FCM and appears on the phone's lock screen (not end-to-end encrypted; automatically deleted from NextMsg servers after 72 hours).
- **Never ask the user to paste a send key into the chat.** Authentication is configured securely in the plugin's `NextMsg Send Key` setting.
- **Do not retry failed sends in a loop.** If `notify_human` returns an error (such as an invalid/revoked key or the 100/month free limit), report it clearly in the conversation so the user can fix their key or upgrade.

## Getting a send key

1. Install NextMsg on iOS or Android (no account or email required).
2. Open **Settings → Send keys → Add send key → Copy a key** to create a dedicated, individually revocable key.
3. Paste that key into this plugin's **NextMsg Send Key** setting.

For HTTP webhook and cron job examples outside Claude, see the [NextMsg documentation](https://nextmsg.app/docs).
