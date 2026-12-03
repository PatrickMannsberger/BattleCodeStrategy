import type { Action, Direction, StrategyState, Tank, Tile } from './battle-code';

// Heading 0..3 = north, east, south, west. Default screen coordinates (north = y - 1);
// the sign is verified at runtime against sensors.ahead.
const DIRS: Direction[] = ['north', 'east', 'south', 'west'];
const INF = 1e9;
// Tuning: danger weight for enemy facing line / other lines, route cost scale + cap, tank-target penalty.
const P = { DF: 8, DS: 2, DSCALE: 1, DCAP: 8, TP: 6, DEFR: 3, ICPT: -1, DEFC: 1, FAIR: 0, BLK: 1, BLKB: 3, BLKC: 0, NOHQDIR: 1, PAT: 0, HOLDC: 8, HOLDD: 2, SHR: 1 };

interface Ctx {
  s: StrategyState;
  W: number;
  H: number;
  dx: number[];
  dy: number[];
  tile: (x: number, y: number) => Tile | null;
  tankAt: Map<number, Tank>;
  danger: Float64Array;
  blocked: Set<number>;
  ownBaseNear: (x: number, y: number) => boolean;
}

export function strategy(state: StrategyState): Action {
  try {
    return decide(state);
  } catch {
    try {
      // Last resort that can never hurt us: shoot only visible enemy tanks.
      const shot = state.sensors.shot;
      if (shot.kind === 'tank' && shot.id !== state.self.id) return { type: 'shoot' };
    } catch {
      /* ignore */
    }
    return { type: 'wait' };
  }
}

function num(v: unknown, d: number): number {
  return typeof v === 'number' && isFinite(v) ? v : d;
}

function decide(s: StrategyState): Action {
  const mem = s.memory;
  const self = s.self;
  const W = s.width;
  const H = s.height;

  // --- Calibrate coordinate conventions --------------------------------------
  let sy = num(mem.sy, 1); // +1: north is y-1
  let sx = num(mem.sx, 1); // +1: east is x+1
  const ax = s.sensors.ahead.x - self.x;
  const ay = s.sensors.ahead.y - self.y;
  if (self.dir === 0 && ay !== 0) sy = ay < 0 ? 1 : -1;
  if (self.dir === 2 && ay !== 0) sy = ay > 0 ? 1 : -1;
  if (self.dir === 1 && ax !== 0) sx = ax > 0 ? 1 : -1;
  if (self.dir === 3 && ax !== 0) sx = ax < 0 ? 1 : -1;
  mem.sy = sy;
  mem.sx = sx;
  const dx = [0, sx, 0, -sx];
  const dy = [-sy, 0, sy, 0];

  let tr = mem.tr === true; // map indexed map[x][y] instead of map[y][x]
  const map = s.map;
  if (mem.tr === undefined) {
    if (map.length === W && map.length !== H) tr = true;
    else {
      const tx = s.sensors.ahead.x;
      const ty = s.sensors.ahead.y;
      const t = s.sensors.ahead.terrain;
      const a = map[ty]?.[tx];
      const b = map[tx]?.[ty];
      if (a !== undefined && b !== undefined && a !== b) {
        if (b === t && a !== t) tr = true;
        mem.tr = tr;
      } else if (map.length !== map[0]?.length) mem.tr = tr;
    }
  }
  const tile = (x: number, y: number): Tile | null => {
    if (x < 0 || y < 0 || x >= W || y >= H) return null;
    const t = tr ? map[x]?.[y] : map[y]?.[x];
    return t === undefined ? null : t;
  };

  // --- World model -------------------------------------------------------------
  const tankAt = new Map<number, Tank>();
  for (const p of s.players) if (p.alive && p.id !== self.id) tankAt.set(p.y * W + p.x, p);
  const enemies = s.enemies.filter((e) => e.alive && e.id !== self.id);
  const own = s.base;
  const ownBaseNear = (x: number, y: number) => Math.abs(x - own.x) <= P.SHR && Math.abs(y - own.y) <= P.SHR;

  const ctx: Ctx = {
    s, W, H, dx, dy, tile, tankAt, danger: new Float64Array(W * H), blocked: new Set(), ownBaseNear,
  };

  // Danger: cells currently in an enemy's line of fire (or reachable after one turn).
  for (const e of enemies) {
    for (let d = 0; d < 4; d++) {
      const w = d === e.dir ? P.DF : P.DS;
      castRay(ctx, e.x, e.y, d, (x, y) => {
        ctx.danger[y * W + x] += w;
        return true;
      });
    }
  }

  // Stuck detection: if our move did not happen, treat that cell as blocked for a while.
  const lastX = num(mem.lx, -1);
  const lastY = num(mem.ly, -1);
  let stuck = num(mem.st, 0);
  if (mem.la === 'move' && lastX === self.x && lastY === self.y) stuck++;
  else if (lastX !== self.x || lastY !== self.y) stuck = 0;
  const blk = Array.isArray(mem.blk) ? (mem.blk as number[]) : [];
  const keepBlk: number[] = [];
  for (let i = 0; i + 2 < blk.length; i += 3) {
    if (blk[i + 2] > s.tick) {
      ctx.blocked.add(blk[i + 1] * W + blk[i]);
      keepBlk.push(blk[i], blk[i + 1], blk[i + 2]);
    }
  }
  if (stuck >= 2) {
    const bx = self.x + dx[self.dir];
    const by = self.y + dy[self.dir];
    ctx.blocked.add(by * W + bx);
    keepBlk.push(bx, by, s.tick + 6);
    stuck = 0;
  }
  mem.blk = keepBlk.slice(-30);

  const act = choose(ctx, enemies);

  mem.lx = self.x;
  mem.ly = self.y;
  mem.st = stuck;
  mem.la = act.type;
  return act;
}

