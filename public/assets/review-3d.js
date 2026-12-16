/**
 * The 3D build preview: the job's parts, cut at the selected layer and shaded
 * by each layer's published result.
 *
 * WebGL2 with no library: one mesh per part, quantised positions decoded in
 * the vertex shader, and an R8UI texture holding a max-pyramid of per-layer
 * ranks (review-core.js severityPyramid), so a pixel that spans many layers
 * shows the worst of them. The cut face is capped with the stencil buffer
 * (back faces minus front faces below the cut is non-zero exactly inside the
 * part), which shows the cross-section being printed at the selected layer.
 *
 * Draws only when something changed. Every failure -- no WebGL2, a shader the
 * driver refuses, a lost context -- is reported through `onStatus` and leaves
 * the card's text in place of a blank canvas.
 */

const VERTEX = `#version 300 es
in vec3 q;
uniform vec3 origin;
uniform vec3 step;
uniform mat4 mvp;
uniform int pass;
uniform float cutZ;
out vec3 world;
void main() {
  // Pass 3 draws the cap: a unit quad stretched over the part's footprint.
  world = pass == 3 ? vec3(origin.xy + q.xy * step.xy, cutZ) : origin + q * step;
  // The estimated support has just two levels. Move its entire top with
  // the cut, leaving the original height for the future ghost (pass 2).
  if (pass == 6) world.z = min(world.z, cutZ);
  gl_Position = mvp * vec4(world, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
in vec3 world;
out vec4 color;
uniform int pass;
uniform float cutZ;
uniform float thick;
uniform float z0;
uniform int levels;
uniform int texWidth;
uniform int layerCount;
uniform int levelRows[24];
uniform usampler2D ranks;
uniform vec3 palette[6];
uniform vec3 ringColor;
uniform vec3 capColor;
uniform vec3 ghostColor;
uniform vec3 plateColor;
uniform vec3 supportColor;
void main() {
  vec3 n = normalize(cross(dFdx(world), dFdy(world)));
  float shade = 0.38 + 0.62 * abs(dot(n, normalize(vec3(0.35, -0.45, 0.82))));
  if (pass == 0) {
    if (world.z > cutZ) discard;
    float span = max(fwidth(world.z) / thick, 1.0);
    int k = clamp(int(ceil(log2(span))), 0, levels - 1);
    int layer = clamp(int(floor((world.z - z0) / thick + 1e-3)), 0, layerCount - 1) >> k;
    uint rank = texelFetch(ranks, ivec2(layer % texWidth, levelRows[k] + layer / texWidth), 0).r;
    vec3 base = palette[int(min(rank, 5u))];
    if (cutZ - world.z < max(thick * 1.5, 1.5 * fwidth(world.z))) base = ringColor;
    color = vec4(base * shade, 1.0);
  } else if (pass == 1) {
    if (world.z > cutZ) discard;
    color = vec4(0.0);
  } else if (pass == 2) {
    if (world.z <= cutZ) discard;
    color = vec4(ghostColor * shade, 0.13);
  } else if (pass == 3) {
    color = vec4(capColor, 1.0);
  } else if (pass == 5) {
    if (world.z > cutZ) discard;
    color = vec4(supportColor * shade, 1.0);
  } else if (pass == 6) {
    // A translucent, hatched footprint, independent of the verdict palette.
    float stripe = (world.x + world.y) / 4.0;
    float hatch = smoothstep(0.32, 0.46, abs(fract(stripe) - 0.5));
    hatch *= 1.0 - smoothstep(0.2, 0.5, fwidth(stripe));
    bool rim = abs(n.z) < 0.5 && abs(world.z - cutZ) < fwidth(world.z);
    color = rim ? vec4(ringColor, 0.9) : vec4(supportColor, 0.24 + 0.23 * hatch);
  } else {
    color = vec4(plateColor, 1.0);
  }
}`;

// The pan is an offset of the point the camera turns about, in mm.
const DEFAULT_VIEW = { azimuth: -0.96, elevation: 0.5, zoom: 1, panX: 0, panY: 0, panZ: 0 };
const FIELD_OF_VIEW = 0.62;
// The camera's distance at zoom 1, in build diagonals.
const FRAME_DISTANCE = 1.55;
// Idle, the view turns slowly: one turn in two minutes, drawn at most 30
// times a second, once nobody has touched it for a while.
const ORBIT_RATE = (2 * Math.PI) / 120;
const ORBIT_IDLE_MS = 8000;
const ORBIT_FRAME_MS = 1000 / 30;
// Narrowest width-to-height at which the default view still shows the whole
// build across; a narrower canvas moves the camera back rather than crop it.
const FIT_ASPECT = 1.2;

