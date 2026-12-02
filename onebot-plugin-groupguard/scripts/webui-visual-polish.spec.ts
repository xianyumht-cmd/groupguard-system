import http, { type Server } from 'node:http';
import { test, expect } from '@playwright/test';
import { applyWebUiTheme } from '../src/standalone/admin/webui_theme.ts';
import { renderHomePage } from '../src/standalone/admin/static_page.ts';
import { renderUxPage } from '../src/standalone/admin/ux_page.ts';
import { renderStoragePage } from '../src/standalone/admin/storage_page.ts';
import { renderQaPage } from '../src/standalone/admin/qa_page.ts';
import { renderGroupFileMirrorPage } from '../src/standalone/admin/group_file_mirror_page.ts';

const TOKEN = 'visual-polish-token';
let server: Server;
let origin = '';

function mainPage(): string {
  return renderHomePage()
    .replaceAll('GroupGuard SnowLuma 控制台', '群管系统控制台')
    .replace('用于修改 SnowLuma 独立版群管配置。保存前会自动备份，并刷新运行时配置。', '用于管理机器人群管功能。保存前会自动备份，并立即刷新运行设置。')
    .replace('<button class="tab" data-tab="send">发送与风控</button>', '<button class="tab" data-tab="send">发送与风控</button>\n    <a class="tablink" id="groupFileMirrorLink" href="/group-file-mirror.html">群文件搬运</a>\n    <a class="tablink" id="qunGuanjiaLink" href="/qun-guanjia.html">Q群管家通道</a>\\n    <a class="tablink" id="storageLink" href="/storage.html">存储管理</a>');
}

const html: Record<string, string> = {
  '/': applyWebUiTheme(mainPage()),
  '/qa.html': applyWebUiTheme(renderQaPage()),
  '/ux.html': applyWebUiTheme(renderUxPage()),
  '/storage.html': applyWebUiTheme(renderStoragePage()),
  '/group-file-mirror.html': applyWebUiTheme(renderGroupFileMirrorPage()),
};

function payload(pathname: string): unknown {
  if (pathname === '/api/storage/overview') return {
    generatedAt:1700000000000,automaticMaintenanceEnabled:false,
    disk:{data:{available:true,totalBytes:4*1024*1024*1024,availableBytes:3*1024*1024*1024,usedBytes:1024*1024*1024,freeBytes:3*1024*1024*1024,usedPercent:25},backups:{available:true,totalBytes:4*1024*1024*1024,availableBytes:3*1024*1024*1024,usedBytes:1024*1024*1024,freeBytes:3*1024*1024*1024,usedPercent:25}},
    assets:{data:{exists:true,totalBytes:1024*1024,fileCount:12},backups:{exists:true,totalBytes:2048,fileCount:2},config:{exists:true,sizeBytes:100},dynamicCommands:{exists:true,sizeBytes:200}},
    database:{dbPath:'/tmp/groupguard.db',tableCounts:{join_logs:10,signin:3,ux_query_requests:20},database:{dbBytes:1024*1024,walBytes:4096,shmBytes:32768,pageCount:256,pageSize:4096,freePages:4,reclaimableBytes:16384,journalMode:'wal',journalSizeLimit:16777216}},
    policy:{protectedBusinessData:['signin']},history:[]
  };
  if (pathname === '/api/storage/preview') return {database:{items:[{table:'join_logs',totalRows:10,plannedDeleteRows:2,maxAgeDays:30,maxRows:10000}],totalPlannedDeleteRows:2,privacyRedactionRows:1},backups:{candidateCount:1,candidateBytes:4096,candidates:[]}};
  if (pathname === '/api/storage/maintenance') return {ok:true,status:'completed',database:{totalDeletedRows:2},backups:{removedCount:1}};
  if (pathname === '/api/ux/feedback') return {ok:true};
  if (pathname === '/api/ux/overview') return {
    build:'test-build', recognized:1, admitted:1, pending:0, replyRate:1, p50:125, p95:125, p99:125, unknown:0,
    health:{lostSinceStart:0,duplicateEvents:0}, counts:{success:1}, commands:[], groups:[], versions:[], stages:[], trend:[], feedback:[], issues:[],
    recent:[], recentSuccess:[{traceId:'test-trace',commandId:'builtin.query.battle',outcome:'success',startedAt:1700000000000,durationMs:125,marks:{T0:0,T9:125}}]
  };
  if (pathname === '/api/readyz') return { ok: true, ready: true };
  if (pathname === '/api/status') return {
    ok: true,
    botId: '755396669',
    hostProfileId: 'snowluma',
    dynamicCommandsCount: 3,
    oneBot: { connected: true, status: 'connected' },
    exists: { config: true, sqlite: true, dynamicCommands: true, backupDir: true },
  };
  if (pathname === '/api/build-info') return { version: '1.3.0', commit_sha: 'visualpolish0001' };
  if (pathname === '/api/config') return { ok: true, config: { global: {}, groups: {} } };
  if (pathname === '/api/dynamic-commands') return { ok: true, config: { commands: [] } };
  if (pathname === '/api/groups') return { ok: true, groups: [] };
  if (pathname === '/api/licenses') return { ok: true, licenses: [] };
  if (pathname === '/api/backups') return { ok: true, backups: [] };
  if (pathname === '/api/risk/dashboard') return { ok: true, rows: [] };
  if (pathname === '/api/health') return { ok: true, ready: true, checks: [] };
  if (pathname === '/api/qa/groups') return { ok: true, groups: [] };
  if (pathname === '/api/qa') return { ok: true, scope: 'global', total: 0, list: [] };
  if (pathname === '/api/group-file-mirror') return { ok: true, config: { enabled: false, rules: [] }, runtime: { active: false } };
  if (pathname === '/api/sub-gameplay/resources') return { ok: true, modules: [], entries: [], integrity: { ok: true } };
  return { ok: true, config: {}, groups: [], rows: [], list: [] };
}

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/')) {
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(payload(url.pathname)));
      return;
    }
    const page = html[url.pathname];
    if (!page) { res.statusCode = 404; res.end('not found'); return; }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('visual_polish_server_address_unavailable');
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

