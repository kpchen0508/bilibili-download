// node --test tests/transfer.test.cjs。注入离线 fetch 和油猴请求，测试不访问任何网站。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const source = readFileSync(join(__dirname, '../src/transfer.js'), 'utf8');
const load = new Function('fetch', 'GM_xmlhttpRequest', source + '\nreturn createTransfer;');
const main = 'https://up.bilivideo.com/video.m4s';
const backup = 'https://backup.bilivideo.cn/video.m4s';
const cover = '//i1.hdslb.com/bfs/archive/demo.jpg';
const data = Buffer.alloc(5 * 1024 * 1024 + 10);
for (let i = 0; i < data.length; i++) data[i] = i % 251;

function head(length = data.length) {
    return new Response(null, { headers: { 'Content-Length': String(length) } });
}

function serve(options, mode = 'ok') {
    if (options.method === 'HEAD') return head();
    const [, first, last] = options.headers.Range.match(/^bytes=(\d+)-(\d+)$/).map(Number);
    const headers = {
        'Content-Range': `bytes ${first}-${last}/${data.length}`,
        'Content-Length': String(last - first + 1)
    };
    if (mode === 'hidden') delete headers['Content-Range'];
    if (mode === 'chunked') delete headers['Content-Length'];
    if (mode === 'wrong') headers['Content-Range'] = `bytes 9-12/${data.length}`;
    const body = data.subarray(first, mode === 'short' ? last : last + 1);
    return new Response(body, { status: 206, headers });
}

test('拒绝非白名单地址，升级 HTTP，按 4 MiB 分段并统计收到的字节', async () => {
    const calls = [];
    let received = 0;
    const transfer = load((url, options) => {
        calls.push([url, options.method || options.headers.Range, options.credentials, options.redirect]);
        return serve(options);
    })({ onBytes: delta => { received += delta; } });
    for (const url of ['https://notbilivideo.cn/a', 'javascript://a.bilivideo.cn/a',
        'https://abc@up.bilivideo.com/a', 'https://a.bilivideo.com.example.org/a']) {
        await assert.rejects(transfer.openTrack([url]), /地址/);
    }
    const track = await transfer.openTrack([main.replace('https:', 'http:')]);
    const end = data.length - 1;
    assert.equal(track.size, data.length);
    assert.equal((await track.read(0, 0)).length, 0);
    for (const [start, stop] of [[-1, 2], [0, data.length + 1], [3, 2], [0, NaN], [2.2, 3]]) {
        await assert.rejects(track.read(start, stop), RangeError);
    }
    assert.deepEqual(Buffer.from(await track.read(3, end)), data.subarray(3, end));
    assert.equal(received, end - 3);
    const expected = ['HEAD', 'bytes=3-4194306', `bytes=4194307-${end - 1}`];
    assert.deepEqual(calls, expected.map(range => [main, range, 'omit', 'error']));
});

test('HEAD 被禁用、未公开大小或发生跨域错误时，改用 0-0 分段探测', async () => {
    for (const response of [new Response(null, { status: 405 }), new Response(null), null]) {
        const calls = [];
        const transfer = load((url, options) => {
            calls.push(options.method || options.headers.Range);
            if (!options.method) return serve(options);
            if (!response) throw new TypeError('Failed to fetch');
            return response;
        })({});
        assert.equal((await transfer.openTrack([main])).size, data.length);
        assert.deepEqual(calls, ['HEAD', 'bytes=0-0']);
    }
});

function hiddenSize(url, options) {
    return options.method === 'HEAD' ? new Response(null) : serve(options, 'hidden');
}

