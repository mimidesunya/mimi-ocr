const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');
const AdmZip = require('adm-zip');

const { buildParakeetRawItems } = require('../dist/src/transcribe_audio.js');
const { resolveParakeet, findInstalledFfprobe, _internal } = require('../dist/src/lib/tool_resolver.js');
const { killProcessTree } = require('../dist/src/lib/node_runtime.js');
const {
    AUDIO_GUI_STATE_VERSION,
    normalizeAudioModelSelection,
    parseAudioModelSelection,
    migrateAudioGuiState,
    audioPostprocessAfterModelChange,
    buildAudioOptionsFromGuiState,
    resolveAudioExecutionOptions,
} = require('../dist/src/gui/audio_model_state.js');

// GUI の状態から、CLI へ渡す --postprocess-ai の値まで解決する（renderer と main がする順）。
function resolvedPostprocessAi(state) {
    return resolveAudioExecutionOptions(buildAudioOptionsFromGuiState(state), () => 'configured-model').postprocessAi;
}

// 外部ツール保存先を一時フォルダに替えて fn を実行する。
async function withToolsDir(fn) {
    const toolsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mimi-tools-test-'));
    const previous = process.env.MIMI_TOOLS_DIR;
    process.env.MIMI_TOOLS_DIR = toolsDir;
    try {
        return await fn(toolsDir);
    } finally {
        if (previous === undefined) delete process.env.MIMI_TOOLS_DIR;
        else process.env.MIMI_TOOLS_DIR = previous;
        fs.rmSync(toolsDir, { recursive: true, force: true });
    }
}

test('Parakeet items keep diarized speakers and times without inventing names', () => {
    const items = buildParakeetRawItems({
        duration: 12,
        diarized: true,
        items: [
            { start: 0.1, end: 0.75, speaker: 1, text: 'はい。' },
            { start: 0.75, end: 6.2, speaker: 2, text: '本日はお一人でよろしいでしょうか。' },
            { start: 6.2, end: 7.5, speaker: 1, text: '  はい、そうです。 ' },
            { start: 8, end: 9, speaker: 2, text: '   ' },
        ],
    });
    assert.deepEqual(items, [
        { speaker: '話者1', speakerId: 'spk:1', startMs: 100, endMs: 750, endTime: '00:00:00.750', time: '00:00:00.100', text: 'はい。' },
        { speaker: '話者2', speakerId: 'spk:2', startMs: 750, endMs: 6200, endTime: '00:00:06.200', time: '00:00:00.750', text: '本日はお一人でよろしいでしょうか。' },
        { speaker: '話者1', speakerId: 'spk:1', startMs: 6200, endMs: 7500, endTime: '00:00:07.500', time: '00:00:06.200', text: 'はい、そうです。' },
    ]);
});

test('Parakeet without diarization marks speakers unknown and gives no speaker ID', () => {
    const items = buildParakeetRawItems({ diarized: false, items: [{ start: 3, end: 4.5, text: '期日' }] });
    assert.equal(items.length, 1);
    assert.equal(items[0].speaker, '話者不明');
    assert.equal(items[0].speakerId, undefined);
    assert.equal(items[0].startMs, 3000);
});

test('Parakeet torch index defaults to CUDA 13 wheels except on macOS, and pypi clears it', () => {
    const expected = process.platform === 'darwin' ? '' : 'https://download.pytorch.org/whl/cu130';
    assert.equal(_internal.parakeetTorchIndexUrl({}), expected);
    assert.equal(_internal.parakeetTorchIndexUrl({ torchIndexUrl: 'https://download.pytorch.org/whl/cu128' }), 'https://download.pytorch.org/whl/cu128');
    assert.equal(_internal.parakeetTorchIndexUrl({ torchIndexUrl: 'pypi' }), '');
});

