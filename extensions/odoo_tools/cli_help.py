"""Read the Odoo CLI registry and its parser help in one interpreter."""

import argparse
import copy
import inspect
import io
import json
import optparse
import sys
from contextlib import redirect_stdout
from pathlib import Path


def arguments(parser, name):
    """Keep each option with its own help, including nested command parsers."""
    formatter = parser._get_formatter()
    for action in parser._actions:
        if isinstance(action, argparse._SubParsersAction):
            descriptions = {choice.dest: choice.help for choice in action._choices_actions}
            for key, child in action.choices.items():
                subcommand = f'{name} {key}'
                yield subcommand, '', child.description or descriptions.get(key)
                yield from arguments(child, subcommand)
        elif action.option_strings and action.help != argparse.SUPPRESS:
            yield name, formatter._format_action_invocation(action), formatter._expand_help(action) if action.help else ''


def options(parser, name, base):
    # Index the shared server flags once. Other commands append their own groups.
    groups = [parser, *parser.option_groups] if name == 'server' else parser.option_groups[len(base.option_groups):]
    for group in groups:
        for option in group.option_list:
            if option.help != optparse.SUPPRESS_HELP:
                help_text = parser.formatter.expand_default(option) if option.help else ''
                yield name, parser.formatter.format_option_strings(option), help_text


def catalog():
    odoo.cli.main()
    base = config.parser
    for name, cls in sorted(commands.items()):
        source = Path(inspect.getfile(cls.run))
        if not source.is_relative_to(Path.cwd()):
            continue
        file = str(source.relative_to(Path.cwd()))
        yield file, name, '', cls.__doc__
        if name == 'help':
            continue
        # Several commands add options inside run(). Give each an isolated
        # parser and request only help, including for parsers reading sys.argv.
        config.parser = copy.deepcopy(base)
        odoo.cli.COMMAND = name
        sys.argv[2:] = [name, '--help']
        command = cls()
        try:
            command.run(['--help'])
        except SystemExit as exc:
            if exc.code:
                raise RuntimeError(f'Cannot read help for {name}') from exc
        else:
            raise RuntimeError(f'{name} did not exit on --help')
        entries = arguments(command.parser, name) if command._parser else options(config.parser, name, base)
        for entry in entries:
            yield file, *entry


if __name__ == '__main__':
    # Mirror odoo-bin's import path and use the same help command as the CLI.
    sys.path.insert(0, str(Path.cwd()))
    sys.argv = ['odoo-bin', '--addons-path=addons', 'help']
    import odoo.cli
    from odoo.cli.command import commands
    from odoo.tools import config

    with redirect_stdout(io.StringIO()):
        rows = list(catalog())
    json.dump(rows, sys.stdout)