/**
 * Parts-only jobs: project each raised mesh onto a small XY grid and extrude
 * its silhouette up to its minimum Z (the encoder's quantisation origin).
 * Sample the union of triangles, so winding, open meshes and overlapping
 * surfaces need no special treatment. Keep gaps between islands and holes.
 * The grid, scan work and output budget are shared across the whole job.
 */
export function estimatedSupports(parts) {
  if (parts.some(part => part.isSupport)) return [];
  const raised = parts.filter(({ origin, step }) => origin[2] > 0 && origin.every(Number.isFinite)
    && step.every(value => Number.isFinite(value) && value > 0));
  const size = Math.floor(384 / Math.sqrt(raised.length));
  if (!raised.length || size < 1) return [];
  const scale = 65535 / size;
  const mask = new Uint8Array(size * size);
  const meshes = [];
  let rowsLeft = 4000000;
  let quadsLeft = 25000;
  for (const { positions: p, indices, origin, step } of raised) {
    mask.fill(0);
    // Intersect each row centre with the long edge and one short edge.
    const cell = value => Math.ceil(value / scale - 0.5);
    const atY = (a, b, y) => p[a] + (p[b] - p[a]) * (y - p[a + 1]) / (p[b + 1] - p[a + 1]);
    for (let i = 0; i < indices.length; i += 3) {
      let a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
      if (p[a + 1] > p[b + 1]) [a, b] = [b, a];
      if (p[b + 1] > p[c + 1]) [b, c] = [c, b];
      if (p[a + 1] > p[b + 1]) [a, b] = [b, a];
      const end = cell(p[c + 1]);
      for (let row = cell(p[a + 1]); row < end; row += 1) {
        if (--rowsLeft < 0) return [];
        const y = (row + 0.5) * scale;
        const x1 = cell(atY(a, c, y));
        const x2 = cell(y < p[b + 1] ? atY(a, b, y) : atY(b, c, y));
        mask.fill(1, row * size + Math.min(x1, x2), row * size + Math.max(x1, x2));
      }
    }

    // One top strip per occupied run. Walls only on exposed edges, since
    // internal walls would accumulate opacity as the camera turns.
    const vertices = [];
    const faces = [];
    function quad(...corners) {
      const i = vertices.length / 3;
      vertices.push(...corners);
      faces.push(i, i + 1, i + 2, i, i + 2, i + 3);
    }
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size;) {
        if (!mask[y * size + x]) { x += 1; continue; }
        const start = x;
        while (x < size && mask[y * size + x]) {
          for (const direction of [-1, 1]) {
            if (mask[(y + direction) * size + x]) continue;
            if (--quadsLeft < 0) return [];
            const edge = direction < 0 ? y : y + 1;
            quad(x, edge, 0, x + 1, edge, 0, x + 1, edge, 1, x, edge, 1);
          }
          x += 1;
        }
        quadsLeft -= 3;
        if (quadsLeft < 0) return [];
        for (const edge of [start, x]) {
          quad(edge, y, 0, edge, y + 1, 0, edge, y + 1, 1, edge, y, 1);
        }
        quad(start, y, 1, x, y, 1, x, y + 1, 1, start, y + 1, 1);
      }
    }
    if (faces.length) meshes.push({
      positions: Uint16Array.from(vertices), indices: Uint32Array.from(faces),
      origin: [origin[0], origin[1], 0], step: [step[0] * scale, step[1] * scale, origin[2]],
    });
  }
  return meshes;
}

/**
 * The height the view turns about, so the parts sit in the middle of it.
 *
 * Looking down on a wide footprint, its near edge projects far larger than
 * the top of a narrow part, so aiming at the middle of the bounding box
 * leaves the drawing low in the frame. This is the height at which the
 * projected outline of the parts is balanced top to bottom, averaged over a
 * full turn so that an orbit keeps it there. Up to `samples` vertices are
 * used; the default view's elevation, field of view and distance.
 */