/** Walk a ray from (x,y) in dir d; visit(x,y) for each passable cell, stop when visit returns false or at an obstacle. */
function castRay(ctx: Ctx, x: number, y: number, d: number, visit: (x: number, y: number) => boolean): void {
  let cx = x;
  let cy = y;
  for (let i = 0; i < ctx.W + ctx.H; i++) {
    cx += ctx.dx[d];
    cy += ctx.dy[d];
    const t = ctx.tile(cx, cy);
    if (t === null || t === 'steel' || t === 'brick' || t === 'base') return;
    if (!visit(cx, cy)) return;
    if (ctx.tankAt.has(cy * ctx.W + cx)) return;
  }
}

/** True if our own HQ lies further along our firing line behind the brick we would break. */
function hqBehindBrick(ctx: Ctx): boolean {
  const { s, dx, dy, tile } = ctx;
  const d = s.self.dir;
  let x = s.self.x;
  let y = s.self.y;
  for (let i = 0; i < ctx.W + ctx.H; i++) {
    x += dx[d];
    y += dy[d];
    if (x === s.base.x && y === s.base.y) return true;
    const t = tile(x, y);
    if (t === null || t === 'steel' || t === 'base') return false;
  }
  return false;
}

/** True if the line behind us (opposite to threatDir) leads to our own HQ or its armour. */
function shieldsOwnBase(ctx: Ctx, threatDir: number): boolean {
  const { s, dx, dy, tile } = ctx;
  const own = s.base;
  const d = (threatDir + 2) % 4;
  let x = s.self.x;
  let y = s.self.y;
  let bricks = 0;
  for (let i = 0; i < ctx.W + ctx.H; i++) {
    x += dx[d];
    y += dy[d];
    const t = tile(x, y);
    if (t === null || t === 'steel') return false;
    if (x === own.x && y === own.y) return true;
    if (t === 'base') return false;
    if (Math.abs(x - own.x) <= 1 && Math.abs(y - own.y) <= 1) return true; // armour of our HQ would be hit
    if (t === 'brick' && ++bricks > 3) return false;
    if (ctx.tankAt.has(y * ctx.W + x)) return false;
  }
  return false;
}

