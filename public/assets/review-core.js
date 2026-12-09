/**
 * Pure timeline arithmetic for the review viewer.
 *
 * Everything here is a function of the loaded layers and the pixel budget it
 * has to draw into. None of it touches the DOM, so it can be tested with
 * `node --test` without a browser or a build step, and so the viewer can call
 * it from a render path that must stay inside a frame.
 *
 * The theme throughout is that a build has far more layers than the screen has
 * columns: a session runs to thousands of layers and the chart it is drawn in
 * is a few hundred pixels wide. Work is therefore bounded by the pixels, not
 * by the layers, and every reduction keeps the extremes rather than a sample,
 * because a single flagged layer is exactly what the operator is looking for.
 */

const SEVERITY_RANK = {
  none: 0,
  clear: 0,
  unknown: 1,
  info: 2,
  warning: 3,
  critical: 4,
  emergency: 5,
};

/** Severities that describe a layer with nothing wrong with it. */
const QUIET_SEVERITIES = new Set(['none', 'clear']);

export function severityToken(value) {
  return String(value || 'unknown').toLowerCase().replace(/[^a-z0-9_-]/g, '-');
}

/** Only recorded channel verdicts; never infer a detector from the headline. */
export function detectorFindings(metrics = {}) {
  return ['texture', 'renewal', 'bottom_edge', 'surface_structure', 'dark_curve', 'broad_dark', 'powder_front']
    .flatMap(channel => {
      const rank = metrics?.[`${channel}_severity_reported`];
      if (rank !== 2 && rank !== 3) return [];
      const finding = { channel, severity: rank === 3 ? 'critical' : 'warning' };
      if (channel === 'broad_dark' && typeof metrics.broad_dark_episode_held === 'number') {
        finding.held = metrics.broad_dark_episode_held === 1;
        finding.available = metrics.broad_dark_state === 1;
        const current = metrics.broad_dark_current_severity_reported;
        if (finding.available && Number.isInteger(current) && current >= 0 && current <= 3) {
          finding.currentSeverity = ['none', 'info', 'warning', 'critical'][current];
        }
      }
      return [finding];
    });
}

function severityRank(token) {
  return SEVERITY_RANK[token] ?? 1;
}

export function eligible(layer) {
  return layer.analysis.status === 'completed';
}

export function isFlagged(layer) {
  return layer.analysis.status === 'completed' && layer.analysis.severity !== 'none';
}

/**
 * Rolling defect rate, one point per layer, in a single pass.
 *
 * flagged eligible layers / completed eligible layers over the trailing
 * window. `null` where the window holds nothing eligible: an unmeasured
 * stretch is not a rate of zero, and the line is broken there rather than
 * drawn along the floor.
 */
export function defectRateSeries(layers, windowSize) {
  const width = Math.max(1, windowSize);
  const series = [];
  let eligibleCount = 0;
  let flaggedCount = 0;
  for (let index = 0; index < layers.length; index += 1) {
    if (eligible(layers[index])) {
      eligibleCount += 1;
      if (isFlagged(layers[index])) flaggedCount += 1;
    }
    const leaving = index - width;
    if (leaving >= 0 && eligible(layers[leaving])) {
      eligibleCount -= 1;
      if (isFlagged(layers[leaving])) flaggedCount -= 1;
    }
    series.push(eligibleCount ? flaggedCount / eligibleCount : null);
  }
  return series;
}

/**
 * One array of readings per argon channel, aligned to the layer list.
 *
 * A channel that first appears part way through a build is back-filled with
 * nulls to the start, so every series indexes by layer position. Only readings
 * the monitor marked `ok` become values; anything else is a gap, never a zero.
 *
 * @returns {Map<number, Array<number|null>>} channel number to readings
 */
export function argonSeries(layers) {
  const byChannel = new Map();
  for (let index = 0; index < layers.length; index += 1) {
    const channels = layers[index].argon_snapshot?.channels || [];
    for (const reading of channels) {
      let points = byChannel.get(reading.channel);
      if (points === undefined) {
        points = Array.from({ length: layers.length }, () => null);
        byChannel.set(reading.channel, points);
      }
      if (reading.reading_status === 'ok' && typeof reading.value === 'number') {
        points[index] = reading.value;
      }
    }
  }
  return byChannel;
}

/**
 * The two per-layer area measurements the defect chart plots under its rate.
 *
 * Both are fractions of the bed. Anything that is not a finite number is a gap,
 * never a zero: a layer whose renewal channel did not run was not measured as
 * fully renewed, and a failed analysis has no deficit to report.
 *
 * @returns {{deficit: Array<number|null>, unrenewed: Array<number|null>}}
 */
export function areaSeries(layers) {
  const finite = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return {
    deficit: layers.map(layer => finite(layer.analysis?.deficit_area_frac)),
    unrenewed: layers.map(layer => finite(layer.analysis?.renewal_unrenewed_frac)),
  };
}

/**
 * A dark curve's centerline length as a fraction of the plate width.
 *
 * Both inputs are in the detector's working pixels: the length it traced, and
 * the plate area it analysed (the commissioned bed less its margins). The
 * square root of that area is the plate's edge in the same pixels, so 1 means
 * a curve as long as the plate is wide -- 280 mm on the ALFA-280. It is an
 * approximation: the camera looks at the plate at an angle, so a curve near
 * the far edge reads a little short and one near the near edge a little long
 * (roughly +/-10 % of the value on the commissioned rig).
 *
 * Null when either input is missing or unusable, never a guessed scale: a
 * layer published before the area was recorded has no share to show. A traced
 * length of 0 is a measurement (no curve), and stays 0.
 */
