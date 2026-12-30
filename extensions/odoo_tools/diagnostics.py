"""Extract actionable failures from Odoo's multiline log records."""

import re

# The date and time are absent in some log formats.
_RECORD = re.compile(
    r'^(?:\d{4}-\d\d-\d\d \S+ )?\d+ (DEBUG|INFO|TEST|WARNING|ERROR|CRITICAL|NOTSET|DEBUG_RPC\w*) '
)
_FRAME = re.compile(r'^  File "(.+)", line (\d+), in (.+)$')


def hoot_result(text):
    result = re.findall(r'\[HOOT\] Passed ([1-9]\d*) tests? \(([1-9]\d*) assertions?', text)
    if not result:
        message = 'No passing Hoot assertions'
        raise ValueError(message)
    return f'Hoot {sum(int(n) for n, _ in result)} tests, {sum(int(n) for _, n in result)} assertions'


def selection_result(text, selector):
    """Report the native run, including matches outside the lifecycle addons."""
    match = re.search(r'odoo\.tests\.result: 0 failed, 0 error\(s\) of (\d+) tests', text)
    skipped = len(re.findall(r': skipped [^\n]+ :', text))
    total = int(match[1]) if match else 0
    if total <= skipped:
        raise ValueError(f'No tests executed for {selector} ({skipped} skipped).')
    result = f'{total - skipped} executed, {skipped} skipped'
    if '[HOOT] Passed' in text:
        result += ', ' + hoot_result(text)
    return f'{result} ({selector})'


def executed(text, module):
    starts = re.findall(rf' odoo\.addons\.{module}\.tests\.\S+: Starting (\w+\.\w+) \.\.\.', text)
    skipped = re.findall(rf' odoo\.addons\.{module}\.tests\.\S+: skipped (\w+\.\w+) :', text)
    return set(starts).difference(skipped), skipped


def diagnostic(lines):
    """Keep the test's frame and final exception, including multiline assertion diffs."""
    header = _RECORD.sub('', lines[0])
    header = re.sub(r'^\S+ \S+: (?=(?:FAIL|ERROR): )', '', header)
    frames = [(i, match) for i, line in enumerate(lines) if (match := _FRAME.match(line))]
    if not frames:
        return concise('\n'.join([header, *lines[1:]]).strip())
    # The innermost frame often belongs to unittest or the browser driver.
    index, frame = next((item for item in reversed(frames) if item[1][3].startswith('test_')), frames[-1])
    location = f'{frame[1]}:{frame[2]}'
    if index + 1 < len(lines) and lines[index + 1].startswith('    '):
        location += '  ' + lines[index + 1].strip()
    tail = lines[frames[-1][0] + 1:]
    start = next((i for i, line in enumerate(tail) if line and not line[0].isspace()), 0)
    message = '\n'.join(tail[start:]).strip()
    title = '' if header.startswith('Traceback ') else header + '\n'
    return f'{title}{location}\n{concise(message)}'


def concise(message):
    if len(message) <= 2000:
        return message
    return message[:1000] + '\n…\n' + message[-1000:]


def check_log(text, database, module, *, tests=True):
    modules = set(module.split(','))
    pattern = r'\b(?:' + '|'.join(map(re.escape, modules)) + r')\b'
    lines = text.splitlines()
    problems = []
    i = 0
    while i < len(lines):
        line = lines[i]
        i += 1
        record = _RECORD.match(line)
        if record and record[1] == 'WARNING':
            # A warning can include exc_info. Its traceback has the same severity.
            while i < len(lines) and not _RECORD.match(lines[i]):
                i += 1
            continue
        source = re.search(r' ERROR \S+ odoo\.addons\.(\w+)[.:]', line)
        if source and source[1] not in modules | {'test_lint'} and not re.search(r': (?:FAIL|ERROR): |' + pattern, line):
            continue
        if re.search(r' (ERROR|CRITICAL) |^Traceback \(most recent call last\)', line):
            start = i - 1
            while i < len(lines) and not _RECORD.match(lines[i]):
                i += 1
            problems.append(diagnostic(lines[start:i]))
    if problems:
        raise ValueError('\n'.join(dict.fromkeys(problems)))
    if not tests:
        return ''
    results = [line for line in lines if ' odoo.tests.result:' in line]
    if len(results) != 1 or not re.search(
        rf" INFO {re.escape(database)} odoo\.tests\.result: 0 failed, 0 error\(s\) of [1-9]\d* tests when loading database '{re.escape(database)}'$",
        results[0],
    ):
        raise ValueError(f'Expected one successful nonempty odoo.tests.result for {database}, got {results[:2]}')
    return results[0]


def log_evidence(text):
    lines = text.splitlines()
    upgrades = [line for line in lines if 'Running upgrade ' in line and 'module ' in line]
    warnings = [line for line in lines if (match := _RECORD.match(line)) and match[1] == 'WARNING']
    if upgrades:
        yield concise('\n'.join(upgrades))
    if warnings:
        yield concise('\n'.join(warnings))
