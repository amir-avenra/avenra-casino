"""GRAM/TON -> USD price for DISPLAY ONLY. Never used by any money logic.

Public endpoint, no key/token. Short cache; on failure the last good price
is kept (marked stale); before any success the price is None ("—").
"""
import json
import math
import os
import threading
import time
from urllib.request import Request, urlopen

DEFAULT_URL = "https://tonapi.io/v2/rates?tokens=ton&currencies=usd"
TTL = 60          # seconds a price counts as fresh
RETRY = 30        # seconds between attempts after a failure
TIMEOUT = 3


def parse(body):
    """tonapi shape: {"rates":{"TON":{"prices":{"USD":1.6}}}}."""
    for entry in json.loads(body)["rates"].values():
        value = entry["prices"]["USD"]
        if type(value) in (int, float) and math.isfinite(value) and value > 0:
            return float(value)
    raise ValueError("no_usd_price")


def _fetch():
    url = os.environ.get("GRAM_USD_PRICE_URL") or DEFAULT_URL
    with urlopen(Request(url, headers={"Accept": "application/json"}),
                 timeout=TIMEOUT) as res:
        return parse(res.read(65536))


class PriceCache:
    def __init__(self, fetch=_fetch, clock=time.time):
        self.fetch, self.clock = fetch, clock
        self.usd = None
        self.at = 0
        self.tried = None
        self.lock = threading.Lock()

    def get(self):
        now = self.clock()
        fresh = self.usd is not None and now - self.at < TTL
        # Only one caller refreshes; others get the last value at once.
        if not fresh and self.lock.acquire(blocking=False):
            try:
                if self.tried is None or now - self.tried >= RETRY:
                    self.tried = now
                    self.usd, self.at = self.fetch(), now
            except Exception:
                pass
            finally:
                self.lock.release()
        return {"usd": self.usd,
                "stale": self.usd is not None and now - self.at >= TTL}


cache = PriceCache()
