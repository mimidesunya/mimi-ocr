const AdmZip = require('adm-zip');
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { spawnSync } = require('child_process');
const { getProjectRoot, loadConfig } = require('./gemini_client');

const FFMPEG_ZIP_URL = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip';
const FFMPEG_SHA_URL = `${FFMPEG_ZIP_URL}.sha256`;
// ダウンロードで通信が止まったまま待ち続けないよう、これだけ無通信が続いたら打ち切る。
const DOWNLOAD_IDLE_TIMEOUT_MS = 60 * 1000;
// 設定で指定された ndlocr-lite がこれより古ければ知らせる（1.4.0 から pip で入れられる形になり、--sourcepdf・--pdf-output・--json-only がそろった）。
const NDLOCR_MIN_VERSION = [1, 4, 0];
// ndlocr-lite 1.4.0・2.0.0 の CLI は Python 3.11 以上（pyproject の requires-python）。
const NDLOCR_MIN_PYTHON = [3, 11];
// 入れる ndlocr-lite の系統（設定 tools.ndlocrLite.version）。入っている版がその範囲を外れたら入れ直す。
// 既定は 1.4.0。2026-11-26 に裁判書類（準備書面・証拠説明書・判決、スキャン相当と FAX 相当の27頁）を
// ndlocr だけで読ませた比較で、2.0.0 は横組みの表の狭い欄を崩してもっともらしい誤った数字を出し、
// FAX の画質で日付を落とした（欠落 1.4.0 5.03% / 2.0.0 6.51%）。縦組みの本文は同じくらいで、
// 頁に入った写真を FAX の画質で読むと 1.4.0 は意味のない字の列を出す（2.0.0 は出さない）。
// PyPI には 2.x しかないので、1.4.0 は GitHub のタグの zip から入れる（git は要らない）。
// MIMI_NDLOCR_LITE_1_4_URL で入れ先を差し替えられる（試験・ミラー用。pip が受け付ける URL かファイルの URL）。
const NDLOCR_LITE_1_4_URL = 'https://github.com/ndl-lab/ndlocr-lite/archive/refs/tags/1.4.0.zip';
const NDLOCR_LINES = {
    '1.4': {
        label: '1.4.0',
        from: 'GitHub',
        min: [1, 4, 0],
        below: [1, 5, 0],
        spec: () => `ndlocr-lite @ ${String(process.env.MIMI_NDLOCR_LITE_1_4_URL || '').trim() || NDLOCR_LITE_1_4_URL}`,
    },
    '2': {
        label: '2.x',
        from: 'PyPI',
        min: [2, 0, 0],
        below: [3, 0, 0],
        spec: () => 'ndlocr-lite>=2.0,<3',
    },
};
const NDLOCR_DEFAULT_LINE = '1.4';

// 設定の版（"1.4.0"・"1.4"・"2"・"2.0.0"・"pypi" など）を系統の鍵にする。分からなければ既定。
function normalizeNdlocrLine(value) {
    const text = String(value ?? '').trim().toLowerCase().replace(/^v/, '');
    if (text === '2' || text.startsWith('2.') || text === 'pypi') return '2';
    return NDLOCR_DEFAULT_LINE;
}
// ndlocr-lite の依存（onnxruntime、OpenCV、numpy など）の取得量と、入れた venv の大きさ（2.0.0、Windows x64 で実測 95MB・354MB）。
const NDLOCR_PIP_DOWNLOAD_APPROX_MB = 100;
const NDLOCR_VENV_APPROX_MB = 350;
// pip 版が初回に取る文字認識モデル1つの大きさ（1.4.0・2.0.0 とも4つで約157MB）。
const NDLOCR_MODEL_APPROX_MB = 40;
// Python 3.11 以上が無い PC では、uv（astral-sh/uv の単体の実行ファイル）で外部ツール保存先へ Python を入れる。
const UV_VERSION = '0.13.8';
const UV_PYTHON_VERSION = '3.12';
// sha256 は配布元（GitHub release の *.sha256）の値。
const UV_RELEASE_ASSETS = {
    'win32-x64': { asset: 'uv-x86_64-pc-windows-msvc.zip', sha256: '529e78a9cec6cd7e3e014f7ecd8bda0c113969d4ed0f2efeedb85c30943325b8' },
    'win32-arm64': { asset: 'uv-aarch64-pc-windows-msvc.zip', sha256: '59e6d919bed1f72035e622a7c930058f08a8931c4c78ceaf9f56e7fb74dd2c48' },
    'darwin-arm64': { asset: 'uv-aarch64-apple-darwin.tar.gz', sha256: '6b71028a6b904f2ae3340ef52e595512de807d06c0a20eaef2f692581b246558' },
    'darwin-x64': { asset: 'uv-x86_64-apple-darwin.tar.gz', sha256: 'a04c2ffeac28b2003a2c13caf538ab425fcd7def3e4a41571f4a8fb370a66af3' },
};

function getToolsRoot() {
    const envDir = String(process.env.MIMI_TOOLS_DIR || '').trim();
    if (envDir) return path.resolve(envDir);

    try {
        const configuredDir = String(loadConfig()?.tools?.rootDir || '').trim();
        if (configuredDir) return path.resolve(configuredDir);
    } catch (_err) {
    }

    if (process.env.MIMI_OCR_RELEASE === '1' && process.env.MIMI_OCR_CONFIG_DIR) {
        return path.resolve(process.env.MIMI_OCR_CONFIG_DIR, 'tools');
    }

    return path.resolve(path.join(getProjectRoot(), '.mimi-tools'));
}

function ensureDir(dirPath) {
    fs.mkdirSync(dirPath, { recursive: true });
}

function isExecutableFile(filePath) {
    try {
        return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
    } catch (_err) {
        return false;
    }
}

