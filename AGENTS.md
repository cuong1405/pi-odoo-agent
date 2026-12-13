# Odoo 20.0 workspace rules

- **Never base any decision on memory.** Before deciding, read the task requirements,
  relevant Odoo guidelines, matching examples and actual source code.
- Before editing addons, confirm the task file covers the requested change. For
  new or revised requirements, complete the user-injected `odoo-task-requirements`
  skill first. Resolve routine decisions autonomously within the recorded scope.
- Treat `~/src/odoo/odoo/` (20.0) as read-only. Its `skills/` take precedence over
  installed copies in `~/.pi/agent/skills/`. Official guidelines outrank examples.
- Before writing or reviewing addon code, read the applicable Odoo guideline
  sections and matching `odoo-guideline-examples`. Verify APIs in the checkout.
- Before extending or changing existing behavior, inspect its definition, overrides
  and consumers across available Community, Enterprise and custom addons.
- After compaction or a scope change, reopen the task file and the guidelines,
  examples and source relevant to the next decision.
- Use `~/src/odoo/.venv/bin/python` and `~/src/odoo/config/odoo.conf`. Install packages
  with `uv pip install --python ~/src/odoo/.venv/bin/python`. Keep logs in `~/src/odoo/log/`.
- **Protect `pouet`, the deployment database. Never test on it, overwrite it, drop it,
  reinstall it or repurpose it.** Use only task-owned `test_<module>` databases for QA.
  Stop only processes started by this session. Choose another port if necessary.
- Follow `odoo-verification` for addon implementation and review. Never weaken tests,
  permissions or acceptance criteria to pass a check.
- Commit verified changes in small steps. Preserve unrelated work, remove your temporary
  files and report any unresolved or unverified work.
