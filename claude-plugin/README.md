# NextMsg Plugin for Claude

Send one-way push notifications from Claude directly to your iPhone or Android device — no account, no email, and no local server installation required.

## Setup

1. Install **NextMsg** on [iOS](https://apps.apple.com/app/nextmsg-push-notifications/id6831546010) or [Android](https://play.google.com/store/apps/details?id=app.nextmsg) and open the app to create your inbox.
2. In the app, go to **Settings → Send keys → Add send key → Copy a key** to create a dedicated key for Claude (you can rename or revoke it individually at any time).
3. Enable this plugin and paste your key into the **NextMsg Send Key** setting. Claude stores it securely and sends it only in the `Authorization` header to `https://api.nextmsg.app/mcp`.

## What it provides

- **Remote MCP tool (`notify_human`):** Sends a short push notification (1–640 characters, Markdown-lite, inert text) to an optional `#channel` tab (`stats`, `backups`, `deploys`, `alerts`, `general`).
- **Skill (`nextmsg`):** Guides Claude to send one clear notification per outcome or digest and never include secrets or tokens.

## Privacy and limits

- **One-way and inert:** There is no reply channel and links are never clickable.
- **Not end-to-end encrypted:** The server reads message text to deliver the push via APNs/FCM and deletes messages automatically after 72 hours. Do not send secrets or passwords.
- **Limits:** Free tier includes 100 messages/month and 2 active send keys. Optional one-time Pro upgrade offers unlimited messages (5,000/day fair use) and 20 send keys.

Full API docs, guides, and policies: [nextmsg.app](https://nextmsg.app) · [Docs](https://nextmsg.app/docs) · [Privacy](https://nextmsg.app/privacy) · [Terms](https://nextmsg.app/terms) · [Support](https://nextmsg.app/support)
