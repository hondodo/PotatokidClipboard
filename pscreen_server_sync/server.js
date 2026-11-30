// 本地备份同步服务：定时从 aliyun 生产机拉取 pscreen_server 源码与数据。
//
// 页面：http://localhost:3001/sync
//   - 查看上次同步结果、变更文件、历史
//   - 修改同步间隔（默认 60 分钟）
//   - 手动触发增量 / 全量同步
//
// 首次启动自动做一次全量，之后按间隔增量同步。
const http = require('http');
const fs = require('fs');
const path = require('path');
const { loadConfig, saveConfig, loadState, runSync, isRunning } = require('./sync');

const PORT = Number(process.env.SYNC_PORT || 3001);
const HOST = process.env.SYNC_HOST || '127.0.0.1';
const PAGE_FILE = path.join(__dirname, 'public', 'index.html');

let nextRunAt = 0;
let timer = null;
let lastError = '';

function sendJson(res, code, data) {
    const body = JSON.stringify(data);
    res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
    });
    res.end(body);
}

function readBody(req, limit = 16 * 1024) {
    return new Promise((resolve, reject) => {
        let raw = '';
        req.on('data', (chunk) => {
            raw += chunk;
            if (raw.length > limit) {
                reject(new Error('请求体过大'));
                req.destroy();
            }
        });
        req.on('end', () => {
            if (!raw) return resolve({});
            try {
                resolve(JSON.parse(raw));
            } catch (error) {
                reject(new Error('JSON 解析失败'));
            }
        });
        req.on('error', reject);
    });
}

/** 定时器：每次执行完重新排下一轮，间隔改了也立即生效。 */
function scheduleNext() {
    if (timer) clearTimeout(timer);
    const config = loadConfig();
    if (!config.autoSync) {
        nextRunAt = 0;
        return;
    }
    const waitMs = Math.max(1, config.intervalMinutes) * 60 * 1000;
    nextRunAt = Date.now() + waitMs;
    timer = setTimeout(async () => {
        try {
            const record = await runSync('incremental');
            console.log(`[sync] 增量完成：${record.changedCount} 项，${record.durationMs}ms`);
            lastError = '';
        } catch (error) {
            lastError = error.message;
            console.error('[sync] 增量失败:', error.message);
        }
        scheduleNext();
    }, waitMs);
}

async function runNow(mode) {
    if (isRunning()) throw new Error('已有同步任务在进行中');
    try {
        const record = await runSync(mode);
        console.log(`[sync] ${mode} 完成：${record.changedCount} 项，${record.durationMs}ms`);
        lastError = '';
        return record;
    } catch (error) {
        lastError = error.message;
        throw error;
    } finally {
        scheduleNext();
    }
}

const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && (url.pathname === '/sync' || url.pathname === '/')) {
        fs.readFile(PAGE_FILE, (error, buffer) => {
            if (error) {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                return res.end('页面缺失：public/index.html');
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(buffer);
        });
        return;
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
        const state = loadState();
        return sendJson(res, 200, {
            config: loadConfig(),
            state,
            running: isRunning(),
            nextRunAt,
            serverNow: Date.now(),
            lastError,
        });
    }

    if (req.method === 'POST' && url.pathname === '/api/sync') {
        readBody(req).then((body) => {
            const mode = body.mode === 'full' ? 'full' : 'incremental';
            if (isRunning()) return sendJson(res, 409, { ok: false, error: '已有同步任务在进行中' });
            runNow(mode)
                .then((record) => sendJson(res, 200, { ok: true, record }))
                .catch((error) => sendJson(res, 500, { ok: false, error: error.message }));
        }).catch((error) => sendJson(res, 400, { ok: false, error: error.message }));
        return;
    }

    if (req.method === 'POST' && url.pathname === '/api/config') {
        readBody(req).then((body) => {
            try {
                const config = saveConfig(body);
                scheduleNext();
                return sendJson(res, 200, { ok: true, config, nextRunAt });
            } catch (error) {
                return sendJson(res, 400, { ok: false, error: error.message });
            }
        }).catch((error) => sendJson(res, 400, { ok: false, error: error.message }));
        return;
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, HOST, async () => {
    console.log(`[sync] 服务已启动 http://${HOST}:${PORT}/sync`);
    const config = loadConfig();
    scheduleNext();
    // 首次没有历史记录时做全量，之后每次启动先跑一次增量，避免等到下一个整点。
    const state = loadState();
    const firstMode = state.lastRun ? 'incremental' : 'full';
    try {
        const record = await runSync(firstMode);
        console.log(`[sync] 启动同步(${firstMode})完成：${record.changedCount} 项，${record.durationMs}ms`);
        lastError = '';
    } catch (error) {
        lastError = error.message;
        console.error('[sync] 启动同步失败:', error.message);
    }
    scheduleNext();
});
