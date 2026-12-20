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
import { gunzipSync, gzipSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import { chromium } from '../../frontend/node_modules/playwright/index.mjs';

const browserPath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const publicRoot = resolve(import.meta.dirname, '../public');
const monitor = 'efa4fcd0-3c9c-4a17-a892-a85875b6fd61';
const partsOnly = readFileSync(join(import.meta.dirname, 'fixtures/geometry-sample.slmg.gz'));
const raw = gunzipSync(partsOnly);
const bodyStart = 12 + raw.readUInt32LE(8);
const header = JSON.parse(raw.subarray(12, bodyStart));
const sample = header.parts[0];
const origin = sample.quantization.origin.map((value, axis) => axis === 0 ? value - 55 : value);
header.parts.push({ ...sample, kind: 'support', name: 'fixture-support', quantization: { ...sample.quantization, origin } });
function withHeader(metadata) {
  const headerBytes = Buffer.from(JSON.stringify(metadata));
  const padded = Buffer.alloc(Math.ceil(headerBytes.length / 4) * 4, 32);
  headerBytes.copy(padded);
  const prefix = Buffer.from(raw.subarray(0, 12));
  prefix.writeUInt32LE(padded.length, 8);
  return gzipSync(Buffer.concat([prefix, padded, raw.subarray(bodyStart)]));
}
const withSupports = withHeader(header);
const raised = JSON.parse(raw.subarray(12, bodyStart));
for (const part of raised.parts) part.quantization.origin[2] = 12;
raised.bounds.min[2] += 12;
raised.bounds.max[2] += 12;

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

/**
 * Where the drawing sits: the mean position, in CSS pixels from the canvas's
 * top-left corner, of every pixel that is not the stage background, and how
 * many there are. A pan moves it with the pointer; nothing else about the
 * picture changes.
 */
function inkCentre(page) {
  return page.evaluate(() => {
    const probe = document.createElement('canvas').getContext('2d');
    probe.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--model-bg').trim();
    const rgb = [1, 3, 5].map(at => parseInt(probe.fillStyle.slice(at, at + 2), 16));
    const canvas = document.querySelector('.model-canvas');
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext('2d');
    context.drawImage(canvas, 0, 0);
    const { data } = context.getImageData(0, 0, copy.width, copy.height);
    let [x, y, count] = [0, 0, 0];
    for (let i = 0; i < data.length; i += 4) {
      if (Math.abs(data[i] - rgb[0]) + Math.abs(data[i + 1] - rgb[1]) + Math.abs(data[i + 2] - rgb[2]) < 30) continue;
      const pixel = i / 4;
      x += pixel % copy.width;
      y += Math.floor(pixel / copy.width);
      count += 1;
    }
    const scale = copy.width / canvas.getBoundingClientRect().width;
    return { x: count ? x / count / scale : NaN, y: count ? y / count / scale : NaN, count };
  });
}

/**
 * The parts' outline on the canvas, in CSS pixels: every pixel that is
 * neither the stage background nor the plate, trimmed of the odd pixel at
 * the plate's anti-aliased edge by taking the 0.5th and 99.5th percentiles.
 */
function inkBox(page) {
  return page.evaluate(() => {
    const probe = document.createElement('canvas').getContext('2d');
    const colour = name => {
      probe.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return [1, 3, 5].map(at => parseInt(probe.fillStyle.slice(at, at + 2), 16));
    };
    const skip = [colour('--model-bg'), colour('--model-plate')];
    const canvas = document.querySelector('.model-canvas');
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    const context = copy.getContext('2d');
    context.drawImage(canvas, 0, 0);
    const { data } = context.getImageData(0, 0, copy.width, copy.height);
    const xs = [];
    const ys = [];
    for (let i = 0; i < data.length; i += 4) {
      if (skip.some(rgb => Math.abs(data[i] - rgb[0]) + Math.abs(data[i + 1] - rgb[1]) + Math.abs(data[i + 2] - rgb[2]) < 40)) continue;
      xs.push((i / 4) % copy.width);
      ys.push(Math.floor(i / 4 / copy.width));
    }
    const scale = copy.width / canvas.getBoundingClientRect().width;
    const at = (values, q) => values.sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))] / scale;
    return {
      left: at(xs, 0.005), right: at(xs, 0.995), top: at(ys, 0.005), bottom: at(ys, 0.995),
      width: copy.width / scale, height: copy.height / scale, count: xs.length,
    };
  });
}