test('GUI keeps the Parakeet selection local by default', () => {
    assert.equal(normalizeAudioModelSelection('parakeet:auto'), 'parakeet:auto:off');
    assert.equal(normalizeAudioModelSelection('parakeet:auto:gemini'), 'parakeet:auto:gemini');
    assert.deepEqual(parseAudioModelSelection('parakeet:auto:off'), {
        provider: 'parakeet',
        model: 'auto',
        postprocessAi: 'off',
    });
});

test('removed local providers stop with a message instead of switching engines', () => {
    const { normalizeOptions } = require('../dist/src/transcribe_audio.js');
    for (const provider of ['reazon-k2', 'vibevoice-asr']) {
        assert.throws(() => normalizeOptions({ provider }), /--provider=parakeet/);
    }
});

test('GUI: choosing Parakeet unchecks the Chat API pass, so nothing is sent out unless the user re-checks it', () => {
    // 既定（Gemini・チェックあり）から Parakeet に替える
    let state = { currentAudioModel: 'gemini:auto', currentAudioPostprocess: true, currentAudioChatModel: 'auto:auto' };
    assert.equal(resolvedPostprocessAi(state), 'auto');
    const parakeet = normalizeAudioModelSelection('parakeet:auto:off');
    state = {
        ...state,
        currentAudioPostprocess: audioPostprocessAfterModelChange(state.currentAudioModel, parakeet, state.currentAudioPostprocess),
        currentAudioModel: parakeet,
    };
    assert.equal(state.currentAudioPostprocess, false);
    assert.equal(resolvedPostprocessAi(state), 'off');
    // Chat モデルを選んであっても、チェックが外れていれば送らない
    assert.equal(resolvedPostprocessAi({ ...state, currentAudioChatModel: 'gemini:gemini-3.6-flash' }), 'off');

    // チェックを入れ直せば使える。Parakeet のまま選び直しても外れない
    state = { ...state, currentAudioPostprocess: true };
    assert.equal(resolvedPostprocessAi(state), 'auto');
    assert.equal(resolvedPostprocessAi({ ...state, currentAudioChatModel: 'openai:gpt-5.6-sol' }), 'openai');
    assert.equal(audioPostprocessAfterModelChange(parakeet, parakeet, true), true);

    // クラウドどうしの切り替えと、Parakeet からクラウドへ戻すときは、チェックを変えない
    assert.equal(audioPostprocessAfterModelChange('gemini:auto', 'openai:auto', true), true);
    assert.equal(audioPostprocessAfterModelChange('gemini:auto', 'openai:auto', false), false);
    assert.equal(audioPostprocessAfterModelChange(parakeet, 'gemini:auto', false), false);
});

test('GUI: a saved state restores Parakeet with the Chat API pass off unless the user chose it under the current rule', () => {
    const restore = saved => {
        const state = migrateAudioGuiState(saved);
        return { state, postprocessAi: resolvedPostprocessAi(state) };
    };

    // 外したローカルの音声認識を選んでいた保存値（チェックは既定の On のまま）
    for (const removed of ['reazon-k2:ja-en:gemini', 'vibevoice-asr:auto:auto']) {
        const { state, postprocessAi } = restore({ currentAudioModel: removed, currentAudioPostprocess: true, currentAudioChatModel: 'gemini:gemini-3.6-flash' });
        assert.equal(state.currentAudioModel, 'parakeet:auto:off');
        assert.equal(state.currentAudioPostprocess, false);
        assert.equal(postprocessAi, 'off');
    }

    // Parakeet で、チェックの保存値が無い
    assert.equal(restore({ currentAudioModel: 'parakeet:auto:off' }).postprocessAi, 'off');
    // 0.3.0 が保存した値（Parakeet を選んでもチェックが On のままだった。版の印が無い）
    assert.equal(restore({ currentAudioModel: 'parakeet:auto:off', currentAudioPostprocess: true }).postprocessAi, 'off');
    // 今の版で、利用者がチェックを入れ直して保存した値は残す
    const chosen = restore({ audioGuiStateVersion: AUDIO_GUI_STATE_VERSION, currentAudioModel: 'parakeet:auto:off', currentAudioPostprocess: true });
    assert.equal(chosen.state.currentAudioPostprocess, true);
    assert.equal(chosen.postprocessAi, 'auto');
    // 復元した状態には版の印が付く（次からは利用者の選択として読む）
    assert.equal(chosen.state.audioGuiStateVersion, AUDIO_GUI_STATE_VERSION);
    assert.equal(restore({ currentAudioModel: 'parakeet:auto:off' }).state.audioGuiStateVersion, AUDIO_GUI_STATE_VERSION);

    // クラウドの音声認識は前のまま（既定 On、外してあれば Off）
    assert.equal(restore({ currentAudioModel: 'gemini:auto' }).postprocessAi, 'auto');
    assert.equal(restore({ currentAudioModel: 'openai:auto', currentAudioPostprocess: false }).postprocessAi, 'off');
});

