import hashlib
import io
from pathlib import Path
import struct
import tempfile
import unittest
import zipfile

from android.prepare import prune_standalone_for_android
from android.verify_apk import load_alignments, verify_runtime


def elf(machine=183, alignment=16384):
    data = bytearray(120)
    data[:6] = b"\x7fELF\x02\x01"
    struct.pack_into("<16sHHIQQQIHHHHHH", data, 0, bytes(data[:16]), 3, machine, 1, 0, 64, 0, 0, 64, 56, 1, 0, 0, 0)
    struct.pack_into("<IIQQQQQQ", data, 64, 1, 5, 0, 0, 0, 0, 0, alignment)
    return bytes(data)


class VerifyApkTests(unittest.TestCase):
    def test_accepts_aarch64_load_aligned_for_16kb_pages(self):
        self.assertEqual(load_alignments(elf()), [16384])

    def test_rejects_wrong_architecture_and_small_page_alignment(self):
        with self.assertRaisesRegex(ValueError, "AArch64"):
            load_alignments(elf(machine=62))
        with self.assertRaisesRegex(ValueError, "16 KB"):
            load_alignments(elf(alignment=4096))

    def test_runtime_identity_and_private_path_checks(self):
        def package(name):
            data = io.BytesIO()
            with zipfile.ZipFile(data, "w") as archive:
                archive.writestr(name, "fixture")
            return data.getvalue()

        clean = package("server.js")
        verify_runtime(clean, hashlib.sha256(clean).hexdigest().encode())
        with self.assertRaisesRegex(ValueError, "profile data"):
            verify_runtime(package("data/chats/chat.json"), hashlib.sha256(package("data/chats/chat.json")).hexdigest().encode())
        with self.assertRaisesRegex(ValueError, "private file"):
            verify_runtime(package("node_modules/example/auth.json"), hashlib.sha256(package("node_modules/example/auth.json")).hexdigest().encode())
        library = package("node_modules/example/core/credentials.mjs")
        verify_runtime(library, hashlib.sha256(library).hexdigest().encode())

    def test_rejects_android_package_and_signing_artifacts_in_server_zip(self):
        def package(name):
            data = io.BytesIO()
            with zipfile.ZipFile(data, "w") as archive:
                archive.writestr("server.js", "console.log('ok')")
                if name is not None:
                    archive.writestr(name, "payload")
            return data.getvalue()

        valid = package(None)
        verify_runtime(valid, hashlib.sha256(valid).hexdigest().encode())

        for forbidden in (
            "LearnHarness-v0.8.0-android.19-arm64-release.apk",
            "nested/app-release.APK",
            "dist/app.aab",
            "signing/release.jks",
            "debug.keystore",
        ):
            payload = package(forbidden)
            with self.assertRaisesRegex(ValueError, "Android build/signing artifact"):
                verify_runtime(payload, hashlib.sha256(payload).hexdigest().encode())

    def test_prune_standalone_removes_apk_signing_maps_and_git(self):
        with tempfile.TemporaryDirectory() as tmp:
            standalone = Path(tmp)
            keep = standalone / "server.js"
            keep.write_text("console.log('ok')")
            keep_js = standalone / "node_modules/pkg/index.js"
            keep_js.parent.mkdir(parents=True)
            keep_js.write_text("module.exports = 1;")

            removed_files = [
                standalone / "LearnHarness-v0.8.0-android.19-arm64-release.apk",
                standalone / "nested/release.aab",
                standalone / "keys/release.jks",
                standalone / "debug.keystore",
                standalone / "node_modules/pdfjs-dist/pdf.worker.mjs.map",
                standalone / ".next/static/chunks/app.js.map",
                standalone / ".git/HEAD",
            ]
            for path in removed_files:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("bloat")

            prune_standalone_for_android(standalone)

            self.assertTrue(keep.is_file())
            self.assertTrue(keep_js.is_file())
            for path in removed_files:
                self.assertFalse(path.exists(), f"Expected {path} to be pruned")
            self.assertFalse((standalone / ".git").exists())


if __name__ == "__main__":
    unittest.main()
