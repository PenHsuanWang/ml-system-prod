import json
from pathlib import Path

ROOT=Path('/dev/shm/obs-probe')  # Test-only evidence destination.
def pytest_runtest_teardown(item, nextitem):
    output=item.funcargs.get('output')
    if output is None:
        return
    with (ROOT/'unit-events.jsonl').open('a') as stream:
        for line in output.getvalue().splitlines():
            try:
                row=json.loads(line)
            except ValueError:
                continue
            row['evidence_test']=item.nodeid
            stream.write(json.dumps(row)+'\n')
