/**
 * A live poll refused by the site in front of PHP (Directory Privacy or the
 * host's firewall) rather than by this application.
 *
 * A background fetch cannot answer such a refusal, so the viewer used to sit on
 * "Live update failed: HTTP 403. Retrying." until someone reloaded by hand.
 *
 * Run with:  node --test remote-review/tests/live-access-browser.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from '../../frontend/node_modules/playwright/index.mjs';

const browserPath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const publicRoot = resolve(import.meta.dirname, '../public');
const monitor = 'efa4fcd0-3c9c-4a17-a892-a85875b6fd61';

// Development fixture: a three-layer active session.
const layers = [1, 2, 3].map(id => ({
  id,
  run_local_id: 1,
  run_mode: 'watch',
  index: 100 + id,
  captured_at: new Date(Date.UTC(2026, 11, 1, 8) + id * 60e3).toISOString(),
  analysis: { status: 'completed', severity: 'none', state: 'clear', deficit_area_frac: 0.0002 },
  argon_snapshot: { channels: [], combined: {} },
  media: [],
  preview_url: null,
  run: { processor: 'layer.coverage', processor_version: '1.4.0', rules_version: '1', profile_name: 'dev' },
}));

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

test('a host-level refusal of the live poll reloads the page once, then says a reload is needed', { skip: !existsSync(browserPath) }, async () => {
  const rendered = spawnSync('php', [join(import.meta.dirname, 'chamber-panel.test.php'), '--render'], { encoding: 'utf8' });
  assert.equal(rendered.status, 0, rendered.stderr);
  // pollMode: 'ok' | 'host403' (HTML body, as a host error page) | 'app403' (this app's JSON)
  let pollMode = 'ok';
  let pageStatus = 200;
  let pageLoads = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/') {
      pageLoads += 1;
      response.writeHead(pageStatus, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(pageStatus === 200 ? rendered.stdout : '<html><body>Forbidden</body></html>');
      return;
    }
    if (url.pathname === '/api/v1/sessions') {
      json(response, 200, { sessions: [{ monitor_instance_id: monitor, session_local_id: 4, session_name: 'Fixture', session_state: 'active', layer_count: layers.length }] });
      return;
    }
    if (url.pathname === '/api/v1/layers/index') {
      json(response, 200, { layers, truncated: false, latest_id: layers.length, session: null, build: null });
      return;
    }
    if (url.pathname === '/api/v1/layers') {
      if (url.searchParams.has('since_id') && pollMode === 'host403') {
        response.writeHead(403, { 'Content-Type': 'text/html' });
        response.end('<html><body>403 Forbidden</body></html>');
        return;
      }
      if (url.searchParams.has('since_id') && pollMode === 'app403') {
        json(response, 403, { error: 'refused by the application' });
        return;
      }
      if (url.searchParams.has('since_id')) {
        json(response, 200, { layers: [], latest_id: layers.length, more: false, session: null });
        return;
      }
      const ids = new Set((url.searchParams.get('ids') || '').split(',').filter(Boolean).map(Number));
      json(response, 200, { layers: layers.filter(layer => ids.has(layer.id)), session: null });
      return;
    }
    if (url.pathname.startsWith('/assets/') && /^\/assets\/[a-z0-9.-]+$/.test(url.pathname)) {
      try {
        response.setHeader('Content-Type', url.pathname.endsWith('.js') ? 'text/javascript' : 'text/css');
        response.end(readFileSync(join(publicRoot, url.pathname)));
      } catch { response.writeHead(404).end(); }
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.route('https://live.example.com/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '' }));
    await page.clock.install();
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(`${origin}/`);
    await page.locator('#layer-title', { hasText: 'Layer 103' }).waitFor();
    const notice = page.locator('#notice');

    // This application's own refusal is an ordinary failed update: no reload.
    pollMode = 'app403';
    await page.clock.runFor(11000);
    await notice.filter({ hasText: 'Live update failed: refused by the application' }).waitFor();
    assert.equal(pageLoads, 1);

    // A refusal from in front of PHP, with the page still reachable: reload once,
    // keeping the session and view in the hash.
    pollMode = 'host403';
    const reloaded = page.waitForEvent('load');
    await page.clock.runFor(25000);
    await reloaded;
    assert.equal(pageLoads, 3, 'the page was probed, then reloaded');
    assert.match(page.url(), /#m=[^&]+&s=4&live=1$/, 'the session and follow mode survive the reload');
    await page.locator('#layer-title', { hasText: 'Layer 103' }).waitFor();

    // Refused again within the reload gap: no loop, the notice says what to do.
    await page.clock.runFor(11000);
    await notice.filter({ hasText: 'Reload the page to restore access' }).waitFor();
    assert.equal(pageLoads, 3, 'no second automatic reload inside the gap');

    // The site recovering clears the notice without a reload.
    pollMode = 'ok';
    await page.clock.runFor(61000);
    await notice.filter({ hasText: '3 loaded' }).waitFor();
    assert.equal(await notice.getAttribute('class'), 'notice');

    // Past the gap, but the page itself is refused too: reloading would only
    // show the host's error page, so the viewer stays and says so.
    await page.clock.runFor(5 * 60 * 1000);
    pollMode = 'host403';
    pageStatus = 403;
    const loadsBefore = pageLoads;
    await page.clock.runFor(11000);
    await notice.filter({ hasText: 'Reload the page to restore access' }).waitFor();
    assert.equal(pageLoads, loadsBefore + 1, 'probed, not reloaded');
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser?.close();
    server.close();
  }
});