test('built GUI wires the Parakeet rule into the model selector, the saved state and the run', () => {
    const rendererSource = fs.readFileSync(path.join(__dirname, '..', 'dist', 'src', 'gui', 'renderer.js'), 'utf8');
    assert.match(rendererSource, /audioModelSelect\.addEventListener\('change'[\s\S]{0,400}audioPostprocessAfterModelChange\(currentAudioModel, nextAudioModel, currentAudioPostprocess\)/);
    assert.match(rendererSource, /audioPostprocessCheckbox\.checked = currentAudioPostprocess;/);
    assert.match(rendererSource, /audioGuiStateVersion: audioModelState\.AUDIO_GUI_STATE_VERSION/);
    assert.match(rendererSource, /const audioOptions = audioModelState\.buildAudioOptionsFromGuiState\(/);
    const mainSource = fs.readFileSync(path.join(__dirname, '..', 'dist', 'src', 'gui', 'main.js'), 'utf8');
    assert.match(mainSource, /--postprocess-ai=\$\{resolvedAudioOptions\.postprocessAi \|\| 'auto'\}/);
});

test('GUI: closing the console window or quitting stops the running CLI', () => {
    const mainSource = fs.readFileSync(path.join(__dirname, '..', 'dist', 'src', 'gui', 'main.js'), 'utf8');
    assert.match(mainSource, /consoleWin\.once\('closed', stopChild\)/);
    assert.match(mainSource, /app\.on\('will-quit'[\s\S]{0,200}killProcessTree\(child\)/);
    assert.match(mainSource, /childProcess\.on\('error'[\s\S]{0,200}removeTempFiles\(\)/);
    assert.doesNotMatch(mainSource, /consoleWindows/);
});

test('killProcessTree stops a child together with the processes it started', async () => {
    const isAlive = pid => {
        try {
            process.kill(pid, 0);
            return true;
        } catch (_err) {
            return false;
        }
    };
    // 子が孫を起こして孫の番号を知らせ、どちらも待ち続ける（CLI と、その先の ffmpeg・Python の代わり）。
    const childCode = `
        const { spawn } = require('child_process');
        const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        console.log(grandchild.pid);
        setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ['-e', childCode], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let grandchildPid = 0;
    try {
        grandchildPid = await new Promise((resolve, reject) => {
            child.stdout.once('data', data => resolve(Number(String(data).trim())));
            child.once('error', reject);
            child.once('exit', () => reject(new Error('child exited before reporting its child')));
        });
        assert.ok(grandchildPid > 0 && isAlive(grandchildPid));

        const closed = new Promise(resolve => child.once('close', resolve));
        assert.equal(killProcessTree(child), true);
        await closed;
        assert.equal(isAlive(child.pid), false);
        if (process.platform === 'win32') {
            // taskkill /T は孫まで止める（Windows 以外の child.kill() は直接の子だけ）。
            for (let i = 0; i < 50 && isAlive(grandchildPid); i++) {
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            assert.equal(isAlive(grandchildPid), false);
        }
        // 止まった後は何もしない
        assert.equal(killProcessTree(child), false);
        assert.equal(killProcessTree(null), false);
    } finally {
        try { child.kill(); } catch (_err) {}
        if (grandchildPid > 0 && isAlive(grandchildPid)) {
            try { process.kill(grandchildPid); } catch (_err) {}
        }
    }
});

test('changing tools.parakeet.torchIndexUrl after install reinstalls torch instead of only rewriting the marker', () => {
    const cu130 = 'https://download.pytorch.org/whl/cu130';
    const cu128 = 'https://download.pytorch.org/whl/cu128';
    const installed = _internal.planParakeetInstall('', cu130).marker;

    // 同じ設定なら何もしない
    const same = _internal.planParakeetInstall(installed, cu130);
    assert.equal(same.upToDate, true);
    assert.equal(same.reinstallTorch, false);

    // 取得元が変わったら、torch / torchaudio を入れ直す
    const changed = _internal.planParakeetInstall(installed, cu128);
    assert.equal(changed.upToDate, false);
    assert.equal(changed.reinstallTorch, true);
    assert.deepEqual(changed.torchArgs, [
        '-m', 'pip', 'install', '--disable-pip-version-check', '--force-reinstall', 'torch', 'torchaudio', '--index-url', cu128,
    ]);
    assert.notEqual(changed.marker, installed);
    assert.equal(JSON.parse(changed.marker).torchIndexUrl, cu128);

    // PyPI へ替えたとき（索引なし）も入れ直す
    assert.deepEqual(_internal.planParakeetInstall(installed, '').torchArgs, [
        '-m', 'pip', 'install', '--disable-pip-version-check', '--force-reinstall', 'torch', 'torchaudio',
    ]);

    // 印が無い（初回・途中で止まった）ときと、取得元は同じで他のパッケージだけ変わったときは、ふつうに入れる
    for (const marker of ['', 'not json', JSON.stringify({ torchIndexUrl: cu130, packages: ['older-list'] })]) {
        const plan = _internal.planParakeetInstall(marker, cu130);
        assert.equal(plan.upToDate, false);
        assert.equal(plan.reinstallTorch, false);
        assert.deepEqual(plan.torchArgs, [
            '-m', 'pip', 'install', '--disable-pip-version-check', 'torch', 'torchaudio', '--index-url', cu130,
        ]);
    }
});

test('Parakeet is prepared once per process for the same settings, and a failure is not remembered', async () => {
    await withToolsDir(async () => {
        let calls = 0;
        const prepare = async settings => {
            calls++;
            if (settings.cacheDir === 'fails') throw new Error('not ready');
            return { pythonPath: `python-${calls}`, cacheDir: String(settings.cacheDir || '') };
        };
        const settings = { device: 'cuda', torchIndexUrl: '', cacheDir: 'cache-a' };
        const [first, second] = await Promise.all([resolveParakeet(settings, prepare), resolveParakeet({ ...settings }, prepare)]);
        assert.equal(calls, 1);
        assert.equal(first, second);
        assert.equal((await resolveParakeet(settings, prepare)).pythonPath, 'python-1');
        assert.equal(calls, 1);

        // 準備にかかわる設定が違えば、別に準備する
        await resolveParakeet({ ...settings, torchIndexUrl: 'pypi' }, prepare);
        assert.equal(calls, 2);

        // 失敗は覚えないので、次の呼び出しでやり直す
        await assert.rejects(resolveParakeet({ cacheDir: 'fails' }, prepare), /not ready/);
        await assert.rejects(resolveParakeet({ cacheDir: 'fails' }, prepare), /not ready/);
        assert.equal(calls, 4);
    });
});

test('ffmpeg auto-download is shared by concurrent callers and leaves no zip behind', async () => {
    const fakeZip = destPath => {
        const zip = new AdmZip();
        zip.addFile('ffmpeg-test-build/bin/ffmpeg.exe', Buffer.from('fake ffmpeg'));
        zip.addFile('ffmpeg-test-build/bin/ffprobe.exe', Buffer.from('fake ffprobe'));
        zip.writeZip(destPath);
    };

    await withToolsDir(async toolsDir => {
        let downloads = 0;
        const fetchers = {
            downloadFile: async (_url, destPath) => {
                downloads++;
                await new Promise(resolve => setTimeout(resolve, 30));
                fakeZip(destPath);
            },
            verifySha256IfAvailable: async () => {},
        };
        const [first, second] = await Promise.all([
            _internal.ensureWindowsFfmpeg(fetchers),
            _internal.ensureWindowsFfmpeg(fetchers),
        ]);
        assert.equal(downloads, 1);
        assert.deepEqual(first, second);
        assert.equal(first.ffprobePath, path.join(toolsDir, 'ffmpeg', 'bin', 'ffprobe.exe'));
        assert.equal(fs.readFileSync(first.ffmpegPath, 'utf8'), 'fake ffmpeg');
        assert.deepEqual(fs.readdirSync(path.join(toolsDir, 'downloads')), []);
        // 入っていれば取りにいかない
        await _internal.ensureWindowsFfmpeg(fetchers);
        assert.equal(downloads, 1);
    });

    await withToolsDir(async toolsDir => {
        // 途中で失敗したら、書きかけの zip を残さず、次の呼び出しで取り直す
        let attempts = 0;
        const fetchers = {
            downloadFile: async (_url, destPath) => {
                attempts++;
                if (attempts === 1) {
                    fs.writeFileSync(destPath, 'partial');
                    throw new Error('connection lost');
                }
                fakeZip(destPath);
            },
            verifySha256IfAvailable: async () => {},
        };
        await assert.rejects(_internal.ensureWindowsFfmpeg(fetchers), /connection lost/);
        assert.deepEqual(fs.readdirSync(path.join(toolsDir, 'downloads')), []);
        const result = await _internal.ensureWindowsFfmpeg(fetchers);
        assert.equal(attempts, 2);
        assert.ok(fs.existsSync(result.ffmpegPath));
        assert.deepEqual(fs.readdirSync(path.join(toolsDir, 'downloads')), []);
    });
});

test('downloads give up when the connection stalls', async () => {
    // 接続は受けるが何も返さないサーバー（TLS の握手が終わらない）。
    const sockets = new Set();
    const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('error', () => {});
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
        const started = Date.now();
        await assert.rejects(
            _internal.requestStream(`https://127.0.0.1:${port}/stalled.zip`, 0, 300),
            /止まったため打ち切りました/,
        );
        assert.ok(Date.now() - started < 10000);
    } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => server.close(resolve));
    }
});

