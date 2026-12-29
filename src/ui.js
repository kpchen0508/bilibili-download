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