export function curvePlateShare(lengthPx, plateAreaPx) {
  if (typeof lengthPx !== 'number' || !Number.isFinite(lengthPx) || lengthPx < 0) return null;
  if (typeof plateAreaPx !== 'number' || !Number.isFinite(plateAreaPx) || plateAreaPx <= 0) return null;
  return lengthPx / Math.sqrt(plateAreaPx);
}

/**
 * Dark-curve geometry and rule severity aligned to the session timeline.
 * Missing channel data stays null so sessions predating the detector show a
 * gap instead of a fabricated zero-length curve.
 */
export function curveSeries(layers) {
  const finite = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return {
    plate: layers.map(layer => curvePlateShare(
      layer.analysis?.dark_curve?.skeleton_pixels,
      layer.analysis?.dark_curve?.roi_context_pixels,
    )),
    length: layers.map(layer => finite(layer.analysis?.dark_curve?.skeleton_pixels)),
    span: layers.map(layer => finite(layer.analysis?.dark_curve?.span_px)),
    severity: layers.map(layer => finite(layer.analysis?.dark_curve?.severity)),
  };
}

/**
 * Seconds per layer for the time chart: the scan the monitor measured, the
 * scan the job file planned, and the cycle between consecutive captures.
 *
 * A missing value stays null, never zero: a planned 0 is a real plan (a layer
 * with nothing to expose), a missing plan is not. The cycle is only a print
 * time on a live watch -- a replay's capture times are when it was replayed --
 * and only between consecutive layer numbers, so a gap in the published
 * layers does not read as one very slow layer.
 *
 * `skip` marks layers the job plans no scan for (a planned 0 s: nothing to
 * expose, only a recoat). The chart leaves them out and joins its lines across
 * them, so a build that alternates exposed and empty layers reads as its
 * exposed layers rather than as a sawtooth.
 */
export function scanSeries(layers) {
  const seconds = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
  const cycle = layers.map((layer, position) => {
    const previous = layers[position - 1];
    if (!previous || layer.run_mode !== 'watch' || previous.run_mode !== 'watch') return null;
    if (layer.index !== previous.index + 1) return null;
    const gap = (Date.parse(layer.captured_at) - Date.parse(previous.captured_at)) / 1000;
    return Number.isFinite(gap) && gap >= 0 ? gap : null;
  });
  const planned = layers.map(layer => seconds(layer.analysis?.scan?.planned_s));
  return {
    measured: layers.map(layer => seconds(layer.analysis?.scan?.measured_s)),
    planned,
    cycle,
    skip: planned.map(value => value === 0),
  };
}

/**
 * The value at fraction `q` of the sorted non-null values, or null for none.
 * The time chart caps its axis here so one long pause does not flatten a build.
 */
export function quantile(values, q) {
  const sorted = [];
  for (const value of values) if (typeof value === 'number' && Number.isFinite(value)) sorted.push(value);
  if (!sorted.length) return null;
  sorted.sort((left, right) => left - right);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[at];
}

/** Whether optional session-wide charts have at least one recorded value. */
export function recordedChannels(layers) {
  // A channel of explicit unreadable samples was still recorded and must stay
  // visible as missing evidence; only a session with no channel rows is hidden.
  const argon = layers.some(layer => (layer.argon_snapshot?.channels?.length ?? 0) > 0
    || (typeof layer.argon_snapshot?.combined?.value === 'number'
      && Number.isFinite(layer.argon_snapshot.combined.value)));
  const curve = curveSeries(layers);
  const scan = scanSeries(layers);
  return {
    argon,
    curve: curve.length.some(value => value != null)
      || curve.span.some(value => value != null)
      || curve.severity.some(value => value != null),
    scan: scan.measured.some(value => value != null)
      || scan.planned.some(value => value != null)
      || scan.cycle.some(value => value != null),
  };
}

/**
 * Nearest real layer position under a chart pointer.
 *
 * Chart values are never interpolated for the tooltip: the horizontal pixel
 * is converted back to the nearest loaded build position and that layer's
 * stored values are shown. Values outside the plot clamp to its endpoints.
 */
export function chartLayerPosition(pointerX, plotLeft, plotWidth, layerCount) {
  if (layerCount <= 0) return -1;
  if (layerCount === 1) return 0;
  const width = Math.max(1, plotWidth);
  const fraction = Math.min(1, Math.max(0, (pointerX - plotLeft) / width));
  return Math.min(layerCount - 1, Math.max(0, Math.round(fraction * (layerCount - 1))));
}

/** The 1, 2, 5 step at or above `rough`, for axis ticks. */
function niceStep(rough) {
  if (!(rough > 0) || !Number.isFinite(rough)) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const fraction = rough / magnitude;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return nice * magnitude;
}

/**
 * A value axis that ends on round numbers and encloses `[low, high]`.
 *
 * `minSpan` keeps a flat series from producing an axis a rounding error wide:
 * a build with no flagged layers still gets a readable 0-to-something scale
 * rather than one whose ticks are all labelled 0.00%.
 *
 * @returns {{min: number, max: number, step: number, ticks: number[]}}
 */