export function centreHeight(parts, bounds, { samples = 12000, turns = 8 } = {}) {
  const { min, max } = bounds;
  const extent = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 100;
  const total = parts.reduce((sum, part) => sum + part.positions.length / 3, 0);
  const stride = Math.max(1, Math.ceil(total / samples));
  const points = new Float64Array(Math.ceil(total / stride) * 3 + 3 * parts.length);
  let count = 0;
  for (const { positions, origin, step } of parts) {
    for (let i = 0; i < positions.length; i += 3 * stride) {
      for (let axis = 0; axis < 3; axis += 1) points[count + axis] = origin[axis] + positions[i + axis] * step[axis];
      count += 3;
    }
  }
  const middle = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2];
  const distance = extent * FRAME_DISTANCE;
  const [sinE, cosE] = [Math.sin(DEFAULT_VIEW.elevation), Math.cos(DEFAULT_VIEW.elevation)];
  // Top plus bottom of the outline on screen, summed over the turn: positive
  // when the drawing sits high.
  const balance = height => {
    let sum = 0;
    for (let turn = 0; turn < turns; turn += 1) {
      const azimuth = DEFAULT_VIEW.azimuth + (2 * Math.PI * turn) / turns;
      const [sinA, cosA] = [Math.sin(azimuth), Math.cos(azimuth)];
      const eye = [middle[0] + distance * cosE * cosA, middle[1] + distance * cosE * sinA, height + distance * sinE];
      let [low, high] = [Infinity, -Infinity];
      for (let i = 0; i < count; i += 3) {
        const [x, y, z] = [points[i] - eye[0], points[i + 1] - eye[1], points[i + 2] - eye[2]];
        const up = -sinE * cosA * x - sinE * sinA * y + cosE * z;
        const depth = -(cosE * cosA * x + cosE * sinA * y + sinE * z);
        const screen = up / depth;
        if (screen < low) low = screen;
        if (screen > high) high = screen;
      }
      sum += low + high;
    }
    return sum;
  };
  if (!count) return (min[2] + max[2]) / 2;
  // Raising the turning point lowers everything on screen, so bisect.
  let [below, above] = [min[2] - extent / 2, max[2] + extent / 2];
  for (let i = 0; i < 32; i += 1) {
    const height = (below + above) / 2;
    if (balance(height) > 0) below = height;
    else above = height;
  }
  return (below + above) / 2;
}

/**
 * @param {HTMLElement} container
 * @param {{onStatus?: (status: string, error?: unknown) => void, orbit?: boolean}} [options]
 */