/** How far the outline's middle is from the canvas's, as fractions of its size. */
function offCentre(box) {
  return [((box.left + box.right) / 2 - box.width / 2) / box.width, ((box.top + box.bottom) / 2 - box.height / 2) / box.height];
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
  let geometryFile = withSupports;
  let geometrySha = createHash('sha256').update(geometryFile).digest('hex');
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
    // Reduced motion: no idle orbit here, so a picture changes only when the
    // test changes something. The orbit has a page of its own below.
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 }, reducedMotion: 'reduce' });
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.route('https://live.example.com/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '' }));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.locator('#layer-title', { hasText: 'Layer 2354' }).waitFor();
    await page.locator('#model-stage[data-state="ready"]').waitFor();
    await page.waitForFunction(() => Number(document.querySelector('.model-canvas')?.dataset.drawn || 0) > 0);

    assert.deepEqual(geometryRequests[0], { monitor_instance_id: monitor, session_id: '4' });
    assert.equal(await page.locator('.model-canvas').getAttribute('data-orbit'), 'paused', 'reduced motion: no orbit');
    // The parts sit in the middle of the view: their outline, not the middle
    // of their bounding box, which a look down on a wide footprint draws low.
    const centred = await inkBox(page);
    const [acrossOff, downOff] = offCentre(centred);
    assert.ok(Math.abs(acrossOff) < 0.03 && Math.abs(downOff) < 0.03, `parts centred: ${JSON.stringify(centred)}`);
    // The top of layer 2354: its bottom at 94.12 mm plus one 0.04 mm layer.
    assert.equal(await page.locator('#model-label').textContent(), 'layer 2354 · z 94.16 mm');
    // The job description remains accessible even without a title bar.
    const caption = await page.locator('#model-caption').textContent();
    assert.match(caption, /^Job fixture-job: experimental preview of planned parts and available supports/);
    assert.match(caption, / 432 triangles\./);
    assert.doesNotMatch(caption, /approximate/, 'the fixture’s layers are evenly spaced');
    assert.doesNotMatch(caption, /Drag to turn/, 'the hint is not part of the description');
    assert.equal(await page.locator('#model-caption').evaluate(node => node.getBoundingClientRect().width <= 1), true, 'the description is not shown');
    assert.equal(await page.locator('#model-heading').getAttribute('title'), caption);
    assert.equal(await page.locator('#model-stage').getAttribute('aria-describedby'), 'model-caption');
    const stageBox = await page.locator('#model-stage').boundingBox();
    const labelBox = await page.locator('#model-label').boundingBox();
    const legendBox = await page.locator('#model-legend').boundingBox();
    assert.ok(labelBox.x < stageBox.x + 20 && labelBox.y + labelBox.height > stageBox.y + stageBox.height - 18, 'layer and height sit at bottom left');
    const hint = page.locator('#model-hint');
    const help = page.getByRole('button', { name: '3D controls help' });
    assert.equal(await hint.isVisible(), false);
    await help.press('Enter');
    assert.equal(await help.getAttribute('aria-expanded'), 'true');
    assert.equal(await hint.isVisible(), true);
    assert.match(await hint.textContent(), /Ctrl \+ wheel/);
    await page.keyboard.press('Escape');
    assert.equal(await help.getAttribute('aria-expanded'), 'false');
    assert.equal(await hint.isVisible(), false);
    assert.ok(legendBox.x < stageBox.x + 12 && legendBox.y < stageBox.y + 12, 'the colour key sits in the stage’s top-left corner');
    const swatches = await page.locator('#model-legend span').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().x));
    assert.ok(swatches.every(x => Math.abs(x - swatches[0]) < 1), 'the colour key is one column');
    assert.deepEqual(await page.locator('#model-legend span').allTextContents(), [
      'Normal', 'No layer published', 'No verdict', 'Info', 'Warning', 'Critical', 'Selected layer', 'Not yet printed',
    ]);
    assert.equal(await page.locator('#model-controls').isVisible(), true);
    assert.deepEqual(await page.locator('#model-controls button').evaluateAll(nodes => nodes.map(node => node.id)),
      ['model-supports', 'model-pan', 'model-zoom-out', 'model-reset', 'model-zoom-in', 'model-help']);
    const buttonStyle = node => {
      const { minWidth, height, fontSize, borderRadius, padding } = getComputedStyle(node);
      return { minWidth, height, fontSize, borderRadius, padding };
    };
    assert.deepEqual(await page.locator('#model-zoom-in').evaluate(buttonStyle), await page.locator('#zoom-in').evaluate(buttonStyle));
    const bars = await page.evaluate(() => {
      // This geometry fixture has no frames. Populate the real selector for
      // the measurement and leave it empty for subsequent timeline tests.
      const tabs = document.querySelector('#evidence-selector');
      const tab = document.createElement('button');
      tab.textContent = 'Analysis';
      tabs.append(tab);
      const box = selector => document.querySelector(selector).getBoundingClientRect();
      const result = [box('#model-controls').height, box('#stage .stage-controls').height, box('#evidence-selector').height,
        box('#model-controls').top - box('#evidence-selector').top, box('#model-zoom-in').height - tab.getBoundingClientRect().height];
      tab.remove();
      return result;
    });
    assert.deepEqual(bars, [36, 36, 36, 0, 0], 'both toolbars match the layer tabs and the top edges align');
    const toggle = page.getByRole('button', { name: 'Support', exact: true });
    const hiddenSupports = await canvasImage(page);
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    await until(() => canvasImage(page), image => image !== hiddenSupports, 'support geometry is drawn');
    assert.equal(await page.locator('#model-legend span').last().textContent(), 'Supports');
    await toggle.click();
    await until(() => canvasImage(page), image => image === hiddenSupports, 'support geometry is hidden again');
    assert.equal(await page.locator('#model-pan').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('#model-pan').getAttribute('aria-label'), 'Pan: a drag moves the view');
    // The top-left preview begins level with the frame viewer beside it.
    const card = await page.locator('#model-card').boundingBox();
    const details = await page.locator('.evidence-card').boundingBox();
    assert.ok(Math.abs(details.y - card.y - card.height - 10) < 1, 'only the grid gap remains above the chamber');
    assert.ok(Math.abs(stageBox.height - card.height + 2) < 1, 'the stage fills the full height inside the border');
    assert.ok(Math.abs(stageBox.x - card.x - 1) < 1 && Math.abs(stageBox.width - card.width + 2) < 1, 'the stage is flush with the card');
    const viewer = await page.locator('.viewer-card').boundingBox();
    assert.ok(card.x < viewer.x && Math.abs(card.y - viewer.y) < 2 && card.width > 450, '3D card leads the side column beside the viewer');
    assert.ok(card.height > 400, '3D preview fills its card');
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
    assert.ok(scrolled > 0, `the page has room to scroll back: ${scrolled}`);
    await page.mouse.wheel(0, -300);
    await page.waitForFunction(start => window.scrollY < start, scrolled);
    await page.evaluate(() => new Promise(resolveFrames => requestAnimationFrame(() => requestAnimationFrame(resolveFrames))));
    assert.equal(await canvasImage(page), zoomed, 'the wheel did not zoom');

    // Panning: the model follows the pointer, a pixel for a pixel near the
    // cut. The right button pans, and opens no menu over the view.
    await page.locator('#model-reset').click();
    await until(() => canvasImage(page), image => image !== zoomed, 'the reset recentred');
    const home = await inkCentre(page);
    const view = await page.locator('.model-canvas').boundingBox();
    const [midX, midY] = [view.x + view.width / 2, view.y + view.height / 2];
    const near = (a, b, tolerance, message) => assert.ok(Math.abs(a - b) <= tolerance, `${message}: ${a.toFixed(1)} vs ${b.toFixed(1)}`);
    await page.mouse.move(midX, midY);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(midX + 60, midY + 30, { steps: 6 });
    await page.mouse.up({ button: 'right' });
    const right = await until(() => inkCentre(page), centre => centre.x > home.x + 30, 'a right drag pans');
    near(right.x - home.x, 60, 12, 'the model moves across with the pointer');
    near(right.y - home.y, 30, 12, 'and down with it');
    assert.equal(await page.locator('#model-label').textContent(), 'layer 2056 · z 82.24 mm', 'a pan picks no layer');
    assert.equal(await page.locator('.model-canvas').evaluate(canvas => !canvas.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))), true, 'no context menu over the view');
    // Shift and a plain drag pan too, here straight back.
    await page.keyboard.down('Shift');
    await page.mouse.move(midX, midY);
    await page.mouse.down();
    await page.mouse.move(midX - 60, midY - 30, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.up('Shift');
    const back = await until(() => inkCentre(page), centre => centre.x < right.x - 30, 'a Shift drag pans');
    near(back.x, home.x, 6, 'back across');
    near(back.y, home.y, 6, 'back up');
    // Shift + an arrow pans from the keyboard, instead of turning.
    await page.locator('.model-canvas').focus();
    await page.keyboard.press('Shift+ArrowRight');
    const keyed = await until(() => inkCentre(page), centre => centre.x > back.x + 20, 'Shift + arrow pans');
    near(keyed.x - back.x, 40, 10, 'one key step across');
    near(keyed.y, back.y, 6, 'and not down');
    // Pan mode makes a plain drag (a finger, too) move the view, and gives
    // the stage every touch, so one finger pans without scrolling the page.
    await page.locator('#model-pan').click();
    assert.equal(await page.locator('#model-pan').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.model-canvas').evaluate(canvas => getComputedStyle(canvas).touchAction), 'none');
    await page.mouse.move(midX, midY);
    await page.mouse.down();
    await page.mouse.move(midX - 40, midY + 20, { steps: 6 });
    await page.mouse.up();
    const moded = await until(() => inkCentre(page), centre => centre.x < keyed.x - 20, 'pan mode pans on a plain drag');
    near(moded.x - keyed.x, -40, 10, 'pan mode: across');
    near(moded.y - keyed.y, 20, 10, 'pan mode: down');
    // However far it goes, the middle of the view stays on the build.
    await page.mouse.move(midX, midY);
    await page.mouse.down();
    await page.mouse.move(midX + 3000, midY, { steps: 6 });
    await page.mouse.up();
    const far = await until(() => inkCentre(page), centre => centre.x > moded.x + 60, 'a long pan');
    assert.ok(far.count > 2000 && far.x < view.width, `the build stays on screen: ${JSON.stringify(far)}`);
    // A reset recentres, and pan mode stays on until pressed again.
    await page.locator('#model-reset').click();
    const reset = await until(() => inkCentre(page), centre => Math.abs(centre.x - home.x) < 2, 'the reset recentres');
    near(reset.y, home.y, 2, 'the reset recentres vertically');
    assert.equal(await page.locator('#model-pan').getAttribute('aria-pressed'), 'true');
    await page.locator('#model-pan').click();
    assert.equal(await page.locator('#model-pan').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('.model-canvas').evaluate(canvas => getComputedStyle(canvas).touchAction), 'pan-y', 'out of pan mode a finger scrolls the page again');
    // Two fingers pan with their midpoint while they pinch, as a map does.
    const touch = (type, pointerId, x, y) => page.locator('.model-canvas').dispatchEvent(type, {
      pointerId, pointerType: 'touch', isPrimary: pointerId === 41, clientX: x, clientY: y,
    });
    await touch('pointerdown', 41, midX - 50, midY);
    await touch('pointerdown', 42, midX + 50, midY);
    for (let step = 1; step <= 6; step += 1) {
      await touch('pointermove', 41, midX - 50 + 30 * step / 6, midY + 16 * step / 6);
      await touch('pointermove', 42, midX + 50 + 30 * step / 6, midY + 16 * step / 6);
    }
    await touch('pointerup', 41, midX - 20, midY + 16);
    await touch('pointerup', 42, midX + 80, midY + 16);
    const fingers = await until(() => inkCentre(page), centre => centre.x > reset.x + 15, 'two fingers pan');
    near(fingers.x - reset.x, 30, 8, 'two fingers: across');
    near(fingers.y - reset.y, 16, 8, 'two fingers: down');

    // The other theme repaints the stage in its own background.
    await page.locator('#theme-toggle').click();
    await until(() => countPixels(page, '--model-bg', 'exact'), pixels => pixels > 1000, 'the other theme’s background');

    // Ukrainian labels.
    await page.locator('#language-select').selectOption('uk');
    assert.equal(await page.locator('#model-label').textContent(), 'шар 2056 · z 82,24 мм');
    assert.equal(await page.locator('#model-legend span').first().textContent(), 'Норма');
    assert.deepEqual(pageErrors, []);
    await page.close();

    // Left alone, the view turns slowly about the middle of the parts; a
    // mouse over it holds it still, and it waits a while after a hand leaves.
    const idle = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    const idleErrors = [];
    idle.on('pageerror', error => idleErrors.push(error.message));
    await idle.route('https://live.example.com/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '' }));
    await idle.goto(`http://127.0.0.1:${server.address().port}/`);
    await idle.locator('#model-stage[data-state="ready"]').waitFor();
    await idle.locator('.model-canvas[data-orbit="running"]').waitFor();
    const turning = await canvasImage(idle);
    await until(() => canvasImage(idle), image => image !== turning, 'the idle view turns');
    for (let sample = 0; sample < 3; sample += 1) {
      const [across, down] = offCentre(await inkBox(idle));
      assert.ok(Math.abs(across) < 0.05 && Math.abs(down) < 0.05, `the orbit keeps the parts in the middle: ${across.toFixed(3)}, ${down.toFixed(3)}`);
      await idle.waitForTimeout(700);
    }
    await idle.locator('.model-canvas').hover();
    await idle.locator('.model-canvas[data-orbit="paused"]').waitFor();
    await idle.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const held = await canvasImage(idle);
    await idle.waitForTimeout(500);
    assert.equal(await canvasImage(idle), held, 'a mouse over the view holds it');
    await idle.mouse.move(2, 2);
    await idle.waitForTimeout(1000);
    assert.equal(await idle.locator('.model-canvas').getAttribute('data-orbit'), 'paused', 'it waits after the mouse leaves');
    await idle.locator('.model-canvas[data-orbit="running"]').waitFor({ timeout: 12000 });
    await idle.locator('#model-zoom-in').click();
    assert.equal(await idle.locator('.model-canvas').getAttribute('data-orbit'), 'paused', 'a control stops it');
    assert.deepEqual(idleErrors, []);
    await idle.close();

    // A finger has no right button, Shift or wheel: a phone's hint names what
    // it has instead.
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await phone.route('https://live.example.com/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '' }));
    await phone.goto(`http://127.0.0.1:${server.address().port}/`);
    await phone.locator('#model-stage[data-state="ready"]').waitFor();
    const phoneStage = await phone.locator('#model-stage').boundingBox();
    assert.ok(Math.abs(phoneStage.width / phoneStage.height - 4 / 3) < 0.01, 'the phone stage is 4:3');
    await phone.locator('#model-help').tap();
    assert.equal(await phone.locator('#model-hint').isVisible(), true);
    assert.match(await phone.locator('#model-hint').textContent(), /pinch to zoom/i);
    await phone.locator('#model-help').tap();
    assert.equal(await phone.locator('#model-hint').isVisible(), false);
    await phone.locator('#language-select').selectOption('uk');
    await phone.setViewportSize({ width: 320, height: 700 });
    const smallStage = await phone.locator('#model-stage').boundingBox();
    const toolbar = await phone.locator('#model-controls').boundingBox();
    const key = await phone.locator('#model-legend').boundingBox();
    assert.ok(toolbar.x >= smallStage.x && toolbar.x + toolbar.width <= smallStage.x + smallStage.width, 'the Ukrainian toolbar fits on a small phone');
    assert.ok(key.y >= smallStage.y + smallStage.height - 1, 'the key sits below the model on a small phone');
    await phone.close();

    geometryFile = partsOnly;
    geometrySha = createHash('sha256').update(geometryFile).digest('hex');
    const legacy = await browser.newPage();
    await legacy.route('https://live.example.com/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '' }));
    await legacy.goto(`http://127.0.0.1:${server.address().port}/`);
    await legacy.locator('#model-stage[data-state="ready"]').waitFor();
    assert.equal(await legacy.getByRole('button', { name: 'Support', exact: true }).count(), 0);
    assert.match(await legacy.locator('#model-caption').textContent(), /Support geometry is unavailable/);
    assert.equal(await legacy.locator('#model-supports').isVisible(), false, 'both parts touch the plate');
    await legacy.close();

    geometryFile = withHeader(raised);
    geometrySha = createHash('sha256').update(geometryFile).digest('hex');
    // Only the estimate can change before the first part starts at 12 mm.
    const preview = await browser.newPage({ viewport: { width: 1680, height: 1050 }, reducedMotion: 'reduce', colorScheme: 'dark' });
    await preview.route('https://live.example.com/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '' }));
    [10, 150, 300].forEach((index, i) => { layers[i].index = index; });
    await preview.goto(`http://127.0.0.1:${server.address().port}/`);
    await preview.locator('#model-stage[data-state="ready"]').waitFor();
    const estimate = preview.getByRole('button', { name: 'Support', exact: true });
    assert.equal(await estimate.getAttribute('aria-pressed'), 'true');
    assert.match(await preview.locator('#model-caption').textContent(), /Estimated supports project/);
    assert.equal(await preview.locator('#model-legend span').last().textContent(), 'Estimated supports');
    assert.match(await estimate.getAttribute('title'), /Estimated supports/);
    await preview.keyboard.press('Home');
    await preview.locator('#model-label', { hasText: 'layer 10 · z 0.40 mm' }).waitFor();
    await estimate.click();
    await preview.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const bare = await canvasImage(preview);
    await estimate.click();
    const first = await until(() => canvasImage(preview), image => image !== bare, 'the footprint is visible');
    await preview.locator('#model-heading').click();
    await preview.keyboard.press('ArrowRight');
    await preview.locator('#model-label', { hasText: 'layer 150 · z 6.00 mm' }).waitFor();
    const middle = await until(() => canvasImage(preview), image => image !== first, 'the support rises with the cut');
    if (process.env.REVIEW_SCREENSHOTS) {
      await preview.locator('#model-card').screenshot({ path: join(process.env.REVIEW_SCREENSHOTS, 'estimated-supports.png') });
    }
    await preview.keyboard.press('ArrowRight');
    await preview.locator('#model-label', { hasText: 'layer 300 · z 12.00 mm' }).waitFor();
    await until(() => canvasImage(preview), image => image !== middle, 'the support reaches the part');
    await preview.keyboard.press('ArrowLeft');
    await until(() => canvasImage(preview), image => image === middle, 'the support follows the cut backwards');
    await preview.keyboard.press('Home');
    await until(() => canvasImage(preview), image => image === first, 'the support returns to the initial height');
    await estimate.click();
    await until(() => canvasImage(preview), image => image === bare, 'hiding estimates restores the parts alone');
    await preview.locator('#language-select').selectOption('uk');
    assert.equal(await preview.locator('#model-supports').textContent(), 'Підтримки');
    await preview.close();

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
