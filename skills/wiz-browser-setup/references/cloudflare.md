# Cloudflare Browser Run

Needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` ("Browser Rendering - Edit"). Opened pages and `auth` logins are sent to Cloudflare. See the [Browser Run docs](https://developers.cloudflare.com/browser-run/).

```json
{
  "type": "remote",
  "remote_tmp_dir": "/tmp/browser-run-downloads",
  "headers": { "Authorization": "Bearer ${CLOUDFLARE_API_TOKEN}" },
  "session": {
    "create": { "url": "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/browser-run/devtools/browser?keep_alive=1200000" },
    "url_from": "webSocketDebuggerUrl",
    "id_from": "sessionId",
    "delete": { "url": "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/browser-run/devtools/browser/{session_id}" }
  }
}
```

`remote_tmp_dir` allows `download_dir`; Browser Run only reads files under that folder.

`keep_alive=1200000` is a 20-minute idle limit. Workers Free starts one session every 20 seconds.

## Kitesurf

Cloudflare's [Kitesurf](https://developers.cloudflare.com/browser-run/kitesurf/) is chosen on the WebSocket address, so it is a `url` entry. The `session` create request above ignores `browser=kitesurf` and starts Chrome.

```json
{
  "type": "remote",
  "url": "wss://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/browser-run/devtools/browser?browser=kitesurf",
  "headers": { "Authorization": "Bearer ${CLOUDFLARE_API_TOKEN}" }
}
```

It takes no `keep_alive` and closes after 60 idle seconds. Each connection starts a new browser. It is not Chromium, and `window.open` gives no tab to switch to. Downloads do not work, so give it no `remote_tmp_dir`.
