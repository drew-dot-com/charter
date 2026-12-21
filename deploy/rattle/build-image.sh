#!/usr/bin/env bash
# Makes the charter-job-rattle image from a finished deploy/rattle/build-compiler.sh. Run as a user who can read that
# folder and use docker, from a checkout of this repo:
#
#   deploy/rattle/build-image.sh /srv/rattle
#
# It only reads that folder; the copy it makes (3.4 GB) goes under TMPDIR.
# First, as the user who built it, compile the library's code, which a build without proofs links:
#   cd /srv/rattle/src/rattle && bazel build --output_groups=code //library/{core,os,access,heap,global,alloc,std}
set -euo pipefail

dir=$(realpath "${1:?usage: build-image.sh <build-compiler.sh folder>}")
repo=$(cd "$(dirname "$0")/../.." && pwd)
context=$(mktemp -d -t charter-rattle-image.XXXXXX)
trap 'rm -rf "$context"' EXIT
cp "$repo"/jobs/rattle/{Dockerfile,driver,run.py} "$context/"
(cd "$dir/src/rattle" && sha256sum --check --quiet "$dir/evidence/compiler.sha256")

# Copies exactly what Bazel gave the two proof steps of tests/programs/cat, and keeps the options that are not
# about that crate.
python3 - "$dir" "$context/toolchain" <<'PY'
import os, pathlib, re, shlex, shutil, sys
base, to = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
workspace = base / 'src/rattle'
# Generated files are in bazel-out, and other repositories' files in external/ of the execution root.
execroot = (workspace / 'bazel-rattle').resolve()
BIN = 'bazel-out/k8-fastbuild/bin/'
LIBRARY = ['core', 'os', 'access', 'global', 'alloc', 'heap', 'std']
short = lambda path: path.removeprefix(BIN)
blocks = re.split(r'\n\n(?=action )', (base / 'evidence/cat.actions.txt').read_text())
files = {f'{BIN}library/{c}/{c}.{ext}' for c in LIBRARY for ext in ('rti', 'rtc', 'rtb', 'rtg', 'rts')}
to.mkdir()
for step in ('theorem', 'verdict'):
    [block] = [b for b in blocks if b.startswith(f"action 'Checking the {step} of //tests/programs/cat:cat'\n")]
    files |= {f for f in re.search(r'^  Inputs: \[(.*)\]$', block, re.M)[1].split(', ') if '/programs/cat/' not in f}
    words = shlex.split(re.search(r'Command Line: \(exec (.*?)\)\n#', block, re.S)[1].replace('\\\n', ' '))
    kept = [f'{o}\n{short(v)}' for o, v in zip(words, words[1:]) if o in ('--logic-hashes', '--checked-logic')]
    kept += [f'--logic\n{v}' for o, v in zip(words, words[1:]) if o == '--logic']
    (to / f'{step}.args').write_text('\n'.join(kept + ['--no-fallback'] * ('--no-fallback' in words)) + '\n')
for name in sorted(files):
    source = next(p for p in (execroot / name, workspace / name) if p.exists())
    target = to / short(name)
    target.parent.mkdir(parents=True, exist_ok=True)
    (shutil.copytree if source.is_dir() else shutil.copyfile)(source, target)
for licence in ('LICENSE', 'NOTICE'):
    shutil.copyfile(workspace / licence, to / licence)
shutil.copytree(workspace / 'docs', to / 'docs')
# NOTICE names the folders that hold the licences of the projects Rattle builds on. Each is kept at its own path, with
# those of the Rust crates and the standard library that are linked into the compiler.
names = re.compile(r'(LICEN[CS]E|NOTICE|COPYING|COPYRIGHT|UNLICENSE)([-_.].*)?', re.I)
def licences(source, target):
    found = [pathlib.Path(root, f) for root, _, files_ in os.walk(source) for f in files_
             if names.fullmatch(f) and not f.endswith(('.rt', '.rs', '.antt', '.lean'))]
    for f in found:
        (target / f.relative_to(source)).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(f, target / f.relative_to(source))
    return len(found)
home = pathlib.Path(f'~{base.owner()}').expanduser()
[crates] = (home / '.cargo/registry/src').iterdir()
[rust] = (home / '.rustup/toolchains').glob('*/share/doc/rust')
counts = [licences(base / 'src', to / 'licences'), licences(crates, to / 'licences/crates'), licences(rust, to / 'licences/rust')]
assert all(counts), counts
print(counts, 'licence files: source, crates, Rust')
(to / 'rattle').chmod(0o755)
print(f'{len(files)} files')
PY
chmod -R u+w,a+rX "$context"
du -sh "$context/toolchain"
# The host's network: on a host with charter-job-egress a build step cannot reach out from docker's own.
docker build -q --network host -t "${CHARTER_RATTLE_IMAGE:-charter-job-rattle}" "$context"
