"""离线运行真实发布脚本。合成测试画面和固定频率测试音，只替代文件选择界面和网络。"""
import argparse
import base64
import json
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import parse_qs, urlsplit
from zipfile import ZipFile

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PAGE = "https://www.bilibili.com/video/BV1test12345/"
CDN = "https://test.bilivideo.com/"
COVER = "https://i0.hdslb.com/bfs/archive/cover.png"
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kz6QAAAAASUVORK5CYII=")
HEADERS = {
    "Access-Control-Allow-Origin": "https://www.bilibili.com",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Headers": "Range",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range",
}
HTML = """<!doctype html><html lang="zh-CN"><meta charset="UTF-8">
<style>body{background:#ddd}.video-toolbar-right{position:absolute;right:50px;top:30px}</style>
<div class="video-toolbar-right"></div>
<script>
window.__INITIAL_STATE__ = {videoData:{
  bvid:"BV1test12345", aid:12345, title:"摄影基础课 / 用光与构图", pic:"%s",
  pages:[{page:1,cid:101,part:"认识自然光",duration:12},{page:2,cid:102,part:"逆光人像",duration:12}]
}};
// 模拟沙箱中只有页面窗口提供保存对话框，且必须保留窗口作为调用者。
window.showSaveFilePicker = undefined;
window.unsafeWindow = {};
window.unsafeWindow.showSaveFilePicker = async function(opts) {
  if (this !== window.unsafeWindow) throw new Error('保存对话框调用窗口错误');
  if (!navigator.userActivation.isActive) throw new Error('缺少用户激活');
  if (window.cancelPicker) throw new DOMException('用户取消','AbortError');
  const dir = await navigator.storage.getDirectory();
  window.saved = await dir.getFileHandle(opts.suggestedName,{create:true});
  return window.saved;
};
</script></html>""" % COVER


def fixtures(folder):
    def generate(name, args):
        path = folder / name
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", *args,
                        "-movflags", "+dash+global_sidx+delay_moov", "-f", "mp4", str(path)], check=True)
        return path.read_bytes()

    return {
        "video.m4s": generate("video.m4s", ["testsrc2=size=640x360:rate=25:duration=12", "-c:v", "libx264",
                                            "-preset", "veryfast", "-bf", "2", "-g", "50", "-crf", "13"]),
        "audio.m4s": generate("audio.m4s", ["sine=frequency=1000:sample_rate=48000:duration=12", "-c:a", "aac"])
    }


def manifest(cid, media):
    ids = [80, 64, 32, 16] if cid == "101" else [32, 16]
    return {"code": 0, "data": {
        "accept_quality": [112, 80, 64, 32, 16],
        "accept_description": ["1080P 高码率", "1080P 高清", "720P 准高清", "480P 标清", "360P 流畅"],
        "dash": {
            "duration": 12,
            "video": [{"id": q, "codecs": "avc1.64001f", "baseUrl": CDN+"video.m4s",
                       "bandwidth": {80: 5500000, 64: 1600000, 32: 850000, 16: 450000}[q]} for q in ids],
            "audio": [{"id": 30280, "codecs": "mp4a.40.2", "base_url": CDN+"audio.m4s",
                       "size": len(media["audio.m4s"])}]
        }
    }}


def verify_export(page, folder, kind):
    saved = page.evaluate("""async () => {
        const file = await window.saved.getFile();
        return new Promise(resolve => {
            const reader = new FileReader();
            reader.onload = () => resolve([file.name, reader.result.split(',')[1]]);
            reader.readAsDataURL(file);
        });
    }""")
    assert "P01" in saved[0] and "/" not in saved[0] and saved[0].endswith(kind), saved[0]
    dest = folder / ("out." + kind)
    dest.write_bytes(base64.b64decode(saved[1]))
    data = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_streams", "-of", "json", dest]))
    streams = data["streams"]
    expected = ["h264", "aac"] if kind == "mp4" else ["aac"]
    assert [s["codec_name"] for s in streams] == expected
    assert all(abs(float(s["duration"]) - 12) < 0.1 for s in streams), streams
    assert all(abs(float(s["start_time"])) < 0.1 for s in streams), streams

    def packet_hash(path, typ):
        return subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", typ, "-show_packets",
                                        "-show_data_hash", "sha256", "-show_entries", "packet=data_hash",
                                        "-of", "csv=p=0", path]).splitlines()

    for stream in streams:
        name = stream["codec_type"]
        assert packet_hash(dest, name[0]) == packet_hash(folder / (name + ".m4s"), name[0]), name
    print("PASS", kind, expected, dest.stat().st_size, "bytes")