export function niceTicks(low, high, maxTicks = 4, minSpan = 0) {
  let lo = Number.isFinite(low) ? low : 0;
  let hi = Number.isFinite(high) ? high : lo;
  if (hi < lo) [lo, hi] = [hi, lo];
  if (hi - lo < minSpan) {
    const middle = (hi + lo) / 2;
    lo = lo >= 0 && middle - minSpan / 2 < 0 ? 0 : middle - minSpan / 2;
    hi = lo + minSpan;
  }
  if (hi === lo) {
    const pad = Math.abs(hi) > 0 ? Math.abs(hi) * 0.05 : 1;
    lo -= pad;
    hi += pad;
  }
  const step = niceStep((hi - lo) / Math.max(1, maxTicks));
  const min = Math.floor(lo / step + 1e-9) * step;
  const max = Math.ceil(hi / step - 1e-9) * step;
  const ticks = [];
  for (let value = min; value <= max + step * 1e-6; value += step) {
    // Repeated addition drifts (0.1 + 0.2); round to the step's own precision.
    ticks.push(Number(value.toFixed(Math.max(0, -Math.floor(Math.log10(step)) + 2))));
  }
  return { min, max, step, ticks };
}

/**
 * Decimal places that tell adjacent ticks of `step` apart and no more.
 *
 * @param {number} step in display units (percent, MPa, ...)
 */
export function tickDecimals(step) {
  if (!(step > 0) || !Number.isFinite(step)) return 0;
  for (let decimals = 0; decimals < 4; decimals += 1) {
    const scaled = step * 10 ** decimals;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-6 * Math.max(1, scaled)) return decimals;
  }
  return 4;
}

/**
 * Where to mark layer numbers along a chart's horizontal axis.
 *
 * The charts plot by build position, so a mark sits on the first layer at or
 * past a round layer number. Where layer numbers do not rise through the build
 * -- a session that restarted its numbering -- the marks fall back to round
 * positions labelled with whatever layer is there. Marks closer than
 * `minGapPx` are dropped.
 *
 * @param {number[]} indices layer number at each build position
 * @returns {Array<{position: number, label: number}>}
 */
export function layerTicks(indices, width, minGapPx = 56) {
  const count = indices.length;
  if (count === 0 || width <= 0) return [];
  if (count === 1) return [{ position: 0, label: indices[0] }];
  const slots = Math.max(1, Math.floor(width / minGapPx));
  const xOf = position => (position / (count - 1)) * width;
  let rising = true;
  for (let position = 1; position < count && rising; position += 1) {
    if (indices[position] < indices[position - 1]) rising = false;
  }
  const first = indices[0];
  const last = indices[count - 1];
  const candidates = [];
  if (rising && last > first) {
    const step = Math.max(1, niceStep((last - first) / slots));
    let cursor = 0;
    for (let mark = Math.ceil(first / step) * step; mark <= last; mark += step) {
      while (cursor < count && indices[cursor] < mark) cursor += 1;
      if (cursor >= count) break;
      candidates.push(cursor);
    }
  } else {
    const step = Math.max(1, niceStep((count - 1) / slots));
    for (let position = 0; position < count; position += step) candidates.push(position);
  }
  const ticks = [];
  let lastX = -Infinity;
  for (const position of candidates) {
    const x = xOf(position);
    if (x - lastX < minGapPx) continue;
    lastX = x;
    ticks.push({ position, label: indices[position] });
  }
  return ticks;
}

/**
 * Reduce a per-layer series to at most `columns` pixel columns.
 *
 * Each column keeps both the minimum and the maximum reading that falls in it,
 * emitted in the order they occur, so a one-layer spike survives a build that
 * is five times longer than the chart is wide. Plain subsampling would drop
 * exactly the layer worth looking at.
 *
 * Columns holding no reliable reading emit a single null, which breaks the
 * line there instead of bridging the gap.
 *
 * @returns {Array<{index: number, value: number|null}>} ascending by index
 */
export function decimate(points, columns) {
  const budget = Math.max(1, Math.floor(columns));
  if (points.length <= budget * 2) {
    return points.map((value, index) => ({ index, value }));
  }
  const samples = [];
  const perColumn = points.length / budget;
  for (let column = 0; column < budget; column += 1) {
    const start = Math.floor(column * perColumn);
    const end = column === budget - 1 ? points.length : Math.floor((column + 1) * perColumn);
    let lowIndex = -1;
    let highIndex = -1;
    for (let index = start; index < end; index += 1) {
      const value = points[index];
      if (value == null) continue;
      if (lowIndex < 0 || value < points[lowIndex]) lowIndex = index;
      if (highIndex < 0 || value > points[highIndex]) highIndex = index;
    }
    if (lowIndex < 0) {
      samples.push({ index: start, value: null });
      continue;
    }
    const first = Math.min(lowIndex, highIndex);
    const second = Math.max(lowIndex, highIndex);
    samples.push({ index: first, value: points[first] });
    if (second !== first) samples.push({ index: second, value: points[second] });
  }
  return samples;
}

/**
 * Bucket a layer list into pixel columns and reduce each one.
 *
 * Everything drawn on the severity strip goes through here, so the tracks drawn
 * on top of each other cannot drift apart: a column means the same run of
 * layers whichever of them is asking.
 *
 * @param {(start: number, end: number) => unknown} reduce over `[start, end)`
 */
function byColumn(layers, columns, reduce) {
  const budget = Math.max(1, Math.min(Math.floor(columns), layers.length));
  const perColumn = layers.length / budget;
  const strip = [];
  for (let column = 0; column < budget; column += 1) {
    const start = Math.floor(column * perColumn);
    const end = column === budget - 1 ? layers.length : Math.floor((column + 1) * perColumn);
    strip.push(reduce(start, end));
  }
  return strip;
}

