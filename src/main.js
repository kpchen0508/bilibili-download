const preferenceKey = 'bili-download-v1';
let preference = { type: 'video', quality: 0, remember: false };
try {
    const saved = JSON.parse(localStorage.getItem(preferenceKey));
    if (saved?.remember && ['video', 'audio', 'cover'].includes(saved.type) && Number.isInteger(saved.quality)) {
        preference = { type: saved.type, quality: saved.quality, remember: true };
    }
} catch { /* 禁用本地存储时仍可下载。 */ }

let model = { phase: 'loading', qualities: [] };
let catalog, lookup, job;
const ui = createDownloadUI({
    onOpen() {
        if (job) return;
        if (!catalog?.tracks || catalog.key !== currentPage()?.key || model.phase !== 'ready' || Date.now() - catalog.time > 60000) {
            loadCatalog();
        }
    },
    onRetry: loadCatalog,
    onStart: start,
    onCancel() {
        if (!job) return;
        update({ message: '正在取消…' });
        job.abort();
    },
    onPreference(next) {
        preference = next;
        try {
            if (next.remember) localStorage.setItem(preferenceKey, JSON.stringify(next));
            else localStorage.removeItem(preferenceKey);
        } catch { /* 仅在本页记忆。 */ }
    }
});

function update(patch) {
    model = { ...model, ...patch, preference };
    ui.render(model);
}

function errorMessage(error) {
    if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') return '浏览器未允许写入，请重新选择保存位置。';
    if (error?.name === 'QuotaExceededError') return '本地可用空间不足，请换一个保存位置。';
    const text = String(error?.message || '');
    if (/^(?:B 站|[\u4e00-\u9fff])/.test(text) && !/https?:/i.test(text)) return text.slice(0, 120);
    return '处理文件失败，请重新解析或尝试其他清晰度。';
}

async function loadCatalog() {
    if (job) return;
    lookup?.abort();
    const route = currentPage();
    const controller = lookup = new AbortController();
    const { signal } = controller;
    catalog = { key: route?.key, time: Date.now() };
    model = { phase: 'loading', qualities: [], title: document.querySelector('h1.video-title')?.textContent?.trim() };
    update({});
    const valid = () => !signal.aborted && currentPage()?.key === route?.key;
    try {
        if (!route) throw new Error('请在普通视频页面打开下载面板。');
        const info = await resolveVideo(route, signal);
        if (!valid()) return;
        catalog.info = info;
        update({ title: info.title, part: info.part, cover: info.cover });
        const tracks = await resolveTracks(info, signal);
        if (!valid()) return;
        catalog.tracks = tracks;
        update({ phase: 'ready', qualities: tracks.qualities, hasAudio: !!tracks.audio, audioSize: tracks.audio?.size });
    } catch (error) {
        if (valid()) update({ phase: 'error', message: errorMessage(error) });
    } finally {
        if (lookup === controller) lookup = null;
    }
}

function beforeUnload(event) {
    event.preventDefault();
    event.returnValue = true;
}

async function start(choice) {
    if (job) return;
    const route = currentPage();
    if (!route || route.key !== catalog?.key || !catalog.info) return loadCatalog();
    // 锁定开始时的轨道。下载期间即使自动连播换页，也不会把新分 P 写进原文件。
    const { info, tracks } = catalog;
    if (choice.type !== 'cover' && !tracks) return loadCatalog();
    lookup?.abort();
    const controller = job = new AbortController();
    update({ phase: 'running', filename: '', message: '', progress: null, bytes: 0, speed: 0 });
    window.addEventListener('beforeunload', beforeUnload);
    try {
        const result = await saveMedia({ info, tracks, choice, signal: controller.signal, update });
        update({ phase: 'done', progress: 1, ...result });
    } catch (error) {
        const cancelled = controller.signal.aborted || error.name === 'AbortError';
        if (!cancelled) controller.abort(); // 同时停止另一路并行读取。
        update(cancelled
            ? { phase: 'ready', message: '已取消下载' }
            : { phase: 'error', message: errorMessage(error) });
    } finally {
        window.removeEventListener('beforeunload', beforeUnload);
        job = null;
        if (route.key !== currentPage()?.key) loadCatalog();
    }
}

let scheduled = false;
function scan() {
    scheduled = false;
    const container = document.querySelector('.video-toolbar-right') ||
        document.querySelector('.video-toolbar-container, #video-toolbar');
    if (container) ui.mount(container);
    if (!job && ui.isOpen() && currentPage()?.key !== catalog?.key) loadCatalog();
}
function scheduleScan() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(scan);
}
scan();
new MutationObserver(() => {
    if (!document.getElementById('bili-download') || (ui.isOpen() && !job && currentPage()?.key !== catalog?.key)) {
        scheduleScan();
    }
}).observe(document.documentElement, { childList: true, subtree: true });
window.addEventListener('popstate', scheduleScan);
window.navigation?.addEventListener('currententrychange', scheduleScan);
