// 极简 CDP 驱动：node test/cdp.cjs <url> <eval-file> [timeoutMs]
// 启动 headless Chrome，打开 url，待加载后轮询执行 eval-file 内容（返回 JSON 字符串），打印结果。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
];
const chrome = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!chrome) { console.error('chrome not found'); process.exit(2); }

const url = process.argv[2];
const evalFile = process.argv[3];
const timeoutMs = Number(process.argv[4]) || 60000;
const code = fs.readFileSync(evalFile, 'utf8');

const PORT = 9333 + Math.floor(Math.random() * 500);
const userDataDir = path.join(require('os').tmpdir(), 'cdp-prof-' + PORT);
const proc = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--allow-file-access-from-files', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=' + PORT, '--user-data-dir=' + userDataDir, 'about:blank'
], { stdio: 'ignore' });

function getJson(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  let ws;
  try {
    let targets = null;
    for (let i = 0; i < 50; i++) { try { targets = await getJson('/json'); break; } catch (e) { await sleep(200); } }
    if (!targets) throw new Error('chrome devtools not ready');
    const page = targets.find((t) => t.type === 'page');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let seq = 0; const pending = new Map();
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
    const send = (method, params) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params: params || {} })); });
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url });
    // 等待页面 load
    await sleep(800);
    // 轮询执行 eval 脚本：脚本需定义 window.__poll() 返回字符串；返回 'PENDING' 则继续等待
    const t0 = Date.now();
    let result = null;
    while (Date.now() - t0 < timeoutMs) {
      const r = await send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true });
      if (r.result && r.result.result && r.result.result.value !== undefined) {
        const v = r.result.result.value;
        if (v !== 'PENDING') { result = v; break; }
      } else if (r.result && r.result.exceptionDetails) {
        result = 'EVAL ERROR: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 800);
        break;
      }
      await sleep(150);
    }
    if (result === null) result = 'TIMEOUT waiting for result';
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    // 可选：第 5 个参数为截图输出路径（在 eval 完成后截取当前视口）
    const shot = process.argv[5];
    if (shot) {
      await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
      await sleep(400);
      const r = await send('Page.captureScreenshot', { format: 'png' });
      if (r.result && r.result.data) { fs.writeFileSync(shot, Buffer.from(r.result.data, 'base64')); console.log('SCREENSHOT ' + shot); }
    }
  } catch (e) {
    console.error('CDP ERROR', e && e.stack || e);
    process.exitCode = 1;
  } finally {
    try { ws && ws.close(); } catch (e) {}
    proc.kill();
    await sleep(300);
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (e) {}
    process.exit(process.exitCode || 0);
  }
})();