/**
 * Reduce the severity strip to one entry per pixel column.
 *
 * The worst layer in a column wins it. A flagged layer therefore always paints
 * its column however long the build gets, which is the property the strip is
 * read for; averaging or sampling would let a single bad layer disappear among
 * its neighbours.
 *
 * @returns {Array<{token: string, eligible: boolean, quiet: boolean}>}
 */
export function severityColumns(layers, columns) {
  return byColumn(layers, columns, (start, end) => {
    let token = 'unknown';
    let rank = -1;
    let anyEligible = false;
    for (let index = start; index < end; index += 1) {
      const layer = layers[index];
      if (!eligible(layer)) continue;
      anyEligible = true;
      const layerToken = severityToken(layer.analysis.severity);
      const layerRank = severityRank(layerToken);
      if (layerRank > rank) {
        rank = layerRank;
        token = layerToken;
      }
    }
    return {
      token: anyEligible ? token : 'unknown',
      eligible: anyEligible,
      quiet: !anyEligible || QUIET_SEVERITIES.has(token),
    };
  });
}

/**
 * Which columns of the strip are wholly held locally.
 *
 * A column counts only when *every* layer under it is loaded. The opposite
 * choice -- lighting the column when any one of them is -- would promise the
 * operator a stretch is ready to look at when most of it is not, and this mark
 * is only worth drawing if it can be believed. Understating readiness costs
 * nothing; overstating it wastes somebody's time on a slow link.
 *
 * @param {(layer: object) => boolean} isLoaded
 * @returns {boolean[]} aligned with severityColumns for the same arguments
 */
export function loadedColumns(layers, columns, isLoaded) {
  return byColumn(layers, columns, (start, end) => {
    for (let index = start; index < end; index += 1) {
      if (!isLoaded(layers[index])) return false;
    }
    return end > start;
  });
}

/**
 * Which filmstrip chips are worth having in the document.
 *
 * The strip is a fixed-pitch row, so the window is arithmetic rather than
 * measurement: a build of four thousand layers is a 480,000 pixel scroller of
 * which about a screenful is ever visible. `overscan` chips either side keep a
 * flick scroll from showing holes.
 */
export function visibleWindow(scrollLeft, viewportWidth, pitch, total, overscan) {
  if (total <= 0 || pitch <= 0 || viewportWidth <= 0) return { first: 0, count: 0 };
  const firstVisible = Math.floor(scrollLeft / pitch);
  const visible = Math.ceil(viewportWidth / pitch) + 1;
  const first = Math.max(0, firstVisible - overscan);
  const last = Math.min(total - 1, firstVisible + visible + overscan);
  return { first, count: Math.max(0, last - first + 1) };
}

/**
 * Where the strip must be scrolled to put a chip in the middle of the window.
 *
 * Index arithmetic rather than a DOM lookup, because the chip being scrolled
 * to is usually not rendered yet -- that is the point of rendering a window.
 */
export function scrollOffsetFor(index, pitch, chipWidth, viewportWidth, total) {
  const railWidth = Math.max(0, total * pitch - (pitch - chipWidth));
  const centred = index * pitch - (viewportWidth - chipWidth) / 2;
  return Math.max(0, Math.min(centred, Math.max(0, railWidth - viewportWidth)));
}

// ---------- elapsed time along the strip ----------

/** Coarse-to-fine ladder of round intervals a human reads without arithmetic. */
const TICK_INTERVALS_MS = [
  60e3, 2 * 60e3, 5 * 60e3, 10 * 60e3, 15 * 60e3, 30 * 60e3,
  3600e3, 2 * 3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3,
  86400e3, 2 * 86400e3, 7 * 86400e3,
];

/** Milliseconds since the first layer that carries a usable timestamp. */
export function elapsedSeries(layers) {
  let start = null;
  return layers.map(layer => {
    const at = Date.parse(layer.captured_at);
    if (Number.isNaN(at)) return null;
    if (start === null) start = at;
    return at - start;
  });
}

/**
 * Where round elapsed times fall along the strip, for the window it is showing.
 *
 * The marks are absolute: multiples of the interval counted from the build's
 * own first layer, not from whichever layer happens to be leftmost. Measuring
 * from the window's edge made a mark mean a different thing at every zoom
 * level, and slide along the strip as playback pushed the window forward --
 * which is no use as a clock.
 *
 * The x axis counts layers, not seconds, so time runs along it at whatever pace
 * the machine managed: marks spread where layers came quickly and crowd where
 * they did not. That is the point, and it is also why marks closer together
 * than `minGapPx` are dropped rather than drawn as a smear that reads as
 * detail. The interval is chosen for the span actually on screen, so zooming in
 * gives finer marks rather than the same ones further apart.
 *
 * @param {Array<number|null>} elapsed whole-build series, from elapsedSeries()
 * @param {{from: number, count: number}} window the layers on screen
 * @returns {Array<{index: number, elapsedMs: number}>} index is a build position
 */
