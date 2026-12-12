"""Run both offline suites from any directory. No inventory or device access."""
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def python_suite():
    args = ['-B', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py']
    if sys.platform == 'win32':
        wsl = shutil.which('wsl.exe')
        if not wsl:
            raise SystemExit('Full collector tests need Linux (WSL on Windows).')
        path = subprocess.check_output([wsl,'--exec','wslpath','-a',str(ROOT)],text=True).strip()
        return [wsl,'--cd',path,'--exec','python3',*args]
    if not sys.platform.startswith('linux'):
        raise SystemExit('Run the full suite on Linux for collector flock and service tests.')
    return [sys.executable,*args]


def main():
    node = shutil.which('node')
    if not node:
        raise SystemExit('Node.js is required for the browser model tests.')
    files = sorted((ROOT/'tests').glob('*.test.cjs'))
    if not files or not list((ROOT/'tests').glob('test_*.py')):
        raise SystemExit('Missing test suite')
    commands = [python_suite(),[node,'--test',*[str(p) for p in files]]]
    results = []
    for label, command in zip(('Linux Python','Node.js'),commands):
        print('Running',label,flush=True)
        results.append(subprocess.run(command,cwd=ROOT).returncode)
    for file in sorted((ROOT/'web').glob('*.js')):
        subprocess.run([node,'--check',str(file)],cwd=ROOT,check=True)
    if any(results):
        raise SystemExit('Regression failure (Python / Node.js) '+str(results))
    print('Python, Node.js and JavaScript syntax passed.')


if __name__=='__main__':
    main()