export function createModelView(container, { onStatus = () => {}, orbit = true } = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'model-canvas';
  canvas.tabIndex = 0;
  container.append(canvas);

  let gl = null;
  let program = null;
  let uniforms = {};
  let meshes = [];
  let estimates = [];
  let estimateBuffers = [];
  let showSupports = false;
  let plate = null;
  let cap = null;
  let rankTexture = null;
  let geometry = null;
  let pyramid = null;
  let colors = null;
  let cutZ = 0;
  let capRank = 0;
  let frame = 0;
  let lost = false;
  const view = { ...DEFAULT_VIEW };
  const pointers = new Map();
  let pinch = null;
  let panMode = false;
  let centreZ = null;
  // Idle orbit: what holds it, and when the view was last touched.
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  let lastTouched = -Infinity;
  let hovering = false;
  let onScreen = true;
  let orbitFrame = 0;
  let orbitTimer = 0;
  let orbitClock = 0;

  function init() {
    gl = canvas.getContext('webgl2', { antialias: true, stencil: true, preserveDrawingBuffer: true });
    if (!gl) {
      onStatus('unsupported');
      return false;
    }
    try {
      program = link(gl, VERTEX, FRAGMENT);
    } catch (error) {
      gl = null;
      onStatus('failed', error);
      return false;
    }
    uniforms = {};
    for (const name of ['origin', 'step', 'mvp', 'pass', 'cutZ', 'thick', 'z0', 'levels', 'texWidth',
      'layerCount', 'levelRows', 'ranks', 'palette', 'ringColor', 'capColor', 'ghostColor', 'plateColor', 'supportColor']) {
      uniforms[name] = gl.getUniformLocation(program, name);
    }
    return true;
  }

  function upload() {
    if (!gl || !geometry) return;
    for (const mesh of meshes) release(mesh);
    for (const mesh of estimateBuffers) release(mesh);
    if (plate) release(plate);
    if (cap) release(cap);
    meshes = geometry.parts.map(part => ({
      ...buffers(part.positions, part.indices, part.origin, part.step),
      isSupport: part.isSupport,
    }));
    estimateBuffers = estimates.map(part => buffers(part.positions, part.indices, part.origin, part.step));
    const [plateX, plateY] = geometry.header.plate_mm || [geometry.header.bounds.max[0], geometry.header.bounds.max[1]];
    plate = buffers(new Uint16Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]), new Uint32Array([0, 1, 2, 0, 2, 3]),
      [0, 0, -0.05], [plateX, plateY, 1]);
    const { min, max } = geometry.header.bounds;
    cap = buffers(new Uint16Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]), new Uint32Array([0, 1, 2, 0, 2, 3]),
      [min[0] - 1, min[1] - 1, 0], [max[0] - min[0] + 2, max[1] - min[1] + 2, 1]);
    uploadRanks();
  }

  function buffers(positions, indices, origin, step) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vertexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
    const location = gl.getAttribLocation(program, 'q');
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 3, gl.UNSIGNED_SHORT, false, 0, 0);
    const indexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return { vao, vertexBuffer, indexBuffer, count: indices.length, origin, step };
  }

  function release(mesh) {
    gl.deleteVertexArray(mesh.vao);
    gl.deleteBuffer(mesh.vertexBuffer);
    gl.deleteBuffer(mesh.indexBuffer);
  }

  function uploadRanks() {
    if (!gl || !pyramid) return;
    if (!rankTexture) rankTexture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, rankTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, pyramid.width, pyramid.height, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, pyramid.data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  }

  function invalidate() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  function framing(width, height) {
    const { min, max } = geometry.header.bounds;
    const target = [
      (min[0] + max[0]) / 2 + view.panX,
      (min[1] + max[1]) / 2 + view.panY,
      (centreZ ?? (min[2] + max[2]) / 2) + view.panZ,
    ];
    const extent = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 100;
    // The field of view is fixed vertically, so a canvas narrower than this
    // would crop the build at its sides: the camera backs off in proportion
    // instead, keeping the framing a landscape stage gets.
    const aspect = width / Math.max(1, height);
    const narrow = Math.max(1, FIT_ASPECT / aspect);
    return { target, extent, distance: extent * FRAME_DISTANCE * narrow / view.zoom };
  }

  function camera(width, height) {
    const { target, extent, distance } = framing(width, height);
    const eye = [
      target[0] + distance * Math.cos(view.elevation) * Math.cos(view.azimuth),
      target[1] + distance * Math.cos(view.elevation) * Math.sin(view.azimuth),
      target[2] + distance * Math.sin(view.elevation),
    ];
    const near = Math.max(0.5, distance - extent * 1.5);
    return multiply(perspective(FIELD_OF_VIEW, width / Math.max(1, height), near, distance + extent * 2), lookAt(eye, target));
  }

  function draw() {
    frame = 0;
    if (!gl || lost || !geometry || !pyramid || !colors) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.useProgram(program);
    gl.uniformMatrix4fv(uniforms.mvp, false, camera(width, height));
    gl.uniform1f(uniforms.cutZ, cutZ);
    gl.uniform1f(uniforms.thick, geometry.thickness);
    gl.uniform1f(uniforms.z0, Number.isFinite(geometry.z[0]) ? geometry.z[0] : 0);
    gl.uniform1i(uniforms.levels, pyramid.levels);
    gl.uniform1i(uniforms.texWidth, pyramid.width);
    gl.uniform1i(uniforms.layerCount, pyramid.base.length);
    gl.uniform1iv(uniforms.levelRows, Int32Array.from({ length: 24 }, (_, k) => pyramid.levelRows[k] ?? 0));
    gl.uniform1i(uniforms.ranks, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, rankTexture);
    gl.uniform3fv(uniforms.palette, colors.palette.flat());
    gl.uniform3fv(uniforms.ringColor, colors.ring);
    gl.uniform3fv(uniforms.capColor, capRank > 0 ? colors.palette[capRank] : colors.ring);
    gl.uniform3fv(uniforms.ghostColor, colors.ghost);
    gl.uniform3fv(uniforms.plateColor, colors.plate);
    gl.uniform3fv(uniforms.supportColor, colors.support);

    gl.clearColor(...colors.background, 1);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);

    drawMesh(plate, 4);
    for (const mesh of meshes) {
      if (!mesh.isSupport) drawMesh(mesh, 0);
      else if (showSupports) drawMesh(mesh, 5);
    }

    // Stencil: back faces minus front faces of the part below the cut.
    gl.colorMask(false, false, false, false);
    gl.depthMask(false);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilFunc(gl.ALWAYS, 0, 0xff);
    gl.stencilOpSeparate(gl.BACK, gl.KEEP, gl.KEEP, gl.INCR_WRAP);
    gl.stencilOpSeparate(gl.FRONT, gl.KEEP, gl.KEEP, gl.DECR_WRAP);
    for (const mesh of meshes) if (!mesh.isSupport) drawMesh(mesh, 1);
    gl.colorMask(true, true, true, true);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
    gl.stencilFunc(gl.NOTEQUAL, 0, 0xff);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    drawMesh(cap, 3);
    gl.disable(gl.STENCIL_TEST);

    // What is still to be printed, faint, behind and above the cut.
    gl.enable(gl.BLEND);
    // Keep the cleared canvas opaque. Blending alpha a second time lets
    // the page background wash out overlapping ghosts in the light theme.
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
    gl.depthMask(false);
    if (showSupports) {
      for (const mesh of estimateBuffers) {
        if (cutZ > 0) drawMesh(mesh, 6);
        if (cutZ < mesh.step[2]) drawMesh(mesh, 2);
      }
    }
    for (const mesh of meshes) if (!mesh.isSupport || showSupports) drawMesh(mesh, 2);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    canvas.dataset.drawn = String(Number(canvas.dataset.drawn || 0) + 1);
  }

  function drawMesh(mesh, pass) {
    gl.uniform1i(uniforms.pass, pass);
    gl.uniform3fv(uniforms.origin, mesh.origin);
    gl.uniform3fv(uniforms.step, mesh.step);
    gl.bindVertexArray(mesh.vao);
    gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_INT, 0);
    gl.bindVertexArray(null);
  }

  // ---------- interaction ----------

  // A left drag turns the view; the right or middle button, Shift, or pan
  // mode moves it instead. Two fingers pinch to zoom and pan with their
  // midpoint, as a map does.
  canvas.addEventListener('pointerdown', event => {
    const pan = panMode || event.button === 1 || event.button === 2 || event.shiftKey;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, pan });
    touched();
    // A pointer the browser has already let go of cannot be captured; the
    // gesture still works while it stays over the canvas.
    try { canvas.setPointerCapture?.(event.pointerId); } catch { /* released */ }
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y), zoom: view.zoom, mid: midpoint(a, b) };
    }
  });
  canvas.addEventListener('pointermove', event => {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    const current = { x: event.clientX, y: event.clientY, pan: previous.pan };
    pointers.set(event.pointerId, current);
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const mid = midpoint(a, b);
      panView(mid.x - pinch.mid.x, mid.y - pinch.mid.y);
      pinch.mid = mid;
      setZoom(pinch.zoom * Math.hypot(a.x - b.x, a.y - b.y) / Math.max(1, pinch.distance));
      return;
    }
    if (current.pan || event.shiftKey) {
      panView(current.x - previous.x, current.y - previous.y);
      return;
    }
    view.azimuth -= (current.x - previous.x) * 0.008;
    // A finger's vertical travel scrolls the page (touch-action: pan-y), so
    // only a mouse or pen tilts the view.
    if (event.pointerType !== 'touch') {
      view.elevation = Math.max(-0.15, Math.min(1.5, view.elevation + (current.y - previous.y) * 0.008));
    }
    invalidate();
  });
  const release_ = event => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinch = null;
    touched();
  };
  // A mouse over the view holds the orbit, so what it points at stays put.
  canvas.addEventListener('pointerenter', event => {
    if (event.pointerType === 'touch') return;
    hovering = true;
    scheduleOrbit();
  });
  canvas.addEventListener('pointerleave', event => {
    if (event.pointerType === 'touch' || !hovering) return;
    hovering = false;
    touched();
  });
  canvas.addEventListener('pointerup', release_);
  canvas.addEventListener('pointercancel', release_);
  // A plain wheel keeps scrolling the page; Ctrl+wheel (and a trackpad pinch,
  // which browsers report as one) zooms.
  canvas.addEventListener('wheel', event => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    touched();
    setZoom(view.zoom * Math.exp(-event.deltaY * 0.002));
  }, { passive: false });
  canvas.addEventListener('dblclick', () => resetView());
  // The right button pans, so it opens no menu here; the middle one starts no
  // autoscroll.
  canvas.addEventListener('contextmenu', event => event.preventDefault());
  canvas.addEventListener('mousedown', event => { if (event.button === 1) event.preventDefault(); });
  canvas.addEventListener('keydown', event => {
    const turns = { ArrowLeft: [0.12, 0], ArrowRight: [-0.12, 0], ArrowUp: [0, 0.08], ArrowDown: [0, -0.08] };
    const shifts = { ArrowLeft: [-40, 0], ArrowRight: [40, 0], ArrowUp: [0, -40], ArrowDown: [0, 40] };
    if (event.shiftKey && shifts[event.key]) panView(...shifts[event.key]);
    else if (turns[event.key]) {
      view.azimuth += turns[event.key][0];
      view.elevation = Math.max(-0.15, Math.min(1.5, view.elevation + turns[event.key][1]));
    } else if (event.key === '+' || event.key === '=') setZoom(view.zoom * 1.25);
    else if (event.key === '-') setZoom(view.zoom / 1.25);
    else if (event.key === '0') resetView();
    else return;
    // The page steps layers on the same keys; while the view has focus they turn it.
    event.preventDefault();
    event.stopPropagation();
    touched();
    invalidate();
  });
  canvas.addEventListener('webglcontextlost', event => {
    event.preventDefault();
    lost = true;
    onStatus('lost');
  });
  canvas.addEventListener('webglcontextrestored', () => {
    lost = false;
    meshes = [];
    estimateBuffers = [];
    plate = cap = rankTexture = null;
    if (init()) {
      upload();
      onStatus('ready');
      invalidate();
    }
    scheduleOrbit();
  });
  const resize = new ResizeObserver(() => invalidate());
  resize.observe(canvas);
  // Off screen or in a hidden tab, the orbit stops drawing.
  const visibility = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(entries => {
      onScreen = entries[entries.length - 1].isIntersecting;
      scheduleOrbit();
    })
    : null;
  visibility?.observe(canvas);
  document.addEventListener('visibilitychange', scheduleOrbit);
  reducedMotion?.addEventListener?.('change', scheduleOrbit);

  function orbitHeld() {
    return !orbit || reducedMotion?.matches || document.hidden || !onScreen || hovering || pointers.size > 0
      || lost || !gl || !geometry || !pyramid || !colors;
  }

  function showOrbit(running) {
    const state = running ? 'running' : 'paused';
    if (canvas.dataset.orbit !== state) canvas.dataset.orbit = state;
  }

  /** Start the orbit now if nothing holds it, or when the idle wait ends. */
  function scheduleOrbit() {
    clearTimeout(orbitTimer);
    orbitTimer = 0;
    if (orbitFrame) return;
    if (orbitHeld()) {
      showOrbit(false);
      return;
    }
    const wait = lastTouched + ORBIT_IDLE_MS - performance.now();
    if (wait > 0) {
      showOrbit(false);
      orbitTimer = setTimeout(scheduleOrbit, wait);
      return;
    }
    orbitClock = 0;
    showOrbit(true);
    orbitFrame = requestAnimationFrame(orbitStep);
  }

  function orbitStep(now) {
    orbitFrame = 0;
    if (orbitHeld() || now - lastTouched < ORBIT_IDLE_MS) {
      scheduleOrbit();
      return;
    }
    if (!orbitClock) orbitClock = now;
    else if (now - orbitClock >= ORBIT_FRAME_MS) {
      // A frame the browser held back (a busy or background tab) does not
      // jump the turn.
      view.azimuth -= ORBIT_RATE * Math.min(now - orbitClock, 200) / 1000;
      orbitClock = now;
      invalidate();
    }
    orbitFrame = requestAnimationFrame(orbitStep);
  }

  /** A hand on the view: the orbit stops, and waits for it to be idle again. */
  function touched() {
    lastTouched = performance.now();
    cancelAnimationFrame(orbitFrame);
    orbitFrame = 0;
    scheduleOrbit();
  }

  function setZoom(zoom) {
    view.zoom = Math.max(0.4, Math.min(12, zoom));
    invalidate();
  }

  function resetView() {
    Object.assign(view, DEFAULT_VIEW);
    touched();
    invalidate();
  }

  /**
   * Move the view by a drag of dx, dy CSS pixels: the model follows the
   * pointer, a pixel for a pixel at the depth the camera turns about. That
   * point stays inside the build's bounding sphere, so the middle of the view
   * is always on the build: zoomed in, any corner of it can be brought to the
   * middle; zoomed out, the build cannot be pushed off screen.
   */
  function panView(dx, dy) {
    if (!geometry || (!dx && !dy)) return;
    const height = Math.max(1, canvas.clientHeight);
    const { extent, distance } = framing(Math.max(1, canvas.clientWidth), height);
    const scale = 2 * distance * Math.tan(FIELD_OF_VIEW / 2) / height;
    const [sinA, cosA] = [Math.sin(view.azimuth), Math.cos(view.azimuth)];
    const [sinE, cosE] = [Math.sin(view.elevation), Math.cos(view.elevation)];
    // The screen's right and up, as lookAt builds them from the eye's direction.
    const right = [-sinA, cosA, 0];
    const up = [-sinE * cosA, -sinE * sinA, cosE];
    let offset = [view.panX, view.panY, view.panZ].map((value, axis) => value - right[axis] * dx * scale + up[axis] * dy * scale);
    const length = Math.hypot(...offset);
    if (length > extent / 2) offset = offset.map(value => value * extent / 2 / length);
    [view.panX, view.panY, view.panZ] = offset;
    invalidate();
  }

  function setPanMode(on) {
    panMode = Boolean(on);
    canvas.classList.toggle('is-pan-mode', panMode);
    touched();
    return panMode;
  }

  const supported = init();

  return {
    supported,
    canvas,
    setGeometry(next, footprints = []) {
      geometry = next;
      estimates = footprints;
      centreZ = centreHeight(next.parts.filter(part => !part.isSupport), next.header.bounds);
      upload();
      invalidate();
      scheduleOrbit();
    },
    setShowSupports(show) {
      if (show === showSupports) return;
      showSupports = show;
      touched();
      invalidate();
    },
    setRanks(next) {
      // Every poll re-derives the ranks; most polls change none of them, and
      // re-uploading the texture and redrawing for that is wasted work.
      if (pyramid && next.width === pyramid.width && next.height === pyramid.height
        && next.levels === pyramid.levels && sameBytes(next.data, pyramid.data)) return;
      pyramid = next;
      uploadRanks();
      invalidate();
      scheduleOrbit();
    },
    /** The 1-based layer to cut at, its height in mm, and its own rank. */
    setCut(height, rank) {
      if (height === cutZ && rank === capRank) return;
      cutZ = height;
      capRank = rank;
      invalidate();
    },
    setColors(next) {
      colors = next;
      invalidate();
      scheduleOrbit();
    },
    zoomBy(factor) {
      touched();
      setZoom(view.zoom * factor);
    },
    panBy(dx, dy) {
      touched();
      panView(dx, dy);
    },
    setPanMode,
    get panMode() { return panMode; },
    resetView,
    destroy() {
      orbit = false;
      cancelAnimationFrame(orbitFrame);
      clearTimeout(orbitTimer);
      resize.disconnect();
      visibility?.disconnect();
      document.removeEventListener('visibilitychange', scheduleOrbit);
      reducedMotion?.removeEventListener?.('change', scheduleOrbit);
      canvas.remove();
    },
  };
}

function midpoint(a, b) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function link(gl, vertexSource, fragmentSource) {
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) || 'shader failed');
    return shader;
  };
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl.VERTEX_SHADER, vertexSource));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragmentSource));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || 'link failed');
  return program;
}

function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  const range = 1 / (near - far);
  return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * range, -1, 0, 0, 2 * far * near * range, 0];
}

function lookAt(eye, target) {
  const subtract = (a, b) => a.map((value, index) => value - b[index]);
  const normalize = a => { const length = Math.hypot(...a) || 1; return a.map(value => value / length); };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const z = normalize(subtract(eye, target));
  const x = normalize(cross([0, 0, 1], z));
  const y = cross(z, x);
  return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1];
}

function multiply(a, b) {
  const out = new Float32Array(16);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row] * b[column * 4 + k];
      out[column * 4 + row] = sum;
    }
  }
  return out;
}
