// 只使用当前页面的普通投稿。分 P 按 URL 对应的页码选取，不能沿用上一集的 cid。
function currentPage() {
    const url = new URL(location.href);
    const id = url.pathname.match(/^\/video\/(BV[a-zA-Z0-9]+|av\d+)(?:\/|$)/i)?.[1];
    const page = Number(url.searchParams.get('p') || 1);
    if (!id || !Number.isSafeInteger(page) || page < 1) return null;
    return { id, page, key: id + ':' + page };
}

function matchesVideo(view, route) {
    return view && (view.bvid === route.id || 'av' + view.aid === route.id.toLowerCase());
}

async function requestData(path, params, signal) {
    const url = new URL(path, 'https://api.bilibili.com');
    url.search = new URLSearchParams(params);
    let response, result;
    try {
        response = await fetch(url, {
            credentials: 'include', redirect: 'error', cache: 'no-store',
            signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
        });
        if (response.ok) result = await response.json();
    } catch {
        signal.throwIfAborted();
        throw new Error('未能连接 B 站，请检查网络后重试。');
    }
    const code = result?.code ?? response.status;
    if ([-352, -412, 412, 429].includes(code)) throw new Error('B 站暂时限制了请求，请稍后再试。');
    if ([-101, -403, 401, 403].includes(code)) throw new Error('请确认当前账号能正常播放该视频，再刷新页面。');
    if (code !== 0 || !result.data) throw new Error('无法获取视频信息（' + code + '），请刷新后重试。');
    return result.data;
}

async function resolveVideo(route, signal) {
    let view = window.__INITIAL_STATE__?.videoData;
    if (!matchesVideo(view, route) || !view.pages?.length) {
        const params = /^av/i.test(route.id) ? { aid: route.id.slice(2) } : { bvid: route.id };
        view = await requestData('/x/web-interface/view', params, signal);
    }
    if (!matchesVideo(view, route)) throw new Error('视频已切换，请重新打开下载面板。');
    const pages = view.pages || [];
    const item = pages.find(page => Number(page.page) === route.page);
    if (!item?.cid) throw new Error('找不到当前分 P，请检查视频地址。');
    const rights = view.rights || {};
    if (rights.download === 0) throw new Error('本视频已关闭下载。');
    if (rights.pay || rights.ugc_pay || rights.arc_pay || view.is_upower_exclusive || view.is_upower_preview) {
        throw new Error('暂不支持付费、充电专属或试看内容。');
    }
    if (rights.is_stein_gate) throw new Error('暂不支持互动视频。');
    const part = pages.length > 1 ? 'P' + String(route.page).padStart(2, '0') + (item.part ? ' · ' + item.part : '') : '';
    return {
        bvid: view.bvid, cid: item.cid, title: view.title || route.id, part,
        duration: Number(item.duration) || 0, cover: (view.pic || '').replace(/^http:/i, 'https:')
    };
}

function trackInfo(track, duration) {
    const { bandwidth, codecs = '' } = track;
    const backups = track.backupUrl || track.backup_url || [];
    const urls = [track.baseUrl || track.base_url, ...[].concat(backups)].filter(u => typeof u === 'string' && u);
    if (!urls.length || track.drm_tech_type || track.content_protection || track.is_drm) return null;
    const codec = [/^avc[13]/i, /^h(ev|vc)1/i, /^av01/i, /^mp4a/i].findIndex(re => re.test(codecs));
    if (codec < 0) return null;
    return {
        id: Number(track.id), urls, rank: codec, codec: ['H.264', 'H.265', 'AV1', 'AAC'][codec],
        size: Number(track.size) || Math.round((Number(bandwidth) || 0) * duration / 8),
        bandwidth: Number(bandwidth) || 0, height: Number(track.height) || 0
    };
}

function parseTracks(data, duration) {
    if (data.is_drm || data.drm_tech_type || data.is_preview) throw new Error('暂不支持加密或试看内容。');
    if (!data.dash) throw new Error('没有可用的 DASH 轨道，请确认当前分 P 能正常播放。');
    const seconds = Number(data.timelength) / 1000 || Number(data.dash.duration) || duration;
    const tracks = list => (list || []).map(item => trackInfo(item, seconds)).filter(Boolean);
    const audio = tracks(data.dash.audio).filter(a => a.rank === 3)
        .sort((a, b) => b.bandwidth - a.bandwidth)[0];
    if (!audio && (data.dash.audio?.length || data.dash.dolby?.audio?.length || data.dash.flac?.audio)) {
        throw new Error('此视频没有可用的 AAC 音轨，无法合并为有声 MP4。');
    }
    // 一个画质可能同时有三种编码，优先选兼容性更好的 AVC。展示列表只来自实际视频轨。
    const byQuality = new Map();
    for (const v of tracks(data.dash.video)) {
        if (!v.id || v.rank === 3) continue;
        const other = byQuality.get(v.id);
        if (!other || v.rank < other.rank || (v.rank === other.rank && v.bandwidth > other.bandwidth)) {
            byQuality.set(v.id, v);
        }
    }
    const qualities = Array.from(byQuality.values()).sort((a, b) => b.id - a.id).map(v => {
        const format = data.support_formats?.find(f => Number(f.quality) === v.id);
        const index = data.accept_quality?.indexOf(v.id);
        const label = format?.new_description || data.accept_description?.[index] ||
            (v.height ? v.height + 'P' : '画质 ' + v.id);
        const size = audio ? (v.size && audio.size ? v.size + audio.size : 0) : v.size;
        return { id: v.id, label, codec: v.codec, size };
    });
    if (!qualities.length && !audio) throw new Error('当前没有可保存的音视频轨道。');
    return { qualities, byQuality, audio };
}

async function resolveTracks(info, signal) {
    // 在用户打开面板后查询，不修改播放器请求。浏览器在 B 站自己的接口上自动沿用当前登录状态。
    const data = await requestData('/x/player/playurl', {
        bvid: info.bvid, cid: info.cid, fnval: 4048, fourk: 1
    }, signal);
    return parseTracks(data, info.duration);
}
