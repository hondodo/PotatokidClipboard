// aliyun → 本地同步：拉取 pscreen_server 的源码与运行时数据。
//
// 同步的是远端整棵 ~/services/tools：
//   server/     后端源码与 node_modules
//   build/web/  前端静态资源
//   datas/      用户数据（配置、录音、固件）
//   uploads/    上传文件
//
// 两种模式：
//   增量（默认）：rsync -a，按 mtime + size 只传有变化的文件；本地多出来的旧文件保留不动。
//   全量：额外加 --delete，让本地与远端严格一致，用于手工纠偏。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const CONFIG_FILE = path.join(ROOT, 'config.json');
const STATE_FILE = path.join(ROOT, 'state.json');
const MAX_CHANGES = 500;
const MAX_HISTORY = 50;

const DEFAULT_CONFIG = {
  remote: 'aliyun',
  remotePath: '~/services/tools/',
  localPath: '/home/honghao/services/tools',
  intervalMinutes: 60,
  autoSync: true,
};

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        return fallback;
    }
}

function writeJson(file, data) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
}

function loadConfig() {
    return { ...DEFAULT_CONFIG, ...readJson(CONFIG_FILE, {}) };
}

/** 保存配置，只接受已知字段并做范围校验。 */
function saveConfig(patch) {
    const current = loadConfig();
    const next = { ...current };
    if (patch.intervalMinutes !== undefined) {
        const value = Number(patch.intervalMinutes);
        if (!Number.isFinite(value) || value < 1 || value > 1440) {
            throw new Error('同步间隔需在 1~1440 分钟之间');
        }
        next.intervalMinutes = Math.round(value);
    }
    if (patch.autoSync !== undefined) next.autoSync = Boolean(patch.autoSync);
    writeJson(CONFIG_FILE, next);
    return next;
}

function loadState() {
    return readJson(STATE_FILE, {
        lastRun: null,
        changes: [],
        history: [],
        localBytes: 0,
    });
}

function saveState(state) {
    writeJson(STATE_FILE, state);
}

/** 把 rsync --itemize-changes 的一行翻成可读的动作。 */
function describeItem(line) {
    if (line.startsWith('*deleting')) {
        return { action: '删除', name: line.slice('*deleting'.length).trim() };
    }
    const token = line.slice(0, 11);
    const name = line.slice(12).trim();
    if (!name) return null;
    if (token.startsWith('>f')) return { action: '更新', name };
    if (token.startsWith('>L')) return { action: '链接', name };
    if (token.startsWith('>d') || token.startsWith('cd')) return { action: '目录', name };
    if (token.startsWith('c')) return { action: '新建', name };
    return null;
}

function parseBytes(text) {
    const match = String(text).match(/([\d,]+)\s+bytes/);
    return match ? Number(match[1].replace(/,/g, '')) : 0;
}

let running = false;

/**
 * 执行一次同步。同一时间只允许一个任务，避免定时器和手动按钮撞车。
 * @param {'incremental'|'full'} mode
 */
function runSync(mode = 'incremental') {
    if (running) return Promise.reject(new Error('已有同步任务在进行中'));
    const config = loadConfig();
    running = true;

    const startedAt = Date.now();
    fs.mkdirSync(config.localPath, { recursive: true });

    const args = ['-a'];
    if (mode === 'full') args.push('--delete');
    args.push(
        '--itemize-changes',
        '--stats',
        '--no-motd',
        '-e',
        'ssh -o BatchMode=yes -o ConnectTimeout=15',
        `${config.remote}:${config.remotePath}`,
        `${config.localPath.replace(/\/$/, '')}/`,
    );

    return new Promise((resolve, reject) => {
        const child = spawn('rsync', args);
        let stdout = '';
        let stderr = '';
        const changed = [];
        const errors = [];
        let stats = {};

        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => {
            stderr += chunk;
            const text = String(chunk).trim();
            if (text) errors.push(text.slice(0, 300));
        });

        child.on('error', (error) => {
            running = false;
            reject(error);
        });

        child.on('close', async (code) => {
            running = false;
            for (const line of stdout.split('\n')) {
                const trimmed = line.trimEnd();
                if (!trimmed) continue;
                if (trimmed.startsWith('Number of files:') || trimmed.startsWith('Total file size:')) continue;
                if (trimmed.startsWith('Total transferred file size:')) {
                    stats.transferredBytes = parseBytes(trimmed);
                    continue;
                }
                if (trimmed.startsWith('sent ') && trimmed.includes('received')) {
                    stats.rawBytes = parseBytes(trimmed) + parseBytes(trimmed.split('received')[1] || '');
                    continue;
                }
                const item = describeItem(trimmed);
                if (item) changed.push({ ...item, at: startedAt });
            }

            const finishedAt = Date.now();
            const localBytes = await measureLocal(config.localPath);
            const state = loadState();

            const record = {
                mode,
                startedAt,
                finishedAt,
                durationMs: finishedAt - startedAt,
                changedCount: changed.length,
                ok: code === 0 || code === 24, // 24 = 文件在传输中消失，属正常
                exitCode: code,
                transferredBytes: stats.transferredBytes || 0,
            };

            state.lastRun = record;
            state.changes = changed.concat(state.changes).slice(0, MAX_CHANGES);
            state.history = [record].concat(state.history || []).slice(0, MAX_HISTORY);
            state.localBytes = localBytes;
            state.localPath = config.localPath;
            state.remotePath = `${config.remote}:${config.remotePath}`;
            saveState(state);

            if (record.ok) return resolve(record);
            const message = stderr.trim().split('\n').slice(-2).join(' ') || `rsync 退出码 ${code}`;
            return reject(new Error(message.slice(0, 300)));
        });
    });
}

/** 本地目录占用，仅用于页面展示。 */
function measureLocal(dir) {
    return new Promise((resolve) => {
        const child = spawn('du', ['-sb', dir]);
        let out = '';
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.on('close', () => {
            const size = Number((out.trim().split(/\s+/)[0] || '0'));
            resolve(Number.isFinite(size) ? size : 0);
        });
        child.on('error', () => resolve(0));
    });
}

module.exports = {
    loadConfig,
    saveConfig,
    loadState,
    runSync,
    isRunning: () => running,
};