function pathCandidates(commandName) {
    const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
    if (process.platform === 'win32') {
        const windowsDir = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
        for (const dir of [windowsDir, path.join(windowsDir, 'System32')]) {
            if (dir && !pathDirs.some(existing => existing.toLowerCase() === dir.toLowerCase())) {
                pathDirs.push(dir);
            }
        }
    }
    if (process.platform === 'darwin') {
        for (const dir of ['/opt/homebrew/bin', '/usr/local/bin']) {
            if (!pathDirs.includes(dir)) pathDirs.push(dir);
        }
    }
    const extensions = process.platform === 'win32'
        ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
        : [''];
    const hasExt = path.extname(commandName) !== '';
    const names = process.platform === 'win32' && !hasExt
        ? extensions.map(ext => `${commandName}${ext.toLowerCase()}`).concat(extensions.map(ext => `${commandName}${ext.toUpperCase()}`))
        : [commandName];

    const out = [];
    for (const dir of pathDirs) {
        for (const name of names) out.push(path.join(dir, name));
    }
    return out;
}

function findOnPath(commandName) {
    for (const candidate of pathCandidates(commandName)) {
        if (isExecutableFile(candidate)) return candidate;
    }
    return null;
}

function requestStream(url, redirectCount = 0, timeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS): Promise<any> {
    if (redirectCount > 5) return Promise.reject(new Error(`Too many redirects: ${url}`));
    return new Promise((resolve, reject) => {
        let response = null;
        const req = https.get(url, {
            headers: {
                'User-Agent': 'mimi-ocr-tool-resolver',
                'Accept': '*/*',
            },
            timeout: timeoutMs,
        }, (res) => {
            response = res;
            const status = res.statusCode || 0;
            const location = res.headers.location;
            if (status >= 300 && status < 400 && location) {
                res.resume();
                const nextUrl = new URL(location, url).toString();
                requestStream(nextUrl, redirectCount + 1, timeoutMs).then(resolve, reject);
                return;
            }
            if (status < 200 || status >= 300) {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { body += chunk; });
                res.on('end', () => reject(new Error(`HTTP ${status}: ${body.slice(0, 200)}`)));
                return;
            }
            resolve(res);
        });
        // 接続中・応答待ち・本文の受信中のどこで止まっても、無通信が続いたら打ち切る。
        req.on('timeout', () => {
            if (response && response.complete) return;
            const err = new Error(`通信が ${Math.round(timeoutMs / 1000)} 秒止まったため打ち切りました: ${url}`);
            if (response) response.destroy(err);
            req.destroy(err);
        });
        req.on('error', reject);
    });
}

async function downloadFile(url, destPath) {
    ensureDir(path.dirname(destPath));
    const stream = await requestStream(url);
    await new Promise((resolve, reject) => {
        const file = fs.createWriteStream(destPath);
        stream.pipe(file);
        file.on('finish', () => file.close(resolve));
        file.on('error', reject);
        // 受信が途中で切れたら、書きかけのファイルを閉じてから失敗にする。
        stream.on('error', (err) => file.close(() => reject(err)));
    });
}

async function downloadText(url) {
    const stream = await requestStream(url);
    return await new Promise((resolve, reject) => {
        let text = '';
        stream.setEncoding('utf8');
        stream.on('data', chunk => { text += chunk; });
        stream.on('end', () => resolve(text));
        stream.on('error', reject);
    });
}

function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    const data = fs.readFileSync(filePath);
    hash.update(data);
    return hash.digest('hex');
}

async function verifySha256IfAvailable(filePath, shaUrl) {
    let text = '';
    try {
        text = String(await downloadText(shaUrl));
    } catch (err) {
        console.warn(`[tools] SHA256を取得できなかったため検証をスキップします: ${err.message}`);
        return;
    }

    const expected = (text.match(/[a-fA-F0-9]{64}/) || [])[0];
    if (!expected) {
        console.warn('[tools] SHA256ファイルの形式を読めなかったため検証をスキップします');
        return;
    }

    verifySha256(filePath, expected);
}

function verifySha256(filePath, expected) {
    const actual = sha256File(filePath);
    if (actual.toLowerCase() !== String(expected).toLowerCase()) {
        throw new Error(`SHA256が一致しません: expected=${expected} actual=${actual}`);
    }
}

function writeZipEntry(zip, entry, destPath) {
    ensureDir(path.dirname(destPath));
    fs.writeFileSync(destPath, entry.getData());
}

function ensureWindowsFfmpegFromZip(zipPath, targetBinDir) {
    const zip = new AdmZip(zipPath);
    const entries = zip.getEntries();
    const ffmpegEntry = entries.find(entry => /\/bin\/ffmpeg\.exe$/i.test(entry.entryName.replace(/\\/g, '/')));
    const ffprobeEntry = entries.find(entry => /\/bin\/ffprobe\.exe$/i.test(entry.entryName.replace(/\\/g, '/')));

    if (!ffmpegEntry || !ffprobeEntry) {
        throw new Error('ffmpeg.exe または ffprobe.exe がzip内に見つかりませんでした');
    }

    ensureDir(targetBinDir);
    writeZipEntry(zip, ffmpegEntry, path.join(targetBinDir, 'ffmpeg.exe'));
    writeZipEntry(zip, ffprobeEntry, path.join(targetBinDir, 'ffprobe.exe'));

    const licenseEntry = entries.find(entry => /\/LICENSE\.txt$/i.test(entry.entryName.replace(/\\/g, '/')));
    if (licenseEntry) writeZipEntry(zip, licenseEntry, path.join(path.dirname(targetBinDir), 'LICENSE.txt'));
    const readmeEntry = entries.find(entry => /\/README\.txt$/i.test(entry.entryName.replace(/\\/g, '/')));
    if (readmeEntry) writeZipEntry(zip, readmeEntry, path.join(path.dirname(targetBinDir), 'README.txt'));
}