test('status details are operator-friendly and notice behaves as a toast', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(`${origin}/?token=${TOKEN}`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#statusBox')).toContainText('OneBot 状态');
  await expect(page.locator('#statusBox')).toContainText('已连接（connected）');
  await expect(page.locator('#statusBox')).toContainText('配置 正常');
  await expect(page.locator('#statusBox')).not.toContainText('{"connected"');
  await expect(page.locator('[data-tab="status"]')).toHaveText('运行概览');
  await expect(page.locator('#notice')).toHaveCSS('position','fixed');
  await page.screenshot({ path: test.info().outputPath('desktop-home-polished.png'), fullPage: true });
});

test('group file mirror has distinct information architecture titles', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(`${origin}/group-file-mirror.html?token=${TOKEN}`, { waitUntil: 'domcontentloaded' });
  const titles = await page.locator('.gg-page-body>.gg-page-section .gg-section-header h2').allTextContents();
  expect(titles.slice(0, 2)).toEqual(['运行设置', '搬运规则']);
  await page.screenshot({ path: test.info().outputPath('desktop-group-file-mirror-polished.png'), fullPage: true });
});

test('closed mobile layout is stable and the compact topbar does not wrap', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/qa.html?token=${TOKEN}`, { waitUntil: 'domcontentloaded' });
  const topbarHeight = await page.locator('.gg-topbar').evaluate((element) => element.getBoundingClientRect().height);
  expect(topbarHeight).toBeLessThanOrEqual(66);
  const themeWidths = await page.locator('.gg-theme button').evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().width));
  for (const width of themeWidths) expect(width).toBeLessThanOrEqual(32);

  await page.locator('.gg-menu-toggle').click();
  await page.locator('.gg-nav-search input').click();
  await expect(page.locator('body')).toHaveClass(/gg-menu-open/);
  await page.locator('.gg-mobile-mask').click({ position: { x: 380, y: 40 } });
  await expect(page.locator('body')).not.toHaveClass(/gg-menu-open/);
  await page.waitForTimeout(300);
  const sidebarRight = await page.locator('.gg-sidebar').evaluate((element) => element.getBoundingClientRect().right);
  expect(sidebarRight).toBeLessThanOrEqual(1);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await page.screenshot({ path: test.info().outputPath('mobile-qa-closed-polished.png'), fullPage: true });
});


test('UX page shows live-shaped metrics, switches windows, opens trace and saves structured feedback', async ({page}) => {
  await page.setViewportSize({width:1280,height:900});
  await page.goto(`${origin}/ux.html?token=${TOKEN}`,{waitUntil:'domcontentloaded'});
  await expect(page.locator('#uxNotice')).toContainText('test-build');
  await expect(page.locator('#uxMetrics')).toContainText('100.0%');
  const requested=page.waitForRequest(request=>request.url().includes('/api/ux/overview?hours=168'));
  await page.locator('[data-ux-hours="168"]').click();
  await requested;
  await expect(page.locator('#uxNotice')).toContainText('test-build');
  await page.locator('#uxSuccessOnly').click();
  await page.locator('#uxRecent button').click();
  await expect(page.locator('#uxDetail')).toContainText('test-trace');
  await page.locator('#uxFeedbackCategory').selectOption('slow');
  const sent=page.waitForRequest(request=>request.url().includes('/api/ux/feedback') && request.method()==='POST');
  await page.locator('#uxFeedbackButton').click();
  expect((await sent).postDataJSON()).toEqual({traceId:'test-trace',category:'slow'});
  await expect(page.locator('#uxFeedbackStatus')).toContainText('已标记');
  await page.screenshot({path:test.info().outputPath('desktop-ux.png'),fullPage:true});
});


test('storage dashboard renders measured capacity, previews retention and submits explicit maintenance actions', async ({page}) => {
  await page.setViewportSize({width:1280,height:900});
  await page.goto(`${origin}/storage.html?token=${TOKEN}`,{waitUntil:'domcontentloaded'});
  await expect(page.locator('#storageMetrics')).toContainText('3.0 GB');
  await expect(page.locator('#storageDbSummary')).toContainText('wal');
  await expect(page.locator('#storageTables')).toContainText('signin');
  await expect(page.locator('#storagePreviewSummary')).toContainText('预计删除 2 条历史记录');
  await expect(page.locator('#storageRun')).toBeEnabled();
  const runRequest=page.waitForRequest(request=>request.url().includes('/api/storage/maintenance')&&request.method()==='POST');
  await page.locator('#storageRun').click();
  expect((await runRequest).postDataJSON()).toEqual({action:'run',confirmed:true});
  const autoRequest=page.waitForRequest(request=>request.url().includes('/api/storage/maintenance')&&request.method()==='POST');
  await page.locator('#storageAuto').click();
  expect((await autoRequest).postDataJSON()).toEqual({action:'enable'});
  const backupRequest=page.waitForRequest(request=>request.url().includes('/api/backups/snapshot')&&request.method()==='POST');
  await page.locator('#storageBackup').click();
  await backupRequest;
  await page.screenshot({path:test.info().outputPath('desktop-storage.png'),fullPage:true});
});
