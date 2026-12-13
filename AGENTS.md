# Odoo 20.0 workspace rules

- Work autonomously within the recorded task. Begin new or changed requirements only
  with `odoo-task-requirements` injected by the user. Finish planning before editing
  addons. Resolve routine ambiguity from the requirements, guidelines and source.
- Treat `~/src/odoo/odoo/` (20.0) as read-only. Its `skills/` take precedence over
  installed copies in `~/.pi/agent/skills/`. Official guidelines take precedence over
  examples.
- Before an addon decision, read the applicable Odoo skills, matching
  `odoo-guideline-examples` and actual definitions and usages across Community,
  Enterprise and custom addons. Never implement from memory. Repeat the relevant
  reads when scope changes or after compaction, starting from the task file.
- Use `~/src/odoo/.venv/bin/python` and `~/src/odoo/config/odoo.conf`. Install packages
  with `uv pip install --python ~/src/odoo/.venv/bin/python`. Keep logs in `~/src/odoo/log/`.
- **Protect `pouet`, the deployment database. Never test on it, overwrite it, drop it,
  reinstall it or repurpose it.** Use only task-owned `test_<module>` databases for QA.
  Stop only processes started by this session. Choose another port if necessary.
- Follow `odoo-verification` for addon implementation and review. Never weaken tests,
  permissions or acceptance criteria to pass a check.
- Commit verified changes in small steps. Preserve unrelated work, remove your temporary
  files and report any unresolved or unverified work.
