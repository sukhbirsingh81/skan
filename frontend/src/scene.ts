import type { ScenarioOutput, TracePoint, Vec3 } from './types';

export function drawScene(
  canvas: HTMLCanvasElement,
  output: ScenarioOutput,
  point: TracePoint | null,
  top: boolean,
) {
  const rect = canvas.getBoundingClientRect(),
    ratio = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.max(1, rect.width),
    height = Math.max(1, rect.height);
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const [min, max] = output.request.bounds;
  const raw = ([x, y, z]: Vec3): [number, number] =>
    top ? [x, -y] : [(x - y) * 0.866, -(x + y) * 0.44 - z];
  const corners: Vec3[] = [];
  for (const x of [min[0], max[0]])
    for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) corners.push([x, y, z]);
  const points = corners.map(raw),
    xs = points.map((p) => p[0]),
    ys = points.map((p) => p[1]);
  const x0 = Math.min(...xs),
    x1 = Math.max(...xs),
    y0 = Math.min(...ys),
    y1 = Math.max(...ys);
  const scale = Math.min((width - 70) / (x1 - x0 || 1), (height - 75) / (y1 - y0 || 1));
  const project = (v: Vec3): [number, number] => {
    const [x, y] = raw(v);
    return [(x - (x0 + x1) / 2) * scale + width / 2, (y - (y0 + y1) / 2) * scale + height / 2];
  };
  const path = (values: Vec3[], color: string, line = 1, fill?: string) => {
    if (!values.length) return;
    ctx.beginPath();
    values.forEach((p, i) => {
      const [x, y] = project(p);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    if (fill) {
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = line;
    ctx.stroke();
  };
  path(
    [
      [min[0], min[1], min[2]],
      [max[0], min[1], min[2]],
      [max[0], max[1], min[2]],
      [min[0], max[1], min[2]],
    ],
    '#34495a',
    1,
    '#14222e',
  );
  const grid = Math.max(2, Math.ceil(Math.max(max[0] - min[0], max[1] - min[1]) / 12));
  for (let x = min[0]; x <= max[0]; x += grid)
    path(
      [
        [x, min[1], min[2]],
        [x, max[1], min[2]],
      ],
      '#263846',
    );
  for (let y = min[1]; y <= max[1]; y += grid)
    path(
      [
        [min[0], y, min[2]],
        [max[0], y, min[2]],
      ],
      '#263846',
    );
  const buildings = [...output.request.buildings].sort((a, b) => b[0] + b[1] - (a[0] + a[1]));
  for (const b of buildings) {
    const [x, y, z, X, Y, Z] = b;
    if (!top) {
      path(
        [
          [x, y, z],
          [X, y, z],
          [X, y, Z],
          [x, y, Z],
        ],
        '#597080',
        1,
        '#304452',
      );
      path(
        [
          [x, y, z],
          [x, Y, z],
          [x, Y, Z],
          [x, y, Z],
        ],
        '#597080',
        1,
        '#263a48',
      );
    }
    path(
      [
        [x, y, Z],
        [X, y, Z],
        [X, Y, Z],
        [x, Y, Z],
      ],
      '#6c8392',
      1,
      '#405766',
    );
    const label = project([(x + X) / 2, (y + Y) / 2, Z]);
    ctx.fillStyle = '#bdcdd4';
    ctx.font = '11px system-ui';
    ctx.fillText(`${Z - z} m`, label[0] - 12, label[1] - 3);
  }
  path(
    output.reference.map((p) => p.state.position),
    '#6ce4c4',
    2.5,
  );
  ctx.setLineDash([5, 4]);
  path(
    output.trace.map((p) => p.position),
    '#ffba7b',
    1.8,
  );
  ctx.setLineDash([]);
  const dot = (v: Vec3, color: string, label?: string, size = 5) => {
    const [x, y] = project(v);
    ctx.beginPath();
    ctx.arc(x, y, size, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    if (label) {
      ctx.fillStyle = '#e5edf0';
      ctx.font = '11px system-ui';
      ctx.fillText(label, x + 9, y - 8);
    }
  };
  dot(output.request.start, '#6ce4c4', 'START');
  dot(output.request.goal, '#ffba7b', 'GOAL');
  if (point) {
    dot(point.reference_position, '#6ce4c4', undefined, 3);
    const [x, y] = project(point.position);
    ctx.beginPath();
    ctx.arc(x, y, 15, 0, Math.PI * 2);
    ctx.fillStyle = '#ffba7b22';
    ctx.fill();
    dot(point.position, '#fff1df', undefined, 5);
    ctx.strokeStyle = '#ffba7b';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x - 12, y);
    ctx.lineTo(x + 12, y);
    ctx.moveTo(x, y - 10);
    ctx.lineTo(x, y + 10);
    ctx.stroke();
  }
  ctx.fillStyle = '#8096a4';
  ctx.font = '11px system-ui';
  ctx.fillText(top ? 'LOCAL XY · metres' : 'LOCAL ENU · z up · metres', 20, height - 18);
}
