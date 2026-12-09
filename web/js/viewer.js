// 実メッシュの WebGL ビューア（依存なし）。試作 01 のレンダラを引き継ぎ、
// 透視投影・ピンチズーム・折り目つき法線・接地影・コンテキスト復帰を足している。
// 表示するのは常に実際のメッシュで、画像やレンダリング済みの絵に差し替えることはない。

const VERTEX = `
attribute vec3 pos;
attribute vec3 normal;
uniform vec3 center;
uniform vec2 foot;
uniform float yaw, pitch, dist, focal, aspect, near, far, shift;
varying vec3 n;
varying vec3 wn;
varying vec3 vp;
varying vec3 lp;
varying vec2 uv;
vec3 rot(vec3 v) {
  float a = cos(yaw), b = sin(yaw), d = cos(pitch), e = sin(pitch);
  vec3 q = vec3(a * v.x - b * v.y, b * v.x + a * v.y, v.z);
  // 視点座標は x: 右 / y: 上 / z: 手前。正面 (-Y 側) から見て pitch ぶん上から見下ろす。
  return vec3(q.x, d * q.z + e * q.y, e * q.z - d * q.y);
}
void main() {
  vec3 q = rot(pos - center);
  float z = q.z - dist;
  gl_Position = vec4(focal / aspect * q.x, focal * q.y - shift * z, (far + near) / (near - far) * z + 2.0 * far * near / (near - far), -z);
  n = rot(normal);
  wn = normal;
  vp = vec3(q.x, q.y, z);
  lp = pos - center;
  uv = (pos.xy - center.xy) / foot;
}`;

// mode 0: 単色の線（技術表示の方眼） / 1: メッシュ / 2: 接地影
// メッシュは線形空間で計算する: 上からの環境光（空と床の照り返し）+ 左上のキーライト + 弱い補助光。
// つや消しの樹脂を想定し、ハイライトはごく弱くしている。
// 器の内側は、縁からの深さと開口の広さに応じて暗くする（環境光の遮蔽の近似。形状そのものは変えない）。
const FRAGMENT = `
precision mediump float;
varying vec3 n;
varying vec3 wn;
varying vec3 vp;
varying vec3 lp;
varying vec2 uv;
uniform vec3 color;
uniform vec3 ext;
uniform float mode, power, fade;
void main() {
  if (mode < 0.5) { gl_FragColor = vec4(color, 1.0); return; }
  if (mode > 1.5) {
    // 底面の輪郭（円〜角丸四角）からの距離。1.0 が輪郭。
    float d = pow(pow(abs(uv.x), power) + pow(abs(uv.y), power), 1.0 / power);
    float a = (0.035 * (1.0 - smoothstep(0.8, 1.45, d)) + 0.1 * (1.0 - smoothstep(0.9, 1.08, d))) * fade;
    gl_FragColor = vec4(color, a);
    return;
  }
  vec3 N = normalize(n);
  vec3 V = normalize(-vp);
  vec3 W = normalize(wn);
  vec3 base = pow(color, vec3(2.2));
  // 内側を向いた壁と、縁より下にある上向きの面（内底）を「内側」とみなす。
  float inward = clamp(-dot(normalize(W.xy + 1e-4), normalize(lp.xy + 1e-4)), 0.0, 1.0) * (1.0 - abs(W.z));
  float floorIn = smoothstep(0.5, 0.9, W.z) * (1.0 - step(ext.z * 0.97, lp.z));
  float inside = max(inward, floorIn);
  float depth = (ext.z - lp.z) / min(ext.x, ext.y);
  float ao = mix(1.0, max(0.8, 1.0 / (1.0 + 0.2 * depth)), inside);
  // 外側は床に近いほどわずかに暗くする（接地感）。
  ao *= mix(mix(0.84, 1.0, smoothstep(0.0, 0.2, (lp.z + ext.z) / (2.0 * ext.z))), 1.0, inside);
  vec3 ambient = mix(vec3(0.235), vec3(0.44), W.z * 0.5 + 0.5);
  vec3 key = normalize(vec3(-0.52, 0.6, 0.6));
  vec3 fill = normalize(vec3(0.8, 0.1, 0.45));
  // 面光源のように回り込ませ（半ランバート寄り）、明暗の境目をやわらかくする。内側は壁どうしの照り返しでさらに均す。
  float kd = max(0.0, (dot(N, key) + 0.18) / 1.18);
  kd = mix(kd, 0.5, inside * 0.2);
  // 縁の上面は、上からの光を受けて細く明るく見える。
  float lip = smoothstep(0.5, 0.9, W.z) * step(ext.z * 0.97, lp.z);
  float fd = max(0.0, dot(N, fill));
  float spec = pow(max(0.0, dot(N, normalize(key + V))), 22.0) * 0.045;
  // 器の内側は、壁どうしの照り返しで外側より少し明るく見える（淡い色ほど強い）。
  float bounce = inside * 0.2 * dot(base, vec3(0.3333));
  vec3 lin = base * (ambient * ao + bounce + lip * 0.45 + kd * 0.71 * mix(1.0, ao, 0.5) + fd * 0.02 * ao) + spec * ao;
  gl_FragColor = vec4(pow(lin, vec3(1.0 / 2.2)), 1.0);
}`;

