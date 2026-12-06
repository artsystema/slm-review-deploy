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
      state: flagged ? 'deficit' : 'clear',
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
// relays them: a spike of oxygen inside layer 2000, no humidity reported at
// all, and a stretch (1800-1809) the log never covered.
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
        chamber_humidity_pct: null,
        env_flow_pct: { min: 61, max: 63, mean: 62, n: 30 },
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
  const chamberQueries = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(rendered.stdout);
      return;
    }
    if (url.pathname === '/api/v1/sessions') {
      json(response, { sessions: [{ monitor_instance_id: monitor, session_local_id: 4, session_name: 'Fixture build', session_state: 'ended', layer_count: layers.length }] });
      return;
    }
    if (url.pathname === '/api/v1/layers/index') {
      json(response, { session: sessionStatus, layers: suppliedLayers.map(({ media, run, monitor_software_version, ...rest }) => ({ ...rest, analysis: { status: rest.analysis.status, severity: rest.analysis.severity, deficit_area_frac: rest.analysis.deficit_area_frac, renewal_unrenewed_frac: rest.analysis.renewal_unrenewed_frac, dark_curve: rest.analysis.dark_curve, scan: rest.analysis.scan } })), truncated: false, latest_id: suppliedLayers.length, build: null });
      return;
    }
    if (url.pathname === '/api/v1/chamber-layers') {
      chamberQueries.push(Object.fromEntries(url.searchParams));
      if (url.searchParams.get('since')) { json(response, { layers: [], cursor: url.searchParams.get('since') }); return; }
      json(response, { layers: suppliedChamber, cursor: suppliedChamber.length ? '2026-10-16 18:00:00.000000' : null });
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
      assert.deepEqual(await stats.locator('span').allTextContents(), ['Deficit area', 'Unrenewed', 'Confidence', 'State', 'Dark curve']);
      const statBoxes = await stats.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
      assert.ok(statBoxes.every(box => Math.abs(box.y - statBoxes[0].y) < 1), 'layer stats stay on one row');
      assert.equal(await page.locator('#layer-stats').evaluate(node => node.scrollWidth <= node.clientWidth), true, 'the stats row fits its panel');
      assert.equal(await stats.nth(1).locator('b').textContent(), '0.01%');
      assert.equal(await stats.nth(1).locator('small').textContent(), 'conf 0.90');
      await page.locator('#delete-session-open').click();
      assert.match(await page.locator('#delete-session-description').textContent(), /Fixture build/);
      await page.locator('#delete-session-cancel').click();
      assert.deepEqual(await page.locator('#layer-summary dt').allTextContents(), ['Captured', 'Scan time', 'Status']);
      const scanTime = page.locator('#layer-summary dd').nth(1);
      assert.equal(await scanTime.textContent(), '≈ 8m 46s (plan 8m 32s)');
      assert.match(await scanTime.getAttribute('title'), /after-recoat photo/);
      const reasonBorders = await page.locator('#analysis-reason').evaluate(node => {
        const style = getComputedStyle(node);
        return [style.borderLeftWidth, style.borderTopWidth];
      });
      assert.deepEqual(reasonBorders, ['1px', '1px'], 'the reason box has an even border, no accent bar');

      assert.deepEqual(await page.locator('#defect-legend span').allTextContents(), ['Deficit area', 'Unrenewed'], 'no rolling defect rate');
      assert.equal(await page.locator('#defect-label').textContent(), '0.04%', 'the headline is the latest deficit area');

      // The frame's position rides in the pill on the image; the row under the
      // timeline is the transport alone, centred, in play-step-finding order.
      assert.equal(await page.locator('#frame-caption').count(), 0);
      assert.equal(await page.locator('#timeline-count').count(), 0);
      assert.equal(await page.locator('.keyboard-hint').count(), 0);
      // Nothing sits over the frame; position and elapsed ride in the
      // selected layer's kicker, and the notice sits under the camera.
      assert.equal(await page.locator('#stage-hint').count(), 0);
      assert.match(await page.locator('#layer-position').textContent(), /^600\/600 · \+9h 59m/);
      assert.equal(await page.locator('#layer-view-note').textContent(), '');
      assert.equal(await page.locator('.selected-grid > #notice').count(), 1);
      if (width > 760) {
        const camera = await page.locator('#chamber-live').boundingBox();
        const notice = await page.locator('#notice').boundingBox();
        const viewer = await page.locator('.viewer-card').boundingBox();
        assert.ok(notice.y > camera.y + camera.height - 1 && notice.x + notice.width <= viewer.x, 'notice sits under the camera, beside the viewer');
        assert.ok(Math.abs(camera.y - viewer.y) < 1, 'camera and viewer start level: no notice row above them');
      }
      assert.deepEqual(
        await page.locator('.transport button').evaluateAll(nodes => nodes.map(node => node.id)),
        ['finding-back', 'step-back', 'play-back', 'play-toggle', 'step-forward', 'finding-forward'],
      );
      assert.equal(await page.locator('#step-back').getAttribute('title'), 'Previous layer (←)');
      const foot = await page.locator('.timeline-foot').boundingBox();
      const transport = await page.locator('.transport').boundingBox();
      assert.ok(Math.abs((transport.x + transport.width / 2) - (foot.x + foot.width / 2)) < 2, 'transport is centred');
      assert.ok((await page.locator('#play-toggle').boundingBox()).width >= 36, 'transport targets are at least 36 px');
      assert.deepEqual(await page.locator('#curve-legend span').allTextContents(), ['Observed length', 'Span', 'Rule severity']);
      assert.equal(await page.locator('.quality-chart-card #curve-chart').count(), 0, 'curve chart is not nested in rolling quality');
      assert.equal(await page.locator('.metrics-grid > .curve-chart-card').count(), 1, 'curve chart has its own card');
      assert.equal(await page.locator('#curve-chart-card').isVisible(), true);
      assert.equal(await page.locator('#argon-chart-card').isVisible(), true);
      assert.equal(await page.locator('#scan-chart-card').isVisible(), true);
      assert.equal(await page.locator('#metrics-grid').getAttribute('data-layout'), 'quality-curve-argon-scan');
      assert.deepEqual(await page.locator('#scan-legend span').allTextContents(), ['Measured scan', 'Planned scan', 'Layer cycle']);
      assert.equal(await page.locator('#scan-label').textContent(), '≈ 8m 46s', 'the label skips the newest layer, planned at 0 s');
      const defect = await page.locator('#defect-chart').boundingBox();
      const argon = await page.locator('#argon-chart').boundingBox();
      const curve = await page.locator('#curve-chart').boundingBox();
      const scan = await page.locator('#scan-chart').boundingBox();
      const chamberLog = await page.locator('#chamber-log-chart').boundingBox();
      // The printer log: its own full-width card above the metric grid, one
      // legend entry per chamber channel, and humidity marked as never reported.
      assert.equal(await page.locator('#chamber-log-card').isVisible(), true);
      assert.ok(chamberLog.y + chamberLog.height < defect.y, 'the chamber log sits above the metric cards');
      assert.ok(chamberLog.height > defect.height * 1.5, 'five lanes get a taller canvas');
      assert.deepEqual(await page.locator('#chamber-log-legend span').allTextContents(),
        ['Oxygen', 'Chamber pressure', 'Chamber temperature', 'Build plate temperature', 'Humidity', 'Env. flow']);
      assert.deepEqual(await page.locator('#chamber-log-legend span.is-missing').allTextContents(), ['Humidity']);
      assert.equal(await page.locator('#chamber-log-label').textContent(), 'L2360 · O₂ 0.08% · 39.10 °C', 'the newest log layer, ahead of the camera');
      assert.match(await page.locator('#chamber-log-age').textContent(), /^Last log reading .*2026.*\.$/, 'an ended build is dated, not aged');
      assert.equal(await page.locator('#chamber-log-age').getAttribute('data-state'), 'fresh');
      assert.deepEqual(chamberQueries[0], { monitor_instance_id: monitor, session_id: '4' });
      if (width > 760) {
        assert.ok(Math.abs(curve.y - scan.y) < 1, 'curve and time charts share the second desktop row');
        assert.ok(Math.abs(scan.x - argon.x) < 1, 'the time chart sits under argon');
        assert.ok(Math.abs(scan.height - curve.height) < 1, 'curve and time canvases are the same height');
        assert.ok(Math.abs(defect.y - argon.y) < 1, `chart canvases start level: ${defect.y} vs ${argon.y}`);
        assert.ok(Math.abs(defect.height - argon.height) < 1, 'chart canvases are the same height');
        assert.ok(Math.abs(defect.x - curve.x) < 1, 'rolling and curve cards form the first desktop column');
        assert.ok(curve.y > defect.y + defect.height, 'curve card sits below rolling quality');
        assert.ok(argon.x > defect.x + defect.width, 'argon occupies the second desktop column');
      }
      // Something was drawn in the gutter (tick labels) and along the bottom (layer numbers).
      const inked = await page.evaluate(() => ['#defect-chart', '#argon-chart', '#curve-chart', '#scan-chart', '#chamber-log-chart'].map(id => {
        const canvas = document.querySelector(id);
        const ratio = window.devicePixelRatio || 1;
        const context = canvas.getContext('2d');
        const gutter = context.getImageData(0, 0, Math.round(18 * ratio), canvas.height).data;
        const floor = context.getImageData(0, canvas.height - Math.round(12 * ratio), canvas.width, Math.round(12 * ratio)).data;
        const any = data => data.some((value, index) => index % 4 === 3 && value > 0);
        return [any(gutter), any(floor)];
      }));
      assert.deepEqual(inked, [[true, true], [true, true], [true, true], [true, true], [true, true]], 'all charts carry axis labels');
      await page.mouse.move(defect.x + defect.width * 0.55, defect.y + defect.height * 0.45);
      await page.locator('#defect-chart-tooltip:not([hidden])').waitFor();
      assert.match(await page.locator('#defect-chart-tooltip').textContent(), /Layer \d+.*Deficit area.*Unrenewed/s);
      assert.doesNotMatch(await page.locator('#defect-chart-tooltip').textContent(), /Defect rate/);
      await page.mouse.move(argon.x + argon.width * 0.55, argon.y + argon.height * 0.45);
      await page.locator('#argon-chart-tooltip:not([hidden])').waitFor();
      assert.match(await page.locator('#argon-chart-tooltip').textContent(), /Layer \d+.*CH 1.*CH 2/s);
      await page.mouse.move(curve.x + curve.width * 0.55, curve.y + curve.height * 0.45);
      await page.locator('#curve-chart-tooltip:not([hidden])').waitFor();
      assert.match(await page.locator('#curve-chart-tooltip').textContent(), /Layer \d+.*Observed length.*Span.*Rule severity/s);
      await page.mouse.move(scan.x + scan.width - 2, scan.y + scan.height * 0.45);
      await page.locator('#scan-chart-tooltip', { hasText: 'Layer 2354' }).waitFor();
      assert.match(await page.locator('#scan-chart-tooltip').textContent(), /Measured scan.*26s.*Planned scan.*0s.*Layer cycle.*1m/s, 'a skipped layer still reports its values on hover');
      await page.mouse.move(scan.x + 1, scan.y + scan.height * 0.45);
      await page.locator('#scan-chart-tooltip', { hasText: 'Layer 1755' }).waitFor();
      assert.match(await page.locator('#scan-chart-tooltip').textContent(), /Measured scan.*not reported.*Layer cycle.*not reported/s, 'the first layer has no cycle and no scan');
      await page.mouse.move(curve.x + curve.width * 0.55, curve.y + curve.height * 0.45);
      await page.locator('#curve-chart-tooltip:not([hidden])').waitFor();
      await page.evaluate(() => window.dispatchEvent(new Event('resize')));
      await page.locator('#curve-chart-tooltip:not([hidden])').waitFor();
      assert.match(await page.locator('#curve-chart-tooltip').textContent(), /Observed length.*Rule severity/s, 'tooltip survives a live redraw');
      if (width === 390) {
        await page.mouse.move(1, 1);
        await page.locator('#curve-chart').dispatchEvent('pointerdown', {
          pointerId: 17, pointerType: 'touch', clientX: curve.x + curve.width * 0.6, clientY: curve.y + curve.height * 0.5,
        });
        await page.locator('#curve-chart').dispatchEvent('pointerup', {
          pointerId: 17, pointerType: 'touch', clientX: curve.x + curve.width * 0.6, clientY: curve.y + curve.height * 0.5,
        });
        await page.locator('#curve-chart-tooltip:not([hidden])').waitFor();
        assert.match(await page.locator('#curve-chart-tooltip').textContent(), /Observed length.*Rule severity/s);
      }
      // The spike's layer reports its mean and its range; humidity is not
      // reported rather than zero.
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
      assert.match(tip, /Humiditynot reported/);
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
    assert.equal(await flaggedPage.locator('#layer-stats .layer-stat').nth(4).getAttribute('class'), 'layer-stat is-warning');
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
    assert.equal(await oldPage.locator('#curve-chart-card').isVisible(), false);
    assert.equal(await oldPage.locator('#chamber-log-card').isVisible(), false, 'no log, no card');
    assert.equal(await oldPage.locator('.argon-panel').isVisible(), false);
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
