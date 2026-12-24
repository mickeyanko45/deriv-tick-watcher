# Deriv Tick Watcher

Free, read-only static website for watching Deriv 1-second Volatility synthetic indices (`1HZ10V`, `1HZ25V`, `1HZ50V`, `1HZ75V`, `1HZ100V`, defaulting to `1HZ25V`).

## What's Included

- `index.html`, `styles.css`, `app.js` — Plain HTML, CSS, and JavaScript static site with zero build step and zero external runtime dependencies.
- `matches-bot.xml` — Single-trade Deriv Bot Blockly XML: **Digits** → **Matches/Differs** → **Matches** (`DIGITMATCH`), **1 tick**, digit **6**, **0.35 USD** stake, **one trade per Run** (no `trade_again` loop), defaulting to `1HZ25V`.
- `ticks.py` — Simple terminal tick reader using Deriv's public WebSocket endpoint.

## Deploy on Cloudflare Pages (Drag & Drop)

1. Go to the Cloudflare dashboard → **Workers & Pages** → **Create** → **Pages** → **Upload assets**.
2. Drag and drop the `deriv-tick-watcher` folder (or the zip archive containing these files).
3. Click **Deploy site**. No build command or environment variables are needed.

## Data Source & Rules

- Public read-only endpoint: `wss://api.derivws.com/trading/v1/options/ws/public`
- No login, API token, or App ID is required or accepted anywhere in this site.
- No real-money trading is performed by this site.
- Historical last-digit percentages (100, 500, or 1000 ticks) are **descriptive counts only** and do not predict future ticks.
- The **Matches Simulator** runs strictly on paper using live incoming ticks and an adjustable total-return payout multiplier.

## Deriv API Notes

Based on Deriv's public API docs (`developers.deriv.com`):

- `ticks_history` defaults to `count: 1000` in the new API (explicitly sent here) and the server may return fewer ticks than requested.
- `pip_size` is used to format prices with fixed decimal places so trailing zeros are never dropped when extracting the last digit.
- A lightweight `{ "ping": 1 }` keep-alive runs every 30 seconds (`ping`, `forget`, and `forget_all` are exempt from rate-limit buckets).
- Sends `{ "forget": "<subscription_id>" }` and waits for the acknowledgement before subscribing to the next symbol (avoiding a concurrent `forget_all` + `ticks_history` race that returns `InternalServerError` on Deriv's public WebSocket).

## Using `ticks.py`

```bash
pip install websockets
python3 ticks.py                # streams 1HZ25V
python3 ticks.py 1HZ100V        # streams 1HZ100V
python3 ticks.py 1HZ25V --history 100
```

Press `Ctrl+C` to exit.