function safeShoot(ctx: Ctx): boolean {
  const s = ctx.s;
  const shot = s.sensors.shot;
  if (shot.kind === 'brick' && P.NOHQDIR && hqBehindBrick(ctx)) return false;
  if (shot.kind === 'base') return shot.id !== s.base.id && isEnemyBase(s, shot.id);
  if (shot.kind === 'tank') return shot.id !== s.self.id;
  if (shot.kind === 'brick') {
    // Never open up our own headquarters.
    return !(Math.abs(shot.x - s.base.x) <= P.SHR && Math.abs(shot.y - s.base.y) <= P.SHR);
  }
  return false;
}

function isEnemyBase(s: StrategyState, id: number): boolean {
  if (id === s.base.id) return false;
  return true;
}

function choose(ctx: Ctx, enemies: Tank[]): Action {
  const { s, W, dx, dy } = ctx;
  const self = s.self;
  const shot = s.sensors.shot;

  // 1. Free hits: an enemy tank or an exposed enemy HQ in the line of fire.
  if (shot.kind === 'tank' && shot.id !== self.id) return { type: 'shoot' };
  if (shot.kind === 'base' && shot.id !== s.base.id) return { type: 'shoot' };

  // 2. Aligned enemies with a clear line of sight.
  let threat: { e: Tank; d: number; dist: number } | null = null;
  let target: { e: Tank; d: number; dist: number } | null = null;
  for (let d = 0; d < 4; d++) {
    let dist = 0;
    castRay(ctx, self.x, self.y, d, (x, y) => {
      dist++;
      const t = ctx.tankAt.get(y * W + x);
      if (t && enemies.some((e) => e.id === t.id)) {
        const facing = t.dir === (d + 2) % 4;
        const rec = { e: t, d, dist };
        if (facing && (!threat || dist < threat.dist)) threat = rec;
        if (!target || dist < target.dist) target = rec;
      }
      return true;
    });
  }

  // Lead shot: an enemy that keeps moving will step into our line of fire this tick
  // (movement resolves before shooting).
  const ownShot = shot.kind === 'base' && shot.id === s.base.id;
  if (!ownShot && (shot.kind !== 'brick' || safeShoot(ctx))) {
    const fireCells = new Set<number>();
    castRay(ctx, self.x, self.y, self.dir, (x, y) => {
      fireCells.add(y * W + x);
      return true;
    });
    for (const e of enemies) {
      if (e.lastAction !== 'move') continue;
      const px = e.x + dx[e.dir];
      const py = e.y + dy[e.dir];
      const pt = ctx.tile(px, py);
      if ((pt === 'ground' || pt === 'forest') && fireCells.has(py * W + px)) return { type: 'shoot' };
    }
  }

  // HQ defense: enemies close to our HQ or with a clear line of fire onto it get top priority.
  const defend = new Set<number>();
  const own = s.base;
  for (const e of enemies) {
    if (Math.abs(e.x - own.x) + Math.abs(e.y - own.y) <= P.DEFR) defend.add(e.id);
  }
  for (let d = 0; d < 4; d++) {
    castRay(ctx, own.x, own.y, d, (x, y) => {
      const t = ctx.tankAt.get(y * W + x);
      if (t && enemies.some((e) => e.id === t.id)) defend.add(t.id);
      return true;
    });
  }

  // Race logic: find the enemy that can fire on our HQ soonest. If we can kill its HQ
  // first, race for it; otherwise intercept it.
  let raceBase = -1;
  try {
    const mem = s.memory;
    const spawn = (mem.sp && typeof mem.sp === 'object' && !Array.isArray(mem.sp) ? mem.sp : {}) as Record<
      string,
      number[]
    >;
    for (const p of s.players) if (!spawn[String(p.id)]) spawn[String(p.id)] = [p.x, p.y];
    mem.sp = spawn;
    const ownField = etaField(ctx, own.x, own.y);
    let danger: Tank | null = null;
    let dangerEta = INF;
    for (const e of enemies) {
      const eta = ownField[e.y * W + e.x];
      if (eta < dangerEta) {
        dangerEta = eta;
        danger = e;
      }
    }
    if (danger && dangerEta < INF) {
      const sp = spawn[String(danger.id)];
      let hq: { x: number; y: number; id: number } | null = null;
      let bd = INF;
      for (const b of s.enemyBases) {
        if (!b.active || b.hp <= 0 || b.id === own.id) continue;
        const d = Math.abs(b.x - sp[0]) + Math.abs(b.y - sp[1]);
        if (d < bd) {
          bd = d;
          hq = b;
        }
      }
      const myEta = hq ? etaField(ctx, hq.x, hq.y)[self.y * W + self.x] : INF;
      if (hq && myEta <= dangerEta + 1) raceBase = hq.id;
      else if (dangerEta <= P.ICPT) defend.add(danger.id);
    }
  } catch {
    raceBase = -1;
  }

  const plan = planRoute(ctx, enemies, defend, raceBase);

  if (threat) {
    const th = threat as { e: Tank; d: number; dist: number };
    // Are we the shield between the shooter and our own HQ? Then never step aside:
    // the shot would go through to our HQ (or its armour). Face the shooter and fight.
    if (shieldsOwnBase(ctx, th.d)) return { type: 'turn', direction: DIRS[th.d] };
    // Dodge sideways if we are perpendicular to the line of fire and the cell is safe.
    const perpendicular = self.dir % 2 !== th.d % 2;
    const ax = self.x + dx[self.dir];
    const ay = self.y + dy[self.dir];
    const safeAhead =
      s.sensors.ahead.canMove && !ctx.tankAt.has(ay * W + ax) && ctx.danger[ay * W + ax] < P.DF;
    if (perpendicular && safeAhead) return { type: 'move' };
    if (plan && plan.total <= 1 && plan.action.type !== 'turn') return plan.action;
    // The shooter fires first: turning to face it only wins the duel if it is weaker.
    // Otherwise turn towards a free, safe neighbour and step out of the line next tick.
    if (th.e.hp >= self.hp) {
      for (const off of [1, 3]) {
        const nd = (self.dir + off) % 4;
        if (nd % 2 === th.d % 2) continue;
        const nx = self.x + dx[nd];
        const ny = self.y + dy[nd];
        const t = ctx.tile(nx, ny);
        if ((t === 'ground' || t === 'forest') && !ctx.tankAt.has(ny * W + nx) && ctx.danger[ny * W + nx] < P.DF) {
          return { type: 'turn', direction: DIRS[nd] };
        }
      }
    }
    return { type: 'turn', direction: DIRS[th.d] };
  }

  if (target) {
    const tg = target as { e: Tank; d: number; dist: number };
    // Engage close, aligned enemies unless we are about to kill an HQ. Always engage HQ attackers.
    if (defend.has(tg.e.id)) {
      return { type: 'turn', direction: DIRS[tg.d] };
    }
  }

  if (plan) {
    if (plan.action.type === 'shoot' && !safeShoot(ctx)) return fallback(ctx);
    return plan.action;
  }
  return fallback(ctx);
}

