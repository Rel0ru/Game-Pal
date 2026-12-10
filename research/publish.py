"""Publishes research outputs to the app's R2 bucket: research/latest.json (registry + tests + calibration),
research/registry.json and the frozen live model models/calibration_v1.json.
Usage: python3 research/publish.py [--local]   (needs CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID for remote)"""
import json, subprocess, sys, datetime as dt
from pathlib import Path
R = Path(__file__).parent
reg = json.load(open(R / "registry.json"))
study = json.load(open(R / "results" / "study_v1.json"))
v2p = R / "results" / "study_v2.json"
study_v2 = json.load(open(v2p)) if v2p.exists() else None
latest = {
    "published": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
    "data": "Kalshi public trades and settlements (HF TrevorJS/kalshi-trades, CC-BY-4.0; 154.5M trades 2021-06..2026-01), point-in-time features at 7d/1d/6h/1h/10m before close",
    "registry": reg, "tests": study["tests"], "registered_test_count": study.get("registered_test_count"),
    "calibration": study["calibration_by_horizon"], "models": study.get("models"), "round_numbers": study.get("round_numbers"), "rows": study.get("rows"),
    "study_v2": study_v2,
}
out = R / "results" / "latest.json"; json.dump(latest, open(out, "w"))
mode = "--local" if "--local" in sys.argv else "--remote"
items = [("research/latest.json", out), ("research/registry.json", R / "registry.json")]
if "--no-model" not in sys.argv:   # the live model is frozen per version: publish it only on a version bump
    items.append(("models/calibration_v1.json", R / "results" / "model_calibration_v1.json"))
for key, path in items:
    subprocess.run(["npx", "-y", "wrangler@4.172.1", "r2", "object", "put", f"game-pal-lake/{key}", "--file", str(path), "--content-type", "application/json", mode], check=True, capture_output=True)
    print("put", key, mode)