export function elapsedTicks(elapsed, window, width, minGapPx, maxTicks = 14) {
  const from = Math.max(0, window.from);
  const end = Math.min(elapsed.length, from + window.count);
  if (end - from < 2 || width <= 0) return [];
  let firstAt = null;
  let lastAt = null;
  for (let index = from; index < end; index += 1) {
    if (elapsed[index] == null) continue;
    if (firstAt === null) firstAt = elapsed[index];
    lastAt = elapsed[index];
  }
  if (firstAt === null || lastAt === null || lastAt <= firstAt) return [];
  const span = lastAt - firstAt;
  const interval = TICK_INTERVALS_MS.find(step => span / step <= maxTicks)
    ?? TICK_INTERVALS_MS[TICK_INTERVALS_MS.length - 1];
  const ticks = [];
  const denominator = Math.max(1, window.count - 1);
  let cursor = from;
  let lastX = -Infinity;
  const firstMark = Math.max(interval, Math.ceil(firstAt / interval) * interval);
  for (let mark = firstMark; mark <= lastAt; mark += interval) {
    // Monotonic sweep: the strip is in build order, which for a live run is
    // also time order, and a cursor that never rewinds keeps this linear.
    while (cursor < end && (elapsed[cursor] == null || elapsed[cursor] < mark)) {
      cursor += 1;
    }
    if (cursor >= end) break;
    const x = ((cursor - from) / denominator) * width;
    if (x - lastX < minGapPx) continue;
    lastX = x;
    ticks.push({ index: cursor, elapsedMs: mark });
  }
  return ticks;
}

/**
 * Stretches where the machine stopped, as gaps against its own layer rate.
 *
 * A threshold in minutes would be meaningless across machines and materials, so
 * it is a multiple of this build's own median gap, floored so a fast replay
 * does not report every pause between its runs. These are the events the
 * severity strip cannot show: nothing is wrong with the layers either side, the
 * time between them is the finding.
 *
 * Given a pixel budget, stops closer together than `minGapPx` are one mark
 * carrying the longest of them: two stoppages a layer apart are the same column
 * of the strip, and drawing both stacks a mark on a mark.
 *
 * @returns {Array<{index: number, ms: number}>} index is the layer after the stop
 */
export function longPauses(
  layers,
  { multiple = 20, floorMs = 300e3, limit = 12, width = 0, minGapPx = 0 } = {},
) {
  const elapsed = elapsedSeries(layers);
  const gaps = [];
  for (let index = 1; index < elapsed.length; index += 1) {
    if (elapsed[index] == null || elapsed[index - 1] == null) continue;
    gaps.push({ index, ms: elapsed[index] - elapsed[index - 1] });
  }
  if (!gaps.length) return [];
  const sorted = gaps.map(gap => gap.ms).sort((left, right) => left - right);
  const median = sorted[Math.floor(sorted.length / 2)];
  const threshold = Math.max(floorMs, multiple * median);
  const found = gaps
    .filter(gap => gap.ms > threshold)
    .sort((left, right) => right.ms - left.ms)
    .slice(0, limit)
    .sort((left, right) => left.index - right.index);
  if (!(width > 0 && minGapPx > 0) || found.length < 2) return found;
  const span = Math.max(1, layers.length - 1);
  const kept = [];
  for (const pause of found) {
    const previous = kept[kept.length - 1];
    const apart = previous
      ? ((pause.index - previous.index) / span) * width
      : Infinity;
    if (apart >= minGapPx) kept.push(pause);
    else if (pause.ms > previous.ms) kept[kept.length - 1] = pause;
  }
  return kept;
}

