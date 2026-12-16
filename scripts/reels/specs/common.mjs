export const ease = t => t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);
export const lerp = (a, b, t) => a + (b - a) * t;
// eased keyframe track: [[t, v], ...]
export const track = keys => t => {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 0; i < keys.length - 1; i++) {
    const [t0, v0] = keys[i], [t1, v1] = keys[i + 1];
    if (t <= t1) return lerp(v0, v1, ease((t - t0) / (t1 - t0)));
  }
  return keys.at(-1)[1];
};
export const P = (q = 0, f = 0, u = 0, side = 0) => ({ q, f, u, side });
export const hold = (pose) => () => pose;
// unit view direction from azimuth/elevation in degrees (camera sits at focus + dir * dist)
export function orbit(azDeg, elDeg) {
  const a = azDeg * Math.PI / 180, e = elDeg * Math.PI / 180;
  return [Math.cos(e) * Math.cos(a), Math.cos(e) * Math.sin(a), Math.sin(e)];
}
// side view from -X looks straight at the arm's motion plane (+Y right, +Z up)
export const SIDE = [-1, 0, 0];
export const C = { orange: '#e8892f', teal: '#12b3a0', blue: '#3b82e6', red: '#e5484d', ink: '#15191f', grey: '#6b7480', gold: '#f2b77a' };
export const card = (k, v) => `<div class="card"><div class="k">${k}</div><div class="v">${v}</div></div>`;
export const fmt = (x, d = 0) => (Math.abs(x) < 0.5 * 10 ** -d ? 0 : x).toFixed(d);

// 2D helpers for overlays (screen pixels)
export function intersect([a, b], [c, d]) {
  const r = [b[0] - a[0], b[1] - a[1]], s = [d[0] - c[0], d[1] - c[1]];
  const den = r[0] * s[1] - r[1] * s[0];
  if (Math.abs(den) < 1e-9) return null;
  const u = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / den;
  return [a[0] + u * r[0], a[1] + u * r[1]];
}
export const line = (a, b, color, w = 10, extra = '') => `<line x1="${a[0].toFixed(1)}" y1="${a[1].toFixed(1)}" x2="${b[0].toFixed(1)}" y2="${b[1].toFixed(1)}" stroke="${color}" stroke-width="${w}" stroke-linecap="round" ${extra}/>`;
export const dot = (p, r, fill, stroke = '#fff', sw = 4) => `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${r}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`;
export const label = (p, text, color = '#15191f', size = 34, anchor = 'start') =>
  `<text x="${p[0].toFixed(1)}" y="${p[1].toFixed(1)}" font-family="Inter, Helvetica Neue, Arial" font-size="${size}" font-weight="700" fill="${color}" text-anchor="${anchor}" paint-order="stroke" stroke="rgba(250,248,243,.9)" stroke-width="8">${text}</text>`;
export const poly = (pts, color, w = 6, extra = '') => pts.length < 2 ? '' :
  `<polyline points="${pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ')}" fill="none" stroke="${color}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" ${extra}/>`;
