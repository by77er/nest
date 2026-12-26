"""Run the compiled Rattle decision functions against Rust. No proof is inferred from a test."""
import os
from pathlib import Path
import subprocess
import tempfile

here = Path(__file__).resolve().parent
with tempfile.TemporaryDirectory() as temp:
    out = Path(temp)
    subprocess.run([os.getenv("RUSTC", "rustc"), "--edition=2024", here / "oracle.rs",
                    "-o", out / "oracle"], check=True)
    tests = subprocess.check_output([out / "oracle"], text=True).splitlines()
    assert tests
    # Encode the first failing comparison in two u8 values: group and offset.
    with (out / "main.rt").open("w") as src:
        calls = []
        for group, start in enumerate(range(0, len(tests), 64)):
            print(f"fn test{group}() -> u8 {{", file=src)
            for index, case in enumerate(tests[start:start+64], 1):
                print(f"    if incarnation::{case} {{ return {index}; }}", file=src)
            print("    0\n}", file=src)
            calls.append(f"    if test{group}() != 0 {{ return {group+1}; }}")
        print("fn main() -> u8 {", *calls, "    0\n}", sep="\n", file=src)

    def build():
        subprocess.run([os.getenv("RATTLE", "rattle"), "build", "--unproved",
                        "--crate-name", "compare", "--output", out / "compare",
                        f"incarnation={here}/src/lib.rt", f"compare={out}/main.rt,incarnation"], check=True)
        return subprocess.run([out / "compare"]).returncode

    status = build()
    if status:
        if not 1 <= status <= len(calls):
            raise RuntimeError(f"Rattle test binary failed with status {status}")
        main = out / "main.rt"
        main.write_text(main.read_text().split("fn main()")[0] + f"fn main() -> u8 {{ test{status-1}() }}\n")
        index = build()
        if not 1 <= index <= 64:
            raise RuntimeError(f"Failed to reproduce mismatch, status {index}")
        raise AssertionError(tests[(status-1)*64 + index-1])
    print(f"incarnation: {len(tests)} comparisons passed")
