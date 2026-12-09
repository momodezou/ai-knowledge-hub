import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import type { RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { it } from 'mocha';
import { fixturePassword, startOfflineApp, sustainedQuestion } from '../integration/offline-app.js';

const web = new URL('../../../web/dist/', import.meta.url);
const mime = new Map([['js', 'text/javascript'], ['css', 'text/css'], ['svg', 'image/svg+xml'], ['woff2', 'font/woff2']]);
const serveWeb: RequestListener = (req, res) => {
  const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  const asset = /^\/assets\/[\w.-]+$/.test(path);
  void readFile(new URL(asset ? path.slice(1) : 'index.html', web)).then(bytes => {
    res.setHeader('Content-Type', asset ? mime.get(path.split('.').at(-1)!) ?? 'application/octet-stream' : 'text/html');
    res.end(bytes);
  }, () => { res.statusCode = 404; res.end(); });
};

async function until<T>(label: string, attempt: () => Promise<T | undefined | false>, timeout = 10_000): Promise<T> {
  const expires = Date.now() + timeout;
  do {
    const value = await attempt();
    if (value) return value;
    await wait(75);
  } while (Date.now() < expires);
  throw new Error(`Timed out waiting for ${label}`);
}

class BrowserPage {
  private nextId = 0;

  constructor(private readonly socket: WebSocket) {}

  async command<T>(method: string, params: object = {}): Promise<T> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { clean(); reject(new Error(`${method} did not respond`)); }, 8_000);
      const clean = () => { clearTimeout(timer); this.socket.removeEventListener('message', receive); this.socket.removeEventListener('close', closed); };
      const closed = () => { clean(); reject(new Error('Browser debugging connection closed')); };
      const receive = (event: MessageEvent) => {
        const message = JSON.parse(String(event.data)) as { id?: number; result: T; error?: { message: string } };
        if (message.id !== id) return;
        clean();
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      };
      this.socket.addEventListener('message', receive);
      this.socket.addEventListener('close', closed);
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<Args extends unknown[], T>(fn: (...args: Args) => T, ...args: Args): Promise<T | undefined> {
    const value = await this.command<{ result: { value?: T }; exceptionDetails?: unknown }>('Runtime.evaluate', {
      expression: `(${fn.toString()})(...${JSON.stringify(args)})`, returnByValue: true,
    });
    if (value.exceptionDetails) throw new Error(`Browser evaluation failed: ${JSON.stringify(value.exceptionDetails)}`);
    return value.result.value;
  }

  async click(text: string, scope = 'body') {
    await until(`click ${text}`, () => this.evaluate((selector, label) => {
      const candidates = document.querySelector(selector)?.querySelectorAll<HTMLElement>('button, a');
      const item = Array.from(candidates ?? []).find(node => node.textContent?.trim() === label &&
        !node.matches(':disabled') && node.getClientRects().length);
      if (!item) return false;
      item.click();
      return true;
    }, scope, text));
  }

  async fill(selector: string, value: string) {
    await until(`fill ${selector}`, () => this.evaluate((target, input) => {
      const item = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(target);
      if (!item || item.disabled || item.readOnly) return false;
      item.value = input;
      item.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }, selector, value));
  }

  async text(text: string, selector = 'body') {
    await until(`visible text ${text}`, () => this.evaluate((scope, value) =>
      document.querySelector<HTMLElement>(scope)?.innerText.includes(value), selector, text));
  }
}

