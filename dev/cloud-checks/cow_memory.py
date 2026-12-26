"""Local Linux experiment. See dev/cloud-checks/README.md. No Nest or cloud credentials."""
import argparse
import contextlib
import json
import mmap
import os
from pathlib import Path
import subprocess
import tempfile
import time


def sample(pids):
    totals = dict(Rss=0, Pss=0, Private_Dirty=0)
    for pid in pids:
        for line in Path(f"/proc/{pid}/smaps_rollup").read_text().splitlines():
            key, value = line.split(":", 1)
            if key in totals:
                totals[key] += int(value.split()[0])
    return totals


def mapping_check(root, count, mib):
    """Exercise the Linux File backend's sharing primitive without KVM."""
    image = root / "memory"
    with image.open("wb") as f:
        for _ in range(mib):
            f.write(b"x" * (1 << 20))
    with image.open("rb") as f, contextlib.ExitStack() as stack:
        baseline = sample([os.getpid()])

        def report(stage):
            now = sample([os.getpid()])
            print(json.dumps(dict(stage=stage, delta_kib={k: now[k] - baseline[k] for k in now})))

        copies = [stack.enter_context(mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_COPY))
                  for _ in range(count)]
        for view in copies:
            for offset in range(0, len(view), mmap.PAGESIZE):
                if view[offset] != ord("x"):
                    raise RuntimeError("unexpected base page")
        report("shared")
        for i, view in enumerate(copies):
            for offset in range(0, len(view), 4 * mmap.PAGESIZE):
                view[offset] = i
        if f.read(1) != b"x" or any(v[0] != i for i, v in enumerate(copies)):
            raise RuntimeError("a private write escaped its mapping")
        report("quarter_dirty")


@contextlib.contextmanager
def vmm(root, name):
    sock = root / name
    with subprocess.Popen(["firecracker", "--api-sock", str(sock)], cwd=root,
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, env={"PATH": os.environ["PATH"]}) as proc:
        try:
            deadline = time.monotonic() + 10
            while not sock.exists():
                if proc.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError("Firecracker startup failed")
                time.sleep(.02)

            def request(method, path, **body):
                subprocess.run(["curl", "-q", "-fsS", "--max-time", "60", "--unix-socket", str(sock),
                                "-X", method, "-H", "Content-Type: application/json", "--data-binary",
                                json.dumps(body), "http://localhost/" + path], check=True)
            yield proc.pid, request
        finally:
            proc.kill()


def firecracker_check(root, args):
    # A diskless, offline fixture. No guest identity, credential, network, vsock or host drive to clone.
    memory = root / "memory"
    state = root / "state"
    with vmm(root, "seed") as (_, request):
        request("PUT", "machine-config", vcpu_count=1, mem_size_mib=args.mib)
        request("PUT", "boot-source", kernel_image_path=str(args.kernel.resolve()),
                initrd_path=str(args.initrd.resolve()), boot_args="console=ttyS0 reboot=k panic=1 pci=off")
        request("PUT", "actions", action_type="InstanceStart")
        time.sleep(args.warm)
        request("PATCH", "vm", state="Paused")
        request("PUT", "snapshot/create", snapshot_type="Full",
                snapshot_path=str(state), mem_file_path=str(memory))
    memory.chmod(0o400)
    with contextlib.ExitStack() as stack:
        pids = []
        for i in range(args.count):
            pid, request = stack.enter_context(vmm(root, str(i)))
            request("PUT", "snapshot/load", snapshot_path=str(state), resume_vm=True,
                    mem_backend={"backend_type": "File", "backend_path": str(memory)})
            pids.append(pid)
        for i in range(args.samples):
            time.sleep(1)
            print(json.dumps(dict(second=i + 1, vms=len(pids), total_kib=sample(pids))), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kernel", type=Path)
    parser.add_argument("--initrd", type=Path)
    parser.add_argument("--mib", type=int, default=32)
    parser.add_argument("--count", type=int, default=4)
    parser.add_argument("--samples", type=int, default=10)
    parser.add_argument("--warm", type=int, default=5)
    args = parser.parse_args()
    if bool(args.kernel) != bool(args.initrd) or not 2 <= args.count <= 256 or min(args.mib, args.samples, args.warm) < 1:
        parser.error("supply both kernel and initrd or neither, 2..256 copies and positive sizes/times")
    with tempfile.TemporaryDirectory(dir=".") as directory:
        path = Path(directory).resolve()
        if args.kernel:
            firecracker_check(path, args)
        else:
            mapping_check(path, args.count, args.mib)