/** "+6h", "+45m", "+2d 3h" -- short enough for a strip, exact enough to act on. */
export function formatElapsed(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  const minutes = Math.round(ms / 60e3);
  if (minutes < 60) return `+${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 24) return restMinutes ? `+${hours}h ${restMinutes}m` : `+${hours}h`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `+${days}d ${restHours}h` : `+${days}d`;
}

/**
 * What the elapsed figures on this timeline are actually measuring.
 *
 * `captured_at` is the analysis timestamp. On a live `watch` run that is the
 * frame's own time, so elapsed along the strip is the print's own elapsed time.
 * On a `batch` replay it is when the replay ran, and a forty-minute replay of a
 * twenty-hour print would otherwise be presented as a forty-minute build.
 *
 * A session may hold runs of both kinds, and one that does cannot be called
 * either. Monitors that predate the field send nothing, which is `unknown` --
 * an answer, not a failure.
 *
 * @returns {'print'|'replay'|'mixed'|'unknown'}
 */
export function timeBasis(layers) {
  let watch = false;
  let batch = false;
  for (const layer of layers) {
    if (layer.run_mode === 'watch') watch = true;
    else if (layer.run_mode === 'batch') batch = true;
    else return 'unknown';
  }
  if (watch && batch) return 'mixed';
  if (watch) return 'print';
  if (batch) return 'replay';
  return 'unknown';
}

// ---------- fine scrubbing ----------

/**
 * How many layers a pixel of drag should cover, as the finger moves away.
 *
 * A build of thousands on a phone puts ten layers under every pixel, so a five
 * pixel wobble throws the selection fifty layers and no amount of care lands on
 * the one being looked for. Rather than zooming the strip -- which costs the
 * whole-build view, the thing the strip is for -- the drag itself gets slower
 * the further the finger moves off it, the way a video scrubber does. The strip
 * keeps showing the entire build; only the gearing changes.
 *
 * The rungs are stated as layers per pixel rather than as ratios, so they mean
 * the same thing on a four-thousand-layer build and a three-hundred one, and a
 * short build is never geared down past what it needs.
 */
const SCRUB_RUNGS = [
  { awayPx: 30, layersPerPx: 2 },
  { awayPx: 68, layersPerPx: 0.5 },
  { awayPx: 116, layersPerPx: 0.15 },
];

/**
 * @param {number} awayPx how far the pointer is from where the drag began
 * @param {number} naturalLayersPerPx the strip's own scale
 * @returns {{scale: number, layersPerPx: number, rung: number}} scale <= 1
 */
export function scrubScale(awayPx, naturalLayersPerPx) {
  const natural = naturalLayersPerPx > 0 ? naturalLayersPerPx : 0;
  let rung = 0;
  for (let index = 0; index < SCRUB_RUNGS.length; index += 1) {
    if (Math.abs(awayPx) >= SCRUB_RUNGS[index].awayPx) rung = index + 1;
  }
  if (rung === 0 || natural === 0) return { scale: 1, layersPerPx: natural, rung: 0 };
  // Never gear up: a build already finer than the rung asks for is left alone.
  const scale = Math.min(1, SCRUB_RUNGS[rung - 1].layersPerPx / natural);
  return { scale, layersPerPx: natural * scale, rung: scale < 1 ? rung : 0 };
}

/**
 * The next layer with something wrong with it, in the direction asked.
 *
 * A build of thousands carries a few dozen findings -- session 0109-shell has
 * 55 among 3,617 -- and reaching them by scrubbing means hunting for a bar a
 * pixel wide. What the operator wants from this timeline is almost never a
 * particular layer number; it is the next thing worth looking at.
 *
 * Ends rather than wraps: arriving back at the first finding after the last one
 * would read as there being more of them than there are.
 *
 * @returns {number|null} layer position, or null when there are none that way
 */
export function nextFinding(layers, from, direction) {
  const step = direction < 0 ? -1 : 1;
  for (let index = from + step; index >= 0 && index < layers.length; index += step) {
    if (isFlagged(layers[index])) return index;
  }
  return null;
}

// ---------- the timeline's visible window ----------

/** Fewer layers than this under the strip and zooming further buys nothing. */
const MIN_WINDOW_LAYERS = 24;

/**
 * Hold a window inside the build, and stop it collapsing.
 *
 * The window is a half-open range of layer positions. Clamping keeps it whole:
 * a window pushed past either end slides back rather than shrinking, so the
 * span the operator chose is the span they keep while panning.
 *
 * @returns {{from: number, count: number}}
 */
export function clampWindow(from, count, total) {
  if (total <= 0) return { from: 0, count: 0 };
  const span = Math.max(Math.min(MIN_WINDOW_LAYERS, total), Math.min(Math.round(count), total));
  const start = Math.max(0, Math.min(Math.round(from), total - span));
  return { from: start, count: span };
}

/**
 * Zoom about a point, keeping the layer under it where it is.
 *
 * `at` is where the gesture is anchored, as a fraction of the window's width --
 * the midpoint between two fingers, or the pointer. Keeping that layer still is
 * what makes a pinch feel attached to the strip rather than to the viewport.
 *
 * @param factor >1 zooms in, <1 out
 */
export function zoomWindow(window, factor, at, total) {
  const anchor = window.from + window.count * Math.min(1, Math.max(0, at));
  const count = window.count / (factor > 0 ? factor : 1);
  return clampWindow(anchor - count * Math.min(1, Math.max(0, at)), count, total);
}

/** Whether the window is showing everything there is. */
export function isWholeBuild(window, total) {
  return total <= 0 || window.count >= total;
}

/**
 * Move the window so a layer is inside it, nudging rather than recentring.
 *
 * Stepping off the edge should scroll the strip by a little, the way a text
 * cursor does; recentring on every step would make the whole build slide under
 * a stationary playhead and lose the sense of where you are.
 */
export function windowAround(window, index, total, margin = 0.15) {
  if (index >= window.from + window.count * margin
    && index < window.from + window.count * (1 - margin)) {
    return window;
  }
  if (index < window.from + window.count * margin) {
    return clampWindow(index - window.count * margin, window.count, total);
  }
  return clampWindow(index - window.count * (1 - margin), window.count, total);
}


// ---------- the build behind the layers ----------
//
// Every other figure on the page is derived from the layers this service holds,
// so none of them can say what is missing. These three work against the job
// descriptor's own layer total, published with each bundle, which is the only
// number here that did not come from the rows being counted.

/**
 * The build facts from the API, or null when there is no usable total.
 *
 * Defensive about every field because this object crosses a version boundary:
 * an older service sends no `build` at all, and a total that is absent, zero,
 * negative or not a number has to leave the rail hidden rather than become a
 * denominator.
 */
export function normalizeBuild(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const total = Number(raw.layers_total);
  if (!Number.isFinite(total) || total < 1) return null;
  const thickness = Number(raw.layer_thickness_mm);
  const seconds = raw.eta_remaining_seconds;
  const layer = raw.eta_layer_index;
  const run = raw.run_local_id;
  const capturedAt = Date.parse(raw.eta_captured_at);
  const eta = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
    && Number.isSafeInteger(layer) && layer > 0
    && Number.isSafeInteger(run) && run > 0
    && Number.isFinite(capturedAt)
    ? { seconds, layer, run, capturedAt }
    : null;
  return {
    total: Math.round(total),
    name: typeof raw.name === 'string' ? raw.name : '',
    material: typeof raw.material === 'string' ? raw.material : '',
    thickness: Number.isFinite(thickness) && thickness > 0 ? thickness : null,
    ...(eta ? { eta } : {}),
  };
}

export function formatBuildEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days}d ${restHours}h` : `${days}d`;
}