// 背景は描かない（透明）。キャンバスの地は CSS のグラデーション（.stage）で、メッシュと影だけを重ねる。
// 光・影・方眼は無彩色（モデルの色を光の色みで変えない。DESIGN.md v3）。
const SHADOW = [0.16, 0.16, 0.16];
const GRID = [0.76, 0.76, 0.76];
const FOV = 30 * Math.PI / 180;
const CREASE_COS = Math.cos(50 * Math.PI / 180);
// モデルの外接円柱を収める枠。幅はキャンバス幅に対する割合、縦は重ねた文字や操作を除いた領域で決める。
// 値は CSS（.stage の --fit-width / --fit-top / --fit-bottom）から読むので、画面の状態ごとに CSS だけで変えられる。
const FIT_WIDTH = 0.68;
const FIT_HEIGHT = 0.94; // 縦の領域のうちモデルが占めてよい割合（残りが余白）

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

/**
 * 底面の輪郭を「超楕円」で近似する。底面の頂点が外接長方形の角にどれだけ近いかから指数を決める
 * （円なら 2、角ばるほど大きい）。接地影の形にだけ使う。
 */
function footprint(mesh, min, max) {
  const cx = (min[0] + max[0]) / 2;
  const cy = (min[1] + max[1]) / 2;
  const hx = Math.max(1e-3, (max[0] - min[0]) / 2);
  const hy = Math.max(1e-3, (max[1] - min[1]) / 2);
  let reach = 0;
  let bx = 1e-3;
  let by = 1e-3;
  for (const p of mesh.v) {
    if (p[2] > min[2] + 0.01) continue;
    bx = Math.max(bx, Math.abs(p[0] - cx));
    by = Math.max(by, Math.abs(p[1] - cy));
  }
  for (const p of mesh.v) {
    if (p[2] > min[2] + 0.01) continue;
    reach = Math.max(reach, Math.hypot((p[0] - cx) / bx, (p[1] - cy) / by) / Math.SQRT2);
  }
  const power = reach > 0 && reach < 1 ? Math.max(2, Math.min(8, -1 / Math.log2(reach))) : 2;
  return { half: [hx, hy], power, z: min[2] };
}

