/**
 * The 3D build preview in a real browser, fed the encoder's synthetic fixture.
 *
 * Run with:  node --test remote-review/tests/review-3d-browser.test.mjs
 * Set REVIEW_SCREENSHOTS to a directory to keep screenshots of the card.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { chromium } from '../../frontend/node_modules/playwright/index.mjs';

const browserPath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const publicRoot = resolve(import.meta.dirname, '../public');
const monitor = 'efa4fcd0-3c9c-4a17-a892-a85875b6fd61';
const geometryFile = readFileSync(join(import.meta.dirname, 'fixtures/geometry-sample.slmg.gz'));
const geometrySha = createHash('sha256').update(geometryFile).digest('hex');

// A development fixture, not printer data: layers 1755-2354 of a 2400-layer
// job, a run of warnings at 2056-2084 and one layer the monitor could not
// analyse.
const layers = Array.from({ length: 600 }, (_, position) => {
  const index = 1755 + position;
  const flagged = position > 300 && position < 330;
  return {
    id: position + 1,
    run_local_id: 4,
    run_mode: 'watch',
    index,
    captured_at: new Date(Date.UTC(2026, 9, 16, 8) + position * 60e3).toISOString(),
    analysis: {
      status: position === 100 ? 'failed' : 'completed',
      severity: flagged ? 'warning' : 'none',
      deficit_area_frac: flagged ? 0.005 : 0.0002,
      renewal_unrenewed_frac: null,
      dark_curve: null,
      scan: { measured_s: null, planned_s: null },
    },
    argon_snapshot: { captured_at: '2026-12-07T09:00:00+00:00', channels: [], combined: { value: null, state: 'unavailable', units: 'MPa' } },
  };
});

function json(response, body, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

/**
 * Pixels of the 3D canvas matching a colour token.
 *
 * `exact` compares RGB, for flat fills such as the background. `hue` compares
 * hue above a saturation floor, for the cut face: it is seen through the faint
 * ghost of what is still to be printed, which washes it toward grey but leaves
 * its hue. Greys (normal, ghost, plate, background) never count by hue.
 */
function countPixels(page, token, mode) {
  return page.evaluate(([name, byHue]) => {
    const hueSat = (r, g, b) => {
      const max = Math.max(r, g, b);
      const range = max - Math.min(r, g, b);
      if (!range) return [0, 0];
      const hue = max === r ? ((g - b) / range) % 6 : max === g ? (b - r) / range + 2 : (r - g) / range + 4;
      return [(hue * 60 + 360) % 360, range / max];
    };
    const probe = document.createElement('canvas').getContext('2d');
    probe.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const rgb = [1, 3, 5].map(at => parseInt(probe.fillStyle.slice(at, at + 2), 16));
    const [hue] = hueSat(...rgb);
    const canvas = document.querySelector('.model-canvas');
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext('2d');
    context.drawImage(canvas, 0, 0);
    const { data } = context.getImageData(0, 0, copy.width, copy.height);
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (byHue) {
        const [h, s] = hueSat(data[i], data[i + 1], data[i + 2]);
        if (s > 0.35 && Math.min(Math.abs(h - hue), 360 - Math.abs(h - hue)) < 12) count += 1;
      } else if (Math.abs(data[i] - rgb[0]) + Math.abs(data[i + 1] - rgb[1]) + Math.abs(data[i + 2] - rgb[2]) < 24) {
        count += 1;
      }
    }
    return count;
  }, [token, mode === 'hue']);
}

function canvasImage(page) {
  return page.locator('.model-canvas').evaluate(canvas => canvas.toDataURL());
}

/**
 * Measure until `check` holds, for what settles a frame or more later. Waiting
 * for "the next frame" is not enough: a poll can draw one in between that
 * still shows the old state.
 */
