// Work in a right-handed frame with the opening direction along local Z.
export function designMold(api, position, index, options) {
  const { Manifold, Mesh } = api;
  const { wall, percent, pins, insert } = options;
  if (!(wall > 0 && Number.isFinite(wall) && percent > 0 && percent < 100))
    throw Error('벽 두께와 분할 위치를 확인하세요.');
  const lo = [Infinity, Infinity, Infinity], hi = lo.map(() => -Infinity);
  for (let i = 0; i < position.length; i++) {
    const k = i % 3;
    lo[k] = Math.min(lo[k], position[i]);
    hi[k] = Math.max(hi[k], position[i]);
  }
  const span = hi.map((v, k) => v - lo[k]);
  const z = options.axis === 'auto' ? span.indexOf(Math.min(...span)) : Number(options.axis);
  const axes = [(z + 1) % 3, (z + 2) % 3, z];
  const local = new Float32Array(position.length);
  let top = 0, bottom = 0;
  for (let i = 0; i < position.length; i += 3) {
    axes.forEach((k, j) => { local[i+j] = position[i+k] - lo[k]; });
    if (local[i+2] > local[top+2]) top = i;
    if (local[i+2] < local[bottom+2]) bottom = i;
  }
  const mesh = new Mesh({ numProp: 3, vertProperties: local, triVerts: index });
  mesh.merge();
  let master;
  try { master = Manifold.ofMesh(mesh); }
  catch { throw Error('하나로 연결된 닫힌 솔리드 부품을 선택하세요.'); }
  if (master.status() !== 'NoError' || !(master.volume() > 0) || master.decompose().length !== 1)
    throw Error('하나로 연결된 닫힌 솔리드 부품을 선택하세요.');
  const [w, d, h] = axes.map(k => span[k]);
  const split = h * percent / 100;
  const parts = [];
  const block = (a,b) => Manifold.cube([w+2*wall,d+2*wall,b-a]).translate([-wall,-wall,a]).subtract(master);
  const rod = (x,y,a,b,r) => Manifold.cylinder(b-a,r,r,48).translate([x,y,a]);
  let lower = block(-wall,split), upper = block(split,h+wall);
  const radius = Math.min(wall/4, w/6, d/6);
  // The inlet must meet the highest surface so displaced air can leave.
  // Prefer a centered port, then a flat summit triangle, then a peak vertex.
  const hits = master.rayCast([w/2,d/2,-wall],[w/2,d/2,h+wall]);
  const topHit = hits.at(-1)?.position;
  let inlet = local.subarray(top,top+3);
  const tolerance = Math.min(radius, h-split) * 1e-5;
  if (topHit && topHit[2] >= h-tolerance) inlet = topHit;
  else {
    let largestArea = 0;
    for (let i = 0; i < index.length; i += 3) {
      const a = index[i]*3, b = index[i+1]*3, c = index[i+2]*3;
      if (Math.min(local[a+2],local[b+2],local[c+2]) < h-tolerance) continue;
      const area = Math.abs((local[b]-local[a])*(local[c+1]-local[a+1]) -
        (local[b+1]-local[a+1])*(local[c]-local[a]));
      if (area <= largestArea) continue;
      largestArea = area;
      inlet = [0,1,2].map(k => (local[a+k]+local[b+k]+local[c+k])/3);
    }
  }
  upper = upper.subtract(rod(inlet[0],inlet[1],Math.max(split,inlet[2]-radius),h+2*wall,radius));
  if (pins) {
    const clearance = Math.min(0.15,wall/16);
    for (const [x,y] of [[-wall/2,-wall/2],[w+wall/2,d+wall/2]]) {
      const depth = wall * 0.7;
      const seat = rod(x,y,split-depth,split+depth,wall/4+clearance);
      lower = lower.subtract(seat);
      upper = upper.subtract(seat);
      parts.push(['pin-'+(parts.length+1),rod(x,y,split-depth+clearance,split+depth-clearance,wall/4)]);
    }
  }
  if (insert) {
    const bottomHit = hits[0]?.position;
    const [x,y,start] = bottomHit && bottomHit[2] < split ? bottomHit : local.subarray(bottom,bottom+3);
    const end = Math.min(split,start+h/4);
    const core = rod(x,y,-wall,end,radius);
    lower = lower.subtract(rod(x,y,-2*wall,end,radius+Math.min(0.1,radius/10)));
    parts.push(['core-insert',core.add(rod(x,y,-wall-radius,-wall,1.5*radius))]);
  }
  parts.unshift(['lower',lower],['upper',upper]);
  return parts.map(([name,solid]) => {
    if (solid.status() !== 'NoError' || !(solid.volume() > 0) || solid.decompose().length !== 1)
      throw Error('몰드가 분리되거나 생성에 실패했습니다. 분할면이나 치수를 변경하세요.');
    const mesh = solid.getMesh(), points = mesh.vertProperties.slice();
    for (let i=0; i<points.length; i+=3)
      axes.forEach((k,j) => { points[i+k] = mesh.vertProperties[i+j]+lo[k]; });
    const color = name === 'upper' ? [0.59, 0.76, 0.85] : name === 'lower' ? [0.72, 0.75, 0.8] : [0.87, 0.65, 0.38];
    return { name, color, position: points, index: mesh.triVerts.slice(), edges: new Float32Array(), faceFirst: [], faceLast: [] };
  });
}
