"""Runs the published research pipeline end to end: series metadata -> features -> registered tests -> live model.
Usage: python3 research/run_all.py --data DIR   (DIR must contain kalshi_hf/ from fetch_hf.sh)"""
import json, os, subprocess, sys
from pathlib import Path
HERE = Path(__file__).parent
data = sys.argv[sys.argv.index("--data") + 1] if "--data" in sys.argv else "/home/user/data"
os.environ["DATA"] = data
Path(data, "tmp").mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(HERE))
from pmclient import kget
s = kget("/series")["series"]
json.dump([{"series": x["ticker"], "category": x.get("category"), "fee_type": x.get("fee_type"), "fee_multiplier": x.get("fee_multiplier"),
            "frequency": x.get("frequency"), "title": x.get("title"), "tags": x.get("tags")} for x in s], open(Path(data, "series.json"), "w"))
for script in ["build_features.py", "study_v1.py", "export_model.py"]:
    print("==", script, flush=True)
    subprocess.run([sys.executable, str(HERE / script)], check=True, cwd=HERE, env=os.environ)
