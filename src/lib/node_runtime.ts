const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function isExecutableFile(filePath: string) {
    try {
        return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
    } catch (_err) {
        return false;
    }
}

function isElectronExecutable(filePath: string) {
    return /electron(?:\.exe)?$/i.test(path.basename(String(filePath || '')));
}

function findOnPath(commandName: string, env: any = process.env, platform = process.platform) {
    const pathDirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
    const extensions = platform === 'win32'
        ? String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
        : [''];
    const hasExt = path.extname(commandName) !== '';
    const names = platform === 'win32' && !hasExt
        ? extensions.map(ext => `${commandName}${ext.toLowerCase()}`).concat(extensions.map(ext => `${commandName}${ext.toUpperCase()}`))
        : [commandName];

    for (const dir of pathDirs) {
        for (const name of names) {
            const candidate = path.join(dir, name);
            if (isExecutableFile(candidate)) return candidate;
        }
    }
    return null;
}

function getScriptNodeRuntime(options: any = {}) {
    const projectRoot = path.resolve(options.projectRoot || process.cwd());
    const execPath = String(options.execPath || process.execPath || '');
    const env = options.env || process.env;
    const platform = options.platform || process.platform;
    const nodeName = platform === 'win32' ? 'node.exe' : 'node';
    const envNode = String(env.MIMI_OCR_NODE || '').trim();

    if (envNode) {
        return { command: envNode, electronAsNode: isElectronExecutable(envNode) };
    }

    const candidates = [
        path.join(projectRoot, '..', 'runtime', 'node', nodeName),
        execPath ? path.join(path.dirname(path.dirname(execPath)), 'node', nodeName) : '',
        findOnPath(nodeName, env, platform),
    ].filter(Boolean);

    for (const candidate of candidates) {
        if (isExecutableFile(candidate)) {
            return { command: candidate, electronAsNode: false };
        }
    }

    if (isElectronExecutable(execPath)) {
        return { command: execPath, electronAsNode: true };
    }

    return { command: platform === 'win32' ? 'node' : 'node', electronAsNode: false };
}

// 子プロセスを止める。止める相手がいなければ false。
// Windows の child.kill() は直接の子しか止めないので、taskkill /T でその先の子（ffmpeg・Python など）ごと止める。
function killProcessTree(child: any, platform = process.platform) {
    if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return false;
    if (platform === 'win32') {
        const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
        const taskkill = path.join(systemRoot, 'System32', 'taskkill.exe');
        const result = spawnSync(isExecutableFile(taskkill) ? taskkill : 'taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 10000,
        });
        if (!result.error && result.status === 0) return true;
    }
    try {
        return child.kill();
    } catch (_err) {
        return false;
    }
}

module.exports = {
    getScriptNodeRuntime,
    killProcessTree,
};