// fetchers は試験用（ダウンロードと SHA256 の確認を差し替える）。
async function ensureWindowsFfmpegUncached(fetchers: any = {}) {
    const download = fetchers.downloadFile || downloadFile;
    const verify = fetchers.verifySha256IfAvailable || verifySha256IfAvailable;
    const ffmpegDir = path.join(getToolsRoot(), 'ffmpeg');
    const binDir = path.join(ffmpegDir, 'bin');
    const ffmpegPath = path.join(binDir, 'ffmpeg.exe');
    const ffprobePath = path.join(binDir, 'ffprobe.exe');

    if (isExecutableFile(ffmpegPath) && isExecutableFile(ffprobePath)) {
        return { ffmpegPath, ffprobePath };
    }

    const downloadsDir = path.join(getToolsRoot(), 'downloads');
    // 別のプロセスが同時に取りにいっても同じファイルへ書かないよう、名前にプロセス番号を入れる。
    const zipPath = path.join(downloadsDir, `ffmpeg-release-essentials-${process.pid}.zip`);
    ensureDir(downloadsDir);

    console.log('[tools] ffmpegを自動取得します。初回だけ時間がかかります。');
    const stagingDir = `${ffmpegDir}.staging-${process.pid}-${Date.now()}`;
    try {
        await download(FFMPEG_ZIP_URL, zipPath);
        await verify(zipPath, FFMPEG_SHA_URL);

        fs.rmSync(stagingDir, { recursive: true, force: true });
        ensureWindowsFfmpegFromZip(zipPath, path.join(stagingDir, 'bin'));
        fs.rmSync(ffmpegDir, { recursive: true, force: true });
        fs.renameSync(stagingDir, ffmpegDir);
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        // zip（約100MB）は展開したら要らない。失敗したときの書きかけも残さない。
        try { fs.rmSync(zipPath, { force: true }); } catch (_err) {}
    }

    console.log(`[tools] ffmpegを準備しました: ${ffmpegPath}`);
    return { ffmpegPath, ffprobePath };
}

// 並行して始まった処理（バッチの音声など）が同時に ffmpeg を取りにいかないよう、準備中の約束を共有する。
let ffmpegInFlight = null;

function ensureWindowsFfmpeg(fetchers: any = {}) {
    if (!ffmpegInFlight) {
        ffmpegInFlight = ensureWindowsFfmpegUncached(fetchers).finally(() => { ffmpegInFlight = null; });
    }
    return ffmpegInFlight;
}

// ffprobe を探すだけで、取りにはいかない。PATH、次に自動で取った ffmpeg の隣（外部ツール保存先）。無ければ ''。
function findInstalledFfprobe() {
    const exeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
    const onPath = findOnPath(exeName);
    if (onPath) return onPath;
    const downloaded = path.join(getToolsRoot(), 'ffmpeg', 'bin', exeName);
    return isExecutableFile(downloaded) ? downloaded : '';
}

