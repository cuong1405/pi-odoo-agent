"""Upgrade existing Pi Gemini Web models after deploying the bounded gateway."""
import json
import os
import tempfile
from pathlib import Path

agent = Path.home() / ".pi/agent"
models, settings = [agent / name for name in ("models.json", "settings.json")]
catalog, config = [json.loads(path.read_text()) for path in (models, settings)]
provider = catalog["providers"]["gemini-web"]
if provider["baseUrl"] != "http://127.0.0.1:8000/v1":
    raise SystemExit("Expected local Gemini Web gateway")
provider.setdefault("headers", {})["X-Pi-Web"] = "1"
for model in provider["models"]:
    if model["id"] in ("gemini-auto", "gemini-helium"):
        model["contextWindow"] = 131072
        config.setdefault("compaction", {}).setdefault("modelOverrides", {})[
            "gemini-web/" + model["id"]
        ] = {"reserveTokens": 16384, "keepRecentTokens": 20000}

for path, data in ((models, catalog), (settings, config)):
    backup = path.with_suffix(".json.before-gemini-128k")
    if not backup.exists():
        with backup.open("xb") as out:
            os.fchmod(out.fileno(), 0o600)
            out.write(path.read_bytes())
    with tempfile.NamedTemporaryFile(mode="w", dir=agent, delete=False) as out:
        json.dump(data, out, indent=2, ensure_ascii=False)
        out.write("\n")
    os.replace(out.name, path)
