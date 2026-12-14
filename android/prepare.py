#!/usr/bin/env python3
"""Bundle the existing production server and checksum-pinned Android runtime."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import urllib.error
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parent
CACHE = ROOT / "runtime/cache"
NATIVE = ROOT / "app/src/main/jniLibs/arm64-v8a"
ASSETS = ROOT / "app/src/main/assets"
BASE = "https://packages.termux.dev/apt/termux-main/"
TERMUX_MIRRORS = (
    "https://packages.termux.dev/apt/termux-main/",
    "https://grimler.se/termux/termux-main/",
    "https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main/",
)
RESVG_REV = "9ca058462ac529120c8cc84ddcd6fef644cc5406"
RESVG_SHA256 = "7ce8697451237577d473361aa688917a48cba00c4a8f3302a833455c9c2013fa"
HOST_NATIVE_MAGICS = (
    b"\x7fELF",
    b"\xfe\xed\xfa\xce",
    b"\xfe\xed\xfa\xcf",
    b"\xce\xfa\xed\xfe",
    b"\xcf\xfa\xed\xfe",
    b"\xca\xfe\xba\xbe",
)
FORBIDDEN_PACKAGE_SUFFIXES = (".apk", ".aab", ".jks", ".keystore")


def run(*args, **kwargs):
    return subprocess.check_output(args, **kwargs).decode().strip()


def download(url, file, algorithm, expected):
    if not file.exists():
        temporary = file.with_suffix(".part")
        urllib.request.urlretrieve(url, temporary)
        temporary.rename(file)
    if hashlib.new(algorithm, file.read_bytes()).digest() != expected:
        raise RuntimeError(f"Checksum mismatch: {file.name}")


def download_from_mirrors(urls, file, algorithm, expected):
    if file.exists() and hashlib.new(algorithm, file.read_bytes()).digest() == expected:
        return
    last_error = None
    for url in urls:
        temporary = file.with_suffix(".part")
        try:
            urllib.request.urlretrieve(url, temporary)
            if hashlib.new(algorithm, temporary.read_bytes()).digest() != expected:
                temporary.unlink(missing_ok=True)
                raise RuntimeError(f"Checksum mismatch from {url}: {file.name}")
            temporary.rename(file)
            return
        except (urllib.error.HTTPError, urllib.error.URLError, RuntimeError) as exc:
            temporary.unlink(missing_ok=True)
            last_error = exc
    raise RuntimeError(
        f"Failed to download {file.name} from all Termux mirrors; run python3 android/update_termux_lock.py ({last_error})"
    )


def find_ndk() -> Path:
    if not os.environ.get("ANDROID_HOME"):
        raise RuntimeError("Set ANDROID_HOME to the Android SDK directory")
    sdk = Path(os.environ["ANDROID_HOME"])
    ndk = next((Path(value) for key in ("ANDROID_NDK_HOME", "ANDROID_NDK_ROOT") if (value := os.environ.get(key))), None)
    if ndk is None:
        installed = sorted((sdk / "ndk").glob("*"), reverse=True)
        if not installed:
            raise RuntimeError("Install Android NDK 27 or newer to build the 16 KB aligned resvg library")
        ndk = installed[0]
    return ndk


def ndk_host_tag() -> str:
    system = platform.system().lower()
    if system == "darwin":
        return "darwin-x86_64"
    if system == "linux":
        return "linux-x86_64"
    raise RuntimeError(f"Unsupported build host OS: {platform.system()} (use Linux or macOS)")


def find_readelf(ndk: Path) -> str:
    for candidate in ("readelf", "llvm-readelf", "greadelf"):
        found = shutil.which(candidate)
        if found:
            return found
    ndk_readelf = ndk / "toolchains/llvm/prebuilt" / ndk_host_tag() / "bin/llvm-readelf"
    if ndk_readelf.is_file():
        return str(ndk_readelf)
    raise RuntimeError("Install readelf or llvm-readelf (from Android NDK or binutils)")


def needed(file, readelf_bin: str):
    return re.findall(r"\(NEEDED\).*\[(.*?)\]", run(readelf_bin, "-d", str(file)))


def build_resvg(ndk: Path):
    archive = CACHE / "resvg-js.tar.gz"
    download(
        f"https://codeload.github.com/yisibl/resvg-js/tar.gz/{RESVG_REV}",
        archive,
        "sha256",
        bytes.fromhex(RESVG_SHA256),
    )
    source = CACHE / f"resvg-js-source-{RESVG_REV[:12]}"
    if not (source / "Cargo.toml").is_file():
        source.mkdir(exist_ok=True)
        subprocess.run(["bsdtar", "-xf", str(archive), "-C", str(source), "--strip-components", "1"], check=True)
    shutil.copyfile(ROOT / "runtime/resvg-Cargo.lock", source / "Cargo.lock")

    linker = ndk / "toolchains/llvm/prebuilt" / ndk_host_tag() / "bin/aarch64-linux-android24-clang"
    if not linker.is_file():
        raise RuntimeError(f"Android NDK linker is missing: {linker}")
    if not shutil.which("rustup") or not shutil.which("cargo"):
        raise RuntimeError("Install Rust with rustup and cargo to build the 16 KB aligned resvg library")
    subprocess.run(["rustup", "toolchain", "install", "1.99.1", "--profile", "minimal", "--target", "aarch64-linux-android"], check=True)
    env = os.environ.copy()
    env.update({
        "CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER": str(linker),
        "CC_aarch64_linux_android": str(linker),
        "CXX_aarch64_linux_android": str(linker.parent / "aarch64-linux-android24-clang++"),
        "AR_aarch64_linux_android": str(linker.parent / "llvm-ar"),
        "AR_aarch64-linux-android": str(linker.parent / "llvm-ar"),
        "RUSTFLAGS": (env.get("RUSTFLAGS", "") + " -C link-arg=-Wl,-z,max-page-size=16384").strip(),
    })
    subprocess.run(["cargo", "+1.99.1", "build", "--release", "--locked", "--target", "aarch64-linux-android"], cwd=source, env=env, check=True)
    binary = source / "target/aarch64-linux-android/release/libresvg_js.so"
    if not binary.is_file():
        raise RuntimeError("resvg Android build did not produce libresvg_js.so")
    return binary


def is_host_native_binary(file: Path) -> bool:
    if file.suffix in {".node", ".dylib", ".dll"} or re.search(r"\.so(?:\.\d+)*$", file.name):
        return True
    try:
        with file.open("rb") as handle:
            head = handle.read(4)
        return head in HOST_NATIVE_MAGICS
    except OSError:
        return False


def prune_standalone_for_android(standalone: Path) -> None:
    """Remove repo/build-only files swept in by Next.js tracing to shrink assets/server.zip."""
    pruned_bytes = 0
    for rel_dir in ("docs", "tests", "build", "src", "components", "app", "e2e", "electron", "library", ".github", ".git"):
        target = standalone / rel_dir
        if target.is_dir():
            for f in target.rglob("*"):
                if f.is_file() and not f.is_symlink():
                    pruned_bytes += f.stat().st_size
            shutil.rmtree(target, ignore_errors=True)
    for rel_file in ("tsconfig.tsbuildinfo", "package-lock.json"):
        target = standalone / rel_file
        if target.is_file():
            pruned_bytes += target.stat().st_size
            target.unlink()
    for candidate in list(standalone.rglob("*")):
        if not candidate.exists() and not candidate.is_symlink():
            continue
        if candidate.is_dir() and not candidate.is_symlink() and candidate.name == ".git":
            for f in candidate.rglob("*"):
                if f.is_file() and not f.is_symlink():
                    pruned_bytes += f.stat().st_size
            shutil.rmtree(candidate, ignore_errors=True)
            continue
        if candidate.is_file() or candidate.is_symlink():
            lower_name = candidate.name.lower()
            if lower_name.endswith(FORBIDDEN_PACKAGE_SUFFIXES) or lower_name.endswith(".map"):
                if not candidate.is_symlink():
                    pruned_bytes += candidate.stat().st_size
                candidate.unlink()
    if pruned_bytes > 0:
        print(f"Pruned {pruned_bytes / 1048576:.2f} MiB of non-runtime payload from standalone")


def restore_runtime_src_assets(standalone: Path, repo: Path = REPO) -> None:
    """Restore runtime non-TS assets under src/ that Next.js standalone needs at runtime."""
    single_files = (
        "src/agent/system-prompt.md",
        "src/server/local-stt/worker.cjs",
        "src/server/local-stt/split.cjs",
    )
    for rel_path in single_files:
        src = repo / rel_path
        if not src.is_file():
            raise RuntimeError(f"Missing required runtime asset: {src}")
        dst = standalone / rel_path
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)

    prompts_src = repo / "src/agent/prompts"
    if not prompts_src.is_dir():
        raise RuntimeError(f"Missing required runtime prompts directory: {prompts_src}")
    prompts_dst = standalone / "src/agent/prompts"
    if prompts_dst.exists():
        shutil.rmtree(prompts_dst)
    shutil.copytree(prompts_src, prompts_dst, ignore=shutil.ignore_patterns("*.ts", "*.tsx"))

    image_proc_src = repo / "src/agent/image-processing"
    if not image_proc_src.is_dir():
        raise RuntimeError(f"Missing required runtime image-processing directory: {image_proc_src}")
    image_proc_dst = standalone / "src/agent/image-processing"
    if image_proc_dst.exists():
        shutil.rmtree(image_proc_dst)
    shutil.copytree(image_proc_src, image_proc_dst, ignore=shutil.ignore_patterns("*.ts", "*.tsx"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--reuse-native", action="store_true", help="Reuse existing jniLibs/arm64-v8a and cert/notices from the previous build")
    args = parser.parse_args()

    CACHE.mkdir(parents=True, exist_ok=True)
    ASSETS.mkdir(parents=True, exist_ok=True)
    standalone = REPO / ".next/standalone"
    if not (standalone / "server.js").is_file():
        raise RuntimeError("Run npm run build and node scripts/build-server.mjs first")

    if args.reuse_native:
        if not (NATIVE / "libnode.so").is_file() or not (NATIVE / "liblh_resvg.so").is_file():
            raise RuntimeError("--reuse-native requires existing native libraries in jniLibs/arm64-v8a")
        existing_zip = ASSETS / "server.zip"
        if not existing_zip.is_file():
            raise RuntimeError("--reuse-native requires an existing assets/server.zip to reuse cert.pem and native JS shims")
        with zipfile.ZipFile(existing_zip, "r") as prev:
            for member in prev.namelist():
                if (
                    member == "cert.pem"
                    or member.startswith("android-notices/")
                    or member.startswith("node_modules/@napi-rs/canvas-android-arm64/")
                    or member.startswith("node_modules/@resvg/resvg-js-android-arm64/")
                ):
                    dest = standalone / member
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_bytes(prev.read(member))
    else:
        ndk = find_ndk()
        readelf_bin = find_readelf(ndk)
        if not shutil.which("patchelf"):
            raise RuntimeError("Install patchelf and ensure it is on PATH")
        if NATIVE.exists():
            shutil.rmtree(NATIVE)
        NATIVE.mkdir(parents=True)
        unpacked = CACHE / "termux"
        if unpacked.exists():
            shutil.rmtree(unpacked)
        unpacked.mkdir()
        packages = json.loads((ROOT / "runtime/termux-lock.json").read_text())
        for name, package in packages.items():
            file = CACHE / (name + ".deb")
            download_from_mirrors(
                [mirror + package["Filename"] for mirror in TERMUX_MIRRORS],
                file,
                "sha256",
                bytes.fromhex(package["SHA256"]),
            )
            member = next(x for x in run("bsdtar", "-tf", str(file)).splitlines() if x.startswith("data.tar."))
            data = subprocess.check_output(["bsdtar", "-xOf", str(file), member])
            subprocess.run(["bsdtar", "-xf", "-", "-C", str(unpacked)], input=data, check=True)
        prefix = unpacked / "data/data/com.termux/files/usr"
        libraries = prefix / "lib"
        # Android extracts lib*.so from the APK into an executable, read-only directory.
        mapping = {}

        def copy_library(name, source=None, destination=None):
            if name in mapping:
                return
            source = source or libraries / name
            if not source.exists():  # Android's public libc/libm/libdl/liblog.
                if name not in {"libc.so", "libm.so", "libdl.so", "liblog.so", "libandroid.so"}:
                    raise RuntimeError(f"Missing native dependency: {name}")
                return
            destination = destination or re.sub(r"\.so(?:\..*)?$", ".so", name)
            mapping[name] = destination
            shutil.copyfile(source, NATIVE / destination)
            for dependency in needed(source, readelf_bin):
                copy_library(dependency)

        copy_library("node", prefix / "bin/node", "libnode.so")
        lock = json.loads((REPO / "package-lock.json").read_text())["packages"]
        platform_packages = [
            ("@napi-rs/canvas-android-arm64", "skia.android-arm64.node", "liblh_canvas.so"),
            ("@resvg/resvg-js-android-arm64", "resvgjs.android-arm64.node", "liblh_resvg.so"),
        ]
        resvg_binary = build_resvg(ndk)
        for name, binary, destination in platform_packages:
            package = lock["node_modules/" + name]
            algorithm, expected = package["integrity"].split("-", 1)
            file = CACHE / (name.split("/")[-1] + ".tgz")
            download(package["resolved"], file, algorithm, base64.b64decode(expected))
            folder = CACHE / name.split("/")[-1]
            folder.mkdir(exist_ok=True)
            subprocess.run(["bsdtar", "-xf", str(file), "-C", str(folder)], check=True)
            native = resvg_binary if name == "@resvg/resvg-js-android-arm64" else folder / "package" / binary
            copy_library(name, native, destination)
            target = standalone / "node_modules" / name
            target.mkdir(parents=True, exist_ok=True)
            metadata = json.loads((folder / "package/package.json").read_text())
            metadata["main"] = "binding.cjs"
            (target / "package.json").write_text(json.dumps(metadata))
            (target / "binding.cjs").write_text(f"process.dlopen(module, require('node:path').join(process.env.LH_NATIVE_DIR, '{destination}'));\n")
            for license_file in (folder / "package").glob("*LICENSE*"):
                shutil.copyfile(license_file, target / license_file.name)
        for file in NATIVE.iterdir():
            for dependency in needed(file, readelf_bin):
                if dependency in mapping and mapping[dependency] != dependency:
                    run("patchelf", "--page-size", "16384", "--replace-needed", dependency, mapping[dependency], str(file))
            run("patchelf", "--page-size", "16384", "--set-rpath", "$ORIGIN", str(file))
            if file.name != "libnode.so":
                run("patchelf", "--page-size", "16384", "--set-soname", file.name, str(file))
            file.chmod(0o755)

        shutil.copyfile(prefix / "etc/tls/cert.pem", standalone / "cert.pem")
        notices = standalone / "android-notices"
        if notices.exists():
            shutil.rmtree(notices)
        shutil.copytree(prefix / "share/doc", notices / "termux/doc", symlinks=True)
        shutil.copytree(prefix / "share/LICENSES", notices / "termux/LICENSES")
        shutil.copyfile(ROOT / "runtime/termux-lock.json", notices / "termux-lock.json")
        (notices / "SOURCES.txt").write_text(
            "LearnHarness: https://github.com/amosblomqvist/learnharness (AGPL-3.0)\n"
            "Android port source accompanies the APK.\n"
            "Termux build recipes and patches: https://github.com/termux/termux-packages\n"
            "Exact binaries and SHA-256 checksums: termux-lock.json\n"
            "Node.js: https://nodejs.org/dist/v26.14.0/\n"
            f"resvg source: https://github.com/yisibl/resvg-js/tree/{RESVG_REV} (MPL-2.0); Cargo.lock accompanies the source.\n"
            "Canvas source/version: package-lock.json in the source archive.\n"
        )

    shutil.copyfile(ROOT / "runtime/entry.cjs", standalone / "entry.cjs")
    builtin_src = ROOT / "builtin-plugins"
    builtin_dst = standalone / "builtin-plugins"
    if builtin_dst.exists():
        shutil.rmtree(builtin_dst)
    if builtin_src.is_dir():
        shutil.copytree(builtin_src, builtin_dst)
    prune_standalone_for_android(standalone)
    restore_runtime_src_assets(standalone)

    links = {}
    for file in standalone.rglob("*"):
        if file.is_symlink():
            if not file.resolve().is_relative_to(standalone) or not file.exists():
                raise RuntimeError(f"Invalid standalone symlink: {file}")
            links[str(file.relative_to(standalone))] = str(file.readlink())
    (standalone / "android-symlinks.json").write_text(json.dumps(links))
    shutil.copyfile(REPO / "LICENSE", standalone / "LICENSE")
    # Restore license notices the Next file tracer may omit.
    for package_json in standalone.glob("node_modules/**/package.json"):
        relative = package_json.parent.relative_to(standalone)
        original = REPO / relative
        if original.is_dir():
            for file in original.iterdir():
                if file.is_file() and file.name.upper().startswith(("LICENSE", "COPYING", "NOTICE")):
                    shutil.copyfile(file, package_json.parent / file.name)
    output = ASSETS / "server.zip"
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        for file in sorted(standalone.rglob("*")):
            if not file.is_file():
                continue
            relative = file.relative_to(standalone)
            if relative.parts[0] == "android":
                raise RuntimeError("Run node scripts/build-server.mjs to remove Android build artifacts")
            if relative.parts[0] == "data" or (len(relative.parts) == 1 and (file.name == "auth.json" or "credentials.json" in file.name or file.name.startswith(".env"))):
                raise RuntimeError(f"Refusing private data in APK: {relative}")
            if file.name.lower().endswith(FORBIDDEN_PACKAGE_SUFFIXES):
                continue
            # Build-host native bindings (ELF / Mach-O / DLL) must never execute on the device.
            if is_host_native_binary(file):
                continue
            archive.write(file, relative)
    (ASSETS / "runtime-id.txt").write_text(hashlib.sha256(output.read_bytes()).hexdigest() + "\n")
    print(f"Android server: {output.stat().st_size // 1024 // 1024} MiB; {len(list(NATIVE.iterdir()))} native files")


if __name__ == "__main__":
    main()
