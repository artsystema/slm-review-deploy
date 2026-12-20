/**
 * The selected-layer stat tiles and the two build charts, in a real browser.
 *
 * Run with:  node --test remote-review/tests/review-charts-browser.test.mjs
 * Set REVIEW_SCREENSHOTS to a directory to keep a screenshot per width.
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

// A development fixture, not printer data: a 600-layer build numbered from
// 1755 with a run of flagged layers, renewal reported only after layer 1900,
// and two argon channels.
const layers = Array.from({ length: 600 }, (_, position) => {
  const index = 1755 + position;
  const flagged = position > 300 && position < 330;
  const renewal = index > 1900;
  return {
    id: position + 1,
    run_local_id: 4,
    run_mode: 'watch',
    index,
    captured_at: new Date(Date.UTC(2026, 9, 16, 8) + position * 60e3).toISOString(),
    analysis: {
      status: 'completed',
      severity: flagged ? 'warning' : 'none',
      state: flagged ? 'fading' : 'clear',
      confidence: flagged ? 0.82 : 0,
      deficit_area_frac: flagged ? 0.004 + (position % 5) * 0.001 : 0.0002 + (position % 7) * 0.00004,
      renewal_unrenewed_frac: renewal ? (flagged ? 0.006 : 0.0001) : null,
      // Alternating like job 241126's first layers: an exposed layer, then one
      // with nothing to expose; unmeasured before renewal reported.
      scan: renewal
        ? { measured_s: index % 2 ? 525.6 : 26.4, planned_s: index % 2 ? 512 : 0 }
        : { measured_s: null, planned_s: null },
      dark_curve: {
        skeleton_pixels: flagged ? 180 + (position % 20) : 0,
        span_px: flagged ? 150 + (position % 12) : 0,
        severity: flagged ? 2 : 0,
        // The commissioned rig's analysed bed: an edge of ~836 working px.
        roi_context_pixels: 699545,
      },
      reason: flagged ? 'deficit 0.60% at or above 0.40%' : 'deficit 0.03% below 2.00%',
      metrics: renewal ? {
        threshold_warn_area_frac: 0.004,
        threshold_critical_area_frac: 0.007,
        renewal_threshold_warn_area_frac: 0.004,
        renewal_threshold_critical_area_frac: 0.005,
        renewal_before_after_unrenewed_frac: flagged ? 0.006 : 0.0001,
        renewal_before_after_confidence: 0.9,
        dark_curve_skeleton_pixels: flagged ? 180 + (position % 20) : 0,
        dark_curve_span_px: flagged ? 150 + (position % 12) : 0,
        dark_curve_severity_reported: flagged ? 2 : 0,
        dark_curve_associated_continuation: 0,
        severity_driver: flagged ? 5 : 0,
        bottom_edge_severity_reported: flagged ? 2 : 0,
        broad_dark_severity_reported: flagged ? 3 : 0,
        broad_dark_episode_held: flagged ? 1 : 0,
        broad_dark_current_severity_reported: flagged ? 2 : 0,
        broad_dark_state: 1,
        ...(flagged ? {
          powder_front_state_code: 3,
          powder_front_severity_reported: 2,
          powder_front_median_drift_px: 5.4,
          powder_front_moving_segment_frac: 0.83,
        } : {}),
        layer_scan_measured_seconds: 525.6,
        layer_scan_planned_seconds: 512,
      } : {},
    },
    argon_snapshot: {
      channels: [
        { channel: 1, value: 7.45 - position * 0.0006, units: 'MPa', reading_status: 'ok', age_ms: 7000 },
        { channel: 2, value: position % 97 === 0 ? null : 0.05, units: 'MPa', reading_status: position % 97 === 0 ? 'unreadable' : 'ok', age_ms: 6700 },
      ],
      combined: { value: 7.5, state: 'ok', units: 'MPa' },
    },
    media: [],
    preview_url: null,
    run: { processor: 'layer.coverage', processor_version: '1.4.0', rules_version: '1', profile_name: 'dev' },
    monitor_software_version: 'test',
  };
});

// The printer log's per-layer summaries for the same layers, as the monitor
// relays them: a spike of oxygen inside layer 2000, no env. flow reported at
// all, humidity reported but not drawn, and a stretch (1800-1809) the log
// never covered.
// Six more (2355-2360) are in the log but not yet among the camera layers: the
// analysis behind the printer on short layers.
function chamberRows(lastRowAt = index => new Date(Date.UTC(2026, 9, 16, 8) + (index - 1755) * 60e3 + 59e3).toISOString()) {
  return [...layers.map(layer => layer.index), 2355, 2356, 2357, 2358, 2359, 2360]
    .filter(index => index < 1800 || index > 1809)
    .map(index => ({
      layer_index: index,
      log_name: '241126_1796547832',
      complete: index < 2360,
      row_count: 30,
      first_row_at: new Date(Date.parse(lastRowAt(index)) - 58e3).toISOString(),
      last_row_at: lastRowAt(index),
      channels: {
        oxygen_pct: { min: 0.07, max: index === 2000 ? 0.9 : 0.1, mean: index === 2000 ? 0.2 : 0.08, n: 30 },
        chamber_pressure_mbar: { min: 52, max: 54, mean: 53, n: 30 },
        chamber_temp_c: { min: 39, max: 39.2, mean: 39.1, n: 30 },
        build_plate_temp_c: { min: 79.8, max: 80.2, mean: 80, n: 30 },
        chamber_humidity_pct: { min: 5.4, max: 5.6, mean: 5.5, n: 30 },
        env_flow_pct: null,
      },
    }));
}

function json(response, body) {
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(body));
}

test('selected-layer stats are tiles and the build charts line up with labelled axes', { skip: !existsSync(browserPath) }, async () => {
  const rendered = spawnSync('php', [join(import.meta.dirname, 'chamber-panel.test.php'), '--render'], { encoding: 'utf8' });
  assert.equal(rendered.status, 0, rendered.stderr);
  let suppliedLayers = layers;
  let suppliedChamber = chamberRows();
  let sessionStatus = null;
  let suppliedBuild = null;
  let polledLayers = [];
  let archive = null;
  const storageRequests = [];
  const archiveId = 'a'.repeat(32);
  const chamberQueries = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(rendered.stdout);
      return;
    }
    if (url.pathname === '/api/v1/sessions') {
      json(response, { sessions: [{ monitor_instance_id: monitor, session_local_id: 4, session_name: 'Fixture build', session_state: 'ended', layer_count: layers.length, archive }] });
      return;
    }
    if (url.pathname === '/api/v1/sessions/archive' && request.method === 'POST') {
      if (request.headers['x-slm-session-delete-authorization'] !== 'Bearer fixture key'
          || request.headers['x-slm-archive-action'] !== '1') {
        response.statusCode = 403;
        json(response, { error: 'Invalid session token' });
        return;
      }
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        const data = JSON.parse(body);
        storageRequests.push(data);
        if (data.action === 'restore') archive = null;
        else if (data.action === 'start') archive = { id: archiveId, state: 'copying', total: 11, done: 0 };
        else if (archive.state === 'copying') archive = { ...archive, state: 'cleaning', done: 0 };
        else archive = { ...archive, state: 'ready', done: 11, bytes: 1572864, removed: 10 };
        json(response, archive || { state: 'loose' });
      });
      return;
    }
    if (url.pathname === '/api/v1/sessions/archive/' + archiveId + '.zip' && request.method === 'POST') {
      response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="fixture.zip"' });
      response.end('fixture');
      return;
    }
    if (url.pathname === '/api/v1/layers/index') {
      json(response, { session: sessionStatus, layers: suppliedLayers.map(({ media: _media, run: _run, monitor_software_version: _version, ...rest }) => ({ ...rest, analysis: { status: rest.analysis.status, severity: rest.analysis.severity, deficit_area_frac: rest.analysis.deficit_area_frac, renewal_unrenewed_frac: rest.analysis.renewal_unrenewed_frac, dark_curve: rest.analysis.dark_curve, scan: rest.analysis.scan } })), truncated: false, latest_id: suppliedLayers.length, build: suppliedBuild });
      return;
    }
    if (url.pathname === '/api/v1/geometry') {
      // What the site answers before a monitor has published job geometry.
      json(response, { geometry: null });
      return;
    }
    if (url.pathname === '/api/v1/chamber-layers') {
      chamberQueries.push(Object.fromEntries(url.searchParams));
      if (url.searchParams.get('since')) { json(response, { layers: [], cursor: url.searchParams.get('since') }); return; }
      json(response, { layers: suppliedChamber, cursor: suppliedChamber.length ? '2026-10-16 18:00:00.000000' : null });
      return;
    }
    if (url.pathname === '/api/v1/layers' && url.searchParams.has('since_id')) {
      const since = Number(url.searchParams.get('since_id'));
      const fresh = polledLayers.filter(layer => layer.id > since);
      json(response, { layers: fresh, latest_id: Math.max(since, ...fresh.map(layer => layer.id)), more: false, session: null });
      return;
    }
    if (url.pathname === '/api/v1/layers') {
      const ids = new Set((url.searchParams.get('ids') || '').split(',').filter(Boolean).map(Number));
      json(response, { layers: suppliedLayers.filter(layer => ids.has(layer.id)), session: null });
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
    for (const width of [1600, 1200, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 1100 } });
      const pageErrors = [];
      page.on('pageerror', error => pageErrors.push(error.message));
      await page.route('https://live.example.com/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '' }));
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.locator('#layer-title', { hasText: 'Layer 2354' }).waitFor();
      await page.locator('#layer-stats .layer-stat').nth(4).waitFor();

      const stats = page.locator('#layer-stats .layer-stat');
      assert.equal(await stats.count(), 5);
      assert.equal(await stats.locator('small:visible').count(), 0);
      assert.deepEqual(await stats.locator('span').allTextContents(), ['Deficit area', 'Unrenewed', 'Confidence', 'State', 'Dark curve']);
      // Measured once the layer's detail has landed (the scan time needs it)
      // and in one evaluation: the sidebar re-renders when the detail
      // arrives, and a measurement split across that would read the replaced
      // tiles as detached, zero-sized boxes.
      assert.equal(await page.locator('#metadata-details').evaluate(node => node.open), false);
      await page.locator('#metadata-details summary').click();
      assert.equal(await page.locator('#layer-facts dt').last().evaluate(node => getComputedStyle(node).borderBottomWidth), '0px');
      assert.equal(await page.locator('#layer-facts dd').last().evaluate(node => getComputedStyle(node).borderBottomWidth), '0px');
      assert.equal(await page.locator('#layer-facts dt').first().evaluate(node => getComputedStyle(node).borderBottomWidth), '1px');
      await page.locator('#layer-facts dd', { hasText: '≈ 8m 46s' }).waitFor();
      const statBoxes = await page.evaluate(() => [...document.querySelectorAll('#layer-stats .layer-stat')].map(node => node.getBoundingClientRect().toJSON()));
      // Rows of three, beside the camera on a desktop: five tiles make two rows.
      assert.ok(statBoxes.slice(0, 3).every(box => Math.abs(box.y - statBoxes[0].y) < 1), 'three tiles to a row');
      assert.ok(statBoxes.slice(3).every(box => Math.abs(box.y - statBoxes[3].y) < 1) && statBoxes[3].y > statBoxes[0].y,
        `the rest on a second row at ${width} px: ${JSON.stringify(statBoxes.map(box => [Math.round(box.x), Math.round(box.y), Math.round(box.width)]))} ${await page.locator('#layer-stats').getAttribute('style')}`);
      assert.equal(await page.locator('#layer-stats').evaluate(node => node.scrollWidth <= node.clientWidth), true, 'the stats fit their panel');
      assert.match(await stats.nth(1).getAttribute('title'), /^Unrenewed: 0\.01% · conf 0\.90$/, 'a cut-short tile is whole in its title');
      assert.equal(await stats.nth(1).locator('b').textContent(), '0.01%');
      assert.equal(await stats.nth(1).locator('small').textContent(), 'conf 0.90');
      await page.locator('#delete-session-open').click();
      assert.match(await page.locator('#delete-session-description').textContent(), /Fixture build/);
      await page.locator('#delete-session-cancel').click();
      if (width === 1600) {
        const submitStorage = async (button, key = 'fixture key') => {
          await page.locator(button).click();
          await page.locator('#archive-token').fill(key);
          await page.locator('#archive-submit').click();
        };
        await submitStorage('#archive-session-open', 'wrong');
        await page.locator('#archive-status[data-error=true]', { hasText: 'Invalid session token' }).waitFor();
        assert.equal(await page.locator('#archive-token').isVisible(), false);
        assert.equal(await page.locator('#archive-token').inputValue(), '');
        await page.locator('#archive-close').click();
        await submitStorage('#archive-session-open');
        await page.locator('#archive-session-download').waitFor();
        await page.locator('#archive-close').click();
        assert.deepEqual(storageRequests, [
          { action: 'start', monitor_instance_id: monitor, session_local_id: 4, expected_session_name: 'Fixture build', expected_layer_count: 600 },
          { action: 'resume', id: archiveId }, { action: 'resume', id: archiveId },
        ]);
        assert.match(await page.locator('#storage-summary').textContent(), /1.5 MiB.*10 loose files removed/);
        assert.match(await page.locator('#session-select option:checked').textContent(), /Archived/);
        const download = page.context().waitForEvent('request', request => request.url().endsWith('.zip'));
        await submitStorage('#archive-session-download');
        const post = await download;
        assert.equal(post.method(), 'POST');
        assert.equal(new URLSearchParams(post.postData()).get('token'), 'fixture key');
        assert.equal(await page.locator('#archive-token').inputValue(), '');
        await submitStorage('#archive-session-undo');
        await page.locator('#archive-session-open').waitFor();
        await page.locator('#archive-close').click();
        assert.deepEqual(storageRequests.at(-1), { action: 'restore', id: archiveId });
        assert.equal(await page.locator('#archive-session-download').isVisible(), false);
      }
      assert.deepEqual((await page.locator('#layer-facts dt').allTextContents()).slice(0, 3), ['Captured', 'Scan time', 'Status']);
      assert.equal(await page.locator('#layer-summary').count(), 0);
      assert.equal(await page.locator('#layer-stats').evaluate(node => getComputedStyle(node).borderRadius), '7px');
      const scanTime = page.locator('#layer-facts dd').nth(1);
      assert.equal(await scanTime.textContent(), '≈ 8m 46s (plan 8m 32s)');
      assert.match(await scanTime.getAttribute('title'), /after-recoat photo/);
      const reasonBorders = await page.locator('#analysis-reason').evaluate(node => {
        const style = getComputedStyle(node);
        return [style.borderLeftWidth, style.borderTopWidth];
      });
      assert.deepEqual(reasonBorders, ['1px', '1px'], 'the reason box has an even border, no accent bar');

      assert.deepEqual(await page.locator('#defect-legend span').allTextContents(), ['Deficit area', 'Unrenewed', 'Dark curve · % of bed width'], 'no rolling defect rate');
      assert.equal(await page.locator('#defect-label').textContent(), '0.04%', 'the headline is the latest deficit area');

      // The frame's position rides in the pill on the image; the row under the
      // timeline is the transport alone, centred, in play-step-finding order.
      assert.equal(await page.locator('#frame-caption').count(), 0);
      assert.equal(await page.locator('#timeline-count').count(), 0);
      assert.equal(await page.locator('.keyboard-hint').count(), 0);
      // Nothing sits over the frame; position and elapsed ride in the
      // selected layer's kicker, and the notice sits under the viewer.
      assert.equal(await page.locator('#stage-hint').count(), 0);
      assert.match(await page.locator('#layer-position').textContent(), /^600\/600 · \+9h 59m/);
      assert.equal(await page.locator('#layer-view-note').textContent(), '');
      assert.equal(await page.locator('.viewer-card + #notice').count(), 1);
      if (width > 760) {
        const model = await page.locator('#model-card').boundingBox();
        const notice = await page.locator('#notice').boundingBox();
        const viewer = await page.locator('.viewer-card').boundingBox();
        assert.ok(notice.y >= viewer.y + viewer.height && Math.abs(notice.x - viewer.x) < 1, 'notice sits under the viewer');
        assert.ok(Math.abs(model.y - viewer.y) < 1, '3D preview and viewer start level: no notice row above them');
      }
      // The argon snapshot moved to the argon card: the selected layer's
      // combined reserve in its pill, each channel's reading in the legend.
      assert.equal(await page.locator('.evidence-card .argon-panel, #argon-state, #argon-combined').count(), 0, 'no argon block in the layer card');
      assert.equal(await page.locator('#argon-label').textContent(), 'L2354 · 7.50 MPa');
      assert.deepEqual(await page.locator('#argon-legend span').allTextContents(), ['CH 17.09 MPa', 'CH 20.05 MPa']);
      assert.equal(await page.locator('#argon-legend span[data-channel="1"]').getAttribute('title'), 'Channel 1 / 7.0 s');
      assert.match(await page.locator('#argon-runway').textContent(), /^Argon left: /);
      assert.equal(await page.locator('#argon-runway').evaluate(node => node.closest('.chart-card')?.id), 'argon-chart-card');
      assert.deepEqual(
        await page.locator('.transport button').evaluateAll(nodes => nodes.map(node => node.id)),
        ['finding-back', 'step-back', 'play-back', 'play-toggle', 'step-forward', 'finding-forward'],
      );
      assert.equal(await page.locator('#step-back').getAttribute('title'), 'Previous layer (←)');
      const foot = await page.locator('.timeline-foot').boundingBox();
      const transport = await page.locator('.transport').boundingBox();
      const speedPill = await page.locator('#play-speed').boundingBox();
      if (width > 760) {
        assert.ok(Math.abs((transport.x + transport.width / 2) - (foot.x + foot.width / 2)) < 2, `transport is centred at ${width} px`);
      } else {
        // A phone keeps one row: the transport and the speed pill centred together.
        assert.ok(Math.abs((transport.x + speedPill.x + speedPill.width) / 2 - (foot.x + foot.width / 2)) < 2, `transport and speed are centred at ${width} px`);
        assert.ok(Math.abs((speedPill.y + speedPill.height / 2) - (transport.y + transport.height / 2)) < 2, 'speed pill shares the transport row');
      }
      assert.ok(speedPill.x + speedPill.width <= foot.x + foot.width, 'speed pill stays inside the row');
      assert.ok((await page.locator('#play-toggle').boundingBox()).width >= 36, 'transport targets are at least 36 px');
      // The dark curve has no card of its own: it is the defect chart's second
      // lane, as a share of the bed width, beside a 3D card that is not fed yet.
      assert.equal(await page.locator('#curve-chart, #curve-chart-card').count(), 0, 'the curve card is gone');
      assert.deepEqual(await page.locator('#defect-legend span').allTextContents(), ['Deficit area', 'Unrenewed', 'Dark curve · % of bed width']);
      assert.equal(await page.locator('#defect-legend span.is-missing').count(), 0, 'a scaled curve is not marked missing');
      assert.match(await page.locator('#defect-note').textContent(), /Dark curve: the traced centerline/);
      assert.equal(await page.locator('#model-card').isVisible(), true);
      assert.equal(await page.locator('#model-label').textContent(), 'not available');
      assert.match(await page.locator('#model-card .model-empty').textContent(), /not published to this site yet/);
      assert.equal(await page.locator('#argon-chart-card').isVisible(), true);
      assert.equal(await page.locator('#scan-chart-card').isVisible(), true);
      assert.equal(await page.locator('#metrics-grid').getAttribute('data-layout'), 'quality-argon-scan');
      assert.deepEqual(await page.locator('#scan-legend span').allTextContents(), ['Measured scan', 'Planned scan', 'Layer cycle']);
      assert.equal(await page.locator('#scan-label').textContent(), '≈ 8m 46s', 'the label skips the newest layer, planned at 0 s');
      const navigatorBox = await page.locator('#navigator').boundingBox();
      if (navigatorBox) assert.equal(Math.round(navigatorBox.height), width > 760 ? 24 : 48, 'navigator is slim on a desktop, thumb-sized on a phone');
      const defect = await page.locator('#defect-chart').boundingBox();
      const argon = await page.locator('#argon-chart').boundingBox();
      const scan = await page.locator('#scan-chart').boundingBox();
      const defectCard = await page.locator('.quality-chart-card').boundingBox();
      const scanCard = await page.locator('#scan-chart-card').boundingBox();
      const grid = await page.locator('#metrics-grid').boundingBox();
      const chamberLog = await page.locator('#chamber-log-chart').boundingBox();
      // The printer log: its own full-width card above the metric grid, one
      // legend entry per drawn chamber channel, env. flow marked as never
      // reported, and humidity not drawn at all though the log has it.
      assert.equal(await page.locator('#chamber-log-card').isVisible(), true);
      assert.ok(chamberLog.y + chamberLog.height < defect.y, 'the chamber log sits above the metric cards');
      assert.ok(chamberLog.height > argon.height * 1.5, 'four lanes get a taller canvas');
      assert.deepEqual(await page.locator('#chamber-log-legend span').allTextContents(),
        ['Oxygen', 'Chamber pressure', 'Chamber temperature', 'Build plate temperature', 'Env. flow']);
      assert.deepEqual(await page.locator('#chamber-log-legend span.is-missing').allTextContents(), ['Env. flow']);
      assert.equal(await page.locator('#chamber-log-label').textContent(), 'L2360 · O₂ 0.08% · 39.10 °C', 'the newest log layer, ahead of the camera');
      assert.match(await page.locator('#chamber-log-age').textContent(), /^Last log reading .*2026.*\.$/, 'an ended build is dated, not aged');
      assert.equal(await page.locator('#chamber-log-age').getAttribute('data-state'), 'fresh');
      assert.deepEqual(chamberQueries[0], { monitor_instance_id: monitor, session_id: '4' });
      assert.equal(await page.locator('#metrics-grid #model-card').count(), 0, 'the 3D card left the chart grid');
      // Every chart canvas in the grid is one height, so plots side by side share a baseline.
      assert.ok(Math.abs(defect.height - argon.height) < 1 && Math.abs(argon.height - scan.height) < 1, 'chart canvases are one height');
      if (width >= 1280) {
        // Three across under the printer log.
        assert.ok(Math.abs(defect.y - argon.y) < 1 && Math.abs(argon.y - scan.y) < 1, 'charts share one row');
        assert.ok(defect.x < argon.x && argon.x < scan.x, 'charts in source order');
        assert.ok(Math.abs(defectCard.x - grid.x) < 1 && Math.abs((scanCard.x + scanCard.width) - (grid.x + grid.width)) < 1, 'the row spans the grid');
      } else if (width > 980) {
        // The defect chart takes a row; argon and timing share the next.
        assert.ok(Math.abs(defectCard.width - grid.width) < 1, 'defect chart spans the row');
        assert.ok(argon.y > defect.y + defect.height && Math.abs(argon.y - scan.y) < 1 && argon.x < scan.x, 'argon and timing side by side under it');
      } else {
        assert.ok(defect.y < argon.y && argon.y < scan.y, 'charts in source order');
        assert.ok(Math.abs(defectCard.width - grid.width) < 2, 'one column');
      }
      // Something was drawn in the gutter (tick labels) and along the bottom (layer numbers).
      const inked = await page.evaluate(() => ['#defect-chart', '#argon-chart', '#scan-chart', '#chamber-log-chart'].map(id => {
        const canvas = document.querySelector(id);
        const ratio = window.devicePixelRatio || 1;
        const context = canvas.getContext('2d');
        const gutter = context.getImageData(0, 0, Math.round(18 * ratio), canvas.height).data;
        const floor = context.getImageData(0, canvas.height - Math.round(12 * ratio), canvas.width, Math.round(12 * ratio)).data;
        const any = data => data.some((value, index) => index % 4 === 3 && value > 0);
        return [any(gutter), any(floor)];
      }));
      assert.deepEqual(inked, [[true, true], [true, true], [true, true], [true, true]], 'all charts carry axis labels');
      // Hover and click need the chart on screen; a phone stacks it below the 3D card.
      const onScreen = async id => {
        await page.locator(id).scrollIntoViewIfNeeded();
        return page.locator(id).boundingBox();
      };
      let box = await onScreen('#defect-chart');
      await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.45);
      await page.locator('#defect-chart-tooltip:not([hidden])').waitFor();
      const defectTip = await page.locator('#defect-chart-tooltip').textContent();
      assert.match(defectTip, /Layer \d+.*Deficit area.*Unrenewed.*Dark curve.*% of bed width · \d+ px.*Curve rule/s);
      assert.doesNotMatch(defectTip, /Defect rate/);
      box = await onScreen('#argon-chart');
      await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.45);
      await page.locator('#argon-chart-tooltip:not([hidden])').waitFor();
      assert.match(await page.locator('#argon-chart-tooltip').textContent(), /Layer \d+.*CH 1.*CH 2/s);
      box = await onScreen('#scan-chart');
      await page.mouse.move(box.x + box.width - 2, box.y + box.height * 0.45);
      await page.locator('#scan-chart-tooltip', { hasText: 'Layer 2354' }).waitFor();
      assert.match(await page.locator('#scan-chart-tooltip').textContent(), /Measured scan.*26s.*Planned scan.*0s.*Layer cycle.*1m/s, 'a skipped layer still reports its values on hover');
      await page.mouse.move(box.x + 1, box.y + box.height * 0.45);
      await page.locator('#scan-chart-tooltip', { hasText: 'Layer 1755' }).waitFor();
      assert.match(await page.locator('#scan-chart-tooltip').textContent(), /Measured scan.*not reported.*Layer cycle.*not reported/s, 'the first layer has no cycle and no scan');
      box = await onScreen('#defect-chart');
      await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.45);
      await page.locator('#defect-chart-tooltip:not([hidden])').waitFor();
      await page.evaluate(() => window.dispatchEvent(new Event('resize')));
      await page.locator('#defect-chart-tooltip:not([hidden])').waitFor();
      assert.match(await page.locator('#defect-chart-tooltip').textContent(), /Dark curve.*Curve rule/s, 'tooltip survives a live redraw');
      if (width === 390) {
        await page.mouse.move(1, 1);
        await page.locator('#defect-chart').dispatchEvent('pointerdown', {
          pointerId: 17, pointerType: 'touch', clientX: box.x + box.width * 0.6, clientY: box.y + box.height * 0.5,
        });
        await page.locator('#defect-chart').dispatchEvent('pointerup', {
          pointerId: 17, pointerType: 'touch', clientX: box.x + box.width * 0.6, clientY: box.y + box.height * 0.5,
        });
        await page.locator('#defect-chart-tooltip:not([hidden])').waitFor();
        assert.match(await page.locator('#defect-chart-tooltip').textContent(), /Dark curve.*Curve rule/s);
      }
      // A click on any chart picks that layer for the main view without moving
      // the page; the chamber log's printer-only stretch has no layer to pick.
      box = await onScreen('#defect-chart');
      const scrolledTo = await page.evaluate(() => window.scrollY);
      await page.mouse.click(box.x + 2, box.y + box.height * 0.5);
      await page.locator('#layer-title', { hasText: 'Layer 1755' }).waitFor();
      assert.equal(await page.evaluate(() => window.scrollY), scrolledTo, 'a chart click does not scroll the page');
      box = await onScreen('#chamber-log-chart');
      await page.mouse.click(box.x + box.width - 2, box.y + box.height * 0.5);
      await page.waitForTimeout(150);
      assert.match(await page.locator('#layer-title').textContent(), /Layer 1755(?!\d)/, 'the log-only stretch selects nothing');
      box = await onScreen('#scan-chart');
      await page.mouse.click(box.x + box.width - 2, box.y + box.height * 0.5);
      await page.locator('#layer-title', { hasText: 'Layer 2354' }).waitFor();
      if (width === 1600) {
        // A drag on a chart scrubs as the timeline does: the playhead, the
        // position and the argon readout follow the pointer frame by frame,
        // the layer card on release, and the page never moves.
        box = await onScreen('#defect-chart');
        const dragFrom = await page.evaluate(() => window.scrollY);
        const frameOf = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.5, { steps: 4 });
        await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5, { steps: 4 });
        await frameOf();
        const reached = (await page.locator('#defect-chart-tooltip strong').textContent()).match(/Layer (\d+)/)[1];
        assert.match(await page.locator('#layer-title').textContent(), /Layer 2354/, 'the layer card waits for the release');
        assert.match(await page.locator('#argon-label').textContent(), new RegExp(`^L${reached} · `), 'the argon readout follows the drag');
        assert.match(await page.locator('#layer-position').textContent(), new RegExp(`^${Number(reached) - 1754}/600`), 'the position follows the drag');
        assert.equal(await page.locator('#scrubber').getAttribute('aria-valuenow'), String(Number(reached) - 1755), 'the playhead follows the drag');
        // Out past the chart's left edge: the drag holds on and clamps.
        await page.mouse.move(box.x - 40, box.y + box.height * 0.5, { steps: 3 });
        await frameOf();
        assert.match(await page.locator('#argon-label').textContent(), /^L1755 · /, 'a drag past the edge reaches the first layer');
        await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5, { steps: 3 });
        await page.mouse.up();
        await page.locator('#layer-title', { hasText: `Layer ${reached}` }).waitFor();
        assert.equal(await page.evaluate(() => window.scrollY), dragFrom, 'a chart drag does not scroll the page');
        // A finger that starts a scroll on a chart puts the selection back.
        await page.locator('#defect-chart').dispatchEvent('pointerdown', { pointerId: 31, pointerType: 'touch', isPrimary: true, clientX: box.x + box.width * 0.1, clientY: box.y + box.height * 0.5 });
        await page.locator('#defect-chart').dispatchEvent('pointermove', { pointerId: 31, pointerType: 'touch', isPrimary: true, clientX: box.x + box.width * 0.12, clientY: box.y + box.height * 0.5 });
        await frameOf();
        assert.doesNotMatch(await page.locator('#argon-label').textContent(), new RegExp(`^L${reached} · `), 'a sideways finger scrubs');
        await page.locator('#defect-chart').dispatchEvent('pointercancel', { pointerId: 31, pointerType: 'touch', isPrimary: true });
        await frameOf();
        assert.match(await page.locator('#argon-label').textContent(), new RegExp(`^L${reached} · `), 'a cancelled finger restores the selection');
        assert.match(await page.locator('#layer-title').textContent(), new RegExp(`Layer ${reached}`));
        await page.mouse.click(box.x + box.width - 2, box.y + box.height * 0.5);
        await page.locator('#layer-title', { hasText: 'Layer 2354' }).waitFor();
      }
      // The spike's layer reports its mean and its range; env. flow is not
      // reported rather than zero, and humidity is not listed.
      await page.locator('#chamber-log-chart').scrollIntoViewIfNeeded();
      const logBox = await page.locator('#chamber-log-chart').boundingBox();
      let found = false;
      for (let step = 0; step <= 400 && !found; step += 1) {
        await page.mouse.move(logBox.x + logBox.width * (0.3 + step * 0.0005), logBox.y + logBox.height * 0.5);
        found = /Layer 2000(?!\d)/.test(await page.locator('#chamber-log-chart-tooltip').textContent());
      }
      assert.ok(found, `the pointer reached layer 2000 at ${width} px`);
      const tip = await page.locator('#chamber-log-chart-tooltip').textContent();
      assert.match(tip, /Oxygen0\.20 % \(0\.07 – 0\.90\)/);
      assert.match(tip, /Env\. flownot reported/);
      assert.doesNotMatch(tip, /Humidity/);
      assert.match(tip, /Chamber temperature39\.10 °C \(39\.00 – 39\.20\)/);
      // The log-only stretch at the right: the printer's newest layers before
      // the camera analysis reaches them.
      await page.mouse.move(logBox.x + logBox.width - 1, logBox.y + logBox.height * 0.5);
      await page.locator('#chamber-log-chart-tooltip', { hasText: 'Layer 2360' }).waitFor();
      assert.match(await page.locator('#chamber-log-chart-tooltip').textContent(), /printer log only.*Oxygen0\.08 %/s);
      // The other charts still end at the newest camera layer.
      await page.mouse.move(1, 1);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal page scroll');
      if (process.env.REVIEW_SCREENSHOTS) {
        await page.screenshot({ path: join(process.env.REVIEW_SCREENSHOTS, `review-charts-${width}.png`), fullPage: true });
      }
      assert.deepEqual(pageErrors, []);
      await page.close();
    }
    // A running build whose log stopped arriving says so under the chart.
    sessionStatus = { state: 'active', ended_at: null };
    suppliedChamber = chamberRows(() => new Date(Date.now() - 25 * 60e3).toISOString());
    const livePage = await browser.newPage({ viewport: { width: 1200, height: 1100 } });
    await livePage.goto(`http://127.0.0.1:${server.address().port}/`);
    await livePage.locator('#chamber-log-age[data-state="stale"]').waitFor();
    assert.match(await livePage.locator('#chamber-log-age').textContent(), /^No new log readings for 25m/);
    await livePage.close();
    sessionStatus = null;
    suppliedChamber = chamberRows();

    // Following a build: the transport's speed pill, the date in both hover
    // bubbles, and a new layer taking the page back to its frame.
    suppliedBuild = { layers_total: 2400, name: 'Fixture' };
    // Three views, so the frame has its row of view tabs above it.
    const viewed = layer => ({ ...layer, media: ['raw_before', 'raw_after', 'diagnostic_overlay'].map(role => ({ role, stage: null, url: `/media/${layer.id}-${role}.png` })) });
    suppliedLayers = layers.map(viewed);
    const followPage = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
    const followErrors = [];
    followPage.on('pageerror', error => followErrors.push(error.message));
    await followPage.goto(`http://127.0.0.1:${server.address().port}/`);
    await followPage.locator('#layer-title', { hasText: 'Layer 2354' }).waitFor();
    const speed = followPage.locator('#play-speed');
    assert.equal(await speed.textContent(), '1×');
    const footBox = await followPage.locator('.timeline-foot').boundingBox();
    const transportBox = await followPage.locator('.transport').boundingBox();
    const speedBox = await speed.boundingBox();
    assert.ok(Math.abs((transportBox.x + transportBox.width / 2) - (footBox.x + footBox.width / 2)) < 2, 'transport stays centred beside the speed pill');
    assert.ok(speedBox.x > transportBox.x + transportBox.width, 'speed pill sits right of the transport');
    assert.ok((await followPage.locator('#play-toggle').boundingBox()).width >= 40, 'transport targets grew to 40 px');
    assert.deepEqual(await (async () => {
      const seen = [];
      for (let press = 0; press < 4; press += 1) {
        await speed.click();
        seen.push([await speed.textContent(), await speed.getAttribute('aria-label')]);
      }
      return seen;
    })(), [['2×', 'Playback speed 2×'], ['4×', 'Playback speed 4×'], ['0.5×', 'Playback speed 0.5×'], ['1×', 'Playback speed 1×']]);
    assert.equal(await followPage.evaluate(() => localStorage.getItem('slm-review-play-speed')), '1');
    const pill = await followPage.locator('#defect-label').evaluate(node => {
      const style = getComputedStyle(node);
      return [style.borderTopWidth, parseFloat(style.borderTopLeftRadius) > 10, style.color === getComputedStyle(document.querySelector('#layer-severity')).color || style.color];
    });
    assert.equal(pill[0], '1px', 'chart headline is a bordered pill');
    assert.equal(pill[1], true, 'chart headline is rounded like the severity badge');
    // Date and time in the timeline's bubble.
    const strip = await followPage.locator('#scrubber').boundingBox();
    await followPage.mouse.move(strip.x + strip.width * 0.5, strip.y + strip.height * 0.6);
    await followPage.locator('#scrub-bubble:not([hidden])').waitFor();
    assert.match(await followPage.locator('#scrub-bubble').textContent(), /^L\d+ · \d{1,2} Oct 2026, \d{2}:\d{2}$/);
    const bubbleBox = await followPage.locator('#scrub-bubble').boundingBox();
    await followPage.mouse.move(strip.x + 2, strip.y + strip.height * 0.6);
    const edgeBox = await followPage.locator('#scrub-bubble').boundingBox();
    assert.ok(edgeBox.x >= strip.x - 1 && bubbleBox.width > 100, 'a dated bubble stays over the strip at its end');
    // And in the build rail's, which spans layers not held here.
    const rail = await followPage.locator('#build-rail-track').boundingBox();
    assert.equal(await followPage.locator('#build-rail-track').getAttribute('title'), null, 'no browser tooltip over the rail bubble');
    assert.match(await followPage.locator('#build-rail-count-value').getAttribute('title'), /layers received/);
    await followPage.mouse.move(rail.x + rail.width * (2000 / 2400), rail.y + rail.height / 2);
    await followPage.locator('#build-rail-bubble:not([hidden])').waitFor();
    assert.match(await followPage.locator('#build-rail-bubble').textContent(), /^L(1999|2000|2001) · 16 Oct 2026, \d{2}:\d{2}$/);
    await followPage.mouse.move(rail.x + rail.width * 0.1, rail.y + rail.height / 2);
    assert.match(await followPage.locator('#build-rail-bubble').textContent(), /^L2\d\d · not received$/, 'before the held layers: no borrowed time');
    await followPage.mouse.move(rail.x + rail.width * 0.995, rail.y + rail.height / 2);
    assert.match(await followPage.locator('#build-rail-bubble').textContent(), /^L23\d\d · not received yet$/, 'past the newest layer');
    await followPage.mouse.move(1, 1);
    assert.equal(await followPage.locator('#build-rail-bubble').isHidden(), true);
    // A layer arriving while following is selected, and the page stays where
    // the reviewer scrolled it: a new layer never moves the page.
    await followPage.evaluate(() => window.scrollTo(0, 600));
    const followingAt = await followPage.evaluate(() => window.scrollY);
    assert.ok(followingAt > 0);
    const arrived = (id, index) => viewed({ ...layers.at(-1), id, index, captured_at: new Date(Date.UTC(2026, 9, 16, 8) + (index - 1755) * 60e3).toISOString() });
    polledLayers = [arrived(601, 2355)];
    await followPage.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await followPage.locator('#layer-title', { hasText: 'Layer 2355' }).waitFor();
    await followPage.waitForTimeout(800);
    assert.equal(await followPage.evaluate(() => window.scrollY), followingAt, 'following: no jump');
    // Parked on an older layer, likewise.
    await followPage.locator('#step-back').click();
    await followPage.locator('#layer-title', { hasText: 'Layer 2354' }).waitFor();
    await followPage.evaluate(() => window.scrollTo(0, 600));
    const parkedOlderAt = await followPage.evaluate(() => window.scrollY);
    polledLayers = [...polledLayers, arrived(602, 2356)];
    await followPage.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await followPage.locator('#follow-toggle.has-backlog').waitFor();
    assert.equal(await followPage.evaluate(() => window.scrollY), parkedOlderAt, 'not following: no jump');
    // Selecting from the scrubber leaves the page where it is, even with the
    // view tabs scrolled out above the window: the tab row scrolls sideways
    // to its held view, never the page up to the row.
    await followPage.evaluate(() => window.scrollTo(0, 0));
    const tabsBottom = await followPage.locator('#evidence-selector').evaluate(node => node.getBoundingClientRect().bottom);
    await followPage.evaluate(y => window.scrollTo(0, y), Math.ceil(tabsBottom) + 20);
    const parkedAt = await followPage.evaluate(() => window.scrollY);
    assert.ok(parkedAt > tabsBottom, 'the view tabs are above the window');
    const stripNow = await followPage.locator('#scrubber').boundingBox();
    const detailLoaded = followPage.waitForResponse(response => response.url().includes('ids='));
    await followPage.mouse.click(stripNow.x + stripNow.width * 0.3, stripNow.y + stripNow.height * 0.6);
    await detailLoaded;
    await followPage.locator('#evidence-selector button.selected').waitFor();
    await followPage.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.match(await followPage.locator('#layer-title').textContent(), /Layer (19|20)\d\d/);
    assert.equal(await followPage.evaluate(() => window.scrollY), parkedAt, 'scrub selection does not scroll the page');
    assert.deepEqual(followErrors, []);
    await followPage.close();
    suppliedBuild = null;
    suppliedLayers = layers;
    polledLayers = [];

    const flaggedPage = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
    await flaggedPage.goto(`http://127.0.0.1:${server.address().port}/#m=${monitor}&s=4&r=4&l=2065`);
    await flaggedPage.locator('#layer-title', { hasText: 'Layer 2065' }).waitFor();
    await flaggedPage.locator('#layer-stats .layer-stat.is-critical').waitFor();
    await flaggedPage.locator('#analysis-reason', { hasText: /Bottom edge: warning/i }).waitFor();
    assert.match(await flaggedPage.locator('#analysis-reason').textContent(), /Broad dark region: critical/i);
    assert.match(await flaggedPage.locator('#analysis-reason').textContent(), /held episode; current evidence: Warning/i);
    assert.match(await flaggedPage.locator('#analysis-reason').textContent(), /Right powder front: Warning/i);
    assert.equal(await flaggedPage.locator('#layer-stats .layer-stat').nth(5).locator('b').textContent(), 'Front increase (warning)');
    assert.match(await flaggedPage.locator('#layer-stats .layer-stat').nth(5).locator('small').textContent(), /\+5.4 px over 3 layers \/ 83% agree/);
    assert.equal(await flaggedPage.locator('#layer-stats .layer-stat').nth(0).getAttribute('class'), 'layer-stat is-warning');
    assert.equal(await flaggedPage.locator('#layer-stats .layer-stat').nth(1).getAttribute('class'), 'layer-stat is-critical');
    const heldCurve = flaggedPage.locator('#layer-stats .layer-stat').nth(4);
    assert.equal(await heldCurve.getAttribute('class'), 'layer-stat is-warning');
    assert.match(await heldCurve.locator('b').textContent(), /Warning \(held episode\)/i);
    assert.doesNotMatch(await heldCurve.getAttribute('title'), /px/);
    assert.equal(await flaggedPage.locator('#layer-stats .layer-stat').nth(5).getAttribute('class'), 'layer-stat is-warning');
    await flaggedPage.close();

    suppliedChamber = [];
    suppliedLayers = layers.map(layer => ({
      ...layer,
      analysis: { ...layer.analysis, dark_curve: null, scan: null },
      argon_snapshot: { channels: [], combined: {} },
    }));
    const oldPage = await browser.newPage({ viewport: { width: 1200, height: 1100 } });
    await oldPage.goto(`http://127.0.0.1:${server.address().port}/`);
    await oldPage.locator('#layer-title', { hasText: 'Layer 2354' }).waitFor();
    assert.equal(await oldPage.locator('#argon-chart-card').isVisible(), false);
    // No curve recorded: the defect chart keeps its single area lane.
    assert.deepEqual(await oldPage.locator('#defect-legend span').allTextContents(), ['Deficit area', 'Unrenewed']);
    assert.equal(await oldPage.locator('#model-card').isVisible(), true);
    assert.equal(await oldPage.locator('#chamber-log-card').isVisible(), false, 'no log, no card');
    assert.equal(await oldPage.locator('#argon-runway').isVisible(), false, 'no argon, no runway');
    // Capture times still give a layer cycle on an older live build, so the
    // time card stays, with both scan series marked as not reported.
    assert.equal(await oldPage.locator('#metrics-grid').getAttribute('data-layout'), 'quality-scan');
    assert.deepEqual(await oldPage.locator('#scan-legend span.is-missing').allTextContents(), ['Measured scan', 'Planned scan']);
    assert.equal(await oldPage.locator('#layer-stats .layer-stat').count(), 4);
    await oldPage.close();
  } finally {
    await browser?.close();
    await new Promise(resolveClose => server.close(resolveClose));
  }
});