test('HEAD 和单字节 206 均未公开总长时，只用匿名油猴请求补查一次', async () => {
    for (const url of [main, 'https://up.bilivideo.com.cn/v.m4s', 'https://x.mcdn.bilivideo.cn/v.m4s']) {
        const calls = [];
        const transfer = load((url, options) => {
            calls.push(options.method || options.headers.Range);
            return hiddenSize(url, options);
        }, options => {
            const { method, url, anonymous, headers } = options;
            calls.push({ method, url, anonymous, headers });
            const responseHeaders = `Content-Length: 1\r\ncOnTeNt-RaNgE: bytes 0-0/${data.length}\r\nServer: test\r\n`;
            queueMicrotask(() => options.onload({ status: 206, responseHeaders }));
        })({});
        const track = await transfer.openTrack([url]);
        assert.equal(track.size, data.length);
        assert.deepEqual(Buffer.from(await track.read(4, 8)), data.subarray(4, 8));
        assert.deepEqual(calls, ['HEAD', 'bytes=0-0',
            { method: 'GET', url, anonymous: true, headers: { Range: 'bytes=0-0' } }, 'bytes=4-7']);
    }
});

test('已知总长或原生 206 公开总长时不调用油猴请求，保留普通 bilivideo.cn 线路', async () => {
    let probes = 0;
    const gm = options => { probes++; options.onerror(); };
    for (const url of [main, backup]) {
        for (const known of [true, false]) {
            const transfer = load((url, options) => {
                if (options.method === 'HEAD') return known ? head() : new Response(null);
                return serve(options, known ? 'hidden' : 'ok');
            }, gm)({});
            const track = await transfer.openTrack([url]);
            assert.equal(track.size, data.length);
            assert.equal((await track.read(4, 8)).length, 4);
        }
    }
    assert.equal(probes, 0);
});

test('普通 bilivideo.cn 线路隐藏总长时，允许油猴使用已有授权补查，无需备用线路', async () => {
    const probes = [];
    const transfer = load(hiddenSize, options => {
        probes.push([options.url, options.headers.Range, options.anonymous]);
        options.onload({ status: 206, responseHeaders: 'Content-Range: bytes 0-0/' + data.length });
    })({});
    const track = await transfer.openTrack([backup]);
    assert.equal(track.size, data.length);
    assert.deepEqual(Buffer.from(await track.read(10, 15)), data.subarray(10, 15));
    assert.deepEqual(probes, [[backup, 'bytes=0-0', true]]);
});

test('补查首次同步抛错时，沿用线路重试机制，先试备用线路再重试原线路', async () => {
    for (const urls of [[main], [main, backup]]) {
        const calls = [];
        const transfer = load((url, options) => {
            calls.push([url, options.method || options.headers.Range]);
            return hiddenSize(url, options);
        }, options => {
            calls.push([options.url, 'GM']);
            if (calls.length === 3) throw new Error('模拟首次调用失败');
            options.onload({ status: 206, responseHeaders: 'Content-Range: bytes 0-0/' + data.length });
        })({});
        const track = await transfer.openTrack(urls);
        assert.equal(track.size, data.length);
        const attempt = url => [[url, 'HEAD'], [url, 'bytes=0-0'], [url, 'GM']];
        assert.deepEqual(calls, [...attempt(main), ...attempt(urls[1] || main)]);
    }
});

test('补查持续同步抛错时只额外重试一次，错误信息不含临时地址', async () => {
    let calls = 0;
    const transfer = load(hiddenSize, options => {
        calls++;
        throw new Error(options.url);
    })({});
    await assert.rejects(transfer.openTrack([main]), error =>
        error.message.includes('无法连接下载服务器') && !error.message.includes(main));
    assert.equal(calls, 2);
});

test('油猴探测仅接受 206、准确的 0-0 范围和正安全整数总长，错误时结束探测', async () => {
    const good = 'Content-Range: bytes 0-0/123';
    const invalid = ['Content-Length: 1', 'X-' + good, good + 'junk', 'Content-Range: bytes 1-1/123',
        ...['0', '*', '-1', '1.5', '9007199254740992'].map(size => 'Content-Range: bytes 0-0/' + size)];
    const replies = [
        options => options.onload({ status: 200, responseHeaders: good }),
        ...invalid.map(responseHeaders => options => options.onload({ status: 206, responseHeaders })),
        ...['onerror', 'ontimeout', 'onabort'].map(event => options => options[event]())
    ];
    for (const reply of replies) {
        let calls = 0;
        const transfer = load(hiddenSize, options => { calls++; queueMicrotask(() => reply(options)); })({});
        await assert.rejects(transfer.openTrack([main]), /大小/);
        assert.equal(calls, 1);
    }
    await assert.rejects(load(hiddenSize)({}).openTrack([main]), /大小/);
});

