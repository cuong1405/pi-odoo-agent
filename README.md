# Pi for Odoo 20

This setup expects **Ubuntu 24.04 or later** and the **ubuntu** user
with home directory `/home/ubuntu`. It gives Pi tools to develop, test
and review Odoo addons.

## Prepare Ubuntu

Run these steps on the host from the root of this repository, outside Pi.

1. Check out Odoo 20 Community at `/home/ubuntu/src/odoo/community`.
2. Set the PostgreSQL connection, data directory and `addons_path` in
   `/home/ubuntu/src/odoo/config/odoo.conf`. Include your custom addons
   and any Enterprise dependencies.
3. Use PostgreSQL 16 or later with a role that can create and drop its
   own test databases. Give Pi access to the checkout, addons, config,
   filestore and logs.

Run the installer now and again after updating Community. It uses
`sudo` for missing system packages and the Chromium snap.

```bash
bash tools/setup_odoo.sh
```

To check prerequisites without installing anything, run
`bash tools/setup_odoo.sh --check`.

## Install the Pi extensions and skills

Copy the files so Pi can read them inside its sandbox. Repeat this step
when the instructions, extensions or skills change.

```bash
mkdir -p /home/ubuntu/.pi/agent/extensions /home/ubuntu/.pi/agent/skills
cp AGENTS.md /home/ubuntu/src/odoo/AGENTS.md
cp -r /home/ubuntu/src/odoo/community/skills/odoo-* /home/ubuntu/.pi/agent/skills/
rm -f /home/ubuntu/.pi/agent/extensions/no-shell-file-edits.ts
cp extensions/*.ts /home/ubuntu/.pi/agent/extensions/
cp -r extensions/odoo_tools /home/ubuntu/.pi/agent/extensions/
cp -r skills/odoo-task-requirements skills/odoo-verification skills/odoo-browser-tests /home/ubuntu/.pi/agent/skills/
```

Make sure `/home/ubuntu/.local/bin` is on your PATH, then restart Pi.
For screenshot checks, configure a model that accepts images.

## Start an Odoo task

Launch Pi from `/home/ubuntu/src/odoo/`. Start or resume a managed task with the skill command.

```text
/skill:odoo-task-requirements Fix the invoice rounding bug in my addon and add a regression test.
```

Pi assigns one business outcome at a time, then reviews the integrated changes.
Failed outcomes return individually for correction. A plain message pauses that workflow and keeps
the saved task. You can still use the Odoo tools for one-off questions.

After installation, check that Pi can run a unit test and a browser test
that exercises a user action and asserts its outcome. Screenshot inspection
with `describe_screenshot` is optional.

## Reference

- [Host setup and troubleshooting](docs/odoo-workflow.md#host-setup-details)
- [Odoo tools and examples](docs/odoo-workflow.md#running-odoo-operations)
- [Verification](docs/odoo-workflow.md#automated-verification) and [review](docs/odoo-workflow.md#task-review)
- [Kilo recovery](docs/odoo-workflow.md#kilo-recovery)
- [Odoo CLI coverage](docs/odoo-cli.md)
