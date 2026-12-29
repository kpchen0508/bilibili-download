// ==UserScript==
// @name         哔哩哔哩 · 视频下载
// @namespace    kpchen/bilibili-download
// @version      1.0.0
// @author       kpchen
// @license      MIT
// @description  在 B 站普通视频页按可用清晰度保存当前分 P。在浏览器中合并 MP4，支持另存音频 M4A、封面和取消下载。
// @match        https://www.bilibili.com/video/*
// @noframes
// @run-at       document-end
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      bilivideo.com
// @connect      bilivideo.com.cn
// @connect      mcdn.bilivideo.cn
// @require      https://unpkg.com/mediabunny@1.66.8/dist/bundles/mediabunny.min.cjs#sha256=444d8b97aae51b9c702b3eba5506ac45b2aee96bc41d9e76525e7fb957bcb65d
// ==/UserScript==

/*
MIT License

Copyright (c) 2026 kpchen

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

;(() => {
    'use strict';
    if (window !== window.top || document.getElementById('bili-download')) return;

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

    // 视频、音频和封面都由 B 站 CDN 直接提供。只读取播放器当前给出的地址。
    function createTransfer({ signal, onBytes = () => {} }) {
        const blockSize = 4 * 1024 * 1024;
        const maxCoverSize = 16 * 1024 * 1024;
        const mediaHosts = /(^|\.)bilivideo\.(com(\.cn)?|cn)$/;
        const coverHosts = /(^|\.)(hdslb|biliimg)\.com$/;

        class DownloadError extends Error {
            constructor(message, retry = false, status = 0) {
                super(message);
                this.retry = retry;
                this.status = status;
            }
        }

        function cdnUrl(value, hosts) {
            if (typeof value !== 'string') return null;
            try {
                const url = new URL(value.startsWith('//') ? 'https:' + value : value);
                if (url.protocol === 'http:') url.protocol = 'https:';
                if (url.protocol !== 'https:' || url.username || url.password || !hosts.test(url.hostname)) return null;
                return url.href;
            } catch { return null; }
        }

        function checkCancelled() {
            if (signal?.aborted) throw new DOMException('下载已取消', 'AbortError');
        }

        // 超时按连续无数据的时间计算，避免误伤低速下载。错误信息不包含临时播放地址。
        async function request(url, options, receive) {
            checkCancelled();
            const controller = new AbortController();
            const abort = () => controller.abort();
            let timer;
            function resetTimeout() {
                clearTimeout(timer);
                timer = setTimeout(abort, 25000);
            }
            signal?.addEventListener('abort', abort, { once: true });
            resetTimeout();
            try {
                const response = await fetch(url, {
                    ...options, credentials: 'omit', redirect: 'error', signal: controller.signal
                });
                if (!response.ok) {
                    if (options.method === 'HEAD' && [400, 403, 405, 501].includes(response.status)) return 0;
                    if ([401, 403, 410].includes(response.status)) {
                        throw new DownloadError('下载地址不可用，请刷新视频页后重试');
                    }
                    if (response.status === 429) throw new DownloadError('请求过于频繁，请稍后重试', false, 429);
                    throw new DownloadError(`下载请求失败（HTTP ${response.status}）`, response.status >= 500);
                }
                const result = await receive(response, resetTimeout);
                checkCancelled();
                return result;
            } catch (error) {
                checkCancelled();
                if (error instanceof DownloadError) throw error;
                if (controller.signal.aborted) throw new DownloadError('下载超时，请检查网络后重试', true);
                throw new DownloadError('无法连接下载服务器，请检查网络或刷新视频页后重试', true);
            } finally {
                clearTimeout(timer);
                signal?.removeEventListener('abort', abort);
                abort(); // 服务器忽略 Range 或头部校验失败时，不再接收响应正文。
            }
        }

        async function readBody(response, resetTimeout, limit, write) {
            if (!response.body) throw new DownloadError('服务器未返回文件内容', true);
            const reader = response.body.getReader();
            let offset = 0;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    checkCancelled();
                    if (done) break;
                    resetTimeout();
                    if (offset + value.length > limit) throw new DownloadError('返回的文件超出预期大小');
                    write(value, offset);
                    offset += value.length;
                    onBytes(value.length);
                }
            } finally { reader.releaseLock(); }
            const length = response.headers.get('Content-Length');
            if (!offset || (length !== null && Number(length) !== offset)) {
                throw new DownloadError('文件接收不完整，请重试', true);
            }
            return offset;
        }

        // openTrack 已校验媒体域名。仅在页面读不到总长时匿名补查，额外授权由油猴判断。
        function probeSize(url) {
            if (typeof GM_xmlhttpRequest !== 'function') return 0;
            checkCancelled();
            return new Promise(resolve => {
                let handle;
                function finish(size) {
                    signal?.removeEventListener('abort', cancel);
                    resolve(size);
                }
                function cancel() {
                    finish(0);
                    handle?.abort?.();
                }
                const fail = () => finish(0);
                signal?.addEventListener('abort', cancel, { once: true });
                try {
                    handle = GM_xmlhttpRequest({
                        method: 'GET', url, headers: { Range: 'bytes=0-0' },
                        anonymous: true, timeout: 25000,
                        onload(response) {
                            const match = response.status === 206 &&
                                /^content-range:\s*bytes 0-0\/(\d+)\s*$/im.exec(response.responseHeaders);
                            const total = match ? Number(match[1]) : 0;
                            finish(Number.isSafeInteger(total) && total > 0 ? total : 0);
                        },
                        onerror: fail, ontimeout: fail, onabort: fail
                    });
                } catch (error) {
                    signal?.removeEventListener('abort', cancel);
                    // 让 request 和 withBackup 统一处理同步异常，优先换线，最多额外重试一次。
                    throw error;
                }
            });
        }

        async function range(url, start, target, size) {
            const last = start + target.length - 1;
            const headers = { Range: `bytes=${start}-${last}` };
            return request(url, { headers }, async (response, resetTimeout) => {
                if (response.status !== 206) throw new DownloadError('该线路不支持分段下载');
                // 分段的 Content-Length 仅是当前分段长度，不能用作文件总长。
                const rangeHeader = response.headers.get('Content-Range');
                if (rangeHeader !== null) {
                    const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(rangeHeader);
                    const total = Number(match?.[3]);
                    if (!match || +match[1] !== start || +match[2] !== last ||
                        !Number.isSafeInteger(total) || total <= last || (size && size !== total)) {
                        throw new DownloadError('下载分段与原文件不符，请刷新视频页后重试');
                    }
                    size = total;
                }
                if (!size) size = await probeSize(url);
                if (!size) throw new DownloadError('无法读取文件总大小，请刷新视频页后重试');
                const length = response.headers.get('Content-Length');
                if (length !== null && Number(length) !== target.length) {
                    throw new DownloadError('服务器返回的分段长度有误');
                }
                const count = await readBody(response, resetTimeout, target.length, (bytes, offset) => target.set(bytes, offset));
                if (count !== target.length) throw new DownloadError('下载分段不完整，请重试', true);
                return size;
            });
        }

        async function getSize(url) {
            try {
                const size = await request(url, { method: 'HEAD' }, response =>
                    response.status === 200 ? Number(response.headers.get('Content-Length')) : 0);
                if (Number.isSafeInteger(size) && size > 0) return size;
            } catch (error) {
                checkCancelled();
                if (!error.retry) throw error;
            }
            // 个别线路仅支持 GET，通过一个字节的分段响应读取总大小。
            return range(url, 0, new Uint8Array(1));
        }

        async function openTrack(urls) {
            const sources = [...new Set(urls.map(url => cdnUrl(url, mediaHosts)).filter(Boolean))];
            if (!sources.length) throw new DownloadError('未找到支持的视频或音频下载地址');
            const lengths = new Map();
            let preferred = sources[0], size;

            async function withBackup(action) {
                const candidates = [preferred, ...sources.filter(url => url !== preferred)];
                for (let index = 0; index < candidates.length; index++) {
                    checkCancelled();
                    const url = candidates[index];
                    try {
                        if (!lengths.has(url)) lengths.set(url, await getSize(url));
                        if (size && lengths.get(url) !== size) throw new DownloadError('备用线路文件大小不一致');
                        const result = await action(url);
                        preferred = url;
                        return result;
                    } catch (error) {
                        checkCancelled();
                        if (error.status === 429) throw error;
                        // 瞬时网络故障只额外重试一次，优先尝试其他线路。
                        if (error.retry && candidates.length === sources.length) candidates.push(url);
                        if (index === candidates.length - 1) throw error;
                    }
                }
            }

            size = await withBackup(url => lengths.get(url));
            async function read(start, endExclusive) {
                checkCancelled();
                if (!Number.isSafeInteger(start) || !Number.isSafeInteger(endExclusive) ||
                    start < 0 || start > endExclusive || endExclusive > size) {
                    throw new RangeError('读取范围超出音视频文件大小');
                }
                const data = new Uint8Array(endExclusive - start);
                for (let offset = 0; offset < data.length; offset += blockSize) {
                    const chunk = data.subarray(offset, offset + blockSize);
                    await withBackup(url => range(url, start + offset, chunk, size));
                }
                return data;
            }
            return { size, read };
        }

        async function fetchCover(value) {
            const url = cdnUrl(value, coverHosts);
            if (!url) throw new DownloadError('未找到支持的封面下载地址');
            return request(url, {}, async (response, resetTimeout) => {
                const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
                if (response.status !== 200 || !/^image\/(jpeg|png|webp|gif|avif)$/.test(type)) {
                    throw new DownloadError('未获取到支持的封面图片');
                }
                if (Number(response.headers.get('Content-Length')) > maxCoverSize) {
                    throw new DownloadError('封面超过 16 MB，已停止下载');
                }
                const chunks = [];
                await readBody(response, resetTimeout, maxCoverSize, bytes => chunks.push(bytes));
                return new Blob(chunks, { type });
            });
        }

        return { openTrack, fetchCover };
    }

    // 仅传递压缩包和原始时间戳，浏览器无需解码视频。输入包含各自的 MP4 初始化段。
    function createMediaEngine(Mediabunny) {
        const M = Mediabunny;
        const MiB = 1024 * 1024;

        async function remux({ video, audio, writable, signal, onProgress }) {
            const writer = writable.getWriter();
            const inputs = [];
            const iterators = [];
            let output, readError;

            function check() {
                signal?.throwIfAborted();
                if (readError) throw readError;
            }

            function dispose() {
                for (const input of inputs) input.dispose();
            }

            async function prepare(file, isVideo) {
                const input = new M.Input({
                    formats: [M.MP4, M.QTFF],
                    source: new M.CustomSource({
                        getSize: () => file.size,
                        read: (start, end) => {
                            check();
                            return file.read(start, end);
                        },
                        prefetchProfile: 'network',
                        maxCacheSize: 24 * MiB,
                        handleUnhandledError(error) { readError ??= error; },
                    }),
                });
                inputs.push(input);
                const track = isVideo ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack();
                const kind = isVideo ? '视频' : '音频';
                if (!track) throw new Error(`未找到${kind}轨道，请刷新页面后重试`);
                const codec = await track.getCodec();
                const decoderConfig = await track.getDecoderConfig();
                if (!decoderConfig || !(isVideo ? ['avc', 'hevc', 'av1'].includes(codec) : codec === 'aac')) {
                    throw new Error(`不支持此${kind}编码，请换一个清晰度`);
                }
                const source = isVideo ? new M.EncodedVideoPacketSource(codec) : new M.EncodedAudioPacketSource(codec);
                const iterator = new M.EncodedPacketSink(track).packets();
                iterators.push(iterator);
                const { value: packet } = await iterator.next();
                if (!packet) throw new Error(`${kind}轨道没有数据`);
                const transformationMatrix = isVideo ? await track.getTransformationMatrix() : undefined;
                return { isVideo, source, transformationMatrix, iterator, packet, meta: { decoderConfig } };
            }

            try {
                check();
                if (!video && !audio) throw new Error('没有可保存的音视频轨道');
                signal?.addEventListener('abort', dispose, { once: true });
                const tracks = await Promise.all([
                    video && prepare(video, true),
                    audio && prepare(audio, false),
                ].filter(Boolean));
                check();

                // Mediabunny 在 cancel 时也会 close 目标流。隔一层流，只在 finalize 成功后提交真实文件。
                const target = new M.StreamTarget(new WritableStream({
                    write(chunk) {
                        check();
                        return writer.write(chunk);
                    },
                }), { chunked: true, chunkSize: MiB });
                output = new M.Output({ format: new M.Mp4OutputFormat({ fastStart: false }), target });
                for (const track of tracks) {
                    if (track.isVideo) {
                        output.addVideoTrack(track.source, { transformationMatrix: track.transformationMatrix });
                    } else {
                        output.addAudioTrack(track.source);
                    }
                }
                await output.start();

                const total = (video?.size || 0) + (audio?.size || 0);
                let processed = 0, lastProgress = 0;
                while (tracks.length) {
                    check();
                    // 只比较两轨队头，保持各轨的解码顺序，不能按显示时间重排 B 帧。
                    const track = tracks.length === 2 && tracks[1].packet.timestamp < tracks[0].packet.timestamp
                        ? tracks[1] : tracks[0];
                    await track.source.add(track.packet, track.meta);
                    track.meta = undefined;
                    processed += track.packet.data.byteLength;
                    const progress = Math.min(0.99, processed / total);
                    if (progress - lastProgress >= 0.001) {
                        onProgress?.(progress);
                        lastProgress = progress;
                    }
                    check();
                    track.packet = (await track.iterator.next()).value;
                    if (!track.packet) {
                        track.source.close();
                        tracks.splice(tracks.indexOf(track), 1);
                    }
                }
                check();
                await output.finalize();
                check();
                await writer.close();
            } catch (error) {
                await output?.cancel().catch(() => {});
                await writer.abort(error).catch(() => {});
                signal?.throwIfAborted();
                throw error;
            } finally {
                signal?.removeEventListener('abort', dispose);
                for (const iterator of iterators) await iterator.return();
                dispose();
                writer.releaseLock();
            }
            onProgress?.(1);
        }

        return { remux };
    }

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

    function createDownloadUI({ onOpen, onStart, onCancel, onRetry, onPreference }) {
        const host = document.createElement('span');
        host.id = 'bili-download';
        const ui = host.attachShadow({ mode: 'open' });
        const downloadIcon = `<svg width="21" height="21" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 3v12m-5-5 5 5 5-5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>
        </svg>`;
        ui.innerHTML = `
        <style>
            :host {
                all: initial; display: inline-flex; align-items: center; margin-right: 16px; flex-shrink: 0;
                font: 400 14px/1.5 "PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif;
                font-variant-numeric: tabular-nums; color-scheme: light dark;
                --paper: light-dark(#fff,#202226); --ink: light-dark(#18191c,#f4f5f7);
                --muted: light-dark(#61666d,#b8bec6); --soft: light-dark(#f1f2f3,#30343b);
                --line: light-dark(#e3e5e7,#41464f); --blue: light-dark(#007eae,#54d2ff);
                --tint: light-dark(#e8f8ff,#123849); --warn: light-dark(#b52e4b,#ff9bab);
            }
            :host-context([data-theme="light"]) { color-scheme: light }
            :host-context([data-theme="dark"]), :host-context(.bili-dark) { color-scheme: dark }
            *, *::before, *::after { box-sizing: border-box }
            [hidden] { display: none !important }
            button, label { cursor: pointer; user-select: none }
            button, input { color: inherit; font: inherit; margin: 0; padding: 0; background: none; border: none }
            button, header, #trigger, footer, #transfer, .choice, #save { display: flex; align-items: center }
            button { justify-content: center; gap: 6px; border-radius: 8px; transition: background .15s, color .15s }
            button:disabled, label:has(:disabled) { cursor: default; opacity: .47 }
            button:focus-visible, label:has(:focus-visible) { outline: 2px solid #00aeec; outline-offset: 2px }
            svg { display: block; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round }
            #trigger { height: 32px; color: var(--text2, var(--muted)); white-space: nowrap; gap: 4px }
            #trigger:hover, #trigger[aria-expanded=true], #trigger.active { color: var(--brand_blue,#00aeec) }
            dialog {
                background: var(--paper); color: var(--ink); width: min(392px, 100vw - 24px);
                max-width: none; max-height: calc(100dvh - 32px); margin: auto; border: 0; padding: 0;
                border-radius: 16px; font: inherit; text-align: left; overscroll-behavior: contain;
                box-shadow: 0 16px 60px #07182433, 0 2px 10px #07182412;
            }
            dialog::backdrop { background: rgb(6 13 22 / 38%) }
            article { padding: 20px 22px 22px }
            header { gap: 7px; font-weight: 600; font-size: 17px; margin-bottom: 12px }
            header > svg { color: #00aeec }
            #close { width: 32px; height: 32px; margin: -3px -6px -3px auto; color: var(--muted) }
            #close:hover { background: var(--soft) }
            #title, #part, #filename {
                display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
                overflow: hidden; overflow-wrap: anywhere;
            }
            #title { font-weight: 500; font-size: 15px }
            #part, #filename, #note, #message, #transfer, #save, .choice small { color: var(--muted); font-size: 13px }
            #part { margin-top: 4px; -webkit-line-clamp: 1 }
            #types { display: grid; grid-template-columns: repeat(3,1fr); margin: 18px 0 14px; background: var(--soft); padding: 3px; border-radius: 9px }
            #types label { padding: 6px 0; text-align: center; color: var(--muted); font-size: 13px; border-radius: 7px }
            #types label:has(:checked) { background: var(--paper); color: var(--blue); font-weight: 600; box-shadow: 0 1px 4px #0001 }
            #types label:hover:has(:enabled) { color: var(--blue) }
            [type=radio] { width: 1px; height: 1px; position: absolute; opacity: 0 }
            #qualities { position: relative; display: grid; gap: 4px; max-height: 210px; overflow: auto; overscroll-behavior: contain }
            .choice { padding: 10px 11px; min-height: 42px; gap: 8px; border-radius: 8px; font-weight: 500 }
            .choice:has(:focus-visible) { outline-offset: -2px }
            .choice:hover { background: var(--soft) }
            .choice::before { content: ""; flex: 0 0 auto; width: 14px; height: 14px; border-radius: 50%; border: 1px solid var(--muted) }
            .choice:has(:checked) { background: var(--tint); color: var(--blue) }
            .choice:has(:checked)::before { background: var(--paper); border: 4px solid #00aeec }
            .choice small { font-size: 12px; font-weight: 400; white-space: nowrap }
            .choice small:last-child { margin-left: auto }
            #note { margin-top: 12px }
            #save { gap: 6px; width: fit-content; margin-top: 12px }
            #remember { width: 15px; height: 15px; accent-color: #009dce; cursor: pointer }
            #status { margin-top: 16px; overflow-wrap: anywhere }
            #filename { margin-top: 6px }
            #message.error { color: var(--warn) }
            #message.done { color: var(--blue) }
            #transfer { justify-content: space-between; gap: 8px }
            #percent { color: var(--blue); font-weight: 600 }
            progress { display: block; width: 100%; height: 7px; margin: 16px 0 10px; accent-color: #00aeec; border: none }
            progress::-webkit-progress-bar { border-radius: 4px; background: var(--soft) }
            progress::-webkit-progress-value { border-radius: 4px; background: #00aeec }
            footer { gap: 10px; margin-top: 18px }
            footer button { height: 40px; padding-inline: 14px; background: var(--soft); font-weight: 500 }
            footer button:hover:enabled { color: var(--blue) }
            #start, #collapse { flex: 1; color: #fff; background: #009acf }
            #start:hover:enabled, #collapse:hover { background: #0086b9; color: #fff }
            @media(max-width: 360px) {
                article { padding: 16px }
                .choice { padding-inline: 7px; gap: 5px }
                #types label { font-size: 12px }
            }
        </style>
        <button id="trigger" type="button" aria-haspopup="dialog" aria-controls="panel" aria-expanded="false">
            ${downloadIcon}<span>下载</span>
        </button>
        <dialog id="panel" aria-labelledby="heading" aria-describedby="title part">
            <article>
                <header>${downloadIcon}<span id="heading">下载到本地</span>
                    <button id="close" aria-label="关闭" autofocus>
                        <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5l14 14M19 5 5 19"/></svg>
                    </button>
                </header>
                <div id="title"></div>
                <div id="part"></div>
                <div id="options">
                    <div id="types" role="radiogroup" aria-label="下载类型">
                        <label data-type="video"><input type="radio" name="type" value="video">视频 MP4</label>
                        <label data-type="audio"><input type="radio" name="type" value="audio">音频 M4A</label>
                        <label data-type="cover"><input type="radio" name="type" value="cover">封面</label>
                    </div>
                    <div id="qualities" role="radiogroup" aria-label="视频清晰度"></div>
                    <div id="note"></div>
                    <label id="save"><input type="checkbox" id="remember">记住下载类型和清晰度</label>
                </div>
                <div id="status" role="status">
                    <div id="message"></div>
                    <div id="filename"></div>
                </div>
                <div id="running">
                    <progress id="progress" max="1" aria-label="下载进度"></progress>
                    <div id="transfer"><span id="percent"></span><span id="bytes"></span><span id="speed"></span></div>
                </div>
                <footer>
                    <button id="retry">重新解析</button>
                    <button id="start">开始下载</button>
                    <button id="cancel">取消下载</button>
                    <button id="collapse">收起</button>
                </footer>
            </article>
        </dialog>`;

        const $ = selector => ui.querySelector(selector);
        const dialog = $('dialog'), trigger = $('#trigger'), choices = $('#qualities');
        const types = Array.from(ui.querySelectorAll('[name=type]'));
        let model, preferenceKey, selection, qualityKey;

        function formatSize(bytes) {
            if (!(bytes > 0)) return '';
            const unit = Math.min(3, Math.max(0, Math.floor(Math.log2(bytes) / 10)));
            return (bytes / 1024 ** unit).toFixed(unit > 1 ? 1 : 0) + ' ' + ['B', 'KB', 'MB', 'GB'][unit];
        }

        function setText(el, value) {
            if (el.textContent !== value) el.textContent = value;
            el.hidden = !value;
        }

        function showSelected() {
            const item = choices.querySelector('input:checked')?.parentElement;
            if (!item || !dialog.open || choices.hidden) return;
            const offset = item.offsetTop - choices.scrollTop;
            if (offset < 0 || offset + item.offsetHeight > choices.clientHeight) {
                choices.scrollTop = item.offsetTop - (choices.clientHeight - item.offsetHeight) / 2;
            }
        }

        // 仅在档位变化时重建选项。补齐文件大小时保留键盘焦点和滚动位置。
        function renderChoices(qualities, selected) {
            const key = qualities.map(q => q.id).join(',');
            const changed = key !== qualityKey || choices.querySelector('input:checked')?.value !== String(selected);
            if (key !== qualityKey) {
                qualityKey = key;
                choices.replaceChildren(...qualities.map(q => {
                    const label = document.createElement('label');
                    label.className = 'choice';
                    label.dataset.quality = q.id;
                    label.innerHTML = '<input type="radio" name="quality"><span></span><small></small><small></small>';
                    label.firstElementChild.value = q.id;
                    return label;
                }));
            }
            qualities.forEach((q, i) => {
                const [radio, name, codec, size] = choices.children[i].children;
                radio.checked = q.id === selected;
                setText(name, q.label);
                setText(codec, q.codec || '');
                setText(size, q.size ? '约 ' + formatSize(q.size) : '');
            });
            if (changed) showSelected();
        }

        function current() {
            const { qualities = [], hasAudio, cover, phase } = model;
            const quality = qualities.find(q => q.id === selection.quality)?.id ?? qualities[0]?.id ?? selection.quality;
            let type = selection.type;
            if ((type === 'cover' && !cover) || (type === 'audio' && !hasAudio && phase !== 'loading')) type = 'video';
            if (type === 'video' && !qualities.length && hasAudio && phase !== 'loading') type = 'audio';
            return { type, quality, remember: selection.remember };
        }

        function render(next) {
            const focused = ui.activeElement;
            const wasHidden = choices.hidden || $('#options').hidden;
            model = next;
            const { phase, title, part, filename, preference, qualities = [], cover, hasAudio, audioSize } = model;
            const running = phase === 'running', error = phase === 'error', done = phase === 'done';
            const key = JSON.stringify(preference);
            if (!selection || key !== preferenceKey) {
                preferenceKey = key;
                selection = { type: 'video', quality: 0, remember: false, ...preference };
            }
            setText($('#title'), title || '当前视频');
            setText($('#part'), part || '');
            $('#options').hidden = $('#start').hidden = running;
            $('#running').hidden = $('#collapse').hidden = $('#cancel').hidden = !running;
            $('#retry').hidden = !error && !(done && !qualities.length && !hasAudio);
            const message = model.message || ({ loading: '正在读取播放信息…', done: '下载完成', running: '正在下载…', error: '暂时无法下载' })[phase] || '';
            setText($('#message'), message);
            $('#message').className = phase;
            setText($('#filename'), (running || done) && filename || '');
            $('#status').hidden = !message && $('#filename').hidden;
            trigger.classList.toggle('active', running);
            if (running) {
                const known = Number.isFinite(model.progress);
                const fraction = Math.min(1, Math.max(0, model.progress));
                if (known) $('#progress').value = fraction;
                else $('#progress').removeAttribute('value');
                const percent = known ? Math.floor(fraction * 100) + '%' : '下载中';
                setText($('#percent'), percent);
                setText($('#trigger span'), percent);
                setText($('#bytes'), model.bytes ? '已下载 ' + formatSize(model.bytes) : '');
                setText($('#speed'), model.speed ? formatSize(model.speed) + '/s' : '');
                if (focused?.closest('[hidden]')) $('#collapse').focus();
                return;
            }
            setText($('#trigger span'), '下载');
            const { type, quality, remember } = current();
            const available = { video: qualities.length > 0, audio: !!hasAudio, cover: !!cover };
            for (const radio of types) {
                radio.checked = radio.value === type;
                radio.disabled = !available[radio.value];
            }
            $('#remember').checked = remember;
            choices.hidden = type !== 'video' || !qualities.length;
            renderChoices(qualities, quality);
            if (wasHidden && !choices.hidden) showSelected();
            const note = {
                video: hasAudio ? '自动合并音视频，保留原画质' : '此视频没有可用音轨，将保存为无声 MP4',
                audio: '仅保存音频' + (audioSize ? ' · 约 ' + formatSize(audioSize) : ''),
                cover: '保存原始封面图片',
            };
            setText($('#note'), available[type] ? note[type] : '');
            $('#start').disabled = !available[type] || phase === 'loading';
            const startText = type === 'cover' ? '下载封面' : '开始下载';
            if ($('#start').textContent !== startText) $('#start').textContent = startText;
            if (focused && (!focused.isConnected || focused.disabled || focused.closest('[hidden]'))) {
                $('#close').focus();
            }
        }

        // 同步传递点击，保留浏览器文件选择器所需的用户激活状态。
        $('#start').onclick = () => onStart(current());
        $('#cancel').onclick = () => onCancel();
        $('#retry').onclick = () => onRetry();
        $('#options').onchange = event => {
            const input = event.target;
            if (input.name === 'type') selection.type = input.value;
            if (input.name === 'quality') selection.quality = Number(input.value);
            selection.remember = $('#remember').checked;
            render(model);
            onPreference(current());
        };
        trigger.onclick = () => {
            dialog.showModal();
            trigger.setAttribute('aria-expanded', 'true');
            onOpen();
            showSelected();
        };
        $('#close').onclick = $('#collapse').onclick = () => dialog.close();
        dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
        dialog.onclose = () => trigger.setAttribute('aria-expanded', String(dialog.open));
        for (const name of ['click', 'dblclick', 'keydown', 'keyup', 'pointerdown', 'mousedown', 'mouseup']) {
            host.addEventListener(name, event => event.stopPropagation());
        }

        function mount(container) {
            if (!container || host.parentNode === container) return;
            const reopen = dialog.open;
            if (reopen) dialog.close();
            container.prepend(host);
            if (reopen && host.isConnected) dialog.showModal();
        }

        render({ phase: 'loading' });
        return { mount, render, isOpen: () => dialog.open };
    }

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
})();