test('ffprobe beside the auto-downloaded ffmpeg is found when it is not on PATH', async () => {
    const exeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mimi-empty-path-'));
    const pathKeys = Object.keys(process.env).filter(key => key.toLowerCase() === 'path');
    const savedPaths = Object.fromEntries(pathKeys.map(key => [key, process.env[key]]));
    // mac は PATH に無くても Homebrew の場所を探すので、そこに ffprobe がある PC では比べない。
    const systemFfprobe = process.platform === 'darwin'
        && ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe'].some(candidate => fs.existsSync(candidate));
    try {
        for (const key of pathKeys) delete process.env[key];
        process.env.PATH = emptyDir;
        await withToolsDir(async toolsDir => {
            if (!systemFfprobe) assert.equal(findInstalledFfprobe(), '');
            const downloaded = path.join(toolsDir, 'ffmpeg', 'bin', exeName);
            fs.mkdirSync(path.dirname(downloaded), { recursive: true });
            fs.writeFileSync(downloaded, 'fake ffprobe');
            if (!systemFfprobe) assert.equal(findInstalledFfprobe(), downloaded);

            // PATH にあれば、そちらが先（resolveFfmpegTools と同じ順）
            const onPath = path.join(emptyDir, exeName);
            fs.writeFileSync(onPath, 'fake ffprobe on path');
            assert.equal(findInstalledFfprobe(), onPath);
        });
    } finally {
        delete process.env.PATH;
        for (const [key, value] of Object.entries(savedPaths)) process.env[key] = value;
        fs.rmSync(emptyDir, { recursive: true, force: true });
    }
});
