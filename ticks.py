#!/usr/bin/env python3
"""Simple terminal tick reader for Deriv public synthetic indices.

Connects to Deriv's read-only public WebSocket endpoint without any login,
API token, or App ID.

Usage:
    pip install websockets
    python3 ticks.py                # defaults to 1HZ25V
    python3 ticks.py 1HZ100V        # choose another symbol
    python3 ticks.py 1HZ50V --history 100
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from collections import Counter
from datetime import datetime, timezone

WS_URL = "wss://api.derivws.com/trading/v1/options/ws/public"
SUPPORTED_SYMBOLS = ("1HZ10V", "1HZ25V", "1HZ50V", "1HZ75V", "1HZ100V")
PING_INTERVAL_SECONDS = 30
BACKOFF_BASE_SECONDS = 1
BACKOFF_MAX_SECONDS = 30


def format_price(quote: float | int | str, pip_size: int) -> tuple[str, str]:
    """Return (formatted_price, last_digit) preserving trailing zeros."""
    safe_pip = pip_size if isinstance(pip_size, int) and 0 <= pip_size <= 10 else 2
    formatted = f"{float(quote):.{safe_pip}f}"
    return formatted, formatted[-1]


def format_epoch(epoch: int | float) -> str:
    """Format a Unix epoch timestamp in local time (HH:MM:SS)."""
    return datetime.fromtimestamp(float(epoch), tz=timezone.utc).astimezone().strftime("%H:%M:%S")


def print_history_summary(symbol: str, prices: list[float], pip_size: int) -> None:
    """Print descriptive last-digit counts from historical ticks."""
    total = len(prices)
    if total == 0:
        print(f"No historical ticks returned for {symbol}.")
        return

    counts = Counter(format_price(p, pip_size)[1] for p in prices)
    print(f"\nLast {total} ticks for {symbol} (descriptive counts only, not predictive):")
    for digit in "0123456789":
        c = counts.get(digit, 0)
        pct = (c / total) * 100
        bar = "#" * round(pct)
        print(f"  {digit}: {pct:5.1f}% ({c:3d}) {bar}")
    print("-" * 52)


async def ping_loop(ws) -> None:
    """Send periodic pings so proxies/firewalls do not drop idle connections."""
    req_id = 1000
    while True:
        await asyncio.sleep(PING_INTERVAL_SECONDS)
        req_id += 1
        await ws.send(json.dumps({"ping": 1, "req_id": req_id}))


async def stream_ticks(symbol: str, history_count: int) -> None:
    try:
        import websockets  # type: ignore
    except ImportError:
        print(
            "Missing dependency: websockets\n"
            "Install it with:  pip install websockets",
            file=sys.stderr,
        )
        raise SystemExit(1)

    attempt = 0
    pip_size = 2
    last_key: tuple[int, float] | None = None

    while True:
        try:
            print(f"Connecting to {WS_URL} ({symbol})…")
            async with websockets.connect(WS_URL, open_timeout=15, ping_interval=None) as ws:
                attempt = 0
                print(f"Connected. Streaming live {symbol} ticks (Ctrl+C to stop).\n")

                ping_task = asyncio.create_task(ping_loop(ws))
                try:
                    if history_count > 0:
                        req = {
                            "ticks_history": symbol,
                            "end": "latest",
                            "style": "ticks",
                            "count": history_count,
                            "adjust_start_time": 1,
                            "subscribe": 1,
                            "req_id": 1,
                        }
                    else:
                        req = {
                            "ticks": symbol,
                            "subscribe": 1,
                            "req_id": 1,
                        }

                    await ws.send(json.dumps(req))

                    async for raw in ws:
                        data = json.loads(raw)

                        if data.get("msg_type") in ("ping", "pong"):
                            continue

                        if "error" in data:
                            err = data["error"]
                            print(f"API error [{err.get('code', 'ERROR')}]: {err.get('message', err)}", file=sys.stderr)
                            break

                        if data.get("msg_type") == "history":
                            if isinstance(data.get("pip_size"), int):
                                pip_size = data["pip_size"]
                            prices = data.get("history", {}).get("prices", [])
                            print_history_summary(symbol, prices, pip_size)
                            continue

                        if data.get("msg_type") == "tick" and "tick" in data:
                            tick = data["tick"]
                            if tick.get("symbol") and tick["symbol"] != symbol:
                                continue
                            if isinstance(tick.get("pip_size"), int):
                                pip_size = tick["pip_size"]
                            quote = tick.get("quote")
                            epoch = tick.get("epoch")
                            if quote is None or epoch is None:
                                continue

                            key = (int(epoch), float(quote))
                            if key == last_key:
                                continue
                            last_key = key

                            formatted, digit = format_price(quote, pip_size)
                            print(f"[{format_epoch(epoch)}] {symbol:7s}  {formatted:>12s}  last digit: {digit}", flush=True)
                finally:
                    ping_task.cancel()
                    try:
                        await ping_task
                    except asyncio.CancelledError:
                        pass

        except asyncio.CancelledError:
            raise
        except Exception as exc:
            attempt += 1
            delay = min(BACKOFF_MAX_SECONDS, BACKOFF_BASE_SECONDS * (2 ** (attempt - 1)))
            print(f"Disconnected ({exc}). Reconnecting in {delay}s…", file=sys.stderr)
            await asyncio.sleep(delay)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Read-only terminal tick reader for Deriv public synthetic indices."
    )
    parser.add_argument(
        "symbol",
        nargs="?",
        default="1HZ25V",
        help=f"Symbol to stream (default: 1HZ25V). Common: {', '.join(SUPPORTED_SYMBOLS)}",
    )
    parser.add_argument(
        "--history",
        type=int,
        default=0,
        metavar="N",
        help="Optional number of recent ticks (1–1000) to summarize before live stream.",
    )
    parser.add_argument(
        "--any",
        action="store_true",
        help="Allow symbols outside the 5 default 1-second volatility indices.",
    )
    args = parser.parse_args(argv)
    args.symbol = args.symbol.upper()
    if not args.any and args.symbol not in SUPPORTED_SYMBOLS:
        parser.error(
            f"Unsupported symbol '{args.symbol}'. Choose one of {', '.join(SUPPORTED_SYMBOLS)} "
            "(or pass --any to try another Deriv symbol)."
        )
    if args.history < 0 or args.history > 1000:
        parser.error("--history must be between 0 and 1000.")
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        asyncio.run(stream_ticks(args.symbol, args.history))
    except KeyboardInterrupt:
        print("\nStopped.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
