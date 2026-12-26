"""Configure Pi for the local Gemini Web gateway. Preserve unrelated credentials."""
import json
import os
import tempfile
from pathlib import Path

agent = Path.home() / ".pi/agent"
agent.mkdir(parents=True, exist_ok=True)
models, settings = [agent / name for name in ("models.json", "settings.json")]
catalog, config = [json.loads(p.read_text()) if p.exists() else {} for p in (models, settings)]
provider = catalog.setdefault("providers", {}).setdefault("gemini-web", {})
url = "http://127.0.0.1:8000/v1"
if provider.get("baseUrl", url) != url:
    raise SystemExit("Expected local Gemini Web gateway")
provider.update({
    "api": "openai-completions",
    "baseUrl": url,
    "apiKey": "!cat " + str(agent / "gemini-web.key"),
    "headers": {"X-Pi-Web": "1"},
    "compat": {"supportsDeveloperRole": False, "supportsStore": False, "supportsUsageInStreaming": True},
    "models": [],
})
config.update(defaultProvider="gemini-web", defaultModel="gemini-auto", defaultThinkingLevel="off")
config["enabledModels"] = []
for name in ("gemini-auto", "gemini-helium"):
    provider["models"].append({
        "id": name, "reasoning": False, "input": ["text"], "contextWindow": 131072, "maxTokens": 4096,
    })
    model_id = "gemini-web/" + name
    config["enabledModels"].append(model_id)
    # Retire only the old installer defaults. Preserve deliberate user overrides.
    overrides = config.get("compaction", {}).get("modelOverrides", {})
    if overrides.get(model_id) == {"reserveTokens": 16384, "keepRecentTokens": 20000}:
        del overrides[model_id]

for path, data in ((models, catalog), (settings, config)):
    backup = path.with_suffix(".json.before-gemini-workflow")
    if path.exists() and not backup.exists():
        with backup.open("xb") as out:
            os.fchmod(out.fileno(), 0o600)
            out.write(path.read_bytes())
    with tempfile.NamedTemporaryFile(mode="w", dir=agent, delete=False) as out:
        json.dump(data, out, indent=2, ensure_ascii=False)
        out.write("\n")
    os.replace(out.name, path)
