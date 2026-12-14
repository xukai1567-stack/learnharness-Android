import hashlib
import io
from pathlib import Path
import struct
import tempfile
import unittest
import zipfile

from android.prepare import prune_standalone_for_android, restore_runtime_src_assets
from android.verify_apk import REQUIRED_RUNTIME_ASSETS, load_alignments, verify_runtime


def build_server_zip(extra_entries=None, omit_required=()):
    data = io.BytesIO()
    omitted = set(omit_required)
    with zipfile.ZipFile(data, "w") as archive:
        archive.writestr("server.js", "console.log('ok')")
        for asset in REQUIRED_RUNTIME_ASSETS:
            if asset not in omitted:
                archive.writestr(asset, "fixture")
        for name, content in (extra_entries or {}).items():
            archive.writestr(name, content)
    return data.getvalue()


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
        clean = build_server_zip()
        verify_runtime(clean, hashlib.sha256(clean).hexdigest().encode())
        with self.assertRaisesRegex(ValueError, "profile data"):
            payload = build_server_zip({"data/chats/chat.json": "fixture"})
            verify_runtime(payload, hashlib.sha256(payload).hexdigest().encode())
        with self.assertRaisesRegex(ValueError, "private file"):
            payload = build_server_zip({"node_modules/example/auth.json": "fixture"})
            verify_runtime(payload, hashlib.sha256(payload).hexdigest().encode())
        library = build_server_zip({"node_modules/example/core/credentials.mjs": "fixture"})
        verify_runtime(library, hashlib.sha256(library).hexdigest().encode())

    def test_rejects_stray_top_level_library_directory(self):
        payload = build_server_zip({"library/notes.md": "stray"})
        with self.assertRaisesRegex(ValueError, "library"):
            verify_runtime(payload, hashlib.sha256(payload).hexdigest().encode())

    def test_rejects_missing_required_runtime_assets(self):
        for missing in (
            "src/agent/system-prompt.md",
            "src/agent/prompts/teacher/20-teaching.md",
        ):
            payload = build_server_zip(omit_required=(missing,))
            with self.assertRaisesRegex(ValueError, f"missing required runtime asset in server.zip: {missing}"):
                verify_runtime(payload, hashlib.sha256(payload).hexdigest().encode())

    def test_rejects_android_package_and_signing_artifacts_in_server_zip(self):
        valid = build_server_zip()
        verify_runtime(valid, hashlib.sha256(valid).hexdigest().encode())

        for forbidden in (
            "LearnHarness-v0.8.0-android.19-arm64-release.apk",
            "nested/app-release.APK",
            "dist/app.aab",
            "signing/release.jks",
            "debug.keystore",
        ):
            payload = build_server_zip({forbidden: "payload"})
            with self.assertRaisesRegex(ValueError, "Android build/signing artifact"):
                verify_runtime(payload, hashlib.sha256(payload).hexdigest().encode())

    def test_prune_standalone_removes_apk_signing_maps_library_and_git(self):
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
                standalone / "library/stray.md",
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
            self.assertFalse((standalone / "library").exists())
            self.assertFalse((standalone / ".git").exists())

    def test_restore_runtime_src_assets_copies_prompts_and_workers_without_ts(self):
        with tempfile.TemporaryDirectory() as tmp:
            standalone = Path(tmp) / "standalone"
            standalone.mkdir()
            (standalone / "src/agent/index.ts").parent.mkdir(parents=True, exist_ok=True)
            (standalone / "src/agent/index.ts").write_text("export {};")

            prune_standalone_for_android(standalone)
            restore_runtime_src_assets(standalone)

            for required in REQUIRED_RUNTIME_ASSETS:
                self.assertTrue((standalone / required).is_file(), f"Expected {required} to be restored")
            self.assertTrue((standalone / "src/server/local-stt/split.cjs").is_file())
            self.assertTrue((standalone / "src/agent/image-processing/LICENSE").is_file())
            self.assertTrue((standalone / "src/agent/image-processing/convert.d.mts").is_file())

            restored_ts = [
                p for p in (standalone / "src").rglob("*") if p.is_file() and p.suffix in {".ts", ".tsx"}
            ]
            self.assertEqual(restored_ts, [], f"Expected no .ts/.tsx files in restored src/: {restored_ts}")


if __name__ == "__main__":
    unittest.main()