async function until(measure, check, message, timeout = 5000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await measure();
    if (check(value)) return value;
    if (Date.now() > deadline) assert.fail(`${message}: ${typeof value === 'number' ? `${value} pixels` : 'unchanged'}`);
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
  }
}

test('the 3D card draws the job cut at the selected layer and coloured by results', { skip: !existsSync(browserPath) }, async () => {
  const rendered = spawnSync('php', [join(import.meta.dirname, 'chamber-panel.test.php'), '--render'], { encoding: 'utf8' });
  assert.equal(rendered.status, 0, rendered.stderr);
  let published = true;
  const geometryRequests = [];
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
      json(response, { session: null, layers, truncated: false, latest_id: layers.length, build: { layers_total: 2400, name: 'fixture-job', layer_thickness_mm: 0.04 } });
      return;
    }
    if (url.pathname === '/api/v1/layers') {
      const ids = new Set((url.searchParams.get('ids') || '').split(',').filter(Boolean).map(Number));
      json(response, { layers: layers.filter(layer => ids.has(layer.id)).map(layer => ({ ...layer, media: [], preview_url: null })), session: null });
      return;
    }
    if (url.pathname === '/api/v1/chamber-layers') {
      json(response, { layers: [], cursor: null });
      return;
    }
    if (url.pathname === '/api/v1/geometry') {
      geometryRequests.push(Object.fromEntries(url.searchParams));
      json(response, {
        geometry: published ? {
          sha256: geometrySha,
          url: `/api/v1/geometry/${geometrySha}`,
          media_type: 'application/vnd.slm-geometry+gzip',
          size_bytes: geometryFile.length,
          job_name: 'fixture-job',
          job_id: '00000000-fixture',
        } : null,
      });
      return;
    }
    if (url.pathname === `/api/v1/geometry/${geometrySha}`) {
      response.writeHead(200, { 'Content-Type': 'application/vnd.slm-geometry+gzip', 'Content-Length': geometryFile.length });
      response.end(geometryFile);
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
    browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.route('https://live.example.com/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '' }));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.locator('#layer-title', { hasText: 'Layer 2354' }).waitFor();
    await page.locator('#model-stage[data-state="ready"]').waitFor();
    await page.waitForFunction(() => Number(document.querySelector('.model-canvas')?.dataset.drawn || 0) > 0);

    assert.deepEqual(geometryRequests[0], { monitor_instance_id: monitor, session_id: '4' });
    // The top of layer 2354: its bottom at 94.12 mm plus one 0.04 mm layer.
    assert.equal(await page.locator('#model-label').textContent(), 'layer 2354 · z 94.16 mm');
    // The description is not on the card: it is read out with the stage and
    // is the heading's hover title. How to work the view is a corner of it.
    const caption = await page.locator('#model-caption').textContent();
    assert.match(caption, /^Job fixture-job: parts only, supports hidden\. This is the job’s plan, not the part as built/);
    assert.match(caption, / 432 triangles\./);
    assert.doesNotMatch(caption, /approximate/, 'the fixture’s layers are evenly spaced');
    assert.doesNotMatch(caption, /Drag to turn/, 'the hint is not part of the description');
    assert.equal(await page.locator('#model-caption').evaluate(node => node.getBoundingClientRect().width <= 1), true, 'the description is not shown');
    assert.equal(await page.locator('#model-card .chart-heading').getAttribute('title'), caption);
    assert.equal(await page.locator('#model-stage').getAttribute('aria-describedby'), 'model-caption');
    const stageBox = await page.locator('#model-stage').boundingBox();
    const hintBox = await page.locator('#model-hint').boundingBox();
    const legendBox = await page.locator('#model-legend').boundingBox();
    assert.equal(await page.locator('#model-hint').textContent(), 'Drag to turn; Ctrl + wheel or the buttons to zoom; double-click to reset.');
    assert.ok(hintBox.x + hintBox.width > stageBox.x + stageBox.width - 12 && hintBox.y + hintBox.height > stageBox.y + stageBox.height - 12, 'the hint sits in the stage’s bottom-right corner');
    assert.ok(legendBox.x < stageBox.x + 12 && legendBox.y < stageBox.y + 12, 'the colour key sits in the stage’s top-left corner');
    const swatches = await page.locator('#model-legend span').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().x));
    assert.ok(swatches.every(x => Math.abs(x - swatches[0]) < 1), 'the colour key is one column');
    assert.deepEqual(await page.locator('#model-legend span').allTextContents(), [
      'Normal', 'No layer published', 'No verdict', 'Info', 'Warning', 'Critical', 'Selected layer', 'Not yet printed',
    ]);
    assert.equal(await page.locator('#model-controls').isVisible(), true);
    // Top left of the page, where the camera was: level with the viewer
    // beside it, and as tall as the viewer leaves it over the notice and the
    // selected layer's card.
    const card = await page.locator('#model-card').boundingBox();
    const viewer = await page.locator('.viewer-card').boundingBox();
    const notice = await page.locator('#notice').boundingBox();
    assert.ok(card.x < viewer.x && Math.abs(card.y - viewer.y) < 2 && card.width > 450, '3D card leads the side column beside the viewer');
    assert.ok(notice.y > card.y + card.height && card.height > 400, '3D card fills the column above the notice');
    assert.equal(await page.locator('.selected-grid > #model-card').count(), 1);
    if (process.env.REVIEW_SCREENSHOTS) {
      await page.locator('#model-card').screenshot({ path: join(process.env.REVIEW_SCREENSHOTS, 'review-3d-latest.png') });
    }

    // The cut face is the selected layer's cross-section, in its own colour:
    // a normal layer's is the selection colour, a warning's is the warning's.
    const size = await page.locator('.model-canvas').evaluate(canvas => {
      const stage = canvas.parentElement.getBoundingClientRect();
      const box = canvas.getBoundingClientRect();
      return { stage: [Math.round(stage.width), Math.round(stage.height)], canvas: [Math.round(box.width), Math.round(box.height)] };
    });
    assert.ok(Math.abs(size.canvas[0] - size.stage[0]) <= 2 && Math.abs(size.canvas[1] - size.stage[1]) <= 2, `canvas fills the stage: ${JSON.stringify(size)}`);
    // A drag along the timeline moves the cut and the charts' marker with the
    // frame, before the button is released; the sidebar waits for the release.
    await page.locator('#scrubber').scrollIntoViewIfNeeded();
    const strip = await page.locator('#scrubber').boundingBox();
    const chartBefore = await page.locator('#defect-chart').evaluate(canvas => canvas.toDataURL());
    const labelBefore = await page.locator('#model-label').textContent();
    await page.mouse.move(strip.x + strip.width * 0.2, strip.y + strip.height / 2);
    await page.mouse.down();
    await page.mouse.move(strip.x + strip.width * 0.6, strip.y + strip.height / 2, { steps: 6 });
    const dragged = await until(
      () => page.locator('#model-label').textContent(),
      label => label !== labelBefore && /^layer \d+ · z \d+\.\d\d mm$/.test(label),
      'the cut follows the drag',
    );
    assert.equal(await page.locator('#scrubber').evaluate(node => node.classList.contains('is-scrubbing')), true, 'still dragging');
    assert.notEqual(await page.locator('#defect-chart').evaluate(canvas => canvas.toDataURL()), chartBefore, 'the chart marker follows the drag');
    // The same layer the drag's bubble names; the sidebar title waits.
    assert.match(await page.locator('#scrub-bubble').textContent(), new RegExp(`^L${dragged.match(/^layer (\d+)/)[1]} · `));
    await page.mouse.up();
    await page.keyboard.press('End');
    await page.locator('#model-label', { hasText: 'layer 2354 · z 94.16 mm' }).waitFor();

    const ring = '--model-ring';
    const warning = '--model-warning';
    await until(() => countPixels(page, ring, 'hue'), pixels => pixels > 400, 'the latest layer’s cut face is drawn');
    await page.keyboard.press('Home');
    await page.locator('#model-label', { hasText: 'layer 1755 · z 70.20 mm' }).waitFor({ timeout: 3000 });
    await until(() => countPixels(page, warning, 'hue'), pixels => pixels < 50, 'nothing flagged is printed by layer 1755');
    if (process.env.REVIEW_SCREENSHOTS) {
      await page.locator('#model-card').screenshot({ path: join(process.env.REVIEW_SCREENSHOTS, 'review-3d-first.png') });
    }
    await page.keyboard.press('n');
    await page.locator('#model-label', { hasText: 'layer 2056 · z 82.24 mm' }).waitFor();
    await until(() => countPixels(page, warning, 'hue'), pixels => pixels > 400, 'a warning layer’s cut face is the warning colour');
    if (process.env.REVIEW_SCREENSHOTS) {
      await page.locator('#model-card').screenshot({ path: join(process.env.REVIEW_SCREENSHOTS, 'review-3d-warning.png') });
    }

    // With the view focused, arrows turn it instead of stepping layers.
    await page.locator('.model-canvas').focus();
    const before = await canvasImage(page);
    await page.keyboard.press('ArrowLeft');
    await until(() => canvasImage(page), image => image !== before, 'the view turned');
    assert.equal(await page.locator('#model-label').textContent(), 'layer 2056 · z 82.24 mm');
    const turned = await canvasImage(page);
    await page.locator('#model-zoom-in').click();
    await until(() => canvasImage(page), image => image !== turned, 'the zoom button zoomed');
    // A plain wheel scrolls the page; it is not taken for zoom. The card is
    // at the top of the page, so the page is taken down a little first and
    // the wheel goes up, with the canvas still under the pointer.
    await page.evaluate(() => window.scrollTo(0, 150));
    await page.locator('.model-canvas').hover();
    const zoomed = await canvasImage(page);
    const scrolled = await page.evaluate(() => window.scrollY);
    assert.ok(scrolled > 100, `the page has room to scroll back: ${scrolled}`);
    await page.mouse.wheel(0, -300);
    await page.waitForFunction(start => window.scrollY < start, scrolled);
    await page.evaluate(() => new Promise(resolveFrames => requestAnimationFrame(() => requestAnimationFrame(resolveFrames))));
    assert.equal(await canvasImage(page), zoomed, 'the wheel did not zoom');

    // The other theme repaints the stage in its own background.
    await page.locator('#theme-toggle').click();
    await until(() => countPixels(page, '--model-bg', 'exact'), pixels => pixels > 1000, 'the other theme’s background');

    // Ukrainian labels.
    await page.locator('#language-select').selectOption('uk');
    assert.equal(await page.locator('#model-label').textContent(), 'шар 2056 · z 82,24 мм');
    assert.equal(await page.locator('#model-legend span').first().textContent(), 'Норма');
    assert.deepEqual(pageErrors, []);
    await page.close();

    // Before the monitor has published geometry the card says so, and does not
    // pretend to have drawn anything.
    published = false;
    const empty = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    await empty.route('https://live.example.com/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '' }));
    await empty.goto(`http://127.0.0.1:${server.address().port}/`);
    await empty.locator('#layer-title', { hasText: 'Layer 2354' }).waitFor();
    await empty.waitForFunction(() => document.querySelector('#model-stage')?.dataset.state === 'absent');
    assert.equal(await empty.locator('#model-label').textContent(), 'not available');
    assert.match(await empty.locator('#model-empty').textContent(), /not published to this site yet/);
    assert.equal(await empty.locator('#model-legend').isVisible(), false);
    assert.equal(await empty.locator('#model-controls').isVisible(), false);
    await empty.close();
  } finally {
    await browser?.close();
    server.close();
  }
});
