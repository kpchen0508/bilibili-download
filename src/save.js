function suggestedName(info, suffix, extension) {
    const clean = text => text
        .normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '_')
        .replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '');
    const encoder = new TextEncoder();
    function shorten(text, limit) {
        let result = '';
        for (const char of text) {
            if (encoder.encode(result + char).length > limit) break;
            result += char;
        }
        return result.trimEnd();
    }
    const part = info.part ? ' - ' + shorten(clean(info.part), 78) : '';
    const name = shorten(clean(info.title) || info.bvid, 180 - encoder.encode(part).length) + part;
    return name.trimEnd() + ' [' + suffix.replace(/[^a-zA-Z0-9\u4e00-\u9fa5 -]/g, '').slice(0, 16) + '].' + extension;
}

async function saveMedia({ info, tracks, choice, signal, update }) {
    const cover = choice.type === 'cover', audioOnly = choice.type === 'audio';
    let bytes = 0, previous = 0, speed = 0, lastTick = performance.now(), progress = null;
    function tick() {
        const now = performance.now(), elapsed = now - lastTick;
        if (elapsed < 250) return;
        speed = Math.round((bytes - previous) * 1000 / elapsed);
        previous = bytes;
        lastTick = now;
        update({ progress, bytes, speed });
    }
    const transfer = createTransfer({ signal, onBytes(delta) { bytes += delta; tick(); } });
    if (cover) {
        update({ message: '正在下载封面…' });
        const image = await transfer.fetchCover(info.cover);
        signal.throwIfAborted();
        const ext = image.type === 'image/jpeg' ? 'jpg' : image.type.split('/')[1];
        const filename = suggestedName(info, '封面', ext);
        const link = document.createElement('a');
        link.href = URL.createObjectURL(image);
        link.download = filename;
        try { link.click(); }
        finally { setTimeout(() => URL.revokeObjectURL(link.href), 60000); }
        return { filename, message: '已交给浏览器保存封面' };
    }

    // 油猴沙箱中需要在页面窗口上调用，能力检查与调用使用同一个接收者。
    const pageWindow = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
    if (typeof pageWindow.showSaveFilePicker !== 'function') {
        throw new Error('此浏览器不支持直接写入文件，请用桌面版 Chrome 或 Edge 打开。');
    }
    if (typeof Mediabunny === 'undefined') throw new Error('媒体组件未加载，请重新安装脚本或使用离线包。');
    const quality = tracks.qualities.find(q => q.id === choice.quality);
    const video = !audioOnly && tracks.byQuality.get(choice.quality);
    if (audioOnly ? !tracks.audio : !video) throw new Error('所选轨道已不可用，请重新解析。');
    const ext = audioOnly ? 'm4a' : 'mp4';
    const filename = suggestedName(info, audioOnly ? '音频' : quality.label, ext);
    const mime = audioOnly ? 'audio/mp4' : 'video/mp4';
    update({ filename, message: '请选择保存位置…' });
    // 文件选择器必须在点击调用栈内打开，前面不能 await 网络请求。
    const handle = await pageWindow.showSaveFilePicker({
        suggestedName: filename, types: [{ description: audioOnly ? 'M4A 音频' : 'MP4 视频', accept: { [mime]: ['.' + ext] } }]
    });
    signal.throwIfAborted();
    update({ filename: handle.name, message: '正在连接下载服务器…' });
    const [videoFile, audioFile] = await Promise.all([
        video ? transfer.openTrack(video.urls) : null,
        tracks.audio ? transfer.openTrack(tracks.audio.urls) : null
    ]);
    signal.throwIfAborted();
    lastTick = performance.now();
    progress = 0;
    update({ progress, message: audioOnly ? '正在保存音频…' : audioFile ? '正在下载并合并音视频…' : '正在保存无声视频…' });
    const writable = await handle.createWritable();
    const timer = setInterval(tick, 500);
    try {
        await createMediaEngine(Mediabunny).remux({
            video: videoFile, audio: audioFile, writable, signal,
            onProgress(value) { progress = value; tick(); }
        });
    } finally {
        clearInterval(timer);
    }
    return { filename: handle.name, message: '已保存到本地' };
}
