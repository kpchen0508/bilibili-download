// node --test tests/catalog.test.cjs。只读取脚本源码，所有页面、接口和媒体地址均为测试数据。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const source = ['catalog', 'save'].map(name => readFileSync(join(__dirname, '../src', name + '.js'), 'utf8'));
const load = new Function('window', 'location', 'fetch', '"use strict";\n' + source.join('\n') +
    '\nreturn { currentPage, resolveVideo, resolveTracks, parseTracks, suggestedName };');
const bvid = 'BV1ab411c7De';
const view = {
    bvid, aid: 123, title: '课程', pic: 'http://i0.hdslb.com/cover.jpg', rights: { download: 1 },
    pages: [{ page: 2, cid: 222, part: '实操', duration: 20 }, { page: 1, cid: 111, part: '入门', duration: 10 }]
};
const video = { id: 80, codecs: 'avc1.640028', baseUrl: 'https://cdn.bilivideo.com/v', bandwidth: 800000 };
const audio = { id: 30216, codecs: 'mp4a.40.2', baseUrl: 'https://cdn.bilivideo.com/a', bandwidth: 128000 };
const dash = { video: [video], audio: [audio], duration: 10 };

function page(path = '/video/' + bvid, videoData = view, fetch = () => assert.fail('意外请求')) {
    return load({ __INITIAL_STATE__: { videoData } }, { href: 'https://www.bilibili.com' + path }, fetch);
}
const { parseTracks, suggestedName } = page();

test('识别 BV 和 av 路由，分 P 改变时更新标识，忽略无关参数和锚点', () => {
    assert.deepEqual(page().currentPage(), { id: bvid, page: 1, key: bvid + ':1' });
    assert.equal(page('/video/' + bvid + '/?t=3&p=2#reply').currentPage().key, bvid + ':2');
    assert.deepEqual(page('/video/av123?p=3').currentPage(), { id: 'av123', page: 3, key: 'av123:3' });
    for (const path of ['/bangumi/play/ep1', '/video/', '/video/av1x', '/video/av1?p=0',
        '/video/av1?p=-1', '/video/av1?p=1.5', '/video/av1?p=abc', '/video/av1?p=9007199254740992']) {
        assert.equal(page(path).currentPage(), null, path);
    }
});

test('按页码取对应 cid，单 P 不重复标题，不存在的分 P 不回退到第一集', async () => {
    const multi = page('/video/av123/?p=2');
    assert.deepEqual(await multi.resolveVideo(multi.currentPage()), {
        bvid, cid: 222, title: '课程', part: 'P02 · 实操', duration: 20, cover: 'https://i0.hdslb.com/cover.jpg'
    });
    const single = page(undefined, { ...view, pages: [view.pages[1]] });
    assert.equal((await single.resolveVideo(single.currentPage())).part, '');
    const unnamed = page(undefined, { ...view, title: '', pages: [view.pages[0], { cid: 111, page: 1 }] });
    const info = await unnamed.resolveVideo(unnamed.currentPage());
    assert.equal(info.title, bvid);
    assert.equal(info.part, 'P01');
    await assert.rejects(multi.resolveVideo(page('/video/av123?p=3').currentPage()), /分 P/);
});

test('切换视频后丢弃旧页面数据，根据新稿件及当前分 P 查询轨道', async () => {
    const requests = [];
    const signal = new AbortController().signal;
    const app = page('/video/' + bvid + '/?p=2', { ...view, bvid: 'BVold' }, (url, options) => {
        requests.push([url.pathname, url.searchParams, options.credentials]);
        return Response.json({ code: 0, data: requests.length === 1 ? view : { dash } });
    });
    const info = await app.resolveVideo(app.currentPage(), signal);
    const tracks = await app.resolveTracks(info, signal);
    assert.equal(tracks.qualities[0].id, 80);
    assert.deepEqual(requests.map(([path]) => path), ['/x/web-interface/view', '/x/player/playurl']);
    assert.ok(requests.every(([, params, credentials]) => params.get('bvid') === bvid && credentials === 'include'));
    assert.equal(requests[1][1].get('cid'), '222');
    const stale = page('/video/av999', null, () => Response.json({ code: 0, data: view }));
    await assert.rejects(stale.resolveVideo(stale.currentPage(), signal), /切换/);
});

test('拒绝关闭下载、付费、充电专属、试看和互动视频', async () => {
    for (const [flags, error] of [
        [{ rights: { download: 0 } }, /关闭下载/],
        ...['pay', 'ugc_pay', 'arc_pay'].map(key => [{ rights: { [key]: 1 } }, /付费/]),
        [{ is_upower_exclusive: true }, /充电/], [{ is_upower_preview: true }, /试看/],
        [{ rights: { is_stein_gate: 1 } }, /互动/]
    ]) {
        const app = page(undefined, { ...view, ...flags });
        await assert.rejects(app.resolveVideo(app.currentPage()), error);
    }
});

test('区分接口限流、无权限与用户取消', async () => {
    for (const [code, error] of [[-412, /限制/], [-101, /账号/], [429, /限制/], [403, /账号/]]) {
        const app = page(undefined, null, () => code < 0 ? Response.json({ code }) : new Response(null, { status: code }));
        await assert.rejects(app.resolveVideo(app.currentPage(), new AbortController().signal), error);
    }
    const aborted = AbortSignal.abort();
    const app = page(undefined, null, (_, options) => options.signal.throwIfAborted());
    await assert.rejects(app.resolveVideo(app.currentPage(), aborted), { name: 'AbortError' });
});

