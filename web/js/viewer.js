// 実メッシュの WebGL ビューア（依存なし）。試作 01 のレンダラを引き継ぎ、
// 透視投影・ピンチズーム・折り目つき法線・造形プレートの目安表示・コンテキスト復帰を足している。

const VERTEX = `
attribute vec3 pos;
attribute vec3 normal;
uniform vec3 center;
uniform float yaw, pitch, dist, focal, aspect, near, far;
varying vec3 n;
vec3 rot(vec3 v) {
  float a = cos(yaw), b = sin(yaw), d = cos(pitch), e = sin(pitch);
  vec3 q = vec3(a * v.x - b * v.y, b * v.x + a * v.y, v.z);
  // 視点座標は x: 右 / y: 上 / z: 手前。正面 (-Y 側) から見て pitch ぶん上から見下ろす。
  return vec3(q.x, d * q.z + e * q.y, e * q.z - d * q.y);
}
void main() {
  vec3 q = rot(pos - center);
  float z = q.z - dist;
  gl_Position = vec4(focal / aspect * q.x, focal * q.y, (far + near) / (near - far) * z + 2.0 * far * near / (near - far), -z);
  n = rot(normal);
}`;

const FRAGMENT = `
precision mediump float;
varying vec3 n;
uniform vec3 color;
uniform float lit;
void main() {
  vec3 a = normalize(n);
  float l = 0.42 + 0.46 * max(0.0, dot(a, normalize(vec3(-0.5, 0.7, 1.0)))) + 0.14 * max(0.0, dot(a, normalize(vec3(0.8, 0.2, 0.5))));
  gl_FragColor = vec4(color * mix(1.0, l, lit), 1.0);
}`;

const BACKGROUND = [0.910, 0.898, 0.855];
const FOV = 32 * Math.PI / 180;
const CREASE_COS = Math.cos(50 * Math.PI / 180);

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
}

/**
 * 面ごとに頂点を展開し、折り目角より浅い隣接面だけを平均した法線を作る。
 * なめらかな曲面はなめらかに、縁や底の角ははっきり見える。
 */
