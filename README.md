# mist-push

OpenClaw plugin that sends replies to the Mist iOS app as [Bark](https://bark.day.app)
notifications while Mist is closed. Sideloaded builds can't use Apple push, so the gateway
hands finished replies to Bark instead. Pushes are AES-256-CBC encrypted, so Bark's server
can't read them.

Mist installs and enables this plugin for you from **Mist features** (in a gateway's settings,
or from **Settings → Notifications → Bark**). It needs admin access to the gateway, which Mist
asks for.

This plugin is developed in the Mist repo under `plugins/mist-push/` and mirrored here, so
send changes there.

## Manual install

```sh
openclaw plugins install git:github.com/jooo-sh/mist-push
```

Then enable it with conversation access, which it needs to read finished replies:

```json
{
  "plugins": {
    "entries": {
      "mist-push": { "enabled": true, "hooks": { "allowConversationAccess": true } }
    }
  }
}
```

## Settings

| Key | What |
| --- | --- |
| `skipChannels` | Channels whose replies never go to Bark, such as `["telegram"]` when that app already notifies you. |

## Routes

| Route | Auth | What |
| --- | --- | --- |
| `POST /mist/push/register` | gateway token | register or remove a phone |
| `POST /mist/push/presence` | gateway token | `{ deviceId, foreground }` |
| `POST /mist/push/test` | gateway token | send a test push |
| `GET /mist/push/avatar/<hash>.png` | none (unguessable) | character photos for Bark's icon |

State lives in `~/.openclaw/mist-push/`.
