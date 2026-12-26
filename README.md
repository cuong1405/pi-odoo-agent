# Pi for Odoo with Gemini Web

Gemini Web selects actions. Pi runs tools on the VPS. Odoo Community supplies the source. Pi owns the contract, evidence and review.

## Existing VPS

Use the `gemini` branch. Install the [loopback gateway](https://github.com/cuong1405/Gemini-FastAPI/tree/pi-gateway) and its local key first. Keep Google cookies outside Pi.

```bash
git switch gemini
git pull --ff-only
bash tools/install_gemini_workflow.sh
curl -fsS http://127.0.0.1:8000/health
```

Use `/reload` in Pi. Select `/model gemini-web/gemini-auto`. Helium is optional. Pi retains 131K local context. The gateway limits upstream replay. Screenshot checks use one isolated Gemini Auto request.

Start a task with `/skill:odoo-task-requirements`. Resume an existing task with a plain message. Never replan just to resume.

- [Execution, proof and recovery](docs/odoo-workflow.md)
- [Odoo tool coverage](docs/odoo-cli.md)
- [Workspace instructions](AGENTS.md)

Run offline tests with `node --test tests/*.test.mjs` using a Node build with TypeScript stripping and Pi on PATH.