it('completes user, AI, and administration journeys in a headless Chromium browser', async function () {
  this.timeout(125_000);
  const browser = process.env.TASK13_BROWSER_PATH;
  assert.ok(browser, 'Set TASK13_BROWSER_PATH to a Chromium browser executable');
  await access(new URL('index.html', web));
  const temporary = await realpath(tmpdir());
  const profile = await mkdtemp(join(temporary, 'akh-task13-browser-'));
  const app = await startOfflineApp(serveWeb);
  const processHandle = spawn(browser, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--proxy-server=http://127.0.0.1:1', '--window-size=1280,900',
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, 'about:blank'],
  { stdio: 'ignore', windowsHide: true });
  let launchFailure: Error | undefined;
  processHandle.on('error', error => { launchFailure = error; });
  let socket: WebSocket | undefined;
  try {
    const port = await until('browser debugging port', async () => {
      if (launchFailure) throw launchFailure;
      if (processHandle.exitCode !== null) throw new Error(`Browser exited with ${processHandle.exitCode}`);
      try { return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0].trim(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    });
    const target = await until('browser tab', async () => {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3_000) });
      const tabs = await response.json() as { type: string; webSocketDebuggerUrl: string }[];
      return tabs.find(item => item.type === 'page')?.webSocketDebuggerUrl;
    });
    socket = new WebSocket(target);
    await once(socket, 'open', { signal: AbortSignal.timeout(5_000) });
    const page = new BrowserPage(socket);
    const login = async (subject: number) => {
      await page.fill('#auth-email', app.subjects[subject].email);
      await page.fill('#auth-password', fixturePassword);
      await page.click('登录');
      await page.text(app.subjects[subject].email, '.account');
    };
    await page.command('Page.navigate', { url: `${app.origin}/login` });
    await login(0);
    await page.command('Page.reload');
    await page.text('退出登录');
    await page.click('新建知识库');
    await page.fill('#knowledge-base-name', 'Task 13 browser library');
    await page.click('保存', '[role=dialog]');
    await page.click('Task 13 browser library');
    await page.click('新建 Markdown');
    await page.fill('#document-title-input', '示例传感器');
    await page.click('创建并编辑');
    await page.fill('textarea', '# 示例传感器\n\n当温度到达阈值时，示例传感器会变为紫色。');
    await page.click('保存');
    await page.text('已保存版本 2');
    const ownerId = app.subjects[0].id;
    const doc = await app.db.document.findFirstOrThrow({ where: { knowledgeBase: { ownerId } } });
    const task = await app.db.asyncTask.findFirstOrThrow({ where: { ownerId, resourceId: doc.id, resourceVersion: 2 } });
    await app.index(ownerId, task.id);
    const library = `/app/knowledge-bases/${doc.knowledgeBaseId}/documents`;
    await page.command('Page.navigate', { url: app.origin + library });
    await page.fill('[aria-label="输入问题"]', '示例传感器会怎样？');
    await page.click('查找片段');
    await page.text('余弦相似度 1.000');
    await page.click('示例传感器', '[aria-labelledby=semantic-search-title]');
    await page.text('示例传感器', 'h1');
    await page.command('Page.navigate', { url: app.origin + library });
    await page.click('智能问答');
    await page.click('新建对话');
    const ask = async (question: string) => { await page.fill('#rag-question', question); await page.click('发送'); };
    await ask('示例传感器会怎样？');
    await page.text('示例传感器会变为紫色');
    await page.text('示例传感器', '[aria-label="知识来源"]');
    await ask('再解释一下示例传感器');
    await until('two persisted citations', () => page.evaluate(() => document.querySelectorAll('[aria-label="知识来源"]').length === 2));
    await page.command('Page.reload');
    await page.text('再解释一下示例传感器');
    await ask(sustainedQuestion);
    await until('model generation started', async () => app.sustainedStarted());
    await page.click('停止生成');
    await until('upstream cancellation', async () => app.cancelled() === 1);
    await page.click('知识库', '[aria-label="工作区"]');
    await page.click('新建知识库');
    await page.fill('#knowledge-base-name', 'Task 13 empty library');
    await page.click('保存', '[role=dialog]');
    await page.click('Task 13 empty library');
    await page.click('智能问答');
    await page.click('新建对话');
    await ask('示例传感器会怎样？');
    await page.text('资料不足以回答');
    await page.click('数据统计');
    await page.text('学习统计', 'h1');
    await page.text('文档状态', 'h2');
    await page.command('Page.navigate', { url: `${app.origin}/app/admin` });
    await page.text('返回知识库');
    await page.click('退出登录');
    await login(2);
    await page.click('管理后台');
    await page.text('用户总数', 'dt');
    await page.click('用户管理');
    await page.fill('input[type=search]', 'reader-b');
    await page.click('搜索');
    await until('one filtered user', () => page.evaluate(email => {
      const rows = document.querySelectorAll('[aria-label="用户列表"] tbody tr');
      return rows.length === 1 && rows[0].textContent?.includes(email);
    }, app.subjects[1].email));
    await page.click('停用', '[aria-label="用户列表"]');
    await page.text(app.subjects[1].email, '[role=dialog]');
    await page.click('确认停用账号', '[role=dialog]');
    await page.text('已停用', '[aria-label="用户列表"]');
    await page.click('失败任务');
    await page.text('暂无失败任务。');
    await page.click('审计日志');
    await page.text(app.subjects[1].id, '[aria-label="审计日志列表"]');
  } finally {
    socket?.close();
    try {
      if (processHandle.pid && processHandle.exitCode === null) {
        const closed = once(processHandle, 'exit', { signal: AbortSignal.timeout(5_000) });
        processHandle.kill();
        await closed;
      }
    } finally {
      await app.close();
      const resolved = await realpath(profile);
      assert.equal(dirname(resolved), temporary);
      assert.ok(basename(resolved).startsWith('akh-task13-browser-'));
      await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }
});