export function meshToBuffers(mesh) {
  const F = mesh.f.length;
  const raw = new Float32Array(F * 3); // 面積で重み付けされた面法線
  const unit = new Float32Array(F * 3);
  const degree = new Uint32Array(mesh.v.length + 1);
  for (let i = 0; i < F; i++) {
    const [a, b, c] = mesh.f[i];
    const A = mesh.v[a], B = mesh.v[b], C = mesh.v[c];
    const ux = B[0] - A[0], uy = B[1] - A[1], uz = B[2] - A[2];
    const vx = C[0] - A[0], vy = C[1] - A[1], vz = C[2] - A[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    raw.set([nx, ny, nz], i * 3);
    unit.set([nx / l, ny / l, nz / l], i * 3);
    degree[a + 1]++; degree[b + 1]++; degree[c + 1]++;
  }
  for (let i = 0; i < mesh.v.length; i++) degree[i + 1] += degree[i];
  const fill = degree.slice(0, mesh.v.length);
  const adjacent = new Uint32Array(F * 3);
  for (let i = 0; i < F; i++) for (const v of mesh.f[i]) adjacent[fill[v]++] = i;

  const positions = new Float32Array(F * 9);
  const normals = new Float32Array(F * 9);
  for (let i = 0; i < F; i++) {
    const fx = unit[i * 3], fy = unit[i * 3 + 1], fz = unit[i * 3 + 2];
    for (let k = 0; k < 3; k++) {
      const v = mesh.f[i][k];
      let nx = 0, ny = 0, nz = 0;
      for (let j = degree[v]; j < degree[v + 1]; j++) {
        const g = adjacent[j] * 3;
        if (fx * unit[g] + fy * unit[g + 1] + fz * unit[g + 2] >= CREASE_COS) { nx += raw[g]; ny += raw[g + 1]; nz += raw[g + 2]; }
      }
      const l = Math.hypot(nx, ny, nz) || 1;
      const o = i * 9 + k * 3;
      positions.set(mesh.v[v], o);
      normals.set([nx / l, ny / l, nz / l], o);
    }
  }
  return { positions, normals, count: F * 3 };
}

function plateLines(size) {
  const [w, d] = size;
  const lines = [];
  const step = 32;
  for (let x = -w / 2; x <= w / 2 + 1e-6; x += step) lines.push(x, -d / 2, 0, x, d / 2, 0);
  for (let y = -d / 2; y <= d / 2 + 1e-6; y += step) lines.push(-w / 2, y, 0, w / 2, y, 0);
  return new Float32Array(lines);
}

export function createViewer(canvas, { onUnavailable = () => {} } = {}) {
  const DEFAULT_VIEW = { yaw: 0.6, pitch: 0.5, zoom: 1 };
  const view = { ...DEFAULT_VIEW };
  let gl = null;
  let program = null;
  let uniforms = {};
  let attributes = {};
  let buffers = null;
  let current = null; // { data, color, center, radius }
  let plate = plateLines([256, 256]);
  let pending = false;

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    return shader;
  }

  function init() {
    gl = canvas.getContext('webgl', { antialias: true, alpha: false });
    if (!gl) { onUnavailable(); return false; }
    program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    uniforms = {};
    for (const name of ['center', 'yaw', 'pitch', 'dist', 'focal', 'aspect', 'near', 'far', 'color', 'lit']) uniforms[name] = gl.getUniformLocation(program, name);
    attributes = { pos: gl.getAttribLocation(program, 'pos'), normal: gl.getAttribLocation(program, 'normal') };
    buffers = { pos: gl.createBuffer(), normal: gl.createBuffer(), plate: gl.createBuffer() };
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE); // メッシュは閉じていて外向きなので、裏面は描かない
    upload();
    return true;
  }

  function upload() {
    if (!gl) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.plate);
    gl.bufferData(gl.ARRAY_BUFFER, plate, gl.STATIC_DRAW);
    if (!current) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.pos);
    gl.bufferData(gl.ARRAY_BUFFER, current.data.positions, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.normal);
    gl.bufferData(gl.ARRAY_BUFFER, current.data.normals, gl.DYNAMIC_DRAW);
  }

  function draw() {
    if (!gl || gl.isContextLost()) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(canvas.clientWidth * ratio));
    const h = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.clearColor(...BACKGROUND, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!current) return;

    const aspect = w / h;
    const half = Math.min(FOV / 2, Math.atan(Math.tan(FOV / 2) * aspect)); // 縦長画面では横の画角が狭い
    const dist = current.radius / Math.sin(half) * 1.08 / view.zoom;
    gl.uniform3fv(uniforms.center, current.center);
    gl.uniform1f(uniforms.yaw, view.yaw);
    gl.uniform1f(uniforms.pitch, view.pitch);
    gl.uniform1f(uniforms.dist, dist);
    gl.uniform1f(uniforms.focal, 1 / Math.tan(FOV / 2));
    gl.uniform1f(uniforms.aspect, aspect);
    gl.uniform1f(uniforms.near, Math.max(1, dist - current.radius * 4));
    gl.uniform1f(uniforms.far, dist + current.radius * 8);

    // 造形プレートの目安（32mm 方眼）
    gl.disableVertexAttribArray(attributes.normal);
    gl.vertexAttrib3f(attributes.normal, 0, 0, 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.plate);
    gl.enableVertexAttribArray(attributes.pos);
    gl.vertexAttribPointer(attributes.pos, 3, gl.FLOAT, false, 0, 0);
    gl.uniform3f(uniforms.color, 0.80, 0.79, 0.74);
    gl.uniform1f(uniforms.lit, 0);
    gl.drawArrays(gl.LINES, 0, plate.length / 3);

    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.pos);
    gl.vertexAttribPointer(attributes.pos, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.normal);
    gl.enableVertexAttribArray(attributes.normal);
    gl.vertexAttribPointer(attributes.normal, 3, gl.FLOAT, false, 0, 0);
    gl.uniform3fv(uniforms.color, current.color);
    gl.uniform1f(uniforms.lit, 1);
    gl.drawArrays(gl.TRIANGLES, 0, current.data.count);
  }

  function requestDraw() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; draw(); });
  }

  // --- 操作: 1 本指で回転、2 本指でピンチズーム、ホイールでズーム、ダブルタップで視点リセット ---
  const pointers = new Map();
  let pinch = 0;
  const clampView = () => {
    view.pitch = Math.max(-0.6, Math.min(1.5, view.pitch));
    view.zoom = Math.max(0.5, Math.min(4, view.zoom));
  };
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    pinch = 0;
  });
  canvas.addEventListener('pointermove', (e) => {
    const last = pointers.get(e.pointerId);
    if (!last) return;
    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    if (pointers.size === 1) {
      view.yaw += (e.clientX - last[0]) * 0.01;
      view.pitch += (e.clientY - last[1]) * 0.008;
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const distance = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (pinch) view.zoom *= distance / pinch;
      pinch = distance;
    }
    clampView();
    requestDraw();
  });
  const release = (e) => { pointers.delete(e.pointerId); pinch = 0; };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    view.zoom *= Math.exp(-e.deltaY * 0.0015);
    clampView();
    requestDraw();
  }, { passive: false });
  canvas.addEventListener('dblclick', () => resetView());
  canvas.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: [-0.15, 0], ArrowRight: [0.15, 0], ArrowUp: [0, -0.1], ArrowDown: [0, 0.1] }[e.key];
    if (!step) return;
    e.preventDefault();
    view.yaw += step[0];
    view.pitch += step[1];
    clampView();
    requestDraw();
  });
  // iOS ではバックグラウンド復帰時にコンテキストが失われることがある。
  canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => { if (init()) requestDraw(); });
  new ResizeObserver(requestDraw).observe(canvas);

  function resetView() {
    Object.assign(view, DEFAULT_VIEW);
    requestDraw();
  }

  let available = false;
  try { available = init(); } catch (error) { console.error(error); onUnavailable(); }

  return {
    available,
    resetView,
    setPlate(size) {
      plate = plateLines(size);
      upload();
      requestDraw();
    },
    setMesh(mesh, colorHex) {
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (const p of mesh.v) for (let i = 0; i < 3; i++) { if (p[i] < min[i]) min[i] = p[i]; if (p[i] > max[i]) max[i] = p[i]; }
      const center = min.map((x, i) => (x + max[i]) / 2);
      const radius = Math.hypot(...max.map((x, i) => x - min[i])) / 2;
      current = { data: meshToBuffers(mesh), color: hexToRgb(colorHex), center, radius };
      upload();
      requestDraw();
    },
    setColor(colorHex) {
      if (!current) return;
      current.color = hexToRgb(colorHex);
      requestDraw();
    },
    /** テスト・診断用: いま描いた画像のうち背景でない画素数と、画像全体のチェックサムを返す。 */
    probe() {
      if (!gl) return null;
      draw();
      const { width, height } = canvas;
      const pixels = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      const bg = BACKGROUND.map((c) => Math.round(c * 255));
      let covered = 0;
      let checksum = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (Math.abs(pixels[i] - bg[0]) + Math.abs(pixels[i + 1] - bg[1]) + Math.abs(pixels[i + 2] - bg[2]) > 24) covered++;
        checksum = (checksum * 31 + pixels[i] + pixels[i + 1] * 3 + pixels[i + 2] * 7) >>> 0;
      }
      return { width, height, covered, coverage: covered / (width * height), checksum, triangles: current ? current.data.count / 3 : 0, view: { ...view } };
    },
  };
}