test('同画质优先 AVC，再比带宽，音频按带宽选择 AAC，估算含音轨的总大小', () => {
    const tracks = parseTracks({ timelength: 20000, dash: {
        duration: 10,
        video: [
            { ...video, codecs: 'av01.0.08M.08', bandwidth: 4000000 },
            { ...video, bandwidth: 600000 }, video,
            { ...video, codecs: 'hev1.1.6.L120', bandwidth: 3000000 }
        ],
        audio: [
            { ...audio, id: 30280, bandwidth: 64000 },
            { ...audio, codecs: 'flac', bandwidth: 960000 },
            { ...audio, id: 30232, bandwidth: 192000 }, audio
        ]
    } }, 5);
    assert.equal(tracks.byQuality.get(80).bandwidth, 800000);
    assert.equal(tracks.audio.id, 30232);
    assert.deepEqual(tracks.qualities, [{ id: 80, label: '画质 80', codec: 'H.264', size: 2480000 }]);
});

test('只列出实际返回的可用档位，按清晰度降序展示，依次使用格式描述、档位描述和高度', () => {
    const tracks = parseTracks({
        accept_quality: [120, 80, 64], accept_description: ['4K', '1080P', '720P'],
        support_formats: [{ quality: '80', new_description: '1080P 高清' }, { quality: 120, new_description: '4K' }],
        dash: { ...dash, video: [
            { ...video, id: 32, height: 480, codecs: 'av01.0.05M.08' },
            { id: '64', codecs: 'hvc1.1.6.L120', base_url: 'main', backup_url: ['backup'], size: 500000 },
            { ...video, id: 112, baseUrl: '' }, { ...video, id: 116, codecs: 'vp09' }, video
        ] }
    });
    assert.deepEqual(tracks.qualities, [
        { id: 80, label: '1080P 高清', codec: 'H.264', size: 1160000 },
        { id: 64, label: '720P', codec: 'H.265', size: 660000 },
        { id: 32, label: '480P', codec: 'AV1', size: 1160000 }
    ]);
    assert.deepEqual(tracks.byQuality.get(64).urls, ['main', 'backup']);
    assert.equal(tracks.byQuality.has(120), false);
});

test('拒绝试看、加密或缺失 DASH 的响应，单独过滤受保护的轨道', () => {
    for (const flag of ['is_preview', 'is_drm', 'drm_tech_type']) {
        assert.throws(() => parseTracks({ dash, [flag]: 1 }), /加密|试看/);
    }
    assert.throws(() => parseTracks({ durl: [] }), /DASH/);
    for (const flag of ['is_drm', 'drm_tech_type', 'content_protection']) {
        const protectedVideo = { ...video, [flag]: 1 };
        const tracks = parseTracks({ dash: { ...dash, video: [protectedVideo] } });
        assert.deepEqual(tracks.qualities, []);
        assert.equal(tracks.audio.codec, 'AAC');
        assert.throws(() => parseTracks({ dash: { ...dash, audio: [{ ...audio, [flag]: 1 }] } }), /AAC/);
    }
});

test('仅无音轨时允许无声 MP4，有不支持的音轨或完全无轨道时报错', () => {
    for (const empty of [undefined, null, []]) {
        const tracks = parseTracks({ dash: { video: [video], audio: empty } }, 7);
        assert.equal(tracks.audio, undefined);
        assert.equal(tracks.qualities[0].size, 700000);
    }
    for (const extra of [
        { audio: [{ ...audio, codecs: 'opus' }] },
        { dolby: { audio: [{ ...audio, codecs: 'ec-3' }] } },
        { flac: { audio: { ...audio, codecs: 'fLaC' } } }
    ]) {
        assert.throws(() => parseTracks({ dash: { video: [video], ...extra } }), /AAC/);
    }
    assert.throws(() => parseTracks({ dash: { video: [], audio: [] } }), /没有可保存/);
});

test('文件名保留分 P，规范化 Unicode，清理路径、控制符和双向文本标记', () => {
    const info = { title: ' ..  Cafe\u0301   A/B:C\u202e', part: 'P02 · 实操?\u0000. ' };
    assert.equal(suggestedName(info, '1080P/高清+', 'mp4'), 'Café A_B_C_ - P02 · 实操__ [1080P高清].mp4');
    assert.equal(suggestedName({ title: ' ... ', bvid }, '封面', 'jpg'), bvid + ' [封面].jpg');
});

test('超长文件名按 UTF-8 字节截断，避免拆开表情或丢失扩展名', () => {
    const prefix = '片'.repeat(59);
    assert.equal(suggestedName({ title: prefix + '😀片尾' }, '音频', 'm4a'), prefix + ' [音频].m4a');
    for (const id of ['P01', 'P02']) {
        const name = suggestedName({ title: '长标题'.repeat(60), part: id + ' · ' + '实操'.repeat(60) }, '高清', 'mp4');
        assert.ok(name.includes(' - ' + id + ' · 实操'));
        assert.ok(name.endsWith(' [高清].mp4'));
        assert.ok(Buffer.byteLength(name) <= 180 + Buffer.byteLength(' [高清].mp4'));
    }
});
