"""Read-only Odoo and PostgreSQL probes for the host setup script."""

import os
import re
import shutil
import subprocess
import sys

import faker
import ldap
import magic
import psycopg2
import watchdog.observers
import websocket

from odoo import release, sql_db, tools


def main():
    if release.series != '20.0':
        sys.exit(f'Expected Odoo 20.0, found {release.version}')
    # Check imports used by populate, LDAP, file identification, reload and browser tests.
    if not all((faker.Faker, ldap.initialize, magic.from_buffer, watchdog.observers.Observer, websocket.create_connection)):
        sys.exit('Incomplete Python dependencies')
    # Import already loaded the workspace configuration and connection variables. Calling
    # parse_config() here would create a data directory during check-only runs.
    _, params = sql_db.connection_info_for(tools.config['db_system'])
    try:
        connection = psycopg2.connect(**params, connect_timeout=5)
        connection.set_session(readonly=True)
        with connection.cursor() as cursor:
            cursor.execute('SELECT rolcreatedb, rolsuper FROM pg_roles WHERE rolname = current_user')
            createdb, superuser = cursor.fetchone()
            cursor.execute('SELECT name FROM pg_available_extensions')
            available = {row[0] for row in cursor}
        major = connection.server_version // 10000
        connection.close()
    except psycopg2.Error:
        sys.exit('Cannot query the PostgreSQL maintenance database. Check the service and connection settings in odoo.conf.')
    problems = []
    browser = os.environ.get('ODOO_BROWSER_BIN', '')
    if not shutil.which(browser):
        problems.append(f'Missing Chromium snap executable at {browser}')
    if major != 18:
        problems.append(f'Expected PostgreSQL 18, found {major}')
    if not (createdb or superuser):
        problems.append('The Odoo role needs CREATEDB for disposable verification databases')
    required = {'pg_trgm'}
    if tools.config['unaccent']:
        required.add('unaccent')
    if missing := required - available:
        problems.append(f'Install PostgreSQL {major} extension packages on the database host for {sorted(missing)}')
    for name in ('pg_dump', 'psql'):
        path = tools.config['pg_path']
        binary = shutil.which(name, path=path if path and path != 'None' else None)
        if not binary:
            problems.append(f'Provide {name} in PATH or PGPATH')
            continue
        version = subprocess.check_output([binary, '--version'], text=True)
        match = re.search(r'\b(\d+)\.', version)
        if not match or int(match[1]) < major:
            problems.append(f'Provide {name} {major} or newer in PATH or PGPATH')
    if problems:
        sys.exit('\n'.join(problems))
    sys.stdout.write(f'Odoo {release.version} and PostgreSQL {major} ready\n')


if __name__ == '__main__':
    main()