function fallback(ctx: Ctx): Action {
  const s = ctx.s;
  if (s.sensors.shot.kind === 'brick' && safeShoot(ctx) && !s.sensors.ahead.canMove) return { type: 'shoot' };
  if (s.sensors.ahead.canMove) return { type: 'move' };
  const r = (s.tick * 7 + s.seed + s.self.id) % 2 === 0 ? 1 : 3;
  return { type: 'turn', direction: DIRS[(s.self.dir + r) % 4] };
}

/** Dijkstra over (x, y, heading). Returns the first action of the cheapest route to a firing position. */
/** Approximate turns for any tank standing on each cell to land a shot on the target (x, y). */
function etaField(ctx: Ctx, tx: number, ty: number): Float64Array {
  const { W, H, dx, dy, tile } = ctx;
  const dist = new Float64Array(W * H).fill(INF);
  const queue: number[] = [];
  for (let d = 0; d < 4; d++) {
    let cx = tx;
    let cy = ty;
    let bricks = 0;
    for (let i = 0; i < W + H; i++) {
      cx += dx[d];
      cy += dy[d];
      const t = tile(cx, cy);
      if (t === null || t === 'steel' || t === 'base') break;
      if (t === 'brick') {
        bricks++;
        continue;
      }
      const k = cy * W + cx;
      const c = bricks + 2; // turn + shot(s)
      if (c < dist[k]) {
        dist[k] = c;
        queue.push(k);
      }
    }
  }
  // Small-cost relaxation (SPFA): move = 1, brick = 2.
  for (let qi = 0; qi < queue.length; qi++) {
    const k = queue[qi];
    const x = k % W;
    const y = (k - x) / W;
    for (let d = 0; d < 4; d++) {
      const nx = x + dx[d];
      const ny = y + dy[d];
      const t = tile(nx, ny);
      if (t === null || t === 'steel' || t === 'base') continue;
      const nk = ny * W + nx;
      const c = dist[k] + (t === 'brick' ? 2 : 1);
      if (c < dist[nk]) {
        dist[nk] = c;
        queue.push(nk);
      }
    }
    if (queue.length > 200000) break;
  }
  return dist;
}