def check(page, code, folder, media, screenshots):
    errors, seen, pending = [], [], []
    flags = {"hold": False, "deny": False, "delay": False, "hidden": False}
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.set_default_timeout(8000)

    def route_request(route):
        request = route.request
        url = urlsplit(request.url)
        if request.url == PAGE:
            return route.fulfill(body=HTML, content_type="text/html")
        if request.method == "OPTIONS":
            return route.fulfill(status=204, headers=HEADERS)
        if url.hostname == "api.bilibili.com" and url.path == "/x/player/playurl":
            cid = parse_qs(url.query)["cid"][0]
            seen.append(cid)
            if flags["delay"]:
                pending.append(route)
                return
            body = {"code": -412} if flags["deny"] else manifest(cid, media)
            return route.fulfill(json=body, headers=HEADERS)
        if request.url == COVER:
            return route.fulfill(body=PNG, content_type="image/png", headers=HEADERS)
        if request.url.startswith(CDN):
            content = media[url.path[1:]]
            if request.method == "HEAD":
                if flags["hidden"]:
                    return route.fulfill(status=405, headers=HEADERS)
                return route.fulfill(headers={**HEADERS, "Content-Length": str(len(content))})
            if flags["hold"]:
                pending.append(route)
                return
            start, end = map(int, re.fullmatch(r"bytes=(\d+)-(\d+)", request.headers["range"]).groups())
            headers = {**HEADERS, "Content-Range": f"bytes {start}-{end}/{len(content)}"}
            if flags["hidden"]:
                headers["Access-Control-Expose-Headers"] = "Content-Length"
            return route.fulfill(status=206, body=content[start:end+1], headers=headers)
        errors.append("访问了未预期的地址 " + url.path)
        route.abort()

    page.route("**/*", route_request)
    page.goto(PAGE)
    page.evaluate("""size => {
        window.probes = [];
        window.GM_xmlhttpRequest = options => {
            probes.push([options.url, options.headers.Range, options.anonymous]);
            queueMicrotask(() => options.onload({
                status: 206, responseHeaders: 'Content-Range: bytes 0-0/' + size
            }));
        };
    }""", len(media["audio.m4s"]))
    page.evaluate(code)
    page.evaluate(code)
    ui = page.locator("#bili-download")
    expect(ui).to_have_count(1)
    get = ui.locator
    get("#trigger").click()
    expect(get(".choice")).to_have_count(4)
    expect(get("#part")).to_contain_text("P01")
    expect(get("#qualities input:checked")).to_have_value("80")
    assert seen == ["101"]
    if screenshots:
        (ROOT / "screenshots").mkdir(exist_ok=True)
        for scheme in ("light", "dark"):
            page.emulate_media(color_scheme=scheme)
            get("dialog").screenshot(path=ROOT / "screenshots" / (scheme + ".png"), omit_background=True)
        page.emulate_media(color_scheme="light")
    get('[data-quality="64"]').click()
    get("#remember").check()
    assert page.evaluate("JSON.parse(localStorage.getItem('bili-download-v1')).quality") == 64
    get("#start").click()
    expect(get("#message")).to_have_text("已保存到本地", timeout=20000)
    verify_export(page, folder, "mp4")
    assert page.evaluate("probes") == []
    flags["hidden"] = True
    get('[data-type="audio"]').click()
    get("#start").click()
    expect(get("#filename")).to_contain_text(".m4a")
    expect(get("#message")).to_have_text("已保存到本地")
    verify_export(page, folder, "m4a")
    assert page.evaluate("probes") == [[CDN + "audio.m4s", "bytes=0-0", True]]
    flags["hidden"] = False
    print("PASS 页面窗口保存对话框、仅在总长不可见时匿名补查一个字节")
    get('[data-type="cover"]').click()
    with page.expect_download() as event:
        get("#start").click()
    assert event.value.suggested_filename.endswith(".png") and event.value.path().read_bytes() == PNG
    get('[data-type="video"]').click()
    page.evaluate("window.cancelPicker = true")
    get("#start").click()
    expect(get("#message")).to_have_text("已取消下载")
    page.evaluate("window.cancelPicker = false")

    # 新任务写入既有文件，中途取消。原文件应保留。
    flags["hold"] = True
    get("#start").click()
    expect(get("#message")).to_contain_text("正在下载并合并")
    get("#collapse").click()
    get("#trigger").click()
    get("#cancel").click()
    expect(get("#message")).to_have_text("已取消下载")
    flags["hold"] = False
    assert pending
    while pending:
        pending.pop().abort()
    verify_export(page, folder, "mp4")

    # 下载时切换分 P。任务仍然写入 P01，完成后面板才切到 P02。
    flags["hold"] = True
    get("#start").click()
    expect(get("#message")).to_contain_text("正在下载并合并")
    page.evaluate("history.pushState({}, '', '?p=2')")
    expect(get("#part")).to_contain_text("P01")
    for _ in range(30):
        if pending:
            break
        page.wait_for_timeout(10)
    assert pending
    flags["hold"] = False
    while pending:
        route_request(pending.pop())
    expect(get("#part")).to_contain_text("P02")
    expect(get(".choice")).to_have_count(2)
    verify_export(page, folder, "mp4")
    page.evaluate("history.pushState({}, '', '?p=1')")
    expect(get(".choice")).to_have_count(4)

    # 页面复用工具栏及替换工具栏、异步返回、降档与错误恢复。
    flags["delay"] = True
    page.evaluate("history.pushState({}, '', '?p=2')")
    expect(get("#part")).to_contain_text("P02")
    expect(get("#start")).to_be_disabled()
    for _ in range(30):
        if pending:
            break
        page.wait_for_timeout(10)
    assert pending
    flags["delay"] = False
    page.evaluate("history.pushState({}, '', '?p=1')")
    expect(get(".choice")).to_have_count(4)
    pending.pop().fulfill(json=manifest("102", media), headers=HEADERS)
    expect(get("#part")).to_contain_text("P01")
    flags["deny"] = True
    page.evaluate("history.pushState({}, '', '?p=2')")
    expect(get("#message")).to_contain_text("限制")
    flags["deny"] = False
    get("#retry").click()
    expect(get(".choice")).to_have_count(2)
    expect(get("#qualities input:checked")).to_have_value("32")
    page.keyboard.press("Escape")
    page.evaluate("document.querySelector('.video-toolbar-right').outerHTML='<div class=video-toolbar-right></div>'")
    get("#trigger").click()
    expect(get("#part")).to_contain_text("P02")
    expect(get("#qualities input:checked")).to_have_value("32")
    get("#remember").uncheck()
    assert page.evaluate("localStorage.getItem('bili-download-v1')") is None
    assert not errors, errors
    print("PASS 封面、偏好、取消、分 P、重复挂载、迟到响应与限流恢复")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--screenshots", action="store_true")
    parser.add_argument("--light", action="store_true", help="模拟 Tampermonkey 加载 @require")
    args = parser.parse_args()
    if args.light:
        import sys
        sys.path.insert(0, str(ROOT))
        from build import library
        script = "(() => {\n" + library() + "\n" + (ROOT / "bilibili-download.user.js").read_text() + "\n})();"
    else:
        with ZipFile(ROOT / "bilibili-download.zip") as archive:
            script = archive.read("bilibili-download.user.js").decode()
    header = script.split("// ==UserScript==", 1)[1].split("// ==/UserScript==", 1)[0]
    assert set(re.findall(r"^// @grant\s+(\S+)", header, re.M)) == {"GM_xmlhttpRequest", "unsafeWindow"}
    assert set(re.findall(r"^// @connect\s+(\S+)", header, re.M)) == {
        "bilivideo.com", "bilivideo.com.cn", "mcdn.bilivideo.cn"
    }
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as p:
        root = Path(tmp)
        tracks = fixtures(root)
        browser = p.chromium.launch(channel="chrome", headless=True)
        try:
            check(browser.new_page(locale="zh-CN", service_workers="block"), script, root, tracks, args.screenshots)
        finally:
            browser.close()
