"""构建可直接复制的脚本和包含媒体库的离线 ZIP，两个版本使用同一份代码。"""
import argparse
from hashlib import sha256
from pathlib import Path
import re
import subprocess
from textwrap import indent
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "src"
NAME = "bilibili-download.user.js"
HEADER = (SRC / "header.js").read_text().strip()
REQUIRE = next(line for line in HEADER.splitlines() if "@require " in line)
URL, DIGEST = REQUIRE.split()[-1].split("#sha256=")
VERSION = re.search(r"mediabunny@([^/]+)", URL)[1]
CACHE = ROOT / ".cache" / f"mediabunny-{VERSION}.min.cjs"
PARTS = ["catalog", "transfer", "media", "save", "ui", "main"]


def library():
    if not CACHE.is_file():
        CACHE.parent.mkdir(exist_ok=True)
        raw = subprocess.check_output(["curl", "-fsSL", "--max-time", "45", "--retry", "2", URL])
        if sha256(raw).hexdigest() != DIGEST:
            raise ValueError("Mediabunny 下载校验失败")
        CACHE.write_bytes(raw)
    raw = CACHE.read_bytes()
    if sha256(raw).hexdigest() != DIGEST:
        raise ValueError("Mediabunny 缓存校验失败")
    return raw.decode()


def bundle(offline=False):
    header = HEADER
    body = "\n\n".join((SRC / (name + ".js")).read_text().strip() for name in PARTS)
    license_text = (ROOT / "LICENSE").read_text().strip()
    prelude = ""
    if offline:
        header = header.replace(REQUIRE + "\n", "").replace("@license      MIT", "@license      MIT AND MPL-2.0")
        # 保留原版依赖、版权和上游源码地址。隔离 CommonJS 检测与网页变量。
        prelude = (f"    // Mediabunny {VERSION} (MPL-2.0), unmodified. Source: "
                   f"https://www.npmjs.com/package/mediabunny/v/{VERSION}\n"
                   "    const Mediabunny = ((module) => {\n" + library() + "\n"
                   "        return Mediabunny;\n    })();\n\n")
    return (header + "\n\n/*\n" + license_text + "\n*/\n\n;(() => {\n    'use strict';\n"
            "    if (window !== window.top || document.getElementById('bili-download')) return;\n\n"
            + prelude + indent(body, "    ") + "\n})();\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--script-only", action="store_true", help="只生成使用 @require 的轻量版，无需网络")
    parser.add_argument("--check", action="store_true", help="核对已生成的脚本和离线包")
    args = parser.parse_args()
    script, archive = ROOT / NAME, ROOT / "bilibili-download.zip"
    if args.check:
        assert script.read_text() == bundle(), "请先运行 python3 build.py"
        if not args.script_only:
            with ZipFile(archive) as result:
                assert result.namelist() == [NAME]
                assert result.read(NAME).decode() == bundle(True), "离线包与源码不符"
    else:
        script.write_text(bundle())
        if not args.script_only:
            standalone = bundle(True)
            with ZipFile(archive, "w") as result:
                result.writestr(ZipInfo(NAME), standalone.encode(), compress_type=ZIP_DEFLATED)