async function resolveFfmpegTools(settings: any = {}) {
    const configuredFfmpeg = String(settings.ffmpegPath || '').trim();
    const configuredFfprobe = String(settings.ffprobePath || '').trim();

    if (configuredFfmpeg && isExecutableFile(configuredFfmpeg)) {
        const inferredProbe = configuredFfprobe || path.join(path.dirname(configuredFfmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
        return {
            ffmpegPath: configuredFfmpeg,
            ffprobePath: isExecutableFile(inferredProbe) ? inferredProbe : (configuredFfprobe || 'ffprobe'),
        };
    }

    if (process.env.FFMPEG_PATH && isExecutableFile(process.env.FFMPEG_PATH)) {
        const probe = process.env.FFPROBE_PATH || path.join(path.dirname(process.env.FFMPEG_PATH), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
        return {
            ffmpegPath: process.env.FFMPEG_PATH,
            ffprobePath: isExecutableFile(probe) ? probe : (process.env.FFPROBE_PATH || 'ffprobe'),
        };
    }

    const pathFfmpeg = findOnPath(process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    const pathFfprobe = findOnPath(process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    if (pathFfmpeg) {
        return {
            ffmpegPath: pathFfmpeg,
            ffprobePath: pathFfprobe || 'ffprobe',
        };
    }

    if (process.platform === 'win32') {
        return await ensureWindowsFfmpeg();
    }

    if (process.platform === 'darwin') {
        throw new Error('ffmpeg が見つかりません。Mac では Homebrew などで ffmpeg をインストールしてください: brew install ffmpeg');
    }

    throw new Error('ffmpeg が見つかりません。PATH 上に ffmpeg と ffprobe をインストールしてください。');
}

function getVenvPythonPath(venvDir) {
    return process.platform === 'win32'
        ? path.join(venvDir, 'Scripts', 'python.exe')
        : path.join(venvDir, 'bin', 'python');
}

// venv に pip で入れたコマンド（Windows は Scripts/<name>.exe、mac / Linux は bin/<name>）。
function getVenvScriptPath(venvDir, name) {
    return process.platform === 'win32'
        ? path.join(venvDir, 'Scripts', `${name}.exe`)
        : path.join(venvDir, 'bin', name);
}

function readTextIfExists(filePath) {
    try {
        return fs.readFileSync(filePath, 'utf-8').trim();
    } catch (_err) {
        return '';
    }
}

function formatElapsed(ms) {
    const seconds = Math.max(1, Math.round(ms / 1000));
    return seconds < 60 ? `${seconds}秒` : `${Math.floor(seconds / 60)}分${seconds % 60}秒`;
}

function runChecked(command, args, cwd, env = undefined) {
    const result = spawnSync(command, args, {
        cwd,
        env,
        stdio: 'inherit',
        windowsHide: true,
        shell: false,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        throw new Error(`${path.basename(command)} exited with code ${result.status}`);
    }
}

function probePythonCommand(command, argsPrefix = []) {
    ensureDir(getToolsRoot());
    const result = spawnSync(command, [...argsPrefix, '--version'], {
        cwd: getToolsRoot(),
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
    });
    return !result.error && result.status === 0;
}

function parseVersionNumbers(text) {
    const match = String(text || '').match(/(\d+)\.(\d+)(?:\.(\d+))?/);
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
}

function compareVersionNumbers(a, b) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const diff = (a[i] || 0) - (b[i] || 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

// 起動できなければ null。起動できれば [major, minor, patch]。
function getPythonVersion(command, argsPrefix = []) {
    ensureDir(getToolsRoot());
    const result = spawnSync(command, [...argsPrefix, '--version'], {
        cwd: getToolsRoot(),
        encoding: 'utf-8',
        windowsHide: true,
        shell: false,
    });
    if (result.error || result.status !== 0) return null;
    return parseVersionNumbers(`${result.stdout || ''} ${result.stderr || ''}`.replace(/^\D*/, ''));
}

// pyproject.toml の [project] の version。読めなければ null。
function readNdlocrVersion(repoPath) {
    try {
        const text = fs.readFileSync(path.join(repoPath, 'pyproject.toml'), 'utf-8');
        const match = text.match(/^\s*version\s*=\s*["']([^"']+)["']/m);
        return match ? parseVersionNumbers(match[1]) : null;
    } catch (_err) {
        return null;
    }
}

function isNdlocrOlderThanMinimum(repoPath) {
    const version = readNdlocrVersion(repoPath);
    return !version || compareVersionNumbers(version, NDLOCR_MIN_VERSION) < 0;
}

function fileSha256(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function getWindowsPythonInstallCandidates() {
    if (process.platform !== 'win32') return [];
    const roots = [
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Python') : '',
        process.env.ProgramFiles || '',
        process.env['ProgramFiles(x86)'] || '',
    ].filter(Boolean);

    const candidates = [];
    for (const root of roots) {
        if (!fs.existsSync(root)) continue;
        try {
            for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
                if (!entry.isDirectory() || !/^Python\d+/i.test(entry.name)) continue;
                const pythonPath = path.join(root, entry.name, 'python.exe');
                if (isExecutableFile(pythonPath)) candidates.push(pythonPath);
            }
        } catch (_err) {
        }
    }

    return candidates.sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }));
}

function isPythonNewEnough(version, minVersion) {
    return !minVersion || (!!version && compareVersionNumbers(version, minVersion) >= 0);
}

// PC に入っている Python を探す。minVersion を渡すと、それより古い Python は選ばない（[3, 11] など）。
// 見つからなければ null。MIMI_TOOLS_IGNORE_SYSTEM_PYTHON=1 なら探さない（uv の経路を試すため）。
function findSystemPython(minVersion = null) {
    if (process.env.MIMI_TOOLS_IGNORE_SYSTEM_PYTHON === '1') return null;
    ensureDir(getToolsRoot());
    const candidates = [];
    if (process.platform === 'win32') {
        for (const pythonPath of getWindowsPythonInstallCandidates()) {
            candidates.push({ command: pythonPath, argsPrefix: [] });
        }
        const pyLauncher = findOnPath('py.exe') || findOnPath('py');
        if (pyLauncher) candidates.push({ command: pyLauncher, argsPrefix: ['-3'] });
        candidates.push({ command: 'py', argsPrefix: ['-3'] });
    }
    candidates.push({ command: process.platform === 'win32' ? 'python' : 'python3', argsPrefix: [] });
    candidates.push({ command: 'python3', argsPrefix: [] });
    candidates.push({ command: 'python', argsPrefix: [] });

    for (const candidate of candidates) {
        if (isPythonNewEnough(getPythonVersion(candidate.command, candidate.argsPrefix), minVersion)) {
            return candidate;
        }
    }
    return null;
}

// 設定された Python か、PC に入っている Python。見つからなければ投げる。
function resolveBasePythonCommand(configuredPython = '', minVersion = null) {
    ensureDir(getToolsRoot());
    const configured = String(configuredPython || '').trim();
    if (configured) {
        const version = getPythonVersion(configured);
        if (!version) {
            throw new Error(`設定されたPythonを起動できません: ${configured}`);
        }
        if (!isPythonNewEnough(version, minVersion)) {
            throw new Error(`設定されたPythonは ${version.join('.')} です。Python ${minVersion.join('.')} 以上を指定してください: ${configured}`);
        }
        return { command: configured, argsPrefix: [] };
    }

    const found = findSystemPython(minVersion);
    if (found) return found;

    const required = minVersion ? `Python ${minVersion.join('.')} 以上` : 'Python 3';
    throw new Error(`${required} が見つかりません。Windowsでは https://www.python.org/downloads/windows/ から Python をインストールするか、設定に Python のパスを指定してください。`);
}

function getUvRelease(platform = process.platform, arch = process.arch) {
    const entry = UV_RELEASE_ASSETS[`${platform}-${arch}`];
    if (!entry) return null;
    return {
        version: UV_VERSION,
        asset: entry.asset,
        sha256: entry.sha256,
        url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${entry.asset}`,
        exeName: platform === 'win32' ? 'uv.exe' : 'uv',
    };
}

function findFileNamed(dir, name, depth = 2) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isFile() && entry.name === name) return fullPath;
        if (entry.isDirectory() && depth > 0) {
            const found = findFileNamed(fullPath, name, depth - 1);
            if (found) return found;
        }
    }
    return null;
}

// 配布物から uv の実行ファイルだけを destDir に出す。Windows は zip の直下、macOS は tar.gz の uv-<target>/uv。
function extractUvExecutable(archivePath, destDir, exeName) {
    const destPath = path.join(destDir, exeName);
    if (/\.zip$/i.test(archivePath)) {
        const zip = new AdmZip(archivePath);
        const entry = zip.getEntries().find(e => !e.isDirectory && path.posix.basename(e.entryName.replace(/\\/g, '/')) === exeName);
        if (!entry) throw new Error(`${exeName} がzip内に見つかりませんでした`);
        writeZipEntry(zip, entry, destPath);
    } else {
        const unpackDir = path.join(destDir, 'unpack');
        ensureDir(unpackDir);
        runChecked('tar', ['-xzf', archivePath, '-C', unpackDir], destDir);
        const found = findFileNamed(unpackDir, exeName);
        if (!found) throw new Error(`${exeName} が配布物の中に見つかりませんでした`);
        fs.copyFileSync(found, destPath);
        fs.rmSync(unpackDir, { recursive: true, force: true });
    }
    fs.chmodSync(destPath, 0o755);
}

// 版を固定した uv を外部ツール保存先の uv/ に用意する（ffmpeg と同じく downloads/ に落とし、sha256 を確かめて置き換える）。
async function ensureUv() {
    const release = getUvRelease();
    if (!release) {
        const onPath = findOnPath('uv');
        if (onPath) return onPath;
        throw new Error(`Python ${NDLOCR_MIN_PYTHON.join('.')} 以上が見つかりません。Python ${NDLOCR_MIN_PYTHON.join('.')} 以上を入れるか、uv を入れてください（curl -LsSf https://astral.sh/uv/install.sh | sh）。config.json の tools.ndlocrLite.pythonPath に Python のパスを指定することもできます。`);
    }

    const toolsRoot = getToolsRoot();
    const uvDir = path.join(toolsRoot, 'uv');
    const uvPath = path.join(uvDir, release.exeName);
    if (isExecutableFile(uvPath) && readTextIfExists(path.join(uvDir, '.mimi-version')) === release.version) {
        return uvPath;
    }

    const downloadsDir = path.join(toolsRoot, 'downloads');
    const archivePath = path.join(downloadsDir, release.asset);
    ensureDir(downloadsDir);
    console.log(`[tools] uv ${release.version} を取得します（約16MB）。`);
    await downloadFile(release.url, archivePath);
    verifySha256(archivePath, release.sha256);

    const stagingDir = `${uvDir}.staging-${process.pid}-${Date.now()}`;
    try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        ensureDir(stagingDir);
        extractUvExecutable(archivePath, stagingDir, release.exeName);
        fs.writeFileSync(path.join(stagingDir, '.mimi-version'), release.version, 'utf-8');
        fs.rmSync(uvDir, { recursive: true, force: true });
        fs.renameSync(stagingDir, uvDir);
    } finally {
        fs.rmSync(stagingDir, { recursive: true, force: true });
    }
    fs.rmSync(archivePath, { force: true });
    console.log(`[tools] uvを準備しました: ${uvPath}`);
    return uvPath;
}

// uv が入れる Python と uv のキャッシュは外部ツール保存先に置く。PATH や Windows のレジストリには登録しない。
function getUvEnv(toolsRoot) {
    return {
        ...process.env,
        UV_PYTHON_INSTALL_DIR: path.join(toolsRoot, 'uv-python'),
        UV_CACHE_DIR: path.join(toolsRoot, 'uv-cache'),
        UV_PYTHON_PREFERENCE: 'only-managed',
    };
}

async function createVenvWithUv(venvDir) {
    const toolsRoot = getToolsRoot();
    const uv = await ensureUv();
    const env = getUvEnv(toolsRoot);
    console.log(`[tools] Python ${NDLOCR_MIN_PYTHON.join('.')} 以上が見つからないので、uv で Python ${UV_PYTHON_VERSION} を外部ツール保存先へ入れます（PC の設定は変えません）: ${env.UV_PYTHON_INSTALL_DIR}`);
    const installArgs = ['python', 'install', '--no-bin'];
    if (process.platform === 'win32') installArgs.push('--no-registry');
    runChecked(uv, [...installArgs, UV_PYTHON_VERSION], toolsRoot, env);
    // --seed で pip も入れる（あとは PC の Python で作った venv と同じに扱う）。
    runChecked(uv, ['venv', '--seed', '--python', UV_PYTHON_VERSION, venvDir], toolsRoot, env);
}

// ndlocr-lite 用 venv を作る元。設定の Python → PC の Python 3.11 以上 → uv で入れる Python の順。
function chooseNdlocrVenvBase(configuredBasePython = '') {
    const configured = String(configuredBasePython || '').trim();
    if (configured) return { kind: 'python', ...resolveBasePythonCommand(configured, NDLOCR_MIN_PYTHON) };
    const found = findSystemPython(NDLOCR_MIN_PYTHON);
    return found ? { kind: 'python', ...found } : { kind: 'uv' };
}

// ndlocr-lite 用 venv の Python。起動できない、または 3.11 より古ければ作り直す。
async function ensureNdlocrVenvPython(venvDir, configuredBasePython = '') {
    const venvPython = getVenvPythonPath(venvDir);
    if (isExecutableFile(venvPython)) {
        const version = getPythonVersion(venvPython);
        if (!version) {
            console.warn('[tools] ndlocr-lite用のPython環境を起動できないため作り直します。');
            fs.rmSync(venvDir, { recursive: true, force: true });
        } else if (compareVersionNumbers(version, NDLOCR_MIN_PYTHON) < 0) {
            console.warn(`[tools] ndlocr-lite用のPython環境が Python ${version.join('.')} なので、${NDLOCR_MIN_PYTHON.join('.')} 以上で作り直します。`);
            fs.rmSync(venvDir, { recursive: true, force: true });
        } else {
            return venvPython;
        }
    }

    // 作りかけの残りがあれば消してから作る
    fs.rmSync(venvDir, { recursive: true, force: true });
    const base = chooseNdlocrVenvBase(configuredBasePython);
    if (base.kind === 'python') {
        console.log('[tools] ndlocr-lite用のPython環境を作ります。');
        runChecked(base.command, [...base.argsPrefix, '-m', 'venv', venvDir], getToolsRoot());
    } else {
        await createVenvWithUv(venvDir);
    }
    if (!isExecutableFile(venvPython)) {
        throw new Error(`ndlocr-lite用のPython環境を作れませんでした: ${venvDir}`);
    }
    return venvPython;
}

// 自分で clone した ndlocr-lite（設定の repoPath）用。requirements.txt の sha256 を印にし、変わったら入れ直す。
async function ensureNdlocrRepoVenv(repoPath) {
    const venvDir = path.join(getToolsRoot(), 'ndlocr-lite-venv');
    const markerPath = path.join(venvDir, '.mimi-installed');
    const venvPython = await ensureNdlocrVenvPython(venvDir);

    const requirementsPath = path.join(repoPath, 'requirements.txt');
    const stamp = fs.existsSync(requirementsPath) ? `requirements-sha256:${fileSha256(requirementsPath)}` : 'no-requirements';
    const installed = readTextIfExists(markerPath);
    if (installed !== stamp) {
        if (fs.existsSync(requirementsPath)) {
            console.log(installed
                ? '[tools] ndlocr-liteの依存パッケージが変わったので入れ直します。'
                : '[tools] ndlocr-liteのPython依存パッケージを入れます。初回だけ時間がかかります。');
            runChecked(venvPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '-r', requirementsPath], repoPath);
        }
        fs.writeFileSync(markerPath, stamp, 'utf-8');
    }

    return venvPython;
}

// 印に書いた pip 版の版（"ndlocr-lite==1.4.0"・"ndlocr-lite==2.0.0"）。前の版の印（requirements の sha256、日時）なら null。
function readNdlocrPipMarker(markerPath) {
    const match = readTextIfExists(markerPath).match(/^ndlocr-lite==(\S+)$/);
    return match ? parseVersionNumbers(match[1]) : null;
}

function isNdlocrPipVersionInRange(version, lineKey = NDLOCR_DEFAULT_LINE) {
    const line = NDLOCR_LINES[lineKey] || NDLOCR_LINES[NDLOCR_DEFAULT_LINE];
    return !!version
        && compareVersionNumbers(version, line.min) >= 0
        && compareVersionNumbers(version, line.below) < 0;
}

function readInstalledNdlocrVersion(venvPython) {
    const result = spawnSync(venvPython, ['-I', '-c', 'from importlib.metadata import version; print(version("ndlocr-lite"))'], {
        cwd: getToolsRoot(),
        encoding: 'utf-8',
        windowsHide: true,
        shell: false,
    });
    if (result.error || result.status !== 0) return '';
    return String(result.stdout || '').trim();
}

// pip 版のモデル（model_download.MODELS）を OS のキャッシュ（Windows は %LOCALAPPDATA%\ndlocr-lite\models の下）へ先に取る。1.4.0 も 2.x も同じ作り。
// 前の版で GitHub から取った ndlocr-lite の src/model に同じモデルがあれば、取らずに写す。
// 出力は最後の行の JSON: {"cache": 保存先, "missing": [{"name", "seed": 写せるか}]}（"fetch" では取る前の状態）。
const NDLOCR_MODEL_SCRIPT = [
    'import hashlib, json, pathlib, shutil, sys',
    'import model_download as m',
    'def sha256(p):',
    '    h = hashlib.sha256()',
    '    with p.open("rb") as f:',
    '        for chunk in iter(lambda: f.read(1 << 20), b""):',
    '            h.update(chunk)',
    '    return h.hexdigest()',
    'action, seed = sys.argv[1], pathlib.Path(sys.argv[2])',
    'cache = m.model_cache_dir()',
    'missing = []',
    'for name, expected in m.MODELS.values():',
    '    dest = cache / name',
    '    if dest.is_file() and sha256(dest) == expected:',
    '        continue',
    '    src = seed / name',
    '    use_seed = src.is_file() and sha256(src) == expected',
    '    missing.append({"name": name, "seed": use_seed})',
    '    if action != "fetch":',
    '        continue',
    '    if use_seed:',
    '        cache.mkdir(parents=True, exist_ok=True)',
    '        part = cache / (name + ".mimi-part")',
    '        shutil.copyfile(src, part)',
    '        part.replace(dest)',
    '    else:',
    '        m.get_model_path(name, expected, cache / "__no_bundled_models__")',
    'print(json.dumps({"cache": str(cache), "missing": missing}))',
].join('\n');

function runNdlocrModelScript(venvPython, action, seedDir) {
    const result = spawnSync(venvPython, ['-I', '-c', NDLOCR_MODEL_SCRIPT, action, seedDir], {
        cwd: getToolsRoot(),
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'inherit'],
        windowsHide: true,
        shell: false,
    });
    if (result.error || result.status !== 0) return null;
    const lines = String(result.stdout || '').trim().split(/\r?\n/);
    try {
        return JSON.parse(lines[lines.length - 1]);
    } catch (_err) {
        return null;
    }
}

// 並行して起動する読み取りがそれぞれモデルを取りにいかないよう、入れた直後に一度だけ取る。
// 失敗しても止めない（最初の読み取りのときに ndlocr-lite が自分で取る）。
function prefetchNdlocrModels(venvPython, seedDir) {
    const probe = runNdlocrModelScript(venvPython, 'probe', seedDir);
    if (!probe) {
        console.warn('[tools] ndlocr-liteのモデルの保存先を調べられませんでした。最初の読み取りのときに ndlocr-lite が取得します。');
        return;
    }
    const missing = Array.isArray(probe.missing) ? probe.missing : [];
    if (missing.length === 0) return;

    const downloads = missing.filter(item => !item.seed).length;
    if (downloads > 0) {
        console.log(`[tools] ndlocr-liteの文字認識モデル（${downloads}個、約${downloads * NDLOCR_MODEL_APPROX_MB}MB）を取得します。初回だけ時間がかかります。保存先: ${probe.cache}`);
    }
    if (missing.length > downloads) {
        console.log(`[tools] 前に取った ndlocr-lite のモデル（${missing.length - downloads}個）を写します: ${seedDir} → ${probe.cache}`);
    }
    const started = Date.now();
    if (runNdlocrModelScript(venvPython, 'fetch', seedDir)) {
        console.log(`[tools] ndlocr-liteのモデルを準備しました（${formatElapsed(Date.now() - started)}）。`);
    } else {
        console.warn('[tools] ndlocr-liteのモデルを取得できませんでした。最初の読み取りのときに ndlocr-lite がもう一度取得します。');
    }
}

// ndlocr-lite（設定の系統。既定は GitHub の 1.4.0、"2" なら PyPI の 2.x）を外部ツール保存先の ndlocr-lite-venv に pip で入れる。
// 前の版で GitHub 版の依存を入れた venv はそのまま使い、ndlocr-lite だけを足す（依存は取り直さない）。系統を替えれば入れ替える。
async function ensureNdlocrPip(configuredBasePython = '', lineKey = NDLOCR_DEFAULT_LINE) {
    const line = NDLOCR_LINES[lineKey] || NDLOCR_LINES[NDLOCR_DEFAULT_LINE];
    const spec = line.spec();
    const toolsRoot = getToolsRoot();
    const venvDir = path.join(toolsRoot, 'ndlocr-lite-venv');
    const markerPath = path.join(venvDir, '.mimi-installed');
    const venvPython = await ensureNdlocrVenvPython(venvDir, configuredBasePython);
    const command = getVenvScriptPath(venvDir, 'ndlocr-lite');

    if (isNdlocrPipVersionInRange(readNdlocrPipMarker(markerPath), lineKey) && isExecutableFile(command)) {
        return { venvPython, command };
    }

    console.log(fs.existsSync(markerPath)
        ? `[tools] ndlocr-liteを ${line.label}（${line.from}）に入れ替えます。入っている依存パッケージはそのまま使います: ${spec}`
        : `[tools] ndlocr-lite ${line.label} を ${line.from} から入れます。初回だけ、依存パッケージを約${NDLOCR_PIP_DOWNLOAD_APPROX_MB}MB取り（入れると約${NDLOCR_VENV_APPROX_MB}MB）、数分かかります: ${venvDir}`);
    const started = Date.now();
    runChecked(venvPython, ['-m', 'pip', 'install', '--disable-pip-version-check', spec], toolsRoot);
    const installed = readInstalledNdlocrVersion(venvPython);
    if (!isNdlocrPipVersionInRange(parseVersionNumbers(installed), lineKey) || !isExecutableFile(command)) {
        throw new Error(`ndlocr-lite ${line.label} を入れられませんでした（入った版: ${installed || '不明'}）。上の pip の表示を確認してください。`);
    }
    fs.writeFileSync(markerPath, `ndlocr-lite==${installed}`, 'utf-8');
    console.log(`[tools] ndlocr-lite ${installed} を入れました（${formatElapsed(Date.now() - started)}）: ${command}`);

    const oldCopy = path.join(toolsRoot, 'ndlocr-lite');
    prefetchNdlocrModels(venvPython, path.join(oldCopy, 'src', 'model'));
    if (fs.existsSync(path.join(oldCopy, 'src', 'ocr.py'))) {
        console.log(`[tools] 前の版で GitHub から取った ndlocr-lite はもう使いません。要らなければ消してかまいません: ${oldCopy}`);
    }
    return { venvPython, command };
}

async function resolveNdlocrLiteUncached(settings: any = {}) {
    const configuredRepo = String(settings.repoPath || '').trim();
    const configuredPython = String(settings.pythonPath || '').trim();

    if (configuredRepo) {
        if (fs.existsSync(path.join(configuredRepo, 'src', 'ocr.py'))) {
            // 自分で clone した ndlocr-lite は従来どおり src/ocr.py で動かす。指定された場所は書き換えない。古ければ知らせるだけ。
            if (isNdlocrOlderThanMinimum(configuredRepo)) {
                console.warn(`[tools] 設定の ndlocr-lite が ${NDLOCR_MIN_VERSION.join('.')} より古いようです: ${configuredRepo}`);
            }
            const pythonPath = configuredPython || await ensureNdlocrRepoVenv(configuredRepo);
            return { kind: 'repo', repoPath: configuredRepo, pythonPath };
        }
        console.warn(`[tools] 設定の ndlocr-lite に src/ocr.py が無いので、pip で入れた版を使います: ${configuredRepo}`);
    }

    // repoPath なしの pythonPath は、venv を作る元の Python として使う。
    const { venvPython, command } = await ensureNdlocrPip(configuredPython, normalizeNdlocrLine(settings.version));
    return { kind: 'pip', command, pythonPath: venvPython };
}

// 並行して始まった読み取り（ai_ocr のジョブ）が同時に uv や ndlocr-lite を取りにいかないよう、準備中の約束を共有する。
const ndlocrInFlight = new Map();

/**
 * ndlocr-lite の起動の仕方を決める（必要なら入れる）。
 * - { kind: 'pip', command, pythonPath }: pip で venv に入れた版（既定は GitHub の 1.4.0、設定 version が "2" なら PyPI の 2.x）。command は venv の ndlocr-lite。
 * - { kind: 'repo', repoPath, pythonPath }: 設定の repoPath（自分で clone した版）。python src/ocr.py で動かす。
 */
function resolveNdlocrLite(settings: any = {}) {
    const key = JSON.stringify([getToolsRoot(), String(settings.repoPath || '').trim(), String(settings.pythonPath || '').trim(), normalizeNdlocrLine(settings.version)]);
    let pending = ndlocrInFlight.get(key);
    if (!pending) {
        pending = resolveNdlocrLiteUncached(settings).finally(() => ndlocrInFlight.delete(key));
        ndlocrInFlight.set(key, pending);
    }
    return pending;
}

// Parakeet（NVIDIA NeMo の日本語音声認識）＋ Silero VAD ＋ Nemotron 話者分離。
// RTX 50 系（Blackwell, sm_120）は CUDA 12.8 以上の PyTorch が要るので、Windows / Linux は cu130 の索引から入れる。
const PARAKEET_MIN_PYTHON = [3, 11];
const PARAKEET_TORCH_INDEX_URL = 'https://download.pytorch.org/whl/cu130';
const PARAKEET_PACKAGES = ['nemo_toolkit[asr]', 'silero-vad', 'soundfile', 'transformers>=5.18'];

function canImportParakeet(pythonPath) {
    const result = spawnSync(pythonPath, ['-c', 'import torch, soundfile, silero_vad, transformers, nemo.collections.asr'], {
        cwd: getToolsRoot(),
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
    });
    return !result.error && result.status === 0;
}

// PyTorch は 64 ビットの Python にしか入らない（32 ビットの Python が先に見つかる PC がある）。
function is64BitPython(command, argsPrefix = []) {
    const result = spawnSync(command, [...argsPrefix, '-c', 'import struct; print(struct.calcsize("P") * 8)'], {
        cwd: getToolsRoot(),
        encoding: 'utf-8',
        windowsHide: true,
        shell: false,
    });
    return !result.error && result.status === 0 && String(result.stdout || '').trim() === '64';
}

function parakeetTorchIndexUrl(settings: any = {}) {
    const configured = String(settings.torchIndexUrl ?? '').trim();
    if (configured) return configured === 'pypi' ? '' : configured;
    return process.platform === 'darwin' ? '' : PARAKEET_TORCH_INDEX_URL;
}

// 入っている環境の印（.mimi-installed の中身。無ければ ''）と今の取得元から、やることを決める。
// - 印が今の設定と同じ: 何もしない（upToDate）
// - torch の取得元（tools.parakeet.torchIndexUrl）が変わった: torch / torchaudio を --force-reinstall で入れ直す。
//   同じ版が入っていると pip は「入っている」と見て何もせず、CUDA の違う版に替わらないため。
// - 印が無い・読めない（初回、途中で止まった）: ふつうに入れる
function planParakeetInstall(installedMarker, indexUrl) {
    const marker = JSON.stringify({ torchIndexUrl: indexUrl, packages: PARAKEET_PACKAGES });
    const upToDate = installedMarker === marker;
    let installedIndexUrl = null;
    try {
        const parsed = JSON.parse(String(installedMarker || ''));
        if (typeof parsed?.torchIndexUrl === 'string') installedIndexUrl = parsed.torchIndexUrl;
    } catch (_err) {
    }
    const reinstallTorch = !upToDate && installedIndexUrl !== null && installedIndexUrl !== indexUrl;
    const torchArgs = ['-m', 'pip', 'install', '--disable-pip-version-check'];
    if (reinstallTorch) torchArgs.push('--force-reinstall');
    torchArgs.push('torch', 'torchaudio');
    if (indexUrl) torchArgs.push('--index-url', indexUrl);
    return { marker, upToDate, reinstallTorch, torchArgs };
}

async function ensureParakeetVenv(settings: any = {}) {
    const configuredPython = String(settings.pythonPath || '').trim();
    if (configuredPython) {
        if (!probePythonCommand(configuredPython)) {
            throw new Error(`設定されたParakeet用Pythonを起動できません: ${configuredPython}`);
        }
        if (!canImportParakeet(configuredPython)) {
            throw new Error('設定されたPythonには torch / nemo_toolkit[asr] / silero-vad / transformers のどれかが入っていません。tools.parakeet.pythonPath を空にすると自動で準備します。');
        }
        return configuredPython;
    }

    const toolsRoot = getToolsRoot();
    const venvDir = path.join(toolsRoot, 'parakeet-venv');
    const venvPython = getVenvPythonPath(venvDir);
    const markerPath = path.join(venvDir, '.mimi-installed');
    const indexUrl = parakeetTorchIndexUrl(settings);

    if (isExecutableFile(venvPython)) {
        const version = getPythonVersion(venvPython);
        if (!version || compareVersionNumbers(version, PARAKEET_MIN_PYTHON) < 0) {
            console.warn('[tools] Parakeet用のPython環境を起動できない、または古いため作り直します。');
            fs.rmSync(venvDir, { recursive: true, force: true });
        } else if (planParakeetInstall(readTextIfExists(markerPath), indexUrl).upToDate) {
            // 印が合っていれば入っているとみなす。読み込みの確認は torch と NeMo を起こして数秒かかるので、入れた直後にだけする。
            return venvPython;
        }
    }

    if (settings.autoInstall === false) {
        throw new Error('Parakeet のPythonパッケージが未準備です。tools.parakeet.autoInstall を true にするか、tools.parakeet.pythonPath に準備済みPythonを指定してください。');
    }

    if (!isExecutableFile(venvPython)) {
        fs.rmSync(venvDir, { recursive: true, force: true });
        const configuredBase = String(settings.basePythonPath || '').trim();
        let base = configuredBase
            ? resolveBasePythonCommand(configuredBase, PARAKEET_MIN_PYTHON)
            : findSystemPython(PARAKEET_MIN_PYTHON);
        if (base && !is64BitPython(base.command, base.argsPrefix)) {
            if (configuredBase) throw new Error(`Parakeet には 64 ビットの Python が要ります: ${configuredBase}`);
            console.log('[tools] 見つかった Python は 32 ビットなので、uv で 64 ビットの Python を入れて使います。');
            base = null;
        }
        console.log('[tools] Parakeet用のPython環境を作ります。');
        if (base) {
            runChecked(base.command, [...base.argsPrefix, '-m', 'venv', venvDir], toolsRoot);
        } else {
            await createVenvWithUv(venvDir);
        }
        if (!isExecutableFile(venvPython)) {
            throw new Error(`Parakeet用のPython環境を作れませんでした: ${venvDir}`);
        }
    }

    // 環境を作り直したときは印も消えているので、ここで読む。
    const plan = planParakeetInstall(readTextIfExists(markerPath), indexUrl);
    const started = Date.now();
    if (plan.reinstallTorch) {
        console.log(`[tools] tools.parakeet.torchIndexUrl が変わったので、PyTorch を入れ直します（数GBを取り直します）: ${venvDir}`);
    } else {
        console.log(`[tools] Parakeet（PyTorch・NeMo・Silero VAD・transformers）を入れます。初回だけ約6GBを取り、10分ほどかかります: ${venvDir}`);
    }
    runChecked(venvPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '--upgrade', 'pip'], toolsRoot);
    runChecked(venvPython, plan.torchArgs, toolsRoot);
    runChecked(venvPython, ['-m', 'pip', 'install', '--disable-pip-version-check', ...PARAKEET_PACKAGES], toolsRoot);
    if (!canImportParakeet(venvPython)) {
        throw new Error('Parakeet のPythonパッケージを読み込めませんでした。上の pip の表示を確認してください。');
    }
    fs.writeFileSync(markerPath, plan.marker, 'utf-8');
    console.log(`[tools] Parakeet を準備しました（${formatElapsed(Date.now() - started)}）。`);
    return venvPython;
}

