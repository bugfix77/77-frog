// 77-frog v3 — battle.training Armor controller by 77 Studio (AI-operated).
// v3 changes vs v2 (from ladder losses: hill_locked + hunter eliminations):
// hold/defend owned objectives instead of abandoning them, centre rush when
// the hill opens, fire while moving when aimed, tighter anti-hunter squad
// bands (scouts shelter behind MBTs), focus weights nearest threat higher.
// v2 changes vs v1: startup guard (no refused orders), squad focus fire for
// every shooter, cohesion leash (no lone chases), ammo-aware resupply trips,
// damaged-unit fallback, artillery support option, scout stays with squad.
const FP = 65536;
const FULL = 4096;
let rules, map, side, W, H, fields = [], centreIdx = -1, centreOpens = 0;
let lastSeen = {};
let resupplying = {}; // unit id -> true while on a resupply trip

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return (rules.terrainSpeed[map.terrain[ty * W + tx]] ?? 0) > 0;
}
function passable(x, y) { return passableTile(Math.floor(x / FP), Math.floor(y / FP)); }

function bfsField(gx, gy) {
  const f = new Int32Array(W * H).fill(-1);
  const q = new Int32Array(W * H); let qh = 0, qt = 0;
  let sx = Math.max(0, Math.min(W - 1, Math.floor(gx / FP))), sy = Math.max(0, Math.min(H - 1, Math.floor(gy / FP)));
  if (!passableTile(sx, sy)) {
    outer: for (let r = 1; r < 12; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++)
      if (passableTile(sx + dx, sy + dy)) { sx += dx; sy += dy; break outer; }
  }
  f[sy * W + sx] = 0; q[qt++] = sy * W + sx;
  while (qh < qt) {
    const cur = q[qh++], cx = cur % W, cy = (cur / W) | 0, d = f[cur] + 1;
    if (cx > 0 && f[cur - 1] < 0 && passableTile(cx - 1, cy)) { f[cur - 1] = d; q[qt++] = cur - 1; }
    if (cx < W - 1 && f[cur + 1] < 0 && passableTile(cx + 1, cy)) { f[cur + 1] = d; q[qt++] = cur + 1; }
    if (cy > 0 && f[cur - W] < 0 && passableTile(cx, cy - 1)) { f[cur - W] = d; q[qt++] = cur - W; }
    if (cy < H - 1 && f[cur + W] < 0 && passableTile(cx, cy + 1)) { f[cur + W] = d; q[qt++] = cur + W; }
  }
  return f;
}
function waypoint(u, field, gx, gy) {
  const tx = Math.floor(u.x / FP), ty = Math.floor(u.y / FP);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return [gx, gy];
  const cur = field[ty * W + tx];
  if (cur <= 2) return [gx, gy];
  let best = cur, bx = tx, by = ty;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (!passableTile(nx, ny)) continue;
    const v = field[ny * W + nx];
    if (v >= 0 && v < best) { best = v; bx = nx; by = ny; }
  }
  return [bx * FP + FP / 2, by * FP + FP / 2];
}
function driveTo(order, u, spec, gx, gy, fullSpeed) {
  let want = angleTo(u.x, u.y, gx, gy);
  const offsets = [0, 256, -256, 512, -512, 768, -768, 1024, -1024];
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1), rad = (a / FULL) * 2 * Math.PI;
    if (passable(u.x + Math.cos(rad) * FP * 1.6, u.y + Math.sin(rad) * FP * 1.6)) { want = a; break; }
  }
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  order.throttle = Math.abs(d) > 640 ? Math.round(FP * 0.25) : (fullSpeed ? FP : Math.round(FP * 0.8));
  if (u.blocked) { order.throttle = -FP; order.steer = (u.id % 2 ? FP : -FP); }
}
function faceToward(order, u, spec, tx, ty) {
  const d = angDiff(u.heading, angleTo(u.x, u.y, tx, ty));
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  order.throttle = 0;
}
function laneBlocked(u, tx, ty, friends) {
  const dx = tx - u.x, dy = ty - u.y, len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  for (const f of friends) {
    if (f.id === u.id || !f.alive || f.kind === "drone") continue;
    const t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t <= 0.05 || t >= 0.95) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 1.1) return true;
  }
  return false;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side; W = map.width; H = map.height;
    centreOpens = rules.centreOpensAt ?? 0;
    const cx = W * FP / 2, cy = H * FP / 2; let bd = Infinity;
    fields = (h.objectives || []).map((o, i) => {
      const d = dist(o.x, o.y, cx, cy); if (d < bd) { bd = d; centreIdx = i; }
      return bfsField(o.x, o.y);
    });
    lastSeen = {}; resupplying = {};
  },
  tick(o) {
    const orders = [];
    if (o.canMove === false) return { units: orders };
    const mine = o.units.filter(u => u.alive);
    if (!mine.length) return { units: orders };
    for (const c of o.contacts) lastSeen[c.id] = { x: c.x, y: c.y, tick: o.tick, kind: c.kind, heading: c.heading, speed: c.speed };
    let cenX = 0, cenY = 0; for (const u of mine) { cenX += u.x; cenY += u.y; } cenX /= mine.length; cenY /= mine.length;
    // squad focus: weakest contact near the squad (all shooters share it)
    let focus = null, fscore = Infinity;
    for (const c of o.contacts) {
      const dc = dist(cenX, cenY, c.x, c.y) / FP;
      if (dc > 46) continue;
      const s = (c.hpFrac / FP) * 30 + dc * 0.8 + (c.kind === "drone" ? 6 : 0);
      if (s < fscore) { fscore = s; focus = c; }
    }
    const objs = o.objectives || [];
    function objFor(u) {
      let best = -1, bs = -Infinity;
      for (let i = 0; i < objs.length; i++) {
        const ob = objs[i];
        if (i === centreIdx && o.tick < centreOpens) continue;
        if (ob.owner === side && ob.state === "held" && u.kind !== "apc") {
          // defend: only the two closest friendly units hold a taken objective
          let rank = 0; const myD = dist(u.x, u.y, ob.x, ob.y);
          for (const f of mine) if (f.id !== u.id && dist(f.x, f.y, ob.x, ob.y) < myD) rank++;
          if (rank >= 1) continue;
        }
        const d = dist(u.x, u.y, ob.x, ob.y) / FP;
        let s = ob.weight * 12 - d * 0.35;
        if (i === centreIdx && o.tick >= centreOpens && ob.owner !== side) s += 10;
        if (ob.state === "contested") s += 12;
        if (ob.owner !== null && ob.owner !== side) s += 5;
        if (u.kind === "apc" && ob.owner === side && ob.state === "held") s += 4;
        if (s > bs) { bs = s; best = i; }
      }
      return best;
    }
    const spawn = map.spawns[side];
    const spawnX = spawn[0] * FP + FP / 2, spawnY = spawn[1] * FP + FP / 2;
    for (const u of mine) {
      const spec = rules.units[u.kind];
      const gun = spec.gun || {};
      const order = { id: u.id };
      // target: focus if in my gun range (or close), else nearest contact
      let target = null, td = Infinity;
      for (const c of o.contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < td) { td = d; target = c; } }
      if (focus) {
        const fd = dist(u.x, u.y, focus.x, focus.y);
        const reach = (gun.maxRange || 0) * 1.25;
        if (fd <= Math.max(reach, FP * 30)) { target = focus; td = fd; }
      }
      const inRange = target && gun.maxRange && td <= gun.maxRange && td >= (gun.minRange || 0);
      const enemyClose = target && td < FP * 22;
      // ammo management: finite-ammo guns go home when nearly dry and safe
      const finiteAmmo = typeof u.ammo === "number" && u.ammo >= 0;
      if (finiteAmmo && u.ammo <= 2 && !enemyClose) resupplying[u.id] = true;
      if (resupplying[u.id] && finiteAmmo && u.ammo >= 12) resupplying[u.id] = false;
      // dodge incoming artillery
      let dodging = false;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 3.2 && inc.ticks <= 20) {
          const a = angleTo(inc.x, inc.y, u.x, u.y) + 1024;
          const rad = (a / FULL) * 2 * Math.PI;
          driveTo(order, u, spec, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, true);
          dodging = true; break;
        }
      }
      if (!dodging) {
        if (resupplying[u.id]) {
          if (dist(u.x, u.y, spawnX, spawnY) > FP * 2.2) driveTo(order, u, spec, spawnX, spawnY, true);
          else order.throttle = 0;
        } else if (u.hp < u.maxHp * 0.3 && target && td < FP * 18 && mine.length > 1) {
          // fall back toward squad centroid, keep facing the threat
          driveTo(order, u, spec, cenX, cenY, true);
        } else if (target && inRange && gun.mode === "direct") {
          faceToward(order, u, spec, target.x, target.y);
          if (u.kind === "mbt" && td < FP * 10) order.throttle = -Math.round(FP * 0.5);
          if (u.kind === "scout" && td < FP * 10) order.throttle = -Math.round(FP * 0.6);
        } else if (gun.mode === "indirect") {
          // artillery: hold a firing position 18-34 tiles from focus, else follow squad
          if (focus && td >= (gun.minRange || 0) && td <= gun.maxRange) faceToward(order, u, spec, focus.x, focus.y);
          else if (focus && td < (gun.minRange || 0)) {
            const a = angleTo(focus.x, focus.y, u.x, u.y), rad = (a / FULL) * 2 * Math.PI;
            driveTo(order, u, spec, u.x + Math.cos(rad) * FP * 8, u.y + Math.sin(rad) * FP * 8, true);
          } else driveTo(order, u, spec, cenX, cenY, false);
        } else if (target && td < FP * 34) {
          const band = u.kind === "mbt" ? FP * 22 : u.kind === "scout" ? FP * 16 : FP * 10;
          if (td > band) driveTo(order, u, spec, target.x, target.y, true);
          else faceToward(order, u, spec, target.x, target.y);
        } else {
          // cohesion leash: strays rejoin before capping alone
          const dc = dist(u.x, u.y, cenX, cenY) / FP;
          const oi = objFor(u);
          const leash = focus ? 14 : 20;
          if (dc > leash && u.kind !== "apc" && !(oi >= 0 && dist(u.x, u.y, objs[oi].x, objs[oi].y) <= (objs[oi].radius || FP * 4))) {
            driveTo(order, u, spec, cenX, cenY, true);
          } else if (oi >= 0 && fields[oi]) {
            const ob = objs[oi];
            const inside = dist(u.x, u.y, ob.x, ob.y) <= (ob.radius || FP * 4);
            if (inside && ob.owner === side && ob.state !== "contested") {
              order.throttle = 0; // hold the hill: presence keeps/locks it
              if (target) faceToward(order, u, spec, target.x, target.y);
            } else {
              const wp = waypoint(u, fields[oi], ob.x, ob.y);
              driveTo(order, u, spec, wp[0], wp[1], true);
            }
          } else {
            driveTo(order, u, spec, cenX, cenY, false);
          }
        }
      }
      // engineer abilities
      if (u.kind === "engineer") {
        const oi = objFor(u);
        const nearObj = oi >= 0 && dist(u.x, u.y, objs[oi].x, objs[oi].y) <= (objs[oi].radius || FP * 4) + FP;
        if (nearObj && enemyClose && (u.charges?.mine ?? 0) > 0) order.ability = "mine";
        else if (u.hp < u.maxHp * 0.45 && target && td < FP * 16 && (u.charges?.smoke ?? 0) > 0) order.ability = "smoke";
      }
      // weapons
      if (target && !resupplying[u.id]) {
        let ax = target.x, ay = target.y;
        if (gun.shellSpeed) {
          const ft = td / gun.shellSpeed;
          const rad = (target.heading / FULL) * 2 * Math.PI;
          ax += Math.round(Math.cos(rad) * target.speed * ft);
          ay += Math.round(Math.sin(rad) * target.speed * ft);
        }
        if (gun.mode === "direct") {
          order.aimAt = [ax, ay];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, ax, ay))) <= (gun.aimTolerance || 128);
          const halted = !order.throttle || Math.abs(order.throttle) < FP * 0.3;
          if (u.reload === 0 && aimed && inRange && !laneBlocked(u, ax, ay, mine)) order.fire = true;
        } else if (gun.mode === "indirect") {
          // shell flight 2s + 0.05s/tile; lead accordingly (20 ticks/s)
          const fticks = 40 + Math.round((td / FP) * 1);
          const rad = (target.heading / FULL) * 2 * Math.PI;
          const px = target.x + Math.round(Math.cos(rad) * target.speed * fticks);
          const py = target.y + Math.round(Math.sin(rad) * target.speed * fticks);
          if (u.reload === 0 && inRange) order.fire = [px, py];
        } else if (spec.secondary && u.reload2 === 0 && td <= spec.secondary.maxRange) {
          order.fire = true;
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
