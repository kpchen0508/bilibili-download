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