/** @param {(view: {yaw: number, pitch: number, zoom: number}) => void} [options.onView] 倍率が変わったときに呼ぶ */
export function createViewer(canvas, { onUnavailable = () => {}, onView = () => {} } = {}) {
  const DEFAULT_VIEW = { yaw: 0.62, pitch: 0.4, zoom: 1 };
  const view = { ...DEFAULT_VIEW };
  let technical = false; // 造形範囲の方眼を出す「技術表示」。既定は切。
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
    gl = canvas.getContext('webgl', { antialias: true, alpha: true, premultipliedAlpha: true });
    if (!gl) { onUnavailable(); return false; }
    program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    uniforms = {};
    for (const name of ['center', 'foot', 'yaw', 'pitch', 'dist', 'focal', 'aspect', 'near', 'far', 'shift', 'color', 'ext', 'mode', 'power', 'fade']) uniforms[name] = gl.getUniformLocation(program, name);
    attributes = { pos: gl.getAttribLocation(program, 'pos'), normal: gl.getAttribLocation(program, 'normal') };
    buffers = { pos: gl.createBuffer(), normal: gl.createBuffer(), plate: gl.createBuffer(), shadow: gl.createBuffer() };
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
    // 接地影を描く床の四角形（底面の高さ、外形の 2.2 倍）。上から見て反時計回り。
    const [cx, cy] = current.center;
    const { half: [hx, hy], z } = current.foot;
    const [sx, sy] = [hx * 2.2, hy * 2.2];
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.shadow);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      cx - sx, cy - sy, z, cx + sx, cy - sy, z, cx + sx, cy + sy, z,
      cx - sx, cy - sy, z, cx + sx, cy + sy, z, cx - sx, cy + sy, z,
    ]), gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.pos);
    gl.bufferData(gl.ARRAY_BUFFER, current.data.positions, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.normal);
    gl.bufferData(gl.ARRAY_BUFFER, current.data.normals, gl.DYNAMIC_DRAW);
  }

  /** @param {boolean} objectOnly 影と方眼を省いてメッシュだけを描く（probe 用） */
  function draw(objectOnly = false) {
    if (!gl || gl.isContextLost()) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 3);
    const w = Math.max(1, Math.round(canvas.clientWidth * ratio));
    const h = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!current) return;

    const aspect = w / h;
    // モデル全体が収まる距離を決める。中心軸まわりの外接円柱で測るので、
    // 水平に回しても大きさが変わらず、平たい形（トレー・受け皿）も小さくなりすぎない。
    const style = getComputedStyle(canvas);
    const css = (name, fallback) => { const v = parseFloat(style.getPropertyValue(name)); return Number.isFinite(v) ? v : fallback; };
    const cssHeight = Math.max(1, canvas.clientHeight);
    const top = css('--fit-top', 0);
    const bottom = css('--fit-bottom', 0);
    const fitWidth = css('--fit-width', FIT_WIDTH);
    const room = Math.max(0.25, (cssHeight - top - bottom) / cssHeight) * FIT_HEIGHT; // 縦に使える割合
    const focal = 1 / Math.tan(FOV / 2);
    const cp = Math.cos(view.pitch);
    const sp = Math.sin(view.pitch);
    const corners = []; // 視点座標 [x, y, z]（z は手前が正）
    for (const z of [-current.ext[2], current.ext[2]]) {
      for (const y of [-current.reach, current.reach]) corners.push([0, cp * z + sp * y, sp * z - cp * y]);
      corners.push([current.reach, cp * z, sp * z]);
    }
    // 見かけの上下の範囲（NDC）。透視投影では手前と奥で偏るので、距離ごとに測り直す。
    const span = (d) => {
      let low = Infinity;
      let high = -Infinity;
      for (const [, y, z] of corners) {
        const v = focal * y / (d - z);
        low = Math.min(low, v);
        high = Math.max(high, v);
      }
      return [low, high];
    };
    let fit = 0;
    let front = 0;
    for (const [x, , z] of corners) {
      fit = Math.max(fit, z + focal / aspect * x / fitWidth);
      front = Math.max(front, z);
    }
    fit = Math.max(fit, front + 1);
    const tall = (d) => { const [low, high] = span(d); return (high - low) / 2 > room; };
    if (tall(fit)) {
      // 幅で決めた距離では縦に収まらないときだけ、収まる距離まで下がる（二分法）。
      let near = fit;
      let far = fit * 2;
      while (tall(far) && far < fit * 64) far *= 2;
      for (let i = 0; i < 24; i++) { const mid = (near + far) / 2; if (tall(mid)) near = mid; else far = mid; }
      fit = far;
    }
    const dist = Math.max(fit / view.zoom, front + 1);
    const [low, high] = span(dist);
    // 見かけの中心を、文字や操作を除いた領域の中央へ寄せる。
    const shift = -(low + high) / 2 + (bottom - top) / cssHeight;
    gl.uniform3fv(uniforms.center, current.center);
    gl.uniform2fv(uniforms.foot, current.foot.half);
    gl.uniform1f(uniforms.yaw, view.yaw);
    gl.uniform1f(uniforms.pitch, view.pitch);
    gl.uniform1f(uniforms.dist, dist);
    gl.uniform1f(uniforms.focal, focal);
    gl.uniform1f(uniforms.shift, shift);
    gl.uniform1f(uniforms.aspect, aspect);
    gl.uniform1f(uniforms.near, Math.max(1, dist - current.radius * 4));
    gl.uniform1f(uniforms.far, dist + current.radius * 8);

    gl.disableVertexAttribArray(attributes.normal);
    gl.vertexAttrib3f(attributes.normal, 0, 0, 1);
    gl.enableVertexAttribArray(attributes.pos);
    if (!objectOnly) {
      gl.depthMask(false); // 床の表現は奥行きを書かない（後から描くメッシュが必ず手前に来る）
      if (technical) {
        // 造形プレートの目安（32mm 方眼）
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers.plate);
        gl.vertexAttribPointer(attributes.pos, 3, gl.FLOAT, false, 0, 0);
        gl.uniform3fv(uniforms.color, GRID);
        gl.uniform1f(uniforms.mode, 0);
        gl.drawArrays(gl.LINES, 0, plate.length / 3);
      }
      // 接地影。真横より下から見上げると不自然なので、視点が低いほど薄くする。
      const fade = Math.max(0, Math.min(1, Math.sin(view.pitch) / 0.18));
      if (fade > 0) {
        gl.enable(gl.BLEND);
        // キャンバスは透明なので、色は乗算済みアルファで、アルファは影の濃さそのままで合成する。
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers.shadow);
        gl.vertexAttribPointer(attributes.pos, 3, gl.FLOAT, false, 0, 0);
        gl.uniform3fv(uniforms.color, SHADOW);
        gl.uniform1f(uniforms.mode, 2);
        gl.uniform1f(uniforms.power, current.foot.power);
        gl.uniform1f(uniforms.fade, fade);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
        gl.disable(gl.BLEND);
      }
      gl.depthMask(true);
    }

    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.pos);
    gl.vertexAttribPointer(attributes.pos, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.normal);
    gl.enableVertexAttribArray(attributes.normal);
    gl.vertexAttribPointer(attributes.normal, 3, gl.FLOAT, false, 0, 0);
    gl.uniform3fv(uniforms.color, current.color);
    gl.uniform3fv(uniforms.ext, current.ext);
    gl.uniform1f(uniforms.mode, 1);
    gl.drawArrays(gl.TRIANGLES, 0, current.data.count);
  }

  let notifiedZoom = DEFAULT_VIEW.zoom;
  function requestDraw() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      draw();
      if (view.zoom !== notifiedZoom) { notifiedZoom = view.zoom; onView({ ...view }); }
    });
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
    // ＋ / − で拡大・縮小、0 で視点を戻す（マウスやタッチが無くても同じことができるように）
    const zoom = { '+': 1.2, '=': 1.2, '-': 1 / 1.2 }[e.key];
    if (zoom || e.key === '0') {
      e.preventDefault();
      if (zoom) { view.zoom *= zoom; clampView(); requestDraw(); } else resetView();
      return;
    }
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
    /** いまの視点（向きと倍率）。全画面に入る前の視点を覚えて、閉じるときに戻すために使う。 */
    getView: () => ({ ...view }),
    setView(next) {
      Object.assign(view, next);
      clampView();
      requestDraw();
    },
    /** 技術表示（造形範囲の方眼）の入切。 */
    setTechnical(on) {
      technical = Boolean(on);
      requestDraw();
    },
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
      const ext = max.map((x, i) => Math.max(1e-3, (x - min[i]) / 2));
      let reach = 1e-3; // 中心軸から最も遠い頂点までの水平距離
      for (const p of mesh.v) reach = Math.max(reach, Math.hypot(p[0] - center[0], p[1] - center[1]));
      current = { data: meshToBuffers(mesh), color: hexToRgb(colorHex), center, radius, ext, reach, foot: footprint(mesh, min, max) };
      upload();
      requestDraw();
    },
    /** 描いている形を消す（設計の形がまだ無いときに、前の形を残さないため）。 */
    clearMesh() {
      current = null;
      requestDraw();
    },
    setColor(colorHex) {
      if (!current) return;
      current.color = hexToRgb(colorHex);
      requestDraw();
    },
    /** いまのメッシュを描いた画像（PNG の data URL）。作品一覧の縮小表示に使う。描けなければ null。 */
    snapshot() {
      if (!gl || gl.isContextLost() || !current) return null;
      draw();
      return canvas.toDataURL('image/png');
    },
    /** テスト・診断用: メッシュだけを描き、メッシュが載った画素数・その外接枠・画像全体のチェックサムを返す（影と方眼は含めない）。 */
    probe() {
      if (!gl) return null;
      draw(true);
      const { width, height } = canvas;
      const pixels = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let covered = 0;
      let checksum = 0;
      const box = [width, height, -1, -1]; // メッシュが載った画素の外接枠 [左, 上, 右, 下]（上が 0）
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3] > 127) {
          covered++;
          const x = (i / 4) % width;
          const y = height - 1 - Math.floor(i / 4 / width);
          if (x < box[0]) box[0] = x;
          if (y < box[1]) box[1] = y;
          if (x > box[2]) box[2] = x;
          if (y > box[3]) box[3] = y;
        }
        checksum = (checksum * 31 + pixels[i] + pixels[i + 1] * 3 + pixels[i + 2] * 7) >>> 0;
      }
      // CSS ピクセルでの外接枠（キャンバス左上が原点）。画面上の占める幅や位置の確認に使う。
      const scale = canvas.clientWidth / width;
      const bounds = covered ? { left: box[0] * scale, top: box[1] * scale, right: (box[2] + 1) * scale, bottom: (box[3] + 1) * scale } : null;
      requestDraw(); // 通常の表示（影つき）へ戻す
      return { width, height, covered, coverage: covered / (width * height), bounds, checksum, triangles: current ? current.data.count / 3 : 0, view: { ...view }, technical };
    },
  };
}
