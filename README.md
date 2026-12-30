# Pi for Odoo 20

## Prepare Ubuntu

Run on Ubuntu 26.04 as `ubuntu`, outside Pi. From this repository run

```bash
bash tools/setup_odoo.sh
source ~/.bashrc
pi-new
```

The installer uses sudo for host packages and services. It sets up PostgreSQL
18, Python 3.13, Chromium (snap), tmux, Bubblewrap, Pi, the Kilo provider,
workspace rules, skills, extensions and verification tools.

It creates `~/src/odoo/{community,config,log}` and checks out Community at
`530bc2789e2f5df794cc30f6daa50624db65e5c0`. Existing checkouts must already
be at that revision. Local edits and existing `config/odoo.conf` are preserved.

The six Community skills in [skills](skills/) are read-only copies from that commit.
Pi checks the [addon](skills/odoo-guidelines/SKILL.md) and [web](skills/odoo-web-guidelines/SKILL.md)
indexes against contract scope and puts the assigned rules first in the implementation prompt. See [guideline checks](docs/odoo-workflow.md#guideline-checks).

Use `pi-new` to start a sandboxed tmux session in `~/src/odoo`. Detach with
`Ctrl-b d` and reconnect with `pi-continue`. The alias mounts no extra projects.
Add custom repositories under the workspace or pass `--add-dir` to
`bwrap-pi.sh` manually. Update `addons_path` when adding repositories.

Run `bash tools/setup_odoo.sh --check` to check the installation without changing it.
Use setup once. For later updates, copy changed files on the host and remove
retired files directly. See [manual updates](docs/odoo-workflow.md#manual-updates).
For screenshot checks, configure a model that accepts images.

## Start an Odoo task

Launch Pi from `/home/ubuntu/src/odoo/`. Start or revise a managed task with the skill command.

```text
/skill:odoo-task-requirements Fix the invoice rounding bug in my addon and add a regression test.
```

Pi assigns one business outcome at a time, then reviews the integrated changes.
Failed outcomes return individually for correction. Send plain messages to steer or resume
an unfinished task, including after `/reload`. To continue in a fresh session,
close the original and run `/task-resume <id>`. Use the task directory name
under `~/.pi/agent/odoo-tasks/`. Use a separate session for unrelated work.

After installation, check that Pi can run a unit test and a browser test
that exercises a user action and asserts its outcome. For UI review, inspect the captured
screenshot with `describe_screenshot`.

## Reference

- [Host setup and troubleshooting](docs/odoo-workflow.md#host-setup-details)
- [Odoo tools and examples](docs/odoo-workflow.md#running-odoo-operations)
- [Verification](docs/odoo-workflow.md#automated-verification) and [review](docs/odoo-workflow.md#task-review)
- [Kilo recovery](docs/odoo-workflow.md#kilo-recovery)
- [Odoo CLI coverage](docs/odoo-cli.md)
