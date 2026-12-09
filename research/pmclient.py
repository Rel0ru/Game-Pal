"""Throttled public-data clients for Kalshi and Polymarket US (no keys needed)."""
import json, time, urllib.request, urllib.parse, urllib.error, threading

KALSHI = "https://api.elections.kalshi.com/trade-api/v2"
PMUS = "https://gateway.polymarket.us"

class Throttle:
    def __init__(self, rate):
        self.gap = 1.0 / rate; self.next = 0.0; self.lock = threading.Lock()
    def wait(self):
        with self.lock:
            now = time.monotonic()
            if now < self.next: time.sleep(self.next - now)
            self.next = max(now, self.next) + self.gap

_k = Throttle(2.5)    # Kalshi basic tier: 20 reads/s; stay well under
_p = Throttle(10)   # Polymarket US public: 20 req/s/IP

def _get(url, throttle, tries=6):
    delay = 1.0
    for i in range(tries):
        throttle.wait()
        req = urllib.request.Request(url, headers={"accept": "application/json", "user-agent": "pm-research/0.1"})
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503, 504):
                time.sleep(delay); delay = min(delay * 2, 30); continue
            body = e.read()[:300]
            raise RuntimeError(f"HTTP {e.code} {url}: {body!r}")
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            time.sleep(delay); delay = min(delay * 2, 30)
    raise RuntimeError(f"gave up: {url}")

def kget(path, **params):
    q = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None}, doseq=True)
    return _get(f"{KALSHI}{path}{'?' + q if q else ''}", _k)

def kpages(path, key, limit=1000, max_pages=10_000, **params):
    cursor = None
    for _ in range(max_pages):
        d = kget(path, limit=limit, cursor=cursor, **params)
        for x in d.get(key, []) or []:
            yield x
        cursor = d.get("cursor")
        if not cursor: break

def pget(path, **params):
    q = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None}, doseq=True)
    return _get(f"{PMUS}{path}{'?' + q if q else ''}", _p)

def ppages(path, key, limit=100, max_pages=10_000, **params):
    off = 0
    for _ in range(max_pages):
        d = pget(path, limit=limit, offset=off, **params)
        xs = d.get(key, []) or []
        for x in xs: yield x
        if len(xs) < limit: break
        off += limit