/** "11s", "8m 45s", "1h 05m": one layer's scan, to the second below an hour. */
export function formatScanDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  const whole = Math.round(seconds);
  if (whole < 60) return `${whole}s`;
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) {
    const rest = whole % 60;
    return rest ? `${minutes}m ${String(rest).padStart(2, '0')}s` : `${minutes}m`;
  }
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/**
 * The selected layer's scan time as the monitor published it: measured on a
 * live FTP watch, planned by the job descriptor, either, both, or neither.
 * Bundles that predate the metrics carry neither, which is "not recorded",
 * never zero.
 */
export function layerScanTime(metrics) {
  const measured = formatScanDuration(metrics?.layer_scan_measured_seconds);
  const planned = formatScanDuration(metrics?.layer_scan_planned_seconds);
  if (measured && planned) return { key: 'scan.measured_planned', measured, planned };
  if (measured) return { key: 'scan.measured', measured, planned: null };
  if (planned) return { key: 'scan.planned', measured: null, planned };
  return { key: 'scan.unavailable', measured: null, planned: null };
}

/** A live estimate belongs only to the newest received layer and expires on silence. */
export function visibleBuildEta(build, layers, nowMs) {
  const eta = build?.eta;
  const frontier = layers.at(-1);
  if (!eta || !frontier || eta.layer >= build.total
      || frontier.run_local_id !== eta.run || frontier.index !== eta.layer) return null;
  const age = nowMs - eta.capturedAt;
  return age >= -60_000 && age <= 20 * 60_000 ? eta : null;
}

/**
 * Columns for the every-view grid. Up to four views make a 2x2 sheet, the same
 * 4:3 shape as the single view; four across would shrink them to a strip of
 * quarter-width tiles. More views widen to three, then four, across.
 */
export function gridColumns(count) {
  if (count <= 1) return 1;
  if (count <= 4) return 2;
  return count <= 6 ? 3 : 4;
}

/** Following an ended print means newest published evidence, not a live printer. */
export function followingLabelKey(following, unseen, sessionState) {
  if (following) return sessionState === 'ended' ? 'follow.latest' : 'follow.live';
  return unseen > 0 ? 'follow.new' : 'follow.paused';
}

/**
 * The highest layer number held: how far into the build this service can see.
 *
 * Not the same as how many layers it holds. A build still printing is ahead of
 * its uploads, and a bundle that failed its first attempt lands minutes later,
 * so the count and the frontier disagree and each answers a different question.
 */
export function highestReceived(layers) {
  let top = 0;
  for (const layer of layers) if (layer.index > top) top = layer.index;
  return top;
}

/**
 * The held layer closest to a position in the whole build.
 *
 * The rail spans layers that may not exist here, so a click has to land on
 * something real. Nearest rather than next: clicking into a gap should select
 * whichever side of it is closer, not always skip forward past the gap.
 */
export function layerNearestBuildFraction(layers, total, fraction) {
  if (!layers.length || !Number.isFinite(total) || total < 1) return null;
  const target = fraction * total;
  let best = layers[0];
  let bestGap = Math.abs(best.index - target);
  for (const layer of layers) {
    const gap = Math.abs(layer.index - target);
    if (gap < bestGap) { bestGap = gap; best = layer; }
  }
  return best;
}

/**
 * What the build rail says about the point under the pointer: the build's
 * layer number there, and the held layer for it if there is one.
 *
 * The rail spans layers not held here, and a hover over the not-yet-printed
 * part must not borrow the newest layer's time as if it were that point's. A
 * held layer counts only when it is within `slack` layers of the pointer --
 * one pixel's worth of the build, below which the pointer cannot tell the two
 * apart; elsewhere `layer` is null and `index` is the position itself.
 */
export function buildRailHover(layers, total, fraction, slack = 1) {
  if (!Number.isFinite(total) || total < 1) return null;
  const target = fraction * total;
  const nearest = layerNearestBuildFraction(layers, total, fraction);
  const held = nearest && Math.abs(nearest.index - target) <= Math.max(1, slack) ? nearest : null;
  return {
    index: held ? held.index : Math.min(total, Math.max(1, Math.round(target))),
    layer: held,
  };
}

/**
 * Playback speeds, as multiples of the original pace of one layer per
 * PLAY_INTERVAL_MS. Half speed is the slowest asked for, four times the
 * fastest: a layer every 40 ms, about as quickly as a frame can be looked at.
 */
export const PLAY_SPEEDS = Object.freeze([0.5, 1, 2, 4]);

/** A stored or typed speed, or the original pace when it is not one of ours. */
export function normalizePlaySpeed(value) {
  const speed = Number(value);
  return PLAY_SPEEDS.includes(speed) ? speed : 1;
}

/** The speed a press of the speed button moves to: up, then round to the slowest. */
export function nextPlaySpeed(current) {
  const at = PLAY_SPEEDS.indexOf(normalizePlaySpeed(current));
  return PLAY_SPEEDS[(at + 1) % PLAY_SPEEDS.length];
}

// ---------- 3D build preview ----------

/**
 * How a layer colours the part in the 3D preview, lowest first. Where one
 * pixel covers several layers the highest rank wins, so a single flagged
 * 0.04 mm layer stays visible at any zoom. "missing" (nothing published for
 * that layer) outranks "normal", and "no verdict" (published but not
 * analysed, or a severity this viewer does not know) outranks both: a gap in
 * monitoring is never painted as a normal layer.
 */