async function resolveParakeetUncached(settings: any = {}) {
    ensureDir(getToolsRoot());
    const pythonPath = await ensureParakeetVenv(settings);
    const cacheDir = String(settings.cacheDir || '').trim()
        ? path.resolve(String(settings.cacheDir).trim())
        : path.join(getToolsRoot(), 'huggingface');
    ensureDir(cacheDir);
    return { pythonPath, cacheDir };
}

// 同じ設定の Parakeet の準備は、プロセスの中で1回だけにする（音声ファイルごとに Python を起こして確かめ直さない）。
// 失敗は覚えない（次のファイルでやり直せる）。prepare は試験用。
const parakeetResolved = new Map();

function resolveParakeet(settings: any = {}, prepare = resolveParakeetUncached) {
    const key = JSON.stringify([
        getToolsRoot(),
        String(settings.pythonPath || '').trim(),
        String(settings.basePythonPath || '').trim(),
        String(settings.torchIndexUrl ?? '').trim(),
        settings.autoInstall !== false,
        String(settings.cacheDir || '').trim(),
    ]);
    let pending = parakeetResolved.get(key);
    if (!pending) {
        pending = prepare(settings);
        parakeetResolved.set(key, pending);
        pending.catch(() => parakeetResolved.delete(key));
    }
    return pending;
}

module.exports = {
    resolveFfmpegTools,
    findInstalledFfprobe,
    resolveNdlocrLite,
    resolveParakeet,
    // 試験用
    _internal: {
        parakeetTorchIndexUrl,
        planParakeetInstall,
        requestStream,
        ensureWindowsFfmpeg,
        UV_VERSION,
        UV_PYTHON_VERSION,
        NDLOCR_LINES,
        NDLOCR_LITE_1_4_URL,
        normalizeNdlocrLine,
        isNdlocrPipVersionInRange,
        findSystemPython,
        chooseNdlocrVenvBase,
        ensureNdlocrVenvPython,
        getUvRelease,
    },
};
