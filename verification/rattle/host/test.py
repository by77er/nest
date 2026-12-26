"""Fault and recovery checks against the compiled host process."""
from pathlib import Path
from subprocess import PIPE, Popen, run
from tempfile import TemporaryDirectory
import unittest

BIN = Path(__file__).resolve().parents[1] / "out/nest-host"


class HostTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def invoke(self, data="", mode="init", epoch=1, success=True):
        r = run([BIN, mode, str(epoch)], cwd=self.root, input=data, text=True,
                capture_output=True, timeout=10)
        self.assertEqual(r.returncode == 0, success, r.stderr)
        return r.stdout.splitlines()

    def test_retry_and_wake(self):
        self.assertEqual(self.invoke("""write 1 500 100 0 a shared disk
begin 1 400 90 1
abort 1 399 89 1
begin 1 380 85 1
begin 1 375 80 2
ack 1 370 75 2
publish 1 360 70 2
timeout 1 350 60 2
write 1 340 50 0 overwritten
ack 1 330 40 1
ack 2 320 30 2
abort 1 315 25 2
ack 1 310 20 2
wake 1 300 10 0
read 1 299 9 0
"""), ["written", "paused", "running", "refused", "paused", "refused", "published",
       "pending", "refused", "refused", "stale", "refused", "suspended", "running",
       "data a shared disk", "running"])

    def test_crash_after_publication(self):
        with Popen([BIN, "init", "5"], cwd=self.root, text=True, stdin=PIPE, stdout=PIPE) as p:
            try:
                p.stdin.write("write 5 3 3 0 committed\nbegin 5 3 3 1\npublish 5 2 2 1\n")
                p.stdin.flush()
                self.assertEqual([p.stdout.readline().strip() for _ in range(3)],
                                 ["written", "paused", "published"])
                self.invoke(mode="restore", epoch=6, success=False)
            finally:
                p.kill()
        self.invoke(mode="restore", epoch=5, success=False)
        (self.root / "disk").unlink()
        self.assertEqual(self.invoke("read 6 1 1 0\n", "restore", 6), ["data committed", "running"])

    def test_fence_cannot_be_undone(self):
        for epoch, clocks in [(1, "0 4"), (2, "4 0")]:
            self.assertEqual(self.invoke(
                f"begin {epoch} 3 3 1\nack {epoch} {clocks} 1\nwake {epoch} 1 1 0\n",
                "init" if epoch == 1 else "restore", epoch), ["paused", "fenced", "fenced"])

    def test_missing_head_is_not_an_empty_disk(self):
        self.invoke()
        (self.root / "head").unlink()
        self.invoke(mode="restore", epoch=2, success=False)
        self.invoke(epoch=2, success=False)
        self.assertFalse((self.root / "head").exists())

    def test_partial_write_is_not_committed(self):
        self.invoke("write 1 3 3 0 tentative\nbegin 1 2 2 1\n")
        (self.root / "pending").write_bytes(b"incomplete")
        self.assertEqual(self.invoke("read 2 2 2 0\n", "restore", 2), ["data ", "running"])

        self.assertEqual((self.root / "salvage-1").read_bytes(), b"tentative")

    def test_conflicting_salvage_cannot_be_overwritten(self):
        self.invoke("write 1 2 2 0 changed\n")
        (self.root / "salvage-1").write_bytes(b"older")
        self.invoke(mode="restore", epoch=2, success=False)
        self.assertEqual((self.root / "salvage-1").read_bytes(), b"older")
        self.assertEqual((self.root / "disk").read_bytes(), b"changed")
        self.assertEqual((self.root / "epoch").read_bytes(), b"1")

    def test_missing_live_disk(self):
        with Popen([BIN, "init", "1"], cwd=self.root, text=True, stdin=PIPE, stdout=PIPE, stderr=PIPE) as p:
            try:
                p.stdin.write("begin 1 2 2 1\n")
                p.stdin.flush()
                self.assertEqual(p.stdout.readline().strip(), "paused")
                (self.root / "disk").unlink()
                out, _ = p.communicate("publish 1 2 2 1\nack 1 1 1 1\n", timeout=10)
                self.assertNotEqual(p.returncode, 0)
                self.assertNotIn("suspended", out)
            finally:
                if p.poll() is None:
                    p.kill()


if __name__ == "__main__":
    unittest.main()