export const MODEL_RANKS = Object.freeze(['normal', 'missing', 'no_verdict', 'info', 'warning', 'critical']);
const MODEL_RANK_OF = { none: 0, clear: 0, info: 3, warning: 4, critical: 5, emergency: 5 };

export function modelRank(layer) {
  if (layer?.analysis?.status !== 'completed') return 2;
  return MODEL_RANK_OF[severityToken(layer.analysis.severity)] ?? 2;
}

/**
 * Per job layer (1-based `index`), the worst rank published for it, then a
 * max-pyramid: level k holds the worst over aligned runs of 2^k layers. Packed
 * into rows of `width` texels for one R8UI texture; `levelRows[k]` is the
 * first row of level k.
 */
export function severityPyramid(layers, count, width = 4096) {
  const total = Math.max(1, Math.floor(count) || 1);
  let level = new Uint8Array(total).fill(1);
  const seen = new Uint8Array(total);
  for (const layer of layers) {
    const position = layer?.index - 1;
    if (!Number.isInteger(position) || position < 0 || position >= total) continue;
    const rank = modelRank(layer);
    level[position] = seen[position] ? Math.max(level[position], rank) : rank;
    seen[position] = 1;
  }
  const levels = [];
  for (;;) {
    levels.push(level);
    if (level.length === 1) break;
    const next = new Uint8Array(Math.ceil(level.length / 2));
    for (let index = 0; index < next.length; index += 1) {
      next[index] = Math.max(level[2 * index], level[2 * index + 1] ?? 0);
    }
    level = next;
  }
  const levelRows = [];
  let rows = 0;
  for (const values of levels) {
    levelRows.push(rows);
    rows += Math.ceil(values.length / width);
  }
  const data = new Uint8Array(width * rows);
  levels.forEach((values, k) => data.set(values, levelRows[k] * width));
  return { width, height: rows, levels: levels.length, levelRows, data, base: levels[0] };
}

/**
 * Decode `slm-geometry/1` (already inflated) into typed-array views.
 *
 * Every offset is checked against the buffer before a view is made over it:
 * the server validated the file, but a view past the end would throw deep in
 * the renderer instead of saying the geometry is unreadable.
 */
export function parseGeometry(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 12 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'SLMG') {
    throw new Error('not slm-geometry data');
  }
  const view = new DataView(buffer);
  const version = view.getUint32(4, true);
  const length = view.getUint32(8, true);
  if (version !== 1) throw new Error(`unsupported slm-geometry version ${version}`);
  if (length === 0 || 12 + length > bytes.length) throw new Error('slm-geometry header is truncated');
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + length)));
  if (header?.format !== 'slm-geometry/1' || !Array.isArray(header.parts) || !header.parts.length) {
    throw new Error('slm-geometry header has the wrong format');
  }
  const body = 12 + length;
  const fits = (offset, size) => Number.isInteger(offset) && offset >= 0 && offset % 4 === 0
    && body + offset + size <= bytes.length;
  const parts = header.parts.map(part => {
    const vertices = part.vertex_count;
    const triangles = part.triangle_count;
    if (!(vertices > 0) || !(triangles > 0) || !fits(part.positions_offset, vertices * 6)
      || !fits(part.indices_offset, triangles * 12)) {
      throw new Error(`slm-geometry part ${part.name} lies outside the file`);
    }
    const indices = new Uint32Array(buffer, body + part.indices_offset, triangles * 3);
    for (const index of indices) if (index >= vertices) throw new Error(`slm-geometry part ${part.name} has an out-of-range index`);
    return {
      name: String(part.name),
      isSupport: part.kind === 'support',
      positions: new Uint16Array(buffer, body + part.positions_offset, vertices * 3),
      indices,
      origin: part.quantization.origin.map(Number),
      step: part.quantization.step.map(Number),
      triangles,
    };
  });
  const layers = header.layers || {};
  const count = Number.isInteger(layers.count) ? layers.count : 0;
  if (!fits(layers.z_offset, count * 4)) throw new Error('slm-geometry layer heights lie outside the file');
  const z = new Float32Array(buffer, body + layers.z_offset, count);
  return { header, parts, z, thickness: Number(layers.thickness_mm) || null };
}

/**
 * Where the preview cuts for a 1-based layer: the top of that layer, from the
 * job's own per-layer Z where it states one. Null when neither the job nor a
 * uniform thickness can say.
 */
export function layerCutHeight(geometry, layerIndex) {
  const thickness = geometry.thickness;
  if (!thickness || !Number.isInteger(layerIndex) || layerIndex < 1) return null;
  const bottom = geometry.z[layerIndex - 1];
  if (Number.isFinite(bottom)) return bottom + thickness;
  const first = Number.isFinite(geometry.z[0]) ? geometry.z[0] : 0;
  return first + layerIndex * thickness;
}

/**
 * Whether layer n's bottom is (n-1) x thickness above the first, within a
 * quarter layer, for every layer the job states. The renderer finds a pixel's
 * layer from its height on that assumption; a job that varies its layers
 * makes the colouring approximate, and the card says so.
 */
export function uniformLayers(geometry) {
  const { z, thickness } = geometry;
  if (!thickness || !z.length) return false;
  const first = Number.isFinite(z[0]) ? z[0] : 0;
  for (let index = 0; index < z.length; index += 1) {
    if (Number.isFinite(z[index]) && Math.abs(z[index] - (first + index * thickness)) > thickness / 4) return false;
  }
  return true;
}
