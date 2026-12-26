"""Collect the pinned compiler's logic inputs in the order declared by Bazel."""

from pathlib import Path
import re
import subprocess
import sys

rattle = Path(sys.argv[1]).resolve()
cache = Path(sys.argv[2]).resolve()
manifest = (rattle / "antt/BUILD.bazel").read_text()
sources = dict(re.findall(r'name = "(\w+)",\s*folder = "([^"]+)"', manifest))
libraries = re.findall(
    r'"//((?:logic/|antt:)[\w/]+)": "(\w+)"',
    (rattle / "bazel/BUILD.bazel").read_text(),
)
with (cache / "hashes").open("w") as hashes, (cache / "args").open("w") as args:
    for folder, name in libraries:
        if folder.startswith("antt:"):
            folder = "antt/" + sources[folder.split(":")[1]]
        src = rattle / folder / "src"
        if name == "RattleCallTable":
            src = cache / "table/src"
        files = sorted(str(path.relative_to(src)) for path in src.rglob("*.antt"))
        if not files:
            sys.exit(f"No logic sources under {src}")
        subprocess.run(
            ["bash", rattle / "bazel/hash_library.sh", name, src, *files],
            stdout=hashes,
            check=True,
        )
        print("--logic", f"{name}={src}", sep="\n", file=args)