test('取消正在进行的油猴探测时立即中止请求句柄，并报告 AbortError', async () => {
    const controller = new AbortController();
    let notify, aborted = 0;
    const ready = new Promise(resolve => { notify = resolve; });
    const transfer = load(hiddenSize, options => {
        notify();
        return { abort() { aborted++; options.onabort(); } };
    })({ signal: controller.signal });
    const pending = transfer.openTrack([main]);
    await Promise.race([ready, pending]);
    controller.abort();
    assert.equal(aborted, 1);
    await assert.rejects(pending, { name: 'AbortError' });
});

test('识别隐藏响应头，拒绝错误的偏移、截断及忽略分段的响应', async () => {
    let mode;
    const track = await load((url, options) => mode === 'full' ? head() : serve(options, mode))({})
        .openTrack([main]);
    for (mode of ['hidden', 'chunked']) {
        assert.deepEqual(Buffer.from(await track.read(4, 8)), data.subarray(4, 8));
    }
    for (mode of ['wrong', 'short', 'full']) {
        await assert.rejects(track.read(4, 8), /不完整|不符|不支持分段/);
    }
});

test('切换备用线路后优先复用，拒绝大小不一致的备用文件', async () => {
    const calls = [];
    let different = false;
    const transfer = load((url, options) => {
        calls.push(url);
        if (url === main && options.method !== 'HEAD') return new Response(null, { status: 403 });
        if (url === backup && different) return head(data.length - 1);
        return serve(options);
    })({});
    const track = await transfer.openTrack([main, backup]);
    for (const start of [7, 14]) {
        assert.deepEqual(Buffer.from(await track.read(start, start + 3)), data.subarray(start, start + 3));
    }
    assert.deepEqual(calls, [main, main, backup, backup, backup]);
    different = true;
    const mismatch = await transfer.openTrack([main, backup]);
    await assert.rejects(mismatch.read(1, 3), /不一致/);
});

test('临时网络错误仅重试一次，错误提示不带下载链接，429 立即停止', async () => {
    let calls = 0;
    const track = await load((url, options) => {
        if (options.method === 'HEAD') return head();
        ++calls;
        throw new Error('private-url');
    })({}).openTrack([main]);
    await assert.rejects(track.read(1, 3), error => !error.message.includes('private-url'));
    assert.equal(calls, 2);
    calls = 0;
    const transfer = load(() => {
        ++calls;
        return new Response(null, { status: 429 });
    })({});
    await assert.rejects(transfer.openTrack([main, backup]), /频繁/);
    assert.equal(calls, 1);
});

test('请求中或读流时取消，均抛出 AbortError', async () => {
    const first = new AbortController();
    const pending = load((url, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
    }))({ signal: first.signal }).openTrack([main, backup]);
    first.abort();
    await assert.rejects(pending, { name: 'AbortError' });

    const second = new AbortController();
    const transfer = load((url, options) => serve(options))({
        signal: second.signal, onBytes: () => second.abort()
    });
    const track = await transfer.openTrack([main]);
    await assert.rejects(track.read(3, 5), { name: 'AbortError' });
});

test('检查封面域名、类型与尺寸上限', async () => {
    let headers = { 'Content-Type': 'image/jpeg;charset=binary' };
    const transfer = load(() => new Response(data.subarray(0, 8), { headers }))({});
    const blob = await transfer.fetchCover(cover);
    assert.equal(blob.type, 'image/jpeg');
    assert.equal(blob.size, 8);
    await assert.rejects(transfer.fetchCover('https://example.org/test.jpg'), /地址/);
    for (const type of ['text/html', 'image/svg+xml', 'image/x-icon']) {
        headers = { 'Content-Type': type };
        await assert.rejects(transfer.fetchCover(cover), /图片/);
    }
    headers = { 'Content-Type': 'image/png', 'Content-Length': String(16 * 1024 * 1024 + 1) };
    await assert.rejects(transfer.fetchCover(cover), /16 MB/);
});