function planRoute(
  ctx: Ctx,
  enemies: Tank[],
  defend: Set<number>,
  raceBase: number,
): { action: Action; total: number } | null {
  const { s, W, H, dx, dy, tile, tankAt, danger, blocked, ownBaseNear } = ctx;
  const self = s.self;
  const N = W * H;
  const bases = s.enemyBases.filter((b) => b.active && b.hp > 0 && b.id !== s.base.id);
  const baseAt = new Map<number, number>();
  for (const b of bases) baseAt.set(b.y * W + b.x, b.id);
  const enemyAt = new Map<number, Tank>();
  for (const e of enemies) enemyAt.set(e.y * W + e.x, e);

  // Cost to finish from a firing position (cell, heading).
  const finishCost = (x: number, y: number, d: number): number => {
    let cx = x;
    let cy = y;
    let bricks = 0;
    for (let i = 0; i < W + H; i++) {
      cx += dx[d];
      cy += dy[d];
      const t = tile(cx, cy);
      if (t === null || t === 'steel') return INF;
      const k = cy * W + cx;
      if (t === 'base') {
        if (baseAt.has(k)) return bricks + 1 - (baseAt.get(k) === raceBase ? 5 : 0);
        return INF;
      }
      const tk = tankAt.get(k);
      if (tk) {
        const e = enemyAt.get(k);
        if (e && bricks === 0) {
          if (defend.has(e.id)) return P.DEFC; // HQ attackers are top priority
          if (P.FAIR && e.hp >= self.hp) return INF; // never start a duel we cannot win
          return e.hp * 2 + P.TP + i; // hunting tanks is worth less than HQs
        }
        return INF;
      }
      if (t === 'brick') {
        if (ownBaseNear(cx, cy)) return INF;
        bricks++;
      }
    }
    return INF;
  };

  const dist = new Float64Array(N * 4).fill(INF);
  const first = new Int8Array(N * 4).fill(-1); // 0-3 turn to dir, 4 move, 5 shoot
  const start = (self.y * W + self.x) * 4 + self.dir;
  dist[start] = 0;

  // Simple binary heap.
  const heapK: number[] = [];
  const heapV: number[] = [];
  const push = (k: number, v: number) => {
    heapK.push(k);
    heapV.push(v);
    let i = heapK.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapV[p] <= heapV[i]) break;
      [heapK[p], heapK[i]] = [heapK[i], heapK[p]];
      [heapV[p], heapV[i]] = [heapV[i], heapV[p]];
      i = p;
    }
  };
  const pop = (): number => {
    const top = heapK[0];
    const lk = heapK.pop()!;
    const lv = heapV.pop()!;
    if (heapK.length > 0) {
      heapK[0] = lk;
      heapV[0] = lv;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heapK.length && heapV[l] < heapV[m]) m = l;
        if (r < heapK.length && heapV[r] < heapV[m]) m = r;
        if (m === i) break;
        [heapK[m], heapK[i]] = [heapK[i], heapK[m]];
        [heapV[m], heapV[i]] = [heapV[i], heapV[m]];
        i = m;
      }
    }
    return top;
  };
  push(start, 0);

  // Lane blocking: if an enemy sits on a line to our HQ (few bricks in between), standing
  // on that line between HQ and enemy, facing the enemy, shields the HQ with our tank.
  const blockGoal = new Map<number, number>();
  if (P.BLK) {
    const own = s.base;
    for (let d = 0; d < 4; d++) {
      const cells: number[] = [];
      let cx = own.x;
      let cy = own.y;
      let bricks = 0;
      for (let i = 0; i < W + H; i++) {
        cx += dx[d];
        cy += dy[d];
        const t = tile(cx, cy);
        if (t === null || t === 'steel' || t === 'base') break;
        const k = cy * W + cx;
        const e = enemyAt.get(k);
        if (e) {
          if (bricks <= P.BLKB) for (const c of cells) blockGoal.set(c * 4 + d, P.BLKC);
          break;
        }
        if (tankAt.has(k)) break;
        if (t === 'brick') bricks++;
        else cells.push(k);
      }
    }
  }
  // Patience: during the opening (and while our HQ is threatened) holding a safe spot near
  // home is an option; enemy HQs are only attacked when they are cheap to reach.
  const holdActive = P.PAT > 0 && (s.tick < P.PAT || defend.size > 0) && enemies.length > 1;
  let bestHold = false;
  let bestBlock = false;
  let best = INF;
  let bestState = -1;
  const relax = (ns: number, nd: number, f: number) => {
    if (nd < dist[ns]) {
      dist[ns] = nd;
      first[ns] = f;
      push(ns, nd);
    }
  };

  while (heapK.length > 0) {
    const st = pop();
    const cd = dist[st];
    if (cd >= best + 5) break; // +5: race bonus can make finish costs negative
    const d = st & 3;
    const cell = st >> 2;
    const x = cell % W;
    const y = (cell - x) / W;
    if (cd > heapV.length + 1e8) continue;

    const fc = finishCost(x, y, d);
    if (cd + fc < best) {
      best = cd + fc;
      bestState = st;
      bestBlock = false;
      bestHold = false;
    }
    if (holdActive) {
      const hs = cd + P.HOLDC + Math.abs(x - s.base.x) + Math.abs(y - s.base.y) + danger[cell] * P.HOLDD;
      if (hs < best) {
        best = hs;
        bestState = st;
        bestBlock = false;
        bestHold = true;
      }
    }
    const bg = blockGoal.get(st);
    if (bg !== undefined && cd + bg < best) {
      best = cd + bg;
      bestState = st;
      bestBlock = true;
      bestHold = false;
    }

    const f0 = first[st];
    for (let nd = 0; nd < 4; nd++) {
      if (nd === d) continue;
      relax(cell * 4 + nd, cd + 1, st === start ? nd : f0);
    }
    const nx = x + dx[d];
    const ny = y + dy[d];
    const t = tile(nx, ny);
    if (t === null || t === 'steel' || t === 'base') continue;
    const nk = ny * W + nx;
    if (blocked.has(nk)) continue;
    let cost = 1 + Math.min(danger[nk], P.DCAP) * P.DSCALE;
    const near = Math.abs(nx - self.x) + Math.abs(ny - self.y);
    if (tankAt.has(nk)) {
      if (near <= 2) continue;
      cost += 4;
    }
    let f = 4;
    if (t === 'brick') {
      if (ownBaseNear(nx, ny)) continue;
      cost += 1;
      f = 5;
    }
    relax(nk * 4 + d, cd + cost, st === start ? f : f0);
  }

  if (bestState < 0) return null;
  let f = first[bestState];
  if (bestState === start) f = 5;
  if (bestState === start && (bestBlock || bestHold)) return { action: { type: 'wait' }, total: best };
  let action: Action;
  if (f >= 0 && f < 4) action = { type: 'turn', direction: DIRS[f] };
  else if (f === 4) action = { type: 'move' };
  else action = { type: 'shoot' };
  // If the planner wants to move but the sensor says we can't (e.g. brick ahead), shoot or re-plan.
  if (action.type === 'move' && !s.sensors.ahead.canMove) {
    action = safeShoot(ctx) && s.sensors.shot.kind === 'brick' ? { type: 'shoot' } : { type: 'wait' };
  }
  return { action, total: best };
}
