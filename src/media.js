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
