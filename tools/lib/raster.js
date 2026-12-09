/**
 * Tiny path rasteriser used to compare glyph shapes: flattens an SVG path to
 * polygons and fills them into an N×N grid fitted to the path's bounding box.
 */
const svgpath = require('svgpath');

function flatten(d) {
  const polys = [];
  let cur = null;
  svgpath(d).abs().unarc().unshort().iterate((s, i, x, y) => {
    const c = s[0];
    const bez = (pts) => {
      for (let t = 1; t <= 8; t++) {
        const u = t / 8;
        if (pts.length === 3) {
          const [a, b, e, f] = [(1 - u) ** 3, 3 * (1 - u) ** 2 * u, 3 * (1 - u) * u * u, u ** 3];
          cur.push([a * x + b * pts[0][0] + e * pts[1][0] + f * pts[2][0], a * y + b * pts[0][1] + e * pts[1][1] + f * pts[2][1]]);
        } else {
          const [a, b, f] = [(1 - u) ** 2, 2 * (1 - u) * u, u * u];
          cur.push([a * x + b * pts[0][0] + f * pts[1][0], a * y + b * pts[0][1] + f * pts[1][1]]);
        }
      }
    };
    if (c === 'M') polys.push((cur = [[s[1], s[2]]]));
    else if (c === 'L') cur.push([s[1], s[2]]);
    else if (c === 'H') cur.push([s[1], y]);
    else if (c === 'V') cur.push([x, s[1]]);
    else if (c === 'C') bez([[s[1], s[2]], [s[3], s[4]], [s[5], s[6]]]);
    else if (c === 'Q') bez([[s[1], s[2]], [s[3], s[4]]]);
    else if (c === 'Z' && cur && cur.length) polys.push((cur = [cur[0].slice()]));
  });
  return polys.filter((p) => p.length > 2);
}

/** Winding number of point (X, Y) against the polygons. */
function winding(polys, X, Y) {
  let w = 0;
  for (const p of polys)
    for (let i = 0; i < p.length; i++) {
      const [ax, ay] = p[i];
      const [bx, by] = p[(i + 1) % p.length];
      if (ay <= Y !== by <= Y && ax + ((Y - ay) / (by - ay)) * (bx - ax) > X) w += by > ay ? 1 : -1;
    }
  return w;
}

function raster(d, { N = 48, evenodd = false, flipY = false } = {}) {
  const P = flatten(d.replace(/\s+/g, ' '));
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of P) for (const [x, y] of p) [x0, x1, y0, y1] = [Math.min(x0, x), Math.max(x1, x), Math.min(y0, y), Math.max(y1, y)];
  const sc = Math.max(x1 - x0, y1 - y0) || 1;
  const ox = (sc - (x1 - x0)) / 2;
  const oy = (sc - (y1 - y0)) / 2;
  const g = new Uint8Array(N * N);
  for (let r = 0; r < N; r++)
    for (let c = 0; c < N; c++) {
      const w = winding(P, x0 - ox + ((c + 0.5) / N) * sc, y0 - oy + ((r + 0.5) / N) * sc);
      g[(flipY ? N - 1 - r : r) * N + c] = evenodd ? Math.abs(w) % 2 : w !== 0 ? 1 : 0;
    }
  return g;
}

/** Intersection-over-union of two rasters. */
function iou(a, b) {
  let i = 0;
  let u = 0;
  for (let k = 0; k < a.length; k++) {
    i += a[k] & b[k];
    u += a[k] | b[k];
  }
  return u ? i / u : 0;
}

module.exports = { flatten, winding, raster, iou };
