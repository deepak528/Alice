'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The game ships as a single HTML file. Pull its logic <script> out into a real .js file so Node can
// load it and measure coverage. Leading blank lines keep line numbers matching index.html.
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const open = '<script id="logic">';
const startAt = html.indexOf(open) + open.length;
const source = html.slice(startAt, html.indexOf('</script>', startAt));
const padding = '\n'.repeat(html.slice(0, startAt).split('\n').length - 1);
const extracted = path.join(__dirname, '.extracted', 'maze-logic.js');
fs.mkdirSync(path.dirname(extracted), { recursive: true });
fs.writeFileSync(extracted, padding + source);
const L = require(extracted);

const DIFFS = Object.keys(L.DIFFICULTY);
const SEEDS = Array.from({ length: 200 }, (_, i) => i * 7919 + 1);
const key = (g, x, y) => y * g.width + x;

function dirBetween(a, b) {
  return Object.keys(L.DIRS).find((d) => a.x + L.DIRS[d][0] === b.x && a.y + L.DIRS[d][1] === b.y);
}

function corridorCells(g, c) {
  const cells = new Set();
  for (let i = c.lo; i <= c.hi; i++) cells.add(key(g, g.mainPath[i].x, g.mainPath[i].y));
  return cells;
}

// Proves a maze is winnable fairly: Alice never passes a creature without already holding its tool.
function solve(g) {
  const cleared = new Set(), held = new Set();
  for (;;) {
    const blocked = new Set();
    for (const c of g.creatures) if (!cleared.has(c.id)) for (const k of corridorCells(g, c)) blocked.add(k);
    const prev = L.bfs(g, g.start.x, g.start.y, (x, y) => blocked.has(key(g, x, y)));
    const reach = (p) => prev[key(g, p.x, p.y)] !== -1;
    for (const item of g.items) if (reach(item)) held.add(item.tool);
    if (reach(g.exit)) return true;
    const next = g.creatures.find((c) => !cleared.has(c.id) && held.has(L.CREATURES[c.type].tool) && reach(g.mainPath[c.lo - 1]));
    if (!next) return false;
    cleared.add(next.id);
  }
}

// Plays a whole game through the public move()/tick() API, like a careful player would.
function autoplay(g, maxMoves = 6000) {
  for (let moves = 0; g.status === 'playing' && moves < maxMoves; moves++) {
    const blocked = new Set();
    for (const c of g.creatures) {
      // Tea Party friends never block the way: Alice just walks up and answers their riddle.
      if (!g.tea && !c.cleared && !g.inventory.includes(L.CREATURES[c.type].tool)) for (const k of corridorCells(g, c)) blocked.add(k);
    }
    if (g.tea) for (const p of [g.table, ...g.props]) blocked.add(key(g, p.x, p.y));   // round the tea table and its guests
    if (g.rabbit && !g.rabbit.gone) blocked.add(key(g, g.rabbit.x, g.rabbit.y));   // the Tea Party: he stands on the lawn
    if (g.small) for (const b of g.blocks || []) if (b.kind === 'latch' && !b.open) blocked.add(key(g, b.x, b.y));   // too high for tiny Alice
    if (g.tea && g.alice.x <= g.landing.x1) {   // the landing lawn: eat the mushroom, then through the right little door
      const door = g.doors.find((d) => d.right), front = { x: door.x - 1, y: door.y };
      if (g.small && g.alice.x === front.x && g.alice.y === front.y) {
        const events = L.move(g, 'right');
        assert.deepEqual(events.map((e) => e.type), ['moved', 'throughLittleDoor'], `seed ${g.seed}`);
        continue;
      }
      const to = g.small ? front : g.sizers.find((z) => !z.taken);
      const way = L.pathTo(g, L.bfs(g, g.alice.x, g.alice.y, (x, y) => blocked.has(key(g, x, y))), to.x, to.y);
      assert.ok(way && way.length > 1, `stuck on the lawn at ${JSON.stringify(g.alice)} (seed ${g.seed})`);
      L.move(g, dirBetween(g.alice, way[1]));
      continue;
    }
    const prev = L.bfs(g, g.alice.x, g.alice.y, (x, y) => blocked.has(key(g, x, y)));
    const goals = g.small ? [g.caterpillar] : [   // Map 2.0: tiny Alice heads for the mushroom first
      ...g.items.filter((i) => !i.taken),
      ...g.creatures.filter((c) => !c.cleared && (g.tea || g.inventory.includes(L.CREATURES[c.type].tool))),
      ...(g.tea && !g.key ? [g.seat] : []),   // then to her chair at the tea party
      ...(g.key ? [g.exit] : []),
    ];
    const route = goals.map((p) => L.pathTo(g, prev, p.x, p.y)).find((r) => r && r.length > 1);
    assert.ok(route, `stuck at ${JSON.stringify(g.alice)} (seed ${g.seed})`);
    const events = L.move(g, dirBetween(g.alice, route[1]));
    if (events.some((e) => e.type === 'riddle')) L.answer(g, true);
    if (events.some((e) => e.type === 'whoAreYou')) L.introduce(g, 'alice');
    if (events.some((e) => e.type === 'sit')) {   // decorate the cake as the Hatter asks, then his riddle, then up
      const done = g.cake.order.flatMap((t) => L.decorate(g, t)).map((e) => e.type);
      assert.equal(done[done.length - 1], 'cakeDone', `seed ${g.seed}: the cake decorated`);
      L.answer(g, true);
      L.standUp(g);
    }
    if (moves % 2) L.tick(g);
  }
  return g;
}

function adjacentTo(g, target) {
  const [x, y] = Object.values(L.DIRS).map(([dx, dy]) => [target.x + dx, target.y + dy])
    .find(([nx, ny]) => L.isOpen(g, nx, ny));
  return { x, y };
}

// ---------- Maze generation ----------

test('mazes are perfect: every floor tile connected, no loops', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS.slice(0, 50)) {
      const g = L.createGame({ seed, difficulty });
      let floor = 0, edges = 0;
      for (let y = 0; y < g.height; y++) {
        for (let x = 0; x < g.width; x++) {
          if (!L.isOpen(g, x, y)) continue;
          floor++;
          if (L.isOpen(g, x + 1, y)) edges++;
          if (L.isOpen(g, x, y + 1)) edges++;
        }
      }
      const prev = L.bfs(g, 1, 1);
      assert.equal(prev.filter((p) => p !== -1).length, floor, 'all floor reachable');
      assert.equal(edges, floor - 1, 'tree: no loops');
      for (let x = 0; x < g.width; x++) {
        assert.ok(!L.isOpen(g, x, 0) && !L.isOpen(g, x, g.height - 1), 'top and bottom walls');
      }
      for (let y = 0; y < g.height; y++) {
        assert.ok(!L.isOpen(g, 0, y) && !L.isOpen(g, g.width - 1, y), 'left and right walls');
      }
      assert.ok(L.isOpen(g, g.exit.x, g.exit.y), 'exit in the bottom-right corner is open');
    }
  }
});

test('same seed rebuilds the same maze; different seeds differ', () => {
  const snapshot = (g) => JSON.stringify([Array.from(g.grid), g.creatures, g.items]);
  assert.equal(snapshot(L.createGame({ seed: 42, difficulty: 'hard' })), snapshot(L.createGame({ seed: 42, difficulty: 'hard' })));
  assert.notEqual(snapshot(L.createGame({ seed: 42, difficulty: 'hard' })), snapshot(L.createGame({ seed: 43, difficulty: 'hard' })));
  assert.ok(Number.isInteger(L.createGame().seed), 'random seed when none given');
});

// ---------- Acceptance criterion 3: every maze is fairly winnable ----------

test('200 random mazes per difficulty: winnable, each tool reachable before its creature', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS) {
      const g = L.createGame({ seed, difficulty });
      assert.ok(solve(g), `${difficulty} seed ${seed} not solvable`);
      const spots = new Set(g.items.map((i) => key(g, i.x, i.y)));
      assert.equal(spots.size, g.items.length, 'tools never share a tile');
      for (const item of g.items) {
        assert.ok(L.isOpen(g, item.x, item.y), 'tool on floor');
        assert.ok(!(item.x === g.start.x && item.y === g.start.y), 'tool not on start');
        assert.ok(!g.creatures.some((c) => corridorCells(g, c).has(key(g, item.x, item.y))), 'tool not under a creature');
      }
    }
  }
});

test('tools hide off the main route, so Alice has to explore', () => {
  for (const difficulty of DIFFS) {
    let onRoute = 0, total = 0;
    for (const seed of SEEDS) {
      const g = L.createGame({ seed, difficulty });
      const route = new Set(g.mainPath.map((p) => key(g, p.x, p.y)));
      total += g.items.length;
      onRoute += g.items.filter((i) => route.has(key(g, i.x, i.y))).length;
    }
    // Tiny Easy mazes occasionally have no side turnings left; allow at most 1% there.
    assert.ok(onRoute <= (difficulty === 'easy' ? total * 0.01 : 0), `${difficulty}: ${onRoute}/${total} tools on the route`);
  }
});

test('creatures really block the way: exit unreachable while they all stand', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS.slice(0, 50)) {
      const g = L.createGame({ seed, difficulty });
      const blocked = new Set(g.creatures.flatMap((c) => [...corridorCells(g, c)]));
      const prev = L.bfs(g, 1, 1, (x, y) => blocked.has(key(g, x, y)));
      assert.equal(prev[key(g, g.exit.x, g.exit.y)], -1);
    }
  }
});

// ---------- Acceptance criterion 6: difficulty table ----------

test('difficulty settings match the agreed table', () => {
  const expected = {
    // Landscape: about twice the original 11/17/23 width and 10% more height, kept odd.
    // Fog radius raised 40% from the original 3 / 2.5 / 2.
    easy: { width: 23, height: 13, creatures: 3, wanderers: 0, hearts: null, fog: 4.2 },
    medium: { width: 35, height: 19, creatures: 4, wanderers: 2, hearts: 3, fog: 3.5 },
    hard: { width: 45, height: 25, creatures: 5, wanderers: 3, hearts: 3, fog: 2.8 },
  };
  for (const [difficulty, want] of Object.entries(expected)) {
    for (const seed of SEEDS) {
      const g = L.createGame({ seed, difficulty });
      assert.equal(g.width, want.width);
      assert.equal(g.height, want.height);
      assert.equal(g.grid.length, want.width * want.height);
      assert.equal(g.creatures.length, want.creatures);
      assert.equal(new Set(g.creatures.map((c) => c.type)).size, want.creatures, 'one of each creature type');
      assert.equal(g.creatures.filter((c) => c.wander).length, want.wanderers, `${difficulty} seed ${seed} wanderers`);
      assert.equal(g.hearts, want.hearts);
      assert.equal(g.cfg.fogRadius, want.fog);
      for (const c of g.creatures) {
        if (c.wander) assert.ok(L.CREATURES[c.type].canWander, `${c.type} must never wander`);
      }
    }
  }
});

test('creature list is the agreed five, each with its own tool', () => {
  const pairs = Object.fromEntries(Object.entries(L.CREATURES).map(([k, v]) => [k, v.tool]));
  assert.deepEqual(pairs, { dog: 'bone', hatter: 'teacup', cat: 'snack', rabbit: 'watch', queen: 'paint' });
  assert.deepEqual(Object.keys(L.TOOLS).sort(), ['bone', 'paint', 'snack', 'teacup', 'watch'], 'no tool left over');
  for (const tool of Object.values(pairs)) assert.ok(L.TOOLS[tool], `${tool} defined`);
  assert.equal(L.CREATURES.hatter.canWander, false);
  assert.equal(L.CREATURES.cat.canWander, false);
});

// ---------- Acceptance criteria 2 & 4: moving, tools, creatures ----------

test('walls block movement', () => {
  const g = L.createGame({ seed: 7 });
  const events = L.move(g, 'up');   // (1,0) is the border wall
  assert.deepEqual(events, [{ type: 'wall' }]);
  assert.deepEqual(g.alice, { x: 1, y: 1 });
  assert.equal(g.steps, 0);
});

test('walking onto a tool picks it up', () => {
  const g = L.createGame({ seed: 11, difficulty: 'medium' });
  const item = g.items[0];
  g.alice = adjacentTo(g, item);
  const events = L.move(g, dirBetween(g.alice, item));
  const pickup = events.find((e) => e.type === 'pickup');
  assert.equal(pickup.tool, item.tool);
  const info = L.TOOLS[item.tool];
  assert.equal(pickup.text, `Item Collected: ${info.name} ${info.emoji}`);
  assert.equal(pickup.tip, info.tip);
  assert.ok(item.taken);
  assert.deepEqual(g.inventory, [item.tool]);
  assert.equal(g.steps, 1);
});

test('holding an arrow walks at a steady pace; a long press is 30% faster', () => {
  const { stepMs, longPressMs, firstRepeatMs } = L.WALK;
  assert.equal(L.stepInterval(0), stepMs);
  assert.equal(L.stepInterval(longPressMs - 1), stepMs, 'normal pace until the long press kicks in');
  const stepsPerSecond = (ms) => 1000 / L.stepInterval(ms);
  assert.ok(Math.abs(stepsPerSecond(longPressMs) / stepsPerSecond(0) - 1.3) < 1e-9, 'exactly 30% more steps per second');
  assert.equal(L.stepInterval(10000), L.stepInterval(longPressMs), 'stays at the boosted pace while held');
  assert.ok(firstRepeatMs > stepMs, 'a quick tap is one step: the first repeat waits a little longer');
});

test('a creature blocks Alice and gives a hint when she lacks its tool', () => {
  const g = L.createGame({ seed: 5, difficulty: 'easy' });
  const c = g.creatures[0];
  g.alice = { ...g.mainPath[c.pathIndex - 1] };
  const before = { ...g.alice };
  const events = L.move(g, dirBetween(g.alice, c));
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'blocked');
  assert.equal(events[0].text, L.CREATURES[c.type].hint);
  assert.deepEqual(g.alice, before);
  assert.equal(g.hearts, null, 'easy never loses hearts');
});

test('carrying the right tool clears the creature, then the way is open', () => {
  const g = L.createGame({ seed: 5, difficulty: 'easy' });
  const c = g.creatures[0];
  const tool = L.CREATURES[c.type].tool;
  g.alice = { ...g.mainPath[c.pathIndex - 1] };
  g.inventory = ['bone', tool].filter((t, i, a) => a.indexOf(t) === i);
  const events = L.move(g, dirBetween(g.alice, c));
  assert.equal(events[0].type, 'cleared');
  assert.equal(events[0].text, L.CREATURES[c.type].cleared);
  assert.ok(c.cleared);
  assert.ok(!g.inventory.includes(tool));
  assert.deepEqual(g.used, [tool]);
  L.move(g, dirBetween(g.alice, c));
  assert.deepEqual(g.alice, { x: c.x, y: c.y }, 'Alice can now step where the creature was');
});

test('reaching the exit wins and freezes the game', () => {
  const g = L.createGame({ seed: 9, difficulty: 'hard' });
  g.alice = { ...g.mainPath[g.mainPath.length - 2] };
  const events = L.move(g, dirBetween(g.alice, g.exit));
  assert.deepEqual(events.map((e) => e.type), ['moved', 'won']);
  assert.equal(g.status, 'won');
  assert.deepEqual(L.move(g, 'up'), []);
  assert.deepEqual(L.tick(g), []);
});

// ---------- Acceptance criterion 6: wanderers, hearts, losing ----------

test('wanderers patrol only their own corridor; stay-put creatures never move', () => {
  const g = L.createGame({ seed: 3, difficulty: 'hard' });
  const homes = g.creatures.map((c) => ({ ...c }));
  const visited = new Map(g.creatures.map((c) => [c.id, new Set()]));
  for (let i = 0; i < 200; i++) {
    L.tick(g);
    for (const c of g.creatures) {
      assert.ok(corridorCells(g, homes[c.id]).has(key(g, c.x, c.y)), `${c.type} left its corridor`);
      visited.get(c.id).add(key(g, c.x, c.y));
    }
  }
  for (const c of g.creatures) {
    if (c.wander) assert.ok(visited.get(c.id).size > 1, `${c.type} should move`);
    else assert.equal(visited.get(c.id).size, 1, `${c.type} should stay put`);
  }
});

function wandererSetup(seed = 21) {
  const g = L.createGame({ seed, difficulty: 'medium' });
  const c = g.creatures.find((x) => x.wander && x.lo >= 5);
  // The wanderer is at the near end of its corridor; Alice walked up the route and stands just outside it.
  c.pathIndex = c.lo; c.x = g.mainPath[c.lo].x; c.y = g.mainPath[c.lo].y;
  const at = c.lo - 1;
  g.alice = { ...g.mainPath[at] };
  return { g, c, at };
}

test('bumping a wanderer without its tool costs a heart and sends Alice back to the start', () => {
  const { g, c } = wandererSetup();
  g.inventory = ['watch'].filter((t) => t !== L.CREATURES[c.type].tool);
  const held = [...g.inventory], cleared = g.creatures.map((x) => x.cleared);
  const events = L.move(g, dirBetween(g.alice, c));
  assert.equal(events[0].type, 'hurt');
  assert.equal(g.hearts, 2);
  assert.deepEqual(g.alice, g.start);
  assert.ok(g.invuln > 0);
  assert.deepEqual(g.inventory, held, 'she keeps the tools she holds');
  assert.deepEqual(g.creatures.map((x) => x.cleared), cleared, 'creatures stay as they were');
});

test('on modes with hearts a stay-put creature frightens Alice too; on Easy it only blocks', () => {
  const g = L.createGame({ seed: 21, difficulty: 'medium' });
  const c = g.creatures.find((x) => !x.wander);
  g.alice = { ...g.mainPath[c.pathIndex - 1] };
  const events = L.move(g, dirBetween(g.alice, c));
  assert.equal(events[0].type, 'hurt');
  assert.equal(g.hearts, 2);
  assert.deepEqual(g.alice, g.start);
});

test('a wanderer stepping onto Alice also frightens her, but not while she is recovering', () => {
  const { g, c } = wandererSetup(33);
  c.dir = -1;
  c.pathIndex = c.lo + 1; c.x = g.mainPath[c.lo + 1].x; c.y = g.mainPath[c.lo + 1].y;
  g.alice = { ...g.mainPath[c.lo] };
  g.invuln = 2;
  assert.deepEqual(L.tick(g), [], 'no harm while recovering');
  assert.equal(g.hearts, 3);
  c.dir = -1;
  g.invuln = 0;
  const events = L.tick(g);
  assert.equal(events[0].type, 'hurt');
  assert.equal(g.hearts, 2);
});

test('a wanderer that walks into Alice while she holds its tool is cleared', () => {
  const { g, c } = wandererSetup(44);
  c.dir = -1;
  c.pathIndex = c.lo + 1; c.x = g.mainPath[c.lo + 1].x; c.y = g.mainPath[c.lo + 1].y;
  g.alice = { ...g.mainPath[c.lo] };
  g.inventory = [L.CREATURES[c.type].tool];
  const events = L.tick(g);
  assert.equal(events[0].type, 'cleared');
  assert.ok(c.cleared);
});

test('losing every heart ends the game as lost', () => {
  const { g, c } = wandererSetup();
  g.hearts = 1;
  const events = L.move(g, dirBetween(g.alice, c));
  assert.deepEqual(events.map((e) => e.type), ['hurt', 'lost']);
  assert.equal(g.status, 'lost');
});

// ---------- Acceptance criterion 5: fog ----------

test('fog: only nearby tiles visible, explored tiles remembered, fog off shows all', () => {
  const g = L.createGame({ seed: 12, difficulty: 'medium', fog: true });
  const R = g.cfg.fogRadius;
  assert.ok(L.isVisible(g, 1, 1));
  assert.ok(L.isVisible(g, 1 + Math.floor(R), 1));
  assert.ok(!L.isVisible(g, 1 + Math.ceil(R) + 1, 1));
  assert.ok(!L.isVisible(g, g.exit.x, g.exit.y));
  assert.equal(g.seen[key(g, 1, 1)], 1);
  assert.equal(g.seen[key(g, g.exit.x, g.exit.y)], 0);

  // Walk 12 tiles up the route; the start stays remembered but drops out of sight.
  for (const c of g.creatures) c.cleared = true;
  for (let i = 1; i <= 12; i++) L.move(g, dirBetween(g.alice, g.mainPath[i]));
  assert.deepEqual(g.alice, g.mainPath[12]);
  assert.ok(!L.inSight(g, 1, 1));
  assert.equal(g.seen[key(g, 1, 1)], 1);

  g.fog = false;
  assert.ok(L.isVisible(g, g.exit.x, g.exit.y));
});

// ---------- 3D view: facing and ray casting ----------

test('turning: right is clockwise, left undoes right, four turns come back round', () => {
  assert.equal(L.turn('up', 'right'), 'right');
  assert.equal(L.turn('up', 'left'), 'left');
  for (const f of L.FACINGS) {
    assert.equal(L.turn(L.turn(f, 'right'), 'left'), f);
    assert.equal(L.turn(L.turn(L.turn(L.turn(f, 'right'), 'right'), 'right'), 'right'), f);
    assert.equal(L.opposite(L.opposite(f)), f);
    assert.notEqual(L.opposite(f), f);
  }
  assert.equal(L.opposite('up'), 'down');
  assert.equal(L.opposite('left'), 'right');
});

test('walking on in 3D follows a single bend, but stops at junctions and dead ends', () => {
  // # = hedge. Alice stands at the marked tile in each little maze.
  const maze = (...rows) => ({
    width: rows[0].length, height: rows.length, grid: rows.join('').split('').map((ch) => (ch === '#' ? 1 : 0)),
  });
  const bend = maze(
    '#####',
    '#A..#',   // corridor turns down at the end
    '###.#',
    '#####');
  assert.equal(L.followCorridor(bend, 1, 1, 'right'), 'right', 'way ahead open: keep going');
  assert.equal(L.followCorridor(bend, 3, 1, 'right'), 'down', 'hedge ahead, one bend: follow it');
  assert.equal(L.followCorridor(bend, 3, 2, 'up'), 'up', 'came back up: open ahead');
  assert.equal(L.followCorridor(bend, 3, 1, 'up'), 'left', 'the bend works whichever way round');
  const tee = maze(
    '#####',
    '#...#',
    '##.##',   // reaching the top of the T: left or right is the player's choice
    '#####');
  assert.equal(L.followCorridor(tee, 2, 1, 'up'), 'up');
  const deadEnd = maze(
    '####',
    '#..#',
    '####');
  assert.equal(L.followCorridor(deadEnd, 2, 1, 'right'), 'right');
  // A real maze: every result is a direction Alice can walk, or her old facing.
  const g = L.createGame({ seed: 9, difficulty: 'hard' });
  for (let y = 1; y < g.height - 1; y++) {
    for (let x = 1; x < g.width - 1; x++) {
      if (!L.isOpen(g, x, y)) continue;
      for (const f of L.FACINGS) {
        const way = L.followCorridor(g, x, y, f);
        assert.ok(way === f || L.isOpen(g, x + L.DIRS[way][0], y + L.DIRS[way][1]));
        assert.notEqual(way, L.opposite(f), 'never turns Alice right round');
      }
    }
  }
});

test('ray casting finds the nearest wall in each direction from a tile centre', () => {
  const g = L.createGame({ seed: 4, difficulty: 'medium' });
  // Straight up from the start: the border wall is half a tile away.
  const up = L.castRay(g, 1.5, 1.5, 0, -1);
  assert.equal(up.dist, 0.5);
  assert.equal(up.side, 1);
  assert.deepEqual([up.x, up.y], [1, 0]);
  // Along each axis, the hit must be the first wall tile when walking tile by tile.
  for (const [dx, dy] of Object.values(L.DIRS)) {
    let x = 1, y = 1;
    while (L.isOpen(g, x + dx, y + dy)) { x += dx; y += dy; }
    const ray = L.castRay(g, 1.5, 1.5, dx, dy);
    assert.deepEqual([ray.x, ray.y], [x + dx, y + dy]);
    assert.equal(ray.dist, Math.abs(x - 1) + Math.abs(y - 1) + 0.5);
  }
  // Diagonal rays stop at a wall and report a hit position on its face.
  for (let a = 0; a < Math.PI * 2; a += 0.37) {
    const ray = L.castRay(g, 1.5, 1.5, Math.cos(a), Math.sin(a));
    assert.ok(!L.isOpen(g, ray.x, ray.y), 'ray ends in a wall');
    assert.ok(ray.dist > 0 && ray.hit >= 0 && ray.hit < 1);
  }
});

test('line of sight: a ray aimed at a point stops short of it (dist < 1) exactly when a hedge stands in between', () => {
  // The 3D view asks this to know whether a creature, tool or effect is hidden behind a hedge. Reference: clip the
  // straight line against every hedge tile near it (Liang–Barsky), which is exact.
  const g = L.createGame({ seed: 9, difficulty: 'medium' });
  const crosses = (x0, y0, x1, y1, mx, my) => {
    let t0 = 0, t1 = 1;
    for (const [p, q] of [[x0 - x1, x0 - mx], [x1 - x0, mx + 1 - x0], [y0 - y1, y0 - my], [y1 - y0, my + 1 - y0]]) {
      if (p === 0) { if (q < 0) return false; continue; }
      if (p < 0) t0 = Math.max(t0, q / p); else t1 = Math.min(t1, q / p);
    }
    return t0 < t1;
  };
  let hidden = 0, seen = 0;
  for (let ay = 1; ay < g.height - 1; ay++) {
    for (let ax = 1; ax < g.width - 1; ax++) {
      if (!L.isOpen(g, ax, ay)) continue;
      const x0 = ax + 0.637, y0 = ay + 0.289;   // off-centre, as the camera usually is, and never on a tile corner's line
      for (let by = ay - 4; by <= ay + 4; by++) {
        for (let bx = ax - 4; bx <= ax + 4; bx++) {
          if ((bx === ax && by === ay) || !L.isOpen(g, bx, by)) continue;
          const x1 = bx + 0.5, y1 = by + 0.5;
          let blocked = false;
          for (let my = Math.min(ay, by); my <= Math.max(ay, by) && !blocked; my++) {
            for (let mx = Math.min(ax, bx); mx <= Math.max(ax, bx); mx++) {
              if (!L.isOpen(g, mx, my) && crosses(x0, y0, x1, y1, mx, my)) { blocked = true; break; }
            }
          }
          assert.equal(L.castRay(g, x0, y0, x1 - x0, y1 - y0).dist < 1, blocked, `from ${x0},${y0} to ${x1},${y1}`);
          if (blocked) hidden++; else seen++;
        }
      }
    }
  }
  assert.ok(hidden > 1000 && seen > 1000, `both cases checked (${hidden} hidden, ${seen} in view)`);
});

// '#' = hedge: an east–west corridor 7 tiles long.
const CORRIDOR = { width: 9, height: 3, grid: ['#########', '#.......#', '#########'].join('').split('').map((ch) => (ch === '#' ? 1 : 0)) };

test('follow camera: the full distance behind Alice down an open corridor', () => {
  assert.deepEqual(L.followCamera(CORRIDOR, 5.5, 1.5, 1, 0, 1.5), { x: 4, y: 1.5, dist: 1.5 }, 'facing east');
  assert.deepEqual(L.followCamera(CORRIDOR, 5.5, 1.5, -1, 0, 0.65), { x: 6.15, y: 1.5, dist: 0.65 }, 'facing west');
});

test('camera button: behind Alice, then over her shoulder, then through her eyes, then round again', () => {
  assert.deepEqual(L.CAMERAS, ['follow', 'shoulder', 'eyes']);
  assert.equal(L.nextCamera('follow'), 'shoulder');
  assert.equal(L.nextCamera('shoulder'), 'eyes');
  assert.equal(L.nextCamera('eyes'), 'follow');
  assert.equal(L.nextCamera('something old'), 'follow', 'an unknown saved camera starts the round again');
});

test('shoulder camera: out to Alice’s right and a little behind, kept clear of the hedges', () => {
  const near = (a, b) => Math.abs(a - b) < 1e-12;
  const east = L.shoulderCamera(CORRIDOR, 5.5, 1.5, 1, 0, 0.55, 0.24);   // facing east, her right is south
  assert.ok(near(east.x, 4.95) && near(east.y, 1.74) && near(east.dist, 0.55) && near(east.side, 0.24));
  const west = L.shoulderCamera(CORRIDOR, 5.5, 1.5, -1, 0, 0.55, 0.24);   // facing west, her right is north
  assert.ok(near(west.x, 6.05) && near(west.y, 1.26));
  const wide = L.shoulderCamera(CORRIDOR, 5.5, 1.5, 1, 0, 0.55, 0.8);   // too far out: the side hedge stops it
  assert.ok(near(wide.side, 0.5 - L.CAMERA_GAP) && near(wide.y, 2 - L.CAMERA_GAP));
  const deadEnd = L.shoulderCamera(CORRIDOR, 1.5, 1.5, 1, 0, 0.55, 0.24);   // her back to a hedge: pulled in like the follow camera
  assert.ok(near(deadEnd.dist, 0.5 - L.CAMERA_GAP));
  for (const difficulty of DIFFS) {   // in real mazes it always stands on open floor
    for (const seed of SEEDS.slice(0, 20)) {
      const g = L.createGame({ seed, difficulty });
      for (let y = 0; y < g.height; y++) {
        for (let x = 0; x < g.width; x++) {
          if (!L.isOpen(g, x, y)) continue;
          for (const [dx, dy] of Object.values(L.DIRS)) {
            const cam = L.shoulderCamera(g, x + 0.5, y + 0.5, dx, dy, 0.55, 0.24);
            assert.ok(L.isOpen(g, Math.floor(cam.x), Math.floor(cam.y)), `${difficulty} ${seed}: camera in a hedge at ${cam.x}, ${cam.y}`);
          }
        }
      }
    }
  }
});

test('camera zoom: pulled back down a long corridor while Alice walks, in close when she stands beside someone', () => {
  assert.equal(L.openAhead(CORRIDOR, 1, 1, 1, 0), 6, 'six open tiles east of the west end');
  assert.equal(L.openAhead(CORRIDOR, 1, 1, 0, 1), 0, 'a hedge right beside her');
  const g = L.createGame({ seed: 12, difficulty: 'easy', chase: true }), way = g.garden.way;
  g.alice = { x: 2, y: way };   // on the lawn, the way into the maze straight ahead
  assert.ok(L.openAhead(g, 2, way, 1, 0) >= L.LONG_CORRIDOR);
  assert.equal(L.cameraZoom(g, 'right', true), 1, 'walking down a long way: pulled back');
  assert.equal(L.cameraZoom(g, 'left', true), 0, 'walking at a hedge: as usual');
  assert.equal(L.cameraZoom(g, 'right', false), -1, 'standing by her sister and Dinah: in close');
  g.alice = { x: 6, y: g.garden.y1 };   // the bottom of the lawn, nobody near
  assert.equal(L.besideSomeone(g), false);
  assert.equal(L.cameraZoom(g, 'right', false), 0);
  const r = Object.assign(g.rabbit, { x: 7, y: g.garden.y1 });   // the Rabbit at the bottom of the lawn, away from the others
  g.alice = { x: 6, y: g.garden.y1 - 1 };   // a step from him, corner to corner counts
  assert.equal(L.besideSomeone(g), true);
  r.gone = true;
  assert.equal(L.besideSomeone(g), false, 'not once he’s gone down the hole');
  const tea = L.createGame({ seed: 12, difficulty: 'easy', story: true });
  tea.alice = { ...tea.table };
  assert.equal(L.besideSomeone(tea), true, 'the tea table');
  tea.alice = { x: tea.caterpillar.x, y: tea.caterpillar.y + 1 };
  assert.equal(L.besideSomeone(tea), true, 'the Caterpillar');
  const c = tea.creatures[0];
  tea.alice = { x: c.x + 1, y: c.y };
  assert.equal(L.besideSomeone(tea), true, 'a friend');
});

test('follow camera: a hedge close behind Alice pulls it in, but never past her', () => {
  const near = (a, b) => Math.abs(a - b) < 1e-12;
  const deadEnd = L.followCamera(CORRIDOR, 1.5, 1.5, 1, 0, 1.5);   // her back to the west end, half a tile away
  assert.ok(near(deadEnd.dist, 0.5 - L.CAMERA_GAP) && near(deadEnd.x, 1 + L.CAMERA_GAP) && deadEnd.y === 1.5);
  const walking = L.followCamera(CORRIDOR, 2.2, 1.5, 1, 0, 1.5);   // stepping away from it, the camera backs out too
  assert.ok(near(walking.dist, 1.2 - L.CAMERA_GAP));
  const side = L.followCamera(CORRIDOR, 5.5, 1.5, 0, -1, 1.5);   // turned to face a side hedge: one's behind her too
  assert.ok(near(side.dist, 0.5 - L.CAMERA_GAP) && near(side.y, 2 - L.CAMERA_GAP));
  const squeezed = L.followCamera(CORRIDOR, 1.1, 1.5, 1, 0, 1.5);   // nearer than the gap: the camera stays on Alice
  assert.deepEqual(squeezed, { x: 1.1, y: 1.5, dist: 0 });
});

test('follow camera: in real mazes it always stands on open floor, clear of the hedge behind it', () => {
  for (const [seed, difficulty] of [[4, 'easy'], [9, 'medium'], [42, 'hard']]) {
    const g = L.createGame({ seed, difficulty });
    let clamped = 0, checked = 0;
    for (let y = 1; y < g.height - 1; y++) {
      for (let x = 1; x < g.width - 1; x++) {
        if (!L.isOpen(g, x, y)) continue;
        // Alice at the tile's centre, or part way into an open neighbour (as she's drawn mid-step). Not exactly
        // on the tile edge: a camera looking straight along that line would sit on the hedge's very surface.
        const spots = [[x + 0.5, y + 0.5]];
        for (const [dx, dy] of Object.values(L.DIRS)) {
          if (L.isOpen(g, x + dx, y + dy)) for (const t of [0.2, 0.45, 0.7]) spots.push([x + 0.5 + dx * t, y + 0.5 + dy * t]);
        }
        for (const [ax, ay] of spots) {
          for (let a = 0; a < Math.PI * 2; a += Math.PI / 16) {   // every facing, and the angles in between mid-turn
            const dx = Math.cos(a), dy = Math.sin(a);
            const cam = L.followCamera(g, ax, ay, dx, dy, 1.5);
            assert.ok(L.isOpen(g, Math.floor(cam.x), Math.floor(cam.y)), `camera in a hedge at ${cam.x}, ${cam.y}`);
            assert.ok(cam.dist >= 0 && cam.dist <= 1.5);
            assert.ok(Math.abs(Math.hypot(ax - cam.x, ay - cam.y) - cam.dist) < 1e-9, 'straight behind her');
            const behind = L.castRay(g, cam.x, cam.y, -dx, -dy).dist;
            if (cam.dist < 1.5) {
              clamped++;
              assert.ok(behind >= L.CAMERA_GAP - 1e-9, `only ${behind} from the hedge behind`);
            }
            checked++;
          }
        }
      }
    }
    assert.ok(clamped > checked * 0.1 && clamped < checked, `${difficulty}: some views clamped (${clamped}/${checked})`);
  }
});

// ---------- Functional: full games played through the public API ----------

test('simulated playthroughs win every difficulty without losing a heart', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS.slice(0, 40)) {
      const g = autoplay(L.createGame({ seed, difficulty, fog: true }));
      assert.equal(g.status, 'won', `${difficulty} seed ${seed}`);
      assert.equal(g.hearts, L.DIFFICULTY[difficulty].hearts);
      assert.equal(g.creatures.filter((c) => !c.cleared).length, 0, 'every creature sent away');
      assert.equal(g.used.length, g.creatures.length);
    }
  }
});

// ---------- Map 2.0: tiny Alice and the Caterpillar ----------

test('Map 2.0: Alice lands full size, and past the little doors the Caterpillar can always be reached before any creature', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS) {
      const g = L.createGame({ seed, difficulty, story: true });
      assert.equal(g.small, false, 'she lands full size; the mushroom on the lawn shrinks her');
      const cat = g.caterpillar, from = g.mainPath[0];
      assert.ok(cat && !cat.gone, 'a Caterpillar');
      assert.ok(!(cat.x === from.x && cat.y === from.y), 'not on the start');
      assert.ok(!g.items.some((i) => i.x === cat.x && i.y === cat.y), 'no tool under him');
      const blocked = new Set();
      for (const c of g.creatures) for (const k of corridorCells(g, c)) blocked.add(k);
      const prev = L.bfs(g, from.x, from.y, (x, y) => blocked.has(key(g, x, y)));
      assert.notEqual(prev[key(g, cat.x, cat.y)], -1, `${difficulty} seed ${seed}: Caterpillar reachable past no creature`);
      assert.ok(g.creatures.length > 0, 'friends to meet');
    }
  }
});

test('Map 2.0 off: Home and Wonderland play exactly as before', () => {
  for (const seed of SEEDS.slice(0, 20)) {
    const plain = L.createGame({ seed, difficulty: 'medium' });
    assert.equal(plain.small, false);
    assert.equal(plain.caterpillar, null);
  }
});

test('Tea Party has no tools and nobody can hurt Alice: no items, no hearts', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS.slice(0, 50)) {
      const g = L.createGame({ seed, difficulty, story: true });
      assert.deepEqual(g.items, []);
      assert.equal(g.hearts, null);
      assert.equal(g.riddle, null);
    }
  }
});

test('Tea Party lawn: new door colours and a moved bench and fountain each game, never in the way; a restart keeps them', () => {
  const looks = new Set();
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS.slice(0, 60)) {
      const g = L.createGame({ seed, difficulty, story: true }), again = L.createGame({ seed, difficulty, story: true });
      assert.deepEqual([...g.doors.map((d) => d.paint)].sort(), [0, 1, 2], 'pink, blue and yellow, one each');
      assert.deepEqual([g.doors.map((d) => d.paint), g.decor], [again.doors.map((d) => d.paint), again.decor], 'the same seed: the same lawn');
      assert.deepEqual(g.decor.slice(0, 2).map((d) => d.kind), ['bench', 'fountain']);
      const prev = L.bfs(g, g.start.x, g.start.y), z = g.sizers[0];
      for (const d of g.decor.slice(0, 2)) {
        assert.equal(g.grid[d.y * g.width + d.x], 1, 'in the way, like a hedge');
        assert.ok(d.x >= 2 && d.x <= L.TEA.landing - 1 && !(d.x === z.x && d.y === z.y));
        assert.ok(!(d.y === g.start.y) && !(d.x === g.rabbit.x && d.y === g.rabbit.y), 'not where Alice lands or the Rabbit waits');
      }
      assert.notEqual(prev[z.y * g.width + z.x], -1, `${difficulty} seed ${seed}: the mushroom can be reached`);
      for (const d of g.doors) assert.notEqual(prev[d.y * g.width + L.TEA.landing], -1, 'every little door can be reached');
      looks.add(JSON.stringify([g.doors.map((d) => d.paint), g.decor]));
    }
  }
  assert.ok(looks.size > 40, `lawns differ from game to game (${looks.size} kinds)`);
});

test('Home and Wonderland still have tools and hearts', () => {
  for (const difficulty of DIFFS) {
    const g = L.createGame({ seed: 12, difficulty });
    assert.ok(g.items.length > 0, `${difficulty}: tools to find`);
    assert.equal(g.hearts, L.DIFFICULTY[difficulty].hearts);
  }
});

test('tiny Alice is only blocked by creatures, never asked a riddle, even by a wanderer walking into her', () => {
  for (const difficulty of ['medium', 'hard']) {
    const g = L.createGame({ seed: 21, difficulty, story: true });
    g.small = true;   // as if she'd eaten the landing lawn's mushroom
    const c = g.creatures[0];
    g.alice = { ...g.mainPath[c.pathIndex - 1] };
    const events = L.move(g, dirBetween(g.alice, c));
    assert.equal(events[0].type, 'tooSmall');
    assert.equal(g.riddle, null, 'no riddle while tiny');
    assert.equal(c.cleared, false);
    const w = g.creatures.find((x) => x.wander);
    w.pathIndex = w.lo; w.x = g.mainPath[w.lo].x; w.y = g.mainPath[w.lo].y; w.dir = 1;
    g.alice = { ...g.mainPath[w.lo + 1] };
    for (let i = 0; i < 4; i++) L.tick(g);
    assert.equal(g.riddle, null, 'no riddle while tiny');
    assert.notDeepEqual([w.x, w.y], [g.alice.x, g.alice.y], 'the wanderer turned back');
  }
});

test('walking into the Caterpillar: Alice grows, he leaves, and then friends ask their riddles', () => {
  const g = L.createGame({ seed: 9, difficulty: 'medium', story: true });
  g.small = true;   // shrunk on the landing lawn
  const cat = g.caterpillar;
  g.alice = adjacentTo(g, cat);
  let events = L.move(g, dirBetween(g.alice, cat));
  assert.deepEqual(events.map((e) => e.type), ['whoAreYou'], '“Who… are… YOU?”');
  assert.equal(g.asking, 'caterpillar');
  const at = { ...g.alice };
  for (const d of Object.keys(L.DIRS)) assert.deepEqual(L.move(g, d), [], 'no walking off before answering');
  assert.deepEqual(g.alice, at);
  for (const who of ['rabbit', 'queen']) {
    assert.deepEqual(L.introduce(g, who).map((e) => [e.type, e.who]), [['notMe', who]]);
    assert.equal(g.small, true, 'still tiny');
  }
  events = L.introduce(g, 'alice');
  assert.equal(events[0].type, 'grow');
  assert.equal(g.asking, null);
  assert.deepEqual(L.introduce(g, 'alice'), [], 'asked once');
  assert.equal(g.small, false);
  assert.equal(cat.gone, true);
  assert.equal(L.caterpillarAt(g, cat.x, cat.y), false);
  L.move(g, dirBetween(g.alice, cat));
  assert.deepEqual([g.alice.x, g.alice.y], [cat.x, cat.y], 'his tile is free now');
  const c = g.creatures[0];
  g.alice = { ...g.mainPath[c.pathIndex - 1] };
  assert.equal(L.move(g, dirBetween(g.alice, c))[0].type, 'riddle');
});

test('simulated playthroughs win Map 2.0 at every difficulty, answering every riddle', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS.slice(0, 40)) {
      const g = autoplay(L.createGame({ seed, difficulty, fog: true, story: true }));
      assert.equal(g.status, 'won', `${difficulty} seed ${seed}`);
      assert.equal(g.small, false);
      assert.equal(g.hearts, null);
      assert.equal(g.key, true, 'won with the golden key');
      assert.equal(g.greeted, true, 'by way of the tea party');
      assert.equal(g.sizers[0].taken, true, 'the landing lawn’s mushroom eaten');
      assert.equal(g.caterpillar.gone, true, 'grown again by the Caterpillar');
      assert.equal(g.blocks[0].open, true, 'through the latch gate');
      assert.equal(g.doorSpoke, false, 'never too big at a little door');
      assert.equal(g.creatures.filter((c) => c.cleared).length, L.TEA.riddlers, 'both friends helped');
      assert.equal(g.cake.placed, g.cake.order.length, 'the cake decorated');
    }
  }
});

// ---------- Map 2.0: letters, the Queen's table, the golden key and the garden gate ----------

test('Tea Party: a maze the size of the others, then a lawn; the friends always include the Mad Hatter', () => {
  for (const difficulty of DIFFS) {
    const { width, height } = L.DIFFICULTY[difficulty], [mw, mh] = L.TEA.size[difficulty];
    for (const seed of SEEDS.slice(0, 50)) {
      const g = L.createGame({ seed, difficulty, story: true });
      assert.deepEqual([g.width, g.height], [L.TEA.landing + 4 + mw + L.TEA.lawn + 2, mh], 'landing lawn, door hedge and ways, maze, tea lawn');
      assert.deepEqual([mw, mh], [width, height], `${difficulty}: the maze the same size as Chapter 1's`);
      assert.equal(L.TEA.riddlers, 2);
      assert.equal(g.creatures.length, L.TEA.riddlers, 'two friends with riddles, whatever the difficulty');
      assert.ok(g.creatures.some((c) => c.type === 'hatter'), 'the Mad Hatter is always one of them');
      for (const c of g.creatures) {
        assert.ok(L.TEA.friends.includes(c.type), `${c.type} is a Tea Party friend`);
        assert.ok(c.x < g.room.x0, 'friends wait in the maze');
      }
      assert.equal(g.key, false);
      assert.equal(g.tea, true);
    }
  }
  const plain = L.createGame({ seed: 3 });
  assert.equal(plain.tea, false);
  assert.equal(plain.table, null);
  assert.equal(plain.room, null);
  assert.equal(plain.key, true, 'Home and Wonderland have no gate to unlock');
});

test('Tea Party: the maze opens onto a lawn with the tea table; the garden gate is in the hedge at its far side', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS) {
      const g = L.createGame({ seed, difficulty, story: true }), r = g.room, th = g.table;
      assert.deepEqual([r.x0, r.x1 - r.x0 + 1, r.y0, r.y1], [L.TEA.landing + 4 + L.TEA.size[difficulty][0], L.TEA.lawn, 1, g.height - 2], 'the lawn, all the way up');
      for (let y = r.y0; y <= r.y1; y++) for (let x = r.x0; x <= r.x1; x++) assert.ok(L.isOpen(g, x, y), 'no hedges on the lawn');
      const ways = [];
      for (let y = r.y0; y <= r.y1; y++) for (const x of [r.x0 - 1, r.x1 + 1]) if (L.isOpen(g, x, y)) ways.push({ x, y });
      assert.deepEqual(ways, [{ x: r.x1 + 1, y: g.exit.y }, { x: r.x0 - 1, y: g.height - 2 }].sort((a, b) => a.y - b.y), 'in from the maze, out by the gate');
      assert.deepEqual([g.exit.x, g.exit.y], [r.x1 + 1, ((g.height - 1) / 2) | 1], 'the gate, halfway up the far side');
      assert.ok(L.inRoom(g, th.x, th.y) && th.x === r.x0 + 2, 'the table on the lawn');
      assert.ok(g.mainPath.findIndex((p) => L.inRoom(g, p.x, p.y)) > 0, 'the way out crosses the lawn');
      assert.ok(!g.mainPath.some((p) => p.x > r.x1 && !(p.x === g.exit.x && p.y === g.exit.y)));
      assert.ok(!L.inRoom(g, g.caterpillar.x, g.caterpillar.y), 'the Caterpillar is in the maze');
      assert.deepEqual([g.seat.x, g.seat.y], [th.x, th.y + 1], 'Alice’s chair on the near side');
      assert.deepEqual(g.props.map((p) => p.kind), ['hatter', 'marchhare', 'queen']);
      for (const p of g.props) assert.deepEqual([p.x - th.x, p.y - th.y], L.TEA.guests.find(([who]) => who === p.kind).slice(1), `${p.kind} at the table: the Hatter and the Queen at its ends, the March Hare behind`);
      const solid = new Set([th, ...g.props].map((p) => key(g, p.x, p.y)));
      const prev = L.bfs(g, g.mainPath[0].x, g.mainPath[0].y, (x, y) => solid.has(key(g, x, y)));   // from past the little doors
      assert.notEqual(prev[key(g, g.exit.x, g.exit.y)], -1, 'round the tea party to the gate');
      assert.notEqual(prev[key(g, g.seat.x, g.seat.y)], -1, 'and to the chair');
    }
  }
});

// Puts grown-up Alice just outside creature 0 and walks into it, so a riddle is pending.
function askRiddle(seed = 4, difficulty = 'medium') {
  const g = L.createGame({ seed, difficulty, story: true });
  g.small = false;
  const c = g.creatures[0];
  g.alice = { ...g.mainPath[c.pathIndex - 1] };
  const events = L.move(g, dirBetween(g.alice, c));
  return { g, c, events };
}

test('helping a friend in the Tea Party: they step aside, with no letter', () => {
  const { g, c } = askRiddle();
  const events = L.answer(g, true);
  assert.deepEqual(events.map((e) => e.type), ['cleared']);
  assert.equal(c.cleared, true);
  assert.equal(g.riddle, null);
});

test('walking into a friend as grown-up Alice asks a riddle and she stays put', () => {
  const { g, c, events } = askRiddle();
  assert.deepEqual(events.map((e) => e.type), ['riddle']);
  assert.deepEqual(g.riddle, { id: c.id, wrong: 0 });
  assert.deepEqual([g.alice.x, g.alice.y], [g.mainPath[c.pathIndex - 1].x, g.mainPath[c.pathIndex - 1].y]);
  assert.equal(c.cleared, false);
});

test('no walking while a riddle waits for its answer, and walking works again afterwards', () => {
  const { g, c } = askRiddle();
  const at = { ...g.alice };
  for (const d of Object.keys(L.DIRS)) assert.deepEqual(L.move(g, d), []);
  assert.deepEqual(g.alice, at);
  L.answer(g, true);
  L.move(g, dirBetween(g.alice, c));
  assert.deepEqual([g.alice.x, g.alice.y], [c.x, c.y], 'the friend has stepped aside');
});

test('a wanderer bumping into grown-up Alice just turns back: no riddle', () => {
  const g = L.createGame({ seed: 21, difficulty: 'medium', story: true });
  g.small = false;
  const w = g.creatures.find((x) => x.wander);
  w.pathIndex = w.lo; w.x = g.mainPath[w.lo].x; w.y = g.mainPath[w.lo].y; w.dir = 1;
  g.alice = { ...g.mainPath[w.lo + 1] };
  for (let i = 0; i < 4; i++) L.tick(g);
  assert.equal(g.riddle, null);
  assert.equal(w.cleared, false);
});

test('wrong answers: just another riddle, as many as it takes; Alice is never sent back', () => {
  const { g, c } = askRiddle();
  g.creatures[1].cleared = true;   // a friend already helped earlier
  const at = { ...g.alice };
  for (let i = 1; i <= 10; i++) {
    const events = L.answer(g, false);
    assert.deepEqual(events.map((e) => [e.type, e.triesLeft]), [['wrongAnswer', null]], `wrong answer ${i}`);
    assert.equal(events[0].creature, c);
    assert.deepEqual(g.riddle, { id: c.id, wrong: i }, 'still asked');
    assert.deepEqual(g.alice, at, 'she stays where she is');
  }
  assert.equal(c.cleared, false);
  assert.equal(g.creatures[1].cleared, true, 'friends already helped stay helped');
  assert.deepEqual(L.answer(g, true).map((e) => e.type), ['cleared'], 'a right answer then works');
  assert.equal(c.cleared, true);
  assert.equal(g.riddle, null);
  assert.equal('RIDDLE_TRIES' in L, false);
  assert.equal('restart' in g, false);
});

test('a right answer after a wrong one still clears the friend', () => {
  const { g, c } = askRiddle();
  L.answer(g, false);
  assert.deepEqual(L.answer(g, true).map((e) => e.type), ['cleared']);
  assert.equal(c.cleared, true);
});

test('answer() with no riddle pending does nothing', () => {
  const g = L.createGame({ seed: 4, difficulty: 'easy', story: true });
  assert.deepEqual(L.answer(g, true), []);
  assert.deepEqual(L.answer(g, false), []);
  assert.equal(g.key, false);
});

// Grown-up Alice just outside the tea party's clearing, at its one way in.
function atTheParty(seed = 4, difficulty = 'easy') {
  const g = L.createGame({ seed, difficulty, story: true });
  g.small = false;
  const r = g.room;
  for (let y = r.y0 - 1; y <= r.y1 + 1; y++) for (let x = r.x0 - 1; x <= r.x1 + 1; x++) {
    if (!L.inRoom(g, x, y) && L.isOpen(g, x, y)) g.alice = { x, y };
  }
  return g;
}

// Walks Alice by the shortest way to a tile next to `target` (the guests, table and chair count as in the way).
function walkUpTo(g, target) {
  const solid = [g.table, g.seat, ...g.props].filter((p) => p !== target);
  const prev = L.bfs(g, g.alice.x, g.alice.y, (x, y) => solid.some((p) => p.x === x && p.y === y));
  const near = Object.values(L.DIRS).map(([dx, dy]) => ({ x: target.x + dx, y: target.y + dy }))
    .map((p) => L.pathTo(g, prev, p.x, p.y)).filter(Boolean).sort((a, b) => a.length - b.length)[0];
  for (const step of near.slice(1)) L.move(g, dirBetween(g.alice, step));
}

test('into the clearing: “No room! No room!”, once', () => {
  const g = atTheParty();
  const into = Object.keys(L.DIRS).find((d) => L.inRoom(g, g.alice.x + L.DIRS[d][0], g.alice.y + L.DIRS[d][1]));
  const events = L.move(g, into);
  assert.deepEqual(events.map((e) => e.type), ['moved', 'noRoom']);
  assert.equal(g.greeted, true);
  L.move(g, L.opposite(into));
  assert.deepEqual(L.move(g, into).map((e) => e.type), ['moved'], 'only the first time');
});

test('the guests block their tiles and answer; tiny Alice can’t climb into the chair', () => {
  const g = atTheParty();
  let events;
  for (const guest of g.props) {
    walkUpTo(g, guest);
    events = L.move(g, dirBetween(g.alice, guest));
    assert.deepEqual(events.map((e) => e.type), ['prop'], guest.kind);
    assert.equal(events[0].text, L.PROP_SAYS[guest.kind]);
  }
  walkUpTo(g, g.seat);
  g.small = true;
  events = L.move(g, dirBetween(g.alice, g.seat));
  assert.equal(events[0].type, 'tooSmall');
  assert.equal(g.seated, false);
});

test('Alice sits in her chair: no walking until the Hatter’s riddle is answered and she stands', () => {
  const g = atTheParty();
  walkUpTo(g, g.seat);
  let events = L.move(g, dirBetween(g.alice, g.seat));
  assert.deepEqual(events.map((e) => e.type), ['moved', 'sit']);
  assert.deepEqual([g.alice.x, g.alice.y], [g.seat.x, g.seat.y]);
  assert.equal(g.seated, true);
  assert.deepEqual(g.riddle, { table: true, wrong: 0 });
  for (const d of Object.keys(L.DIRS)) assert.deepEqual(L.move(g, d), [], 'seated');
  for (let i = 0; i < 5; i++) {   // wrong answers: just another riddle, never sent back
    events = L.answer(g, false);
    assert.deepEqual(events.map((e) => [e.type, e.triesLeft]), [['wrongAnswer', null]]);
  }
  assert.equal(g.riddle.wrong, 5);
  assert.deepEqual([g.alice.x, g.alice.y], [g.seat.x, g.seat.y], 'still at the table');
  events = L.answer(g, true);
  assert.deepEqual(events.map((e) => e.type), ['key']);
  assert.equal(g.key, true);
  assert.equal(g.riddle, null);
  assert.deepEqual(L.move(g, 'up'), [], 'still seated until she stands');
  L.standUp(g);
  assert.equal(g.seated, false);
  assert.equal(L.move(g, 'down')[0].type, 'moved');
  assert.equal(L.move(g, 'up')[0].type, 'moved', 'with the key, her chair is just a tile');
  events = L.move(g, 'up');
  assert.equal(events[0].type, 'table', 'the table blocks its tile');
  assert.match(events[0].text, /garden gate/, 'afterwards the Queen waves her off');
  assert.deepEqual([g.alice.x, g.alice.y], [g.seat.x, g.seat.y]);
});

// Grown-up Alice sat in her chair at the tea party.
function seated(difficulty = 'easy') {
  const g = atTheParty(4, difficulty);
  walkUpTo(g, g.seat);
  L.move(g, dirBetween(g.alice, g.seat));
  assert.equal(g.seated, true);
  return g;
}

test('Decorate the cake: the Hatter asks for 2, 3 or 4 different toppings by difficulty, in a seeded order', () => {
  assert.deepEqual(L.TEA.toppings, ['cherry', 'candle', 'star', 'strawberry', 'sweet']);
  assert.deepEqual(L.TEA.cake, { easy: 2, medium: 3, hard: 4 });
  for (const difficulty of DIFFS) {
    const orders = new Set();
    for (const seed of SEEDS.slice(0, 50)) {
      const g = L.createGame({ seed, difficulty, story: true }), { order, placed } = g.cake;
      assert.equal(order.length, L.TEA.cake[difficulty], `${difficulty} seed ${seed}`);
      assert.equal(placed, 0);
      assert.equal(new Set(order).size, order.length, 'all different');
      for (const t of order) assert.ok(L.TEA.toppings.includes(t), t);
      assert.deepEqual(L.createGame({ seed, difficulty, story: true }).cake.order, order, 'the same seed asks the same');
      orders.add(order.join());
    }
    assert.ok(orders.size > 5, `${difficulty}: different games ask for different cakes (${orders.size})`);
  }
  assert.equal(L.createGame({ seed: 3 }).cake, null, 'no cake at Home or in Wonderland');
});

test('Decorate the cake: only at the table; a wrong topping changes nothing; the right ones in turn finish it, once', () => {
  for (const difficulty of DIFFS) {
    const before = atTheParty(4, difficulty), first = before.cake.order[0];
    assert.deepEqual(L.decorate(before, first), [], 'not before she sits');
    assert.equal(before.cake.placed, 0);
    const g = seated(difficulty), { order } = g.cake;
    order.forEach((t, i) => {
      for (const wrong of L.TEA.toppings.filter((x) => x !== t)) {
        assert.deepEqual(L.decorate(g, wrong).map((e) => [e.type, e.topping]), [['notThatOne', wrong]]);
        assert.equal(g.cake.placed, i, 'a wrong topping costs nothing');
      }
      const events = L.decorate(g, t).map((e) => e.type);
      assert.deepEqual(events, i < order.length - 1 ? ['topping'] : ['topping', 'cakeDone'], `${difficulty}: ${t}`);
      assert.equal(g.cake.placed, i + 1);
    });
    for (const t of L.TEA.toppings) assert.deepEqual(L.decorate(g, t), [], 'nothing more once it’s done');
    assert.equal(g.cake.placed, order.length);
  }
  const plain = L.createGame({ seed: 3 });
  plain.seated = true;
  assert.deepEqual(L.decorate(plain, 'cherry'), [], 'no cake, nothing to decorate');
});

// ---------- Round C: the white roses, the Cheshire Cat's guiding grin ----------

test('white rose bushes: three, in dead ends off the route, spread out, never only through the gate', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS) {
      const g = L.createGame({ seed, difficulty, story: true });
      assert.equal(g.roses.length, L.ROSES.bushes, `${difficulty} seed ${seed}`);
      const shut = L.bfs(g, g.mainPath[0].x, g.mainPath[0].y, (x, y) => x === g.exit.x && y === g.exit.y);
      for (const r of g.roses) {
        assert.equal(r.painted, 0);
        assert.equal(L.isOpen(g, r.x, r.y), true);
        assert.equal(Object.values(L.DIRS).filter(([dx, dy]) => L.isOpen(g, r.x + dx, r.y + dy)).length, 1, 'a dead end');
        assert.ok(!g.mainPath.some((p) => p.x === r.x && p.y === r.y), 'off the route');
        assert.ok(!L.inRoom(g, r.x, r.y));
        assert.ok(!(r.x === g.caterpillar.x && r.y === g.caterpillar.y));
        assert.notEqual(shut[key(g, r.x, r.y)], -1, 'reachable with the gate shut');
      }
      assert.equal(new Set(g.roses.map((r) => key(g, r.x, r.y))).size, g.roses.length);
    }
  }
});

test('painting the roses: a bush stands in the way; five taps paint it red; all three red earns the Queen’s star', () => {
  const g = L.createGame({ seed: 4, difficulty: 'easy', story: true });
  g.small = false;
  const [first] = g.roses;
  g.alice = adjacentTo(g, first);
  let events = L.move(g, dirBetween(g.alice, first));
  assert.deepEqual(events.map((e) => [e.type, e.bush, e.done]), [['roses', 0, false]]);
  assert.notDeepEqual(g.alice, { x: first.x, y: first.y }, 'the bush stays put');
  g.roses.forEach((bush, i) => {
    for (let k = 1; k <= L.ROSES.roses; k++) {
      events = L.paintRose(g, i);
      const types = events.map((e) => e.type);
      if (k < L.ROSES.roses) assert.deepEqual(types, ['paintedRose']);
      else assert.deepEqual(types, i < g.roses.length - 1 ? ['paintedRose', 'bushRed'] : ['paintedRose', 'bushRed', 'allRoses']);
    }
    assert.equal(bush.painted, L.ROSES.roses);
    if (i < g.roses.length - 1) assert.equal(g.bonus, false);
  });
  assert.equal(g.bonus, true);
  assert.deepEqual(L.paintRose(g, 0), [], 'no more to paint');
  assert.deepEqual(L.paintRose(g, 9), []);
  assert.equal(L.move(g, dirBetween(g.alice, first))[0].done, true, 'red already');
});

test('lost in dead ends: the third in a row calls the Cheshire Cat, whose grin points along the way to go', () => {
  const g = L.createGame({ seed: 4, difficulty: 'medium', story: true });
  g.small = false;
  g.caterpillar.gone = true;
  g.sizers[0].taken = true;   // the landing lawn's mushroom, eaten long ago
  const ends = [], inMaze = L.bfs(g, g.mainPath[0].x, g.mainPath[0].y);   // the maze's dead ends, past the little doors
  for (let y = 1; y < g.height - 1; y++) for (let x = 1; x < g.width - 1; x++) {
    const ways = Object.values(L.DIRS).filter(([dx, dy]) => L.isOpen(g, x + dx, y + dy));
    if (L.isOpen(g, x, y) && inMaze[key(g, x, y)] !== -1 && ways.length === 1 && ![...g.roses, g.choir].some((r) => r.x === x && r.y === y)) ends.push({ x, y, from: { x: x + ways[0][0], y: y + ways[0][1] } });
  }
  const seen = ends.slice(0, L.LOST_AFTER).map((e) => {
    g.alice = { ...e.from };
    return L.move(g, dirBetween(e.from, e)).map((ev) => ev.type);
  });
  assert.deepEqual(seen.map((t) => t.includes('lost')), [false, false, true]);
  assert.equal(g.lost, 0, 'counting again');
  for (const goal of ['seat', 'exit']) {
    if (goal === 'exit') g.key = true;
    const to = g[goal], at = L.guide(g);
    assert.ok(at, goal);
    const steps = (x, y) => L.pathTo(g, L.bfs(g, x, y, (bx, by) => !(bx === to.x && by === to.y) && [g.table, ...g.props, ...g.roses, g.choir].some((p) => p.x === bx && p.y === by)), to.x, to.y).length;
    const [dx, dy] = L.DIRS[at.dir];
    assert.equal(steps(at.x + dx, at.y + dy), steps(at.x, at.y) - 1, `${goal}: the grin points the way there`);
    assert.ok(steps(at.x, at.y) < steps(g.alice.x, g.alice.y), 'ahead of Alice');
  }
  g.alice = { ...g.exit };
  assert.equal(L.guide(g), null, 'nowhere to go');
  const tiny = L.createGame({ seed: 4, difficulty: 'easy', story: true }), mushroom = tiny.sizers[0];
  const lawn = L.guide(tiny), [mx, my] = L.DIRS[lawn.dir];   // just landed, full size: to the mushroom on the lawn
  const toMushroom = (x, y) => L.pathTo(tiny, L.bfs(tiny, x, y), mushroom.x, mushroom.y).length;
  assert.equal(toMushroom(lawn.x + mx, lawn.y + my), toMushroom(lawn.x, lawn.y) - 1, 'full size on the lawn: to the mushroom');
  tiny.small = true;
  mushroom.taken = true;
  tiny.alice = { ...tiny.mainPath[0] };   // through the right little door
  const way = L.guide(tiny), [cx, cy] = L.DIRS[way.dir];
  const to = (x, y) => L.pathTo(tiny, L.bfs(tiny, x, y), tiny.caterpillar.x, tiny.caterpillar.y).length;
  assert.equal(to(way.x + cx, way.y + cy), to(way.x, way.y) - 1, 'tiny Alice: to the Caterpillar');
});

test('the garden gate stays locked without the golden key, and opens with it', () => {
  const g = L.createGame({ seed: 8, difficulty: 'easy', story: true });
  g.small = false;
  g.alice = adjacentTo(g, g.exit);
  let events = L.move(g, dirBetween(g.alice, g.exit));
  assert.equal(events[0].type, 'locked');
  assert.equal(g.status, 'playing');
  g.key = true;
  events = L.move(g, dirBetween(g.alice, g.exit));
  assert.equal(g.status, 'won');
});

// Turns along a way, counted as the game counts them: a change of direction from one step to the next (none before
// the first step).
function turnsAlong(p) {
  let turns = 0, prev = null;
  for (let k = 1; k < p.length; k++) {
    const d = dirBetween(p[k - 1], p[k]);
    if (prev && d !== prev) turns++;
    prev = d;
  }
  return turns;
}

test('Tea Party: the Caterpillar hides at the end of a side branch, about three turns in, before the latch gate and every friend', () => {
  assert.deepEqual(L.CATERPILLAR, { turns: 3, off: 2 });
  for (const difficulty of DIFFS) {
    let exact = 0;
    for (const seed of SEEDS) {
      const g = L.createGame({ seed, difficulty, story: true }), cat = g.caterpillar, s = g.mainPath[0], at = `${difficulty} seed ${seed}`;
      assert.deepEqual(Object.keys(cat).sort(), ['gone', 'x', 'y'], 'only where he is, and whether he’s gone');
      const onRoute = new Set(g.mainPath.map((p) => key(g, p.x, p.y)));
      assert.ok(!onRoute.has(key(g, cat.x, cat.y)), `${at}: off the route`);
      assert.equal(Object.values(L.DIRS).filter(([dx, dy]) => L.isOpen(g, cat.x + dx, cat.y + dy)).length, 1, `${at}: a dead end`);
      const first = Math.min(...g.creatures.map((c) => c.lo)), past = new Set(g.mainPath.slice(first).map((p) => key(g, p.x, p.y)));
      const way = L.pathTo(g, L.bfs(g, s.x, s.y, (x, y) => past.has(key(g, x, y))), cat.x, cat.y);
      assert.ok(way, `${at}: reached without passing the first friend`);
      const latch = g.blocks[0], gate = g.mainPath.findIndex((p) => p.x === latch.x && p.y === latch.y);
      const along = way.map((p) => g.mainPath.findIndex((m) => m.x === p.x && m.y === p.y)).filter((i) => i >= 0);
      assert.ok(Math.max(...along) < gate, `${at}: his way leaves the route before the latch gate`);
      let off = 0;
      while (off < way.length && !onRoute.has(key(g, way[way.length - 1 - off].x, way[way.length - 1 - off].y))) off++;
      assert.ok(off >= L.CATERPILLAR.off, `${at}: ${off} steps off the route`);
      const turns = turnsAlong(way);
      assert.ok(Math.abs(turns - L.CATERPILLAR.turns) <= 1, `${at}: ${turns} turns`);
      if (turns === L.CATERPILLAR.turns) exact++;
      assert.ok(way.length - 1 >= 3 && way.length - 1 <= 40, `${at}: ${way.length - 1} steps, a short walk`);
    }
    assert.ok(exact >= SEEDS.length * 0.95, `${difficulty}: nearly always exactly ${L.CATERPILLAR.turns} turns (${exact}/${SEEDS.length})`);
  }
  assert.equal('CATERPILLAR_TURNS' in L, false);
});

// ---------- The Tea Party's landing lawn: the mushroom, the three little doors and the latch gate ----------

// The tile on the lawn in front of a little door, and the two tiles of the short way behind it.
const doorFront = (d) => ({ x: d.x - 1, y: d.y });
const doorWay = (d) => [{ x: d.x + 1, y: d.y }, { x: d.x + 2, y: d.y }];
test('the Tea Party’s mushroom never stands in front of a little door', () => {
  for (const seed of SEEDS) {
    const g = L.createGame({ seed, difficulty: 'easy', story: true }), m = g.sizers.find((z) => z.kind === 'mushroom');
    for (const d of g.doors) assert.ok(Math.abs(d.y - m.y) > 1 || Math.abs(d.x - m.x) > 1, `seed ${seed}: the mushroom by door ${d.y}`);
  }
});

test('the landing lawn’s garden (bench, fountain, beds, pots, birdbath) stands in the way, but never blocks the mushroom or a door', () => {
  for (const seed of SEEDS) {
    const g = L.createGame({ seed, difficulty: 'easy', story: true }), r = g.landing, m = g.sizers[0];
    assert.deepEqual(g.decor.map((d) => d.kind), ['bench', 'fountain', ...L.LAWN.things]);
    for (const d of g.decor) {
      assert.ok(d.x >= r.x0 && d.x <= r.x1 && d.y >= r.y0 && d.y <= r.y1, 'on the landing lawn');
      assert.equal(L.isOpen(g, d.x, d.y), false, 'Alice walks round it');
    }
    const prev = L.bfs(g, g.start.x, g.start.y), reach = (x, y) => prev[key(g, x, y)] !== -1;
    assert.ok(reach(m.x, m.y), `seed ${seed}: the mushroom`);
    for (const d of g.doors) assert.ok(reach(d.x - 1, d.y), `seed ${seed}: in front of door ${d.y}`);
  }
});

test('the landing lawn’s garden friends: a new spot each game, in the way, and bumping one makes it answer; the whole lawn stays walkable', () => {
  const spots = new Set(), mushrooms = new Set();
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS.slice(0, 40)) {
      const g = L.createGame({ seed, difficulty, story: true }), at = `${difficulty} seed ${seed}`, r = g.landing;
      assert.deepEqual(g.friends.map((f) => f.kind), L.LAWN.friends, `${at}: every friend`);
      const things = [...g.decor, ...g.friends];
      for (const f of g.friends) {
        assert.ok(f.x >= r.x0 && f.x < r.x1 && f.y >= r.y0 && f.y <= r.y1 && f.y !== g.start.y, `${at}: on the lawn, off her row and the doors’ column`);
        assert.equal(L.isOpen(g, f.x, f.y), false, 'Alice walks round it');
      }
      for (const a of things) for (const b of things) if (a !== b) assert.ok(Math.abs(a.x - b.x) > 1 || Math.abs(a.y - b.y) > 1, `${at}: ${a.kind} and ${b.kind} not side by side`);
      const prev = L.bfs(g, g.start.x, g.start.y);
      for (let y = r.y0; y <= r.y1; y++) for (let x = r.x0; x <= r.x1; x++) if (L.isOpen(g, x, y)) assert.notEqual(prev[key(g, x, y)], -1, `${at}: (${x}, ${y}) can be reached`);
      spots.add(JSON.stringify(g.friends));
      mushrooms.add(`${g.sizers[0].x},${g.sizers[0].y}`);
    }
  }
  assert.ok(spots.size > 100, 'the friends stand somewhere new each game');
  assert.ok(mushrooms.size > 15, `the mushroom hides in many places (${mushrooms.size})`);
  const g = L.createGame({ seed: 7, difficulty: 'easy', story: true }), f = g.friends[0];
  const way = L.pathTo(g, L.bfs(g, g.start.x, g.start.y, (x, y) => L.rabbitAt(g, x, y)), ...Object.values(L.DIRS).map(([dx, dy]) => [f.x + dx, f.y + dy]).find(([x, y]) => L.isOpen(g, x, y) && !L.rabbitAt(g, x, y)));
  for (const step of way.slice(1)) L.move(g, dirBetween(g.alice, step));
  const ev = L.move(g, dirBetween(g.alice, f));
  assert.deepEqual(ev.map((e) => e.type), ['gardenFriend']);
  assert.equal(ev[0].text, L.GARDEN_SAYS[f.kind]);
  assert.notDeepEqual(g.alice, { x: f.x, y: f.y }, 'she doesn’t walk through it');
});

test('the landing lawn’s mushroom glows only after half a minute’s looking, and the grin doesn’t give it away before then', () => {
  assert.match(page, /const MUSHROOM_GLOW_MS = 30000;/);
  assert.match(page, /if \(game\.tea && !game\.small && game\.sizers\.some\(\(z\) => !z\.taken\) && playing\(\)\) mushroomSought \+= dt;/);
  assert.match(page, /mushroomSought < MUSHROOM_GLOW_MS\) return;   \/\/ \(not to the mushroom/);
  assert.match(page, /glowing = mushroomSought >= MUSHROOM_GLOW_MS/);
  assert.match(fn('newGame'), /mushroomSought = 0;/);
});

const doorBend = (d, turn) => [{ x: d.x + 2, y: d.y + turn }, { x: d.x + 2, y: d.y + 2 * turn }];   // a wrong door's way, round its corner

test('the landing lawn: Alice lands full size, the White Rabbit beside her; the mushroom is in reach, and eating it shrinks her', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS) {
      const g = L.createGame({ seed, difficulty, story: true }), lawn = g.landing, at = `${difficulty} seed ${seed}`;
      assert.equal(g.small, false, `${at}: full size`);
      assert.deepEqual(lawn, { x0: 1, y0: 1, x1: L.TEA.landing, y1: g.height - 2 }, 'the lawn, on the far left, all the way up');
      assert.deepEqual(g.start, { x: 2, y: ((g.height - 1) / 2) | 1 }, 'she lands halfway down the lawn');
      assert.deepEqual(g.alice, g.start);
      assert.deepEqual([g.rabbit.x, g.rabbit.y, g.rabbit.gone], [g.start.x + 2, g.start.y, false], 'the White Rabbit welcomes her');
      assert.equal(g.sizers.length, 1);
      const m = g.sizers[0];
      assert.deepEqual([m.kind, m.taken], ['mushroom', false]);
      assert.ok(m.x >= lawn.x0 && m.x < lawn.x1 && m.y >= lawn.y0 && m.y <= lawn.y1 && m.y !== g.start.y, `${at}: somewhere on the lawn, off her row`);
      assert.ok(Math.abs(m.x - g.start.x) + Math.abs(m.y - g.start.y) >= L.LAWN.hide, `${at}: not right beside where she lands`);
      assert.ok(Object.values(L.DIRS).some(([dx, dy]) => [...g.decor, ...g.friends].some((o) => o.x === m.x + dx && o.y === m.y + dy)), `${at}: tucked beside something in the garden`);
      const way = L.pathTo(g, L.bfs(g, g.start.x, g.start.y, (x, y) => L.rabbitAt(g, x, y)), m.x, m.y);
      assert.ok(way, `${at}: the mushroom is in reach from where she lands`);
      for (const p of way) assert.ok(p.x >= lawn.x0 && p.x <= lawn.x1, 'without leaving the lawn');
      let events = [];
      for (const step of way.slice(1)) events = L.move(g, dirBetween(g.alice, step));
      assert.deepEqual(events.map((e) => e.type), ['moved', 'shrink'], `${at}: she nibbles it`);
      assert.deepEqual([g.small, m.taken], [true, true]);
      const back = dirBetween(g.alice, way[way.length - 2]);
      L.move(g, back);
      assert.deepEqual(L.move(g, L.opposite(back)).map((e) => e.type), ['moved'], 'only once');
      assert.equal(g.small, true);
    }
  }
  const plain = L.createGame({ seed: 3 });
  assert.deepEqual([plain.landing, plain.doors, plain.sizers], [null, null, []], 'Home and Wonderland have no landing lawn');
});

test('the Tea Party’s White Rabbit stays put on the lawn: ticks never move him, and he blocks his tile', () => {
  for (const difficulty of DIFFS) {
    const g = L.createGame({ seed: 11, difficulty, story: true }), r = { ...g.rabbit };
    for (let i = 0; i < 20; i++) L.tick(g);
    assert.deepEqual(g.rabbit, r, `${difficulty}: no hopping off along the route`);
    g.alice = { x: r.x - 1, y: r.y };
    const events = L.move(g, 'right');
    assert.ok(!events.some((e) => e.type === 'moved'), 'he stands in her way');
    assert.deepEqual(g.alice, { x: r.x - 1, y: r.y });
  }
});

test('three little doors in the lawn’s hedge; one goes on into the maze (a different one across games), the others round a corner to a DEAD END sign', () => {
  for (const difficulty of DIFFS) {
    const rightAt = [0, 0, 0];
    for (const seed of SEEDS) {
      const g = L.createGame({ seed, difficulty, story: true }), at = `${difficulty} seed ${seed}`;
      assert.equal(g.doors.length, 3, at);
      assert.equal(g.doors.filter((d) => d.right).length, 1, `${at}: exactly one right door`);
      rightAt[g.doors.findIndex((d) => d.right)]++;
      const lawn = L.bfs(g, g.start.x, g.start.y);
      const s = g.mainPath[0];
      assert.equal(lawn[key(g, s.x, s.y)], -1, `${at}: the doors cut the lawn off from the maze`);
      for (const d of g.doors) {
        assert.equal(d.x, g.landing.x1 + 1, 'in the lawn’s right-hand hedge');
        assert.equal(L.isOpen(g, d.x, d.y), false, 'a door is hedge until she slips through');
        assert.notEqual(lawn[key(g, doorFront(d).x, doorFront(d).y)], -1, 'walked up to from the lawn');
        for (const p of doorWay(d)) assert.ok(L.isOpen(g, p.x, p.y), 'a short way two tiles long behind it');
        const behind = L.bfs(g, d.x + 1, d.y), reached = behind.filter((p) => p !== -1).length;
        if (d.right) {
          assert.equal(d.sign, null);
          assert.ok(reached > 2, 'the right way goes on');
          assert.notEqual(behind[key(g, s.x, s.y)], -1, `${at}: into the maze, to the route’s start`);
          assert.notEqual(behind[key(g, g.exit.x, g.exit.y)], -1, 'and on to the garden gate');
          assert.equal(s.y, d.y, 'the route starts straight on from the right door');
          assert.ok(s.x > d.x + 2, 'just past its short way');
        } else {
          const turn = -1;   // every wrong door's way bends up
          for (const p of doorBend(d, turn)) assert.ok(L.isOpen(g, p.x, p.y), `${at}: the way turns a corner`);
          assert.deepEqual(d.sign, doorBend(d, turn)[1], `${at}: the sign at the far end, round the corner`);
          assert.notEqual(d.sign.y, d.y, 'never in line with the door: she has to turn to see it');
          assert.equal(reached, 4, `${at}: a dead end, no way on`);
          assert.equal(Object.values(L.DIRS).filter(([dx, dy]) => L.isOpen(g, d.sign.x + dx, d.sign.y + dy)).length, 1);
        }
      }
      const middle = ((g.height - 1) / 2) | 1;
      assert.deepEqual(g.doors.map((d) => d.y), [middle - 4, middle, middle + 4], `${at}: side by side, four rows apart, round the middle`);
      for (const d of g.doors.filter((k) => k.sign)) for (const e of g.doors.filter((k) => k !== d)) {
        const into = L.bfs(g, d.x + 1, d.y);
        assert.equal(into[key(g, e.x + 1, e.y)], -1, `${at}: a wrong door’s way never meets another’s`);
      }
    }
    for (const [i, n] of rightAt.entries()) assert.ok(n > 0, `${difficulty}: door ${i + 1} is the right one sometimes (${rightAt})`);
  }
});

test('a little door: full size, it gently says she’s too big, once, then just bumps; small, she slips through either way', () => {
  for (const difficulty of DIFFS) {
    const g = L.createGame({ seed: 6, difficulty, story: true });
    const [d, e] = g.doors;
    g.alice = doorFront(d);
    let events = L.move(g, 'right');
    assert.deepEqual(events.map((v) => v.type), ['doorTooBig'], `${difficulty}: the door speaks`);
    assert.equal(events[0].door, d);
    assert.equal(g.doorSpoke, true);
    assert.deepEqual(g.alice, doorFront(d), 'she stays on the lawn');
    assert.deepEqual(L.move(g, 'right').map((v) => v.type), ['wall'], 'after that, just a bump');
    g.alice = doorFront(e);
    assert.deepEqual(L.move(g, 'right').map((v) => v.type), ['wall'], 'every door: it only speaks once');
    g.small = true;
    for (const door of g.doors) {
      g.alice = doorFront(door);
      const steps = g.steps;
      assert.deepEqual(L.move(g, 'right').map((v) => v.type), ['moved', 'throughLittleDoor']);
      assert.deepEqual(g.alice, doorWay(door)[0], 'through to the far side');
      assert.equal(g.steps, steps + 2);
      assert.deepEqual(L.move(g, 'left').map((v) => v.type), ['moved', 'throughLittleDoor']);
      assert.deepEqual(g.alice, doorFront(door), 'and back again');
    }
  }
});

test('every little door can be walked through, there and back, with ↑ in 3D too (the bottom one is in the lawn’s corner)', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS) {
      const g = L.createGame({ seed, difficulty, story: true }), at = `${difficulty} seed ${seed}`;
      g.small = true;
      for (const [i, d] of g.doors.entries()) {
        const front = doorFront(d), [way] = doorWay(d), clear = [front, way];
        for (const p of clear) {
          assert.ok(L.isOpen(g, p.x, p.y), `${at}: door ${i + 1}: nothing in the way at ${p.x},${p.y}`);
          const things = [...g.decor, ...g.sizers, ...g.blocks, ...g.roses, ...g.props, ...g.creatures, g.caterpillar, g.choir, g.rabbit];
          assert.ok(!things.some((s) => s && s.x === p.x && s.y === p.y), `${at}: door ${i + 1}: nothing stands at ${p.x},${p.y}`);
        }
        assert.equal(L.followCorridor(g, front.x, front.y, 'right'), 'right', `${at}: door ${i + 1}: ↑ walks on into it`);
        assert.equal(L.followCorridor(g, way.x, way.y, 'left'), 'left', `${at}: door ${i + 1}: and back`);
        g.alice = { ...front };
        assert.deepEqual(L.move(g, 'right').map((v) => v.type), ['moved', 'throughLittleDoor'], `${at}: door ${i + 1}`);
        assert.deepEqual(g.alice, way);
        assert.deepEqual(L.move(g, 'left').map((v) => v.type), ['moved', 'throughLittleDoor'], `${at}: door ${i + 1}: back`);
        assert.deepEqual(g.alice, front);
      }
    }
  }
});

test('stepping onto a wrong door’s sign: DEAD END; the right door’s way has none', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS.slice(0, 30)) {
      const g = L.createGame({ seed, difficulty, story: true });
      g.small = true;
      for (const d of g.doors) {
        g.alice = doorFront(d);
        L.move(g, 'right');
        let events = L.move(g, 'right').map((v) => v.type);
        assert.deepEqual(g.alice, doorWay(d)[1]);
        assert.ok(!events.includes('deadEnd'), `${difficulty} seed ${seed}: no sign before the corner`);
        if (d.right) continue;
        assert.deepEqual(L.move(g, 'right').map((v) => v.type), ['wall'], 'straight on: hedge');
        const dir = d.sign.y < d.y ? 'up' : 'down';
        assert.ok(!L.move(g, dir).map((v) => v.type).includes('deadEnd'), 'round the corner, one step on');
        events = L.move(g, dir).map((v) => v.type);
        assert.deepEqual(g.alice, d.sign);
        assert.ok(events.includes('deadEnd'), `${difficulty} seed ${seed}: the sign`);
        assert.deepEqual(L.move(g, dir).map((v) => v.type), ['wall'], 'no way on');
      }
    }
  }
});

test('the latch gate: across the route past where the way to the Caterpillar leaves it, before the first friend; shut, it closes the way on', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS) {
      const g = L.createGame({ seed, difficulty, story: true }), at = `${difficulty} seed ${seed}`, cat = g.caterpillar;
      const latches = g.blocks.filter((b) => b.kind === 'latch');
      assert.equal(latches.length, 1, `${at}: a latch gate`);
      const b = latches[0], i = g.mainPath.findIndex((p) => p.x === b.x && p.y === b.y);
      assert.equal(b.open, false);
      assert.ok(i > 0, `${at}: on the route`);
      assert.ok(i < Math.min(...g.creatures.map((c) => c.lo)), `${at}: before the first friend`);
      const fromCat = L.bfs(g, cat.x, cat.y), catDist = (p) => L.pathTo(g, fromCat, p.x, p.y).length;
      const join = g.mainPath.slice(0, i + 1).reduce((best, p, k) => (catDist(p) < catDist(g.mainPath[best]) ? k : best), 0);
      assert.ok(i > join, `${at}: past where the way to the Caterpillar leaves the route`);
      const [a, c] = [g.mainPath[i - 1], g.mainPath[i + 1]];
      assert.ok(a.x + c.x === 2 * b.x && a.y + c.y === 2 * b.y, 'on a straight bit');
      assert.equal(Object.values(L.DIRS).filter(([dx, dy]) => L.isOpen(g, b.x + dx, b.y + dy)).length, 2, 'across the whole way');
      assert.equal(b.across, L.isOpen(g, b.x - 1, b.y));
      // Shut: the Caterpillar in reach, nothing past the gate.
      const prev = L.bfs(g, g.mainPath[0].x, g.mainPath[0].y, (x, y) => x === b.x && y === b.y);
      const reach = new Set(Array.from(prev).flatMap((v, k) => (v !== -1 ? [k] : [])));
      assert.ok(reach.has(key(g, cat.x, cat.y)), `${at}: the Caterpillar in reach`);
      assert.ok(!reach.has(key(g, g.exit.x, g.exit.y)), `${at}: the garden gate out of reach`);
      assert.ok(!reach.has(key(g, g.seat.x, g.seat.y)), 'the tea party too');
      for (const f of g.creatures) assert.ok(!reach.has(key(g, g.mainPath[f.lo].x, g.mainPath[f.lo].y)), 'and every friend');
    }
  }
});

test('the latch gate: too high for tiny Alice; full size, she lifts the latch and it swings open', () => {
  for (const difficulty of DIFFS) {
    const g = L.createGame({ seed: 13, difficulty, story: true }), b = g.blocks[0];
    const i = g.mainPath.findIndex((p) => p.x === b.x && p.y === b.y), before = { ...g.mainPath[i - 1] };
    const dir = dirBetween(before, b);
    g.small = true;
    g.alice = { ...before };
    assert.deepEqual(L.move(g, dir).map((e) => e.type), ['tooSmallLatch'], difficulty);
    assert.deepEqual(g.alice, before, 'she stays put');
    assert.equal(b.open, false);
    g.small = false;
    assert.deepEqual(L.move(g, dir).map((e) => e.type), ['moved', 'latchOpen']);
    assert.deepEqual(g.alice, { x: b.x, y: b.y });
    assert.equal(b.open, true);
    L.move(g, L.opposite(dir));
    assert.deepEqual(L.move(g, dir).map((e) => e.type), ['moved'], 'open now');
  }
});

// ---------- Follow the White Rabbit: the White Rabbit chase, the DRINK ME bottle and the rabbit hole ----------

// Follows the White Rabbit like a child would: always towards him, then the bottle, then the hole.
function chase(g, maxMoves = 4000) {
  for (let moves = 0; g.status === 'playing' && moves < maxMoves; moves++) {
    const r = g.rabbit, b = g.bottle;
    const goal = !r.gone ? r : b && !b.taken ? b : g.exit;
    const route = L.pathTo(g, L.bfs(g, g.alice.x, g.alice.y), goal.x, goal.y);
    if (route.length > 1) L.move(g, dirBetween(g.alice, route[1]));
    L.tick(g);
    if (!r.gone) {
      const at = g.mainPath.findIndex((p) => p.x === g.alice.x && p.y === g.alice.y);
      assert.ok(r.pathIndex > at, `seed ${g.seed}: the Rabbit stays ahead of Alice`);
    }
  }
  return g;
}

test('Follow the White Rabbit: no creatures, no tools, no hearts; the Rabbit starts a few hops ahead', () => {
  for (const difficulty of DIFFS) {
    const g = L.createGame({ seed: 12, difficulty, chase: true });
    assert.equal(g.creatures.length, 0);
    assert.equal(g.items.length, 0);
    assert.equal(g.hearts, null);
    assert.equal(g.rabbit.pathIndex, L.RABBIT_LEAD);
    assert.equal(g.small, false);
  }
});

test('the garden: a lawn on the left with the house, Alice’s sister and Dinah; a low maze on the right; no fog', () => {
  const sizes = { easy: [25, 17], medium: [27, 17], hard: [29, 19] };   // 30% bigger than the old maze-only map
  for (const difficulty of DIFFS) {
    const g = L.createGame({ seed: 12, difficulty, fog: true, chase: true });
    assert.deepEqual([g.width, g.height], sizes[difficulty]);
    assert.equal(g.fog, false, 'the Rabbit is always in sight');
    const { x0, y0, x1, y1, way, house } = g.garden;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const inHouse = x >= house.x && x < house.x + house.w && y >= house.y && y < house.y + house.h;
        assert.equal(L.isOpen(g, x, y), !inHouse, `${difficulty} (${x}, ${y})`);
      }
    }
    assert.ok(L.isOpen(g, x1 + 1, way), 'the way into the maze');
    for (let y = 0; y < g.height; y++) if (y !== way) assert.equal(L.isOpen(g, x1 + 1, y), false, 'the lawn’s hedge has just the one gap');
    const lawnPart = g.mainPath.filter((p) => p.x <= x1);
    assert.ok(lawnPart.every((p) => p.y === way), 'straight along the lawn to the way in');
    for (const p of g.props) assert.ok(!g.mainPath.some((q) => q.x === p.x && q.y === p.y), `${p.kind} sits off the route`);
    assert.deepEqual(g.props.map((p) => p.kind), ['sister', 'dinah']);
  }
});

test('bumping into Alice’s sister or Dinah: they answer, and Alice stays put', () => {
  for (const kind of ['sister', 'dinah']) {
    const g = L.createGame({ seed: 12, difficulty: 'easy', chase: true });
    const p = g.props.find((k) => k.kind === kind), from = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dy]) => ({ x: p.x + dx, y: p.y + dy }))
      .find((q) => L.isOpen(g, q.x, q.y) && !L.propAt(g, q.x, q.y));
    g.alice = { ...from };
    const events = L.move(g, dirBetween(from, p));
    assert.equal(events[0].type, 'prop');
    assert.equal(events[0].text, L.PROP_SAYS[kind]);
    assert.deepEqual(g.alice, from);
  }
});

test('the Rabbit waits at each corner until Alice is close, then runs on to the next, leaving paw prints', () => {
  const g = L.createGame({ seed: 12, difficulty: 'easy', chase: true }), r = g.rabbit;
  L.tick(g);
  assert.equal(r.waiting, true, 'he waits for Alice to set off');
  assert.equal(r.pathIndex, L.RABBIT_LEAD);
  L.move(g, dirBetween(g.alice, g.mainPath[1]));
  const events = L.tick(g);
  assert.equal(events[0].type, 'rabbitHops');
  assert.equal(r.pathIndex, L.RABBIT_LEAD + 1);
  const stop = r.stops.find((i) => i > L.RABBIT_LEAD);
  for (let i = 0; i < 40 && r.running; i++) L.tick(g);
  assert.equal(r.pathIndex, stop, 'he ran on to the next stop without her');
  assert.equal(stop, g.mainPath.findIndex((p) => p.x === g.garden.x1 + 1), 'the first stop is the way into the maze');
  for (let i = 0; i < 5; i++) L.tick(g);
  assert.equal(r.pathIndex, stop, 'and waits there, tapping his watch');
  assert.equal(r.waiting, true);
  assert.equal(g.prints.length, stop - L.RABBIT_LEAD);
  assert.deepEqual([g.prints[0].dx, g.prints[0].dy], [1, 0], 'the prints point the way he went');
  // Every corner of the route is a stop.
  for (let i = 1; i < g.mainPath.length - 1; i++) {
    const [a, b, c] = [g.mainPath[i - 1], g.mainPath[i], g.mainPath[i + 1]];
    if (b.x - a.x !== c.x - b.x || b.y - a.y !== c.y - b.y) assert.ok(r.stops.includes(i), `corner ${i}`);
  }
  assert.equal(r.stops[r.stops.length - 1], g.mainPath.length - 2, 'and the oak’s foot');
  const behind = g.mainPath[r.pathIndex - 1];
  g.alice = { ...behind };
  assert.equal(L.move(g, dirBetween(g.alice, r))[0].type, 'rabbitAhead', 'she can’t walk into him');
  assert.deepEqual(g.alice, behind);
});

test('the Rabbit drops his gloves and fan on the way; Alice can pick them up, and he thanks her at the oak', () => {
  const g = L.createGame({ seed: 12, difficulty: 'easy', chase: true }), r = g.rabbit;
  assert.deepEqual(g.treats.map((t) => [t.kind, t.dropped]), [['gloves', false], ['fan', false]]);
  const gloves = g.treats[0];
  Object.assign(r, { pathIndex: gloves.pathIndex, ...g.mainPath[gloves.pathIndex], running: true });
  const events = L.tick(g);
  assert.equal(events[0].type, 'dropped');
  assert.equal(gloves.dropped, true);
  g.alice = { ...g.mainPath[gloves.pathIndex - 1] };
  assert.ok(L.move(g, dirBetween(g.alice, gloves)).some((ev) => ev.type === 'treat'));
  assert.equal(gloves.taken, true);
  const last = g.mainPath.length - 1;
  Object.assign(r, { pathIndex: last - 1, ...g.mainPath[last - 1], running: false });
  g.alice = { ...g.mainPath[last - 2] };
  const dive = L.tick(g).find((ev) => ev.type === 'dive');
  assert.match(dive.text, /My gloves… thank you/);
});

test('at the oak the Rabbit dives in and drops DRINK ME; the hole only fits Alice once she’s drunk it', () => {
  const g = L.createGame({ seed: 12, difficulty: 'easy', chase: true });
  const last = g.mainPath.length - 1;
  Object.assign(g.rabbit, { pathIndex: last - 1, ...g.mainPath[last - 1] });
  g.alice = { ...g.mainPath[last - 3] };
  const events = L.tick(g);
  assert.equal(events[0].type, 'dive');
  assert.equal(g.rabbit.gone, true);
  assert.deepEqual([g.bottle.x, g.bottle.y], [g.mainPath[last - 1].x, g.mainPath[last - 1].y]);
  g.alice = { ...g.mainPath[last - 2] };
  L.move(g, dirBetween(g.alice, g.mainPath[last - 1]));
  assert.equal(g.small, true, 'drank it');
  assert.equal(g.bottle.taken, true);
  const big = L.createGame({ seed: 12, difficulty: 'easy', chase: true });
  big.alice = { ...big.mainPath[last - 1] };
  assert.equal(L.move(big, dirBetween(big.alice, big.exit))[0].type, 'tooBig');
  assert.equal(big.status, 'playing');
  assert.equal(L.move(g, dirBetween(g.alice, g.exit))[0].type, 'fall');
  assert.equal(g.status, 'fell');
});

test('200 Follow the White Rabbit mazes per difficulty: following the Rabbit always ends down the rabbit hole', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS) {
      const g = chase(L.createGame({ seed, difficulty, chase: true }));
      assert.equal(g.status, 'fell', `${difficulty} seed ${seed}`);
      assert.equal(g.small, true);
      assert.ok(g.treats.every((t) => t.dropped && t.taken), 'the gloves and fan lie on the route, so a follower finds them');
      assert.ok(g.prints.length <= L.PRINTS_KEPT);
    }
  }
});

// ---------- The Tulgey Wood ----------
const woodGame = (seed = 1, difficulty = 'easy') => L.createGame({ seed, difficulty, wood: true });
const soldierGame = (seed = 1, difficulty = 'easy') => L.createGame({ seed, difficulty, wood: true, soldiers: true });   // with the card soldiers, who are put away for now
const indexOn = (g, t) => g.mainPath.findIndex((p) => p.x === t.x && p.y === t.y);

// Walks Alice along the one way through: answering the Cat's riddle (wrong once, then right) and finding the Cat.
// Walks the way through, a beat of creature time every `every` steps (none if not given): one who keeps walking
// stays ahead of the Jabberwock.
function walkWood(g, every = Infinity) {
  if (g.sneak) g.sneak.done = true;   // (past the card soldiers: they're tested on their own)
  for (let k = 1; k < g.mainPath.length && g.status === 'playing'; k++) {
    if (k % every === 0) L.tick(g);
    const dir = dirBetween(g.alice, g.mainPath[k]);
    let events = L.move(g, dir);
    if (events.some((ev) => ev.type === 'catRiddle')) {
      assert.equal(L.answer(g, false)[0].type, 'wrongAnswer');
      assert.equal(L.answer(g, true)[0].type, 'secretPath');
      events = L.move(g, dir);
    }
    if (events.some((ev) => ev.type === 'cleared')) events = L.move(g, dir);
    if (events.some((ev) => ev.type === 'gap') && !(g.alice.x === g.mainPath[k].x && g.alice.y === g.mainPath[k].y)) {   // the fish mend the bridge
      assert.equal(L.mendBridge(g)[0].type, 'mended');
      events = L.move(g, dir);
    }
    assert.deepEqual(g.alice, { x: g.mainPath[k].x, y: g.mainPath[k].y }, `stuck at step ${k}: ${events.map((ev) => ev.type)}`);
  }
  return g;
}

// ---------- The Tulgey Wood's way in: the card soldiers, the bushes, the river and its bridge ----------
const woodTile = (g, x, y) => g.grid[y * g.width + x];
// Can Alice creep to the bush with the golden key, and then out through the gate, taking at most one step a beat? A search
// over where she is, whether she has the key, and the beat (the soldiers' beats played out with L.guardBeat, turning
// round and all), each step checked against the soldiers as they stand, and again after the beat.
function sneakable(g, horizon = 400) {
  const s = g.sneak, sim = structuredClone(s), views = [];
  for (let b = 0; b <= horizon; b++) { views.push(sim.guards.map((q) => ({ ...q }))); L.guardBeat(sim, g.height); }
  const safe = (x, y, gs) => L.hidden({ ...g, alice: { x, y } }) || !gs.some((q) => L.inView(q, x, y));
  const seen = new Set([`${s.start.x},${s.start.y},false,0`]), queue = [[s.start.x, s.start.y, false, 0]];
  for (let q = 0; q < queue.length; q++) {
    const [x, y, had, b] = queue[q];
    if (b >= horizon) continue;
    for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy, key = had || (nx === s.keyAt.x && ny === s.keyAt.y);
      if (!L.isOpen(g, nx, ny) || nx < s.x0 || !safe(nx, ny, views[b])) continue;
      if (nx > s.x1) { if (had) return true; continue; }
      const k = `${nx},${ny},${key},${b + 1}`;
      if (safe(nx, ny, views[b + 1]) && !seen.has(k)) { seen.add(k); queue.push([nx, ny, key, b + 1]); }
    }
  }
  return false;
}

test('the Tulgey Wood’s way in: a meadow, a river crossed only by the long bridge, a little bush maze, a clearing with four soldiers and bushes, then the maze', () => {
  for (const difficulty of DIFFS) {
    const g = woodGame(5, difficulty), [mw, mh] = L.WOOD.size[difficulty], { meadow: M, width: C, span, hedges: W } = L.SNEAK, br = g.bridge, s = g.sneak, hz = g.hedges;
    assert.deepEqual([mw, mh], [L.DIFFICULTY[difficulty].width, L.DIFFICULTY[difficulty].height], 'the maze the size of Chapter 1’s');
    assert.deepEqual([C, span, L.SNEAK.guards.length], [16, 9, 4], 'a wide clearing, four soldiers, a long bridge');
    assert.deepEqual([g.width, g.height], [M + span + W + C + 1 + mw, mh]);
    assert.deepEqual(g.alice, { x: 2, y: br.y }, 'she starts in the meadow, a tile in from the hedge');
    assert.deepEqual(g.alice, g.start);
    assert.deepEqual([br.x0, br.x1], [M + 1, M + span], 'first the bridge…');
    assert.deepEqual([hz.x0, hz.x1], [M + span + 1, M + span + W], '…then the bush maze…');
    assert.ok(L.isOpen(g, hz.x0, br.y) && L.isOpen(g, hz.x1, br.y), 'in from the bridge, out into the clearing');
    assert.ok(Array.from({ length: W }, (_, x) => L.isOpen(g, hz.x0 + x, br.y)).includes(false), 'no straight way through: the soldiers can’t be seen from the bridge');
    assert.deepEqual([s.x0, s.x1], [M + span + W + 1, M + span + W + C], '…then the soldiers’ clearing');
    assert.deepEqual(s.start, { x: s.x0, y: br.y }, 'the short bush at the clearing’s edge');
    assert.deepEqual(s.back, { x: hz.x1, y: br.y }, 'caught, she’s pushed back into the end of the bush maze');
    assert.ok(L.hidden(g, s.back));
    for (let y = 1; y < g.height - 1; y++) {
      for (let x = 1; x <= M; x++) assert.equal(woodTile(g, x, y), 0, 'the meadow is open');
      for (let x = s.x0; x <= s.x1; x++) assert.equal(woodTile(g, x, y), 0, 'the clearing is open');
    }
    for (let y = 0; y < g.height; y++) for (let x = br.x0; x <= br.x1; x++) assert.equal(woodTile(g, x, y), y === br.y ? 0 : 1, 'only the bridge crosses the river');
    assert.ok(L.isOpen(g, s.x1 + 2, br.y), 'and the clearing meets the maze');
    assert.deepEqual(s.guards, [], 'the soldiers are put away');
    assert.deepEqual(soldierGame(5, difficulty).sneak.guards.map((q) => [q.x, q.y, q.dir]), L.SNEAK.guards.map((c, i) => (i % 2 ? [s.x0 - 1 + c, g.height - 2, -1] : [s.x0 - 1 + c, 1, 1])), 'taking turns: from the top, from the bottom');
    assert.equal(br.gap, (br.x0 + br.x1) / 2, 'the missing plank in the middle of the bridge');
    assert.ok(!br.fixed);
    assert.ok(L.hidden(g, s.start), 'safe behind the short bush at the clearing’s edge');
    assert.equal(s.bushes.length, L.SNEAK.bushes.reduce((n, [, k]) => n + k, 0));
    for (const b of s.bushes) {
      assert.ok(b.x >= s.x0 && b.x <= s.x1 && b.y >= 1 && b.y <= g.height - 2, 'bushes in the clearing');
      assert.ok(!L.SNEAK.guards.includes(b.x - s.x0 + 1), 'never in a soldier’s way');
    }
    assert.ok(g.rabbit && !g.rabbit.gone, 'the White Rabbit is there to walk her in');
    assert.deepEqual([g.rabbit.x, g.rabbit.y], [g.alice.x + 2, g.alice.y - 1], '…a little ahead of her, to her left');
    assert.ok(br.x0 - g.alice.x >= 5, 'several steps across the meadow to the bridge');
    for (let k = 1; k < g.mainPath.length; k++) assert.equal(Math.abs(g.mainPath[k].x - g.mainPath[k - 1].x) + Math.abs(g.mainPath[k].y - g.mainPath[k - 1].y), 1, 'the way goes a step at a time');
    assert.ok(g.mainPath.every((p) => L.isOpen(g, p.x, p.y) || (p.x === g.secret.x && p.y === g.secret.y)), 'and only over open ground (but the Cat’s hidden path)');
    assert.deepEqual(g.mainPath[0], g.start, 'the way starts in the meadow…');
    assert.ok(g.mainPath.some((p) => p.x === br.gap && p.y === br.y), '…goes over the bridge…');
    assert.ok(g.mainPath.some((p) => p.x === s.x1 && p.y === br.y), '…and through the clearing');
  }
});

test('a soldier sees a V ahead of him: wider the further it goes, up to his range; never behind him or beyond it', () => {
  const g = { x: 5, y: 5, dir: 1 }, r = L.SNEAK.range;
  assert.ok(L.inView(g, 5, 5), 'walking into him');
  assert.ok(L.inView(g, 5, 6) && L.inView(g, 4, 6) && L.inView(g, 6, 6) && !L.inView(g, 3, 6), 'one ahead: a tile either side');
  assert.ok(L.inView(g, 3, 7) && L.inView(g, 7, 7) && !L.inView(g, 2, 7), 'two ahead: two tiles either side');
  assert.ok(L.inView(g, 5 + r, 5 + r) && !L.inView(g, 5, 6 + r), `as far as ${r}`);
  assert.ok(!L.inView(g, 5, 4) && !L.inView(g, 4, 5) && !L.inView(g, 6, 5), 'not behind, nor beside');
  const up = { x: 5, y: 5, dir: -1 };
  assert.ok(L.inView(up, 4, 3) && !L.inView(up, 4, 7), 'marching up, he looks up');
});

test('hiding: in a bush, behind the short bush, or out of the clearing (meadow, bridge, wood), nobody sees Alice', () => {
  const g = soldierGame(7), s = g.sneak, b = s.bushes[0], X = s.x0 - 1;
  assert.ok(L.hidden(g), 'in the meadow, where she starts');
  assert.ok(L.hidden(g, s.start), 'behind the short bush by the bridge');
  assert.ok(L.hidden(g, b), 'in a bush');
  assert.ok(!L.hidden(g, { x: X + 4, y: 4 }), 'out in the open');
  assert.ok(L.hidden(g, { x: g.bridge.x0, y: g.bridge.y }), 'on the bridge');
  assert.ok(L.hidden(g, { x: s.x1 + 1, y: s.start.y }), 'into the wood');
  g.alice = { ...b };
  s.guards[0] = { x: b.x, y: b.y - 1, dir: 1 };   // a soldier looking straight at her bush
  assert.equal(L.spotter(g), null, 'in her bush, even right under his nose');
  g.alice = { x: X + 4, y: 4 };
  s.guards[0] = { x: X + 4, y: 2, dir: 1 };
  assert.equal(L.spotter(g), s.guards[0], 'out in the open, she’s seen');
});

test('the soldiers march a step every few beats, turning round at the top and bottom of the clearing', () => {
  const g = soldierGame(9), [a, b] = g.sneak.guards, ys = [], dirs = [];
  for (let k = 0; k < 2 * L.SNEAK.every * (g.height - 1); k++) {
    L.tick(g);
    if ((k + 1) % L.SNEAK.every === 0) { ys.push([a.y, b.y]); dirs.push(a.dir); }
    else assert.ok(!ys.length || (ys.at(-1)[0] === a.y && ys.at(-1)[1] === b.y), 'nobody moves between steps');
  }
  assert.deepEqual(ys.slice(0, 3), [[2, g.height - 3], [3, g.height - 4], [4, g.height - 5]], 'one step each, every few beats');
  assert.ok(ys.every(([p, q]) => p >= 1 && p <= g.height - 2 && q >= 1 && q <= g.height - 2), 'never out of the clearing');
  assert.ok(dirs.includes(-1) && ys.some(([p]) => p === g.height - 2), 'down to the bottom, then he turns round');
});

test('spotted: “Halt!”, and back behind the bush by the bridge; caught stepping out, or as he marches up; past them, never again', () => {
  const g = soldierGame(11), s = g.sneak, mid = s.start.y, X = s.x0 - 1;
  g.alice = { ...s.start };
  s.guards[0] = { x: X + L.SNEAK.guards[0], y: mid - 3, dir: 1 };   // looking down at the way in
  for (let i = 1; i < s.guards.length; i++) s.guards[i] = { x: X + L.SNEAK.guards[i], y: 1, dir: -1 };   // far off, looking away
  s.bushes = s.bushes.filter((b) => !(b.x === X + 2 && b.y === mid));
  let ev = L.move(g, 'right');
  assert.equal(ev.at(-1).type, 'spotted');
  assert.match(ev.at(-1).text, /No trespassing/, 'caught trespassing in the Queen’s wood');
  assert.deepEqual(g.alice, s.back, 'pushed back into the bushes');
  assert.deepEqual(ev.at(-1).from, { x: s.start.x + 1, y: mid }, 'from where she was caught');
  assert.equal(s.caught, 1);
  // Hidden in a bush, the soldier walks right past.
  const bush = { x: X + 2, y: mid + 1 };
  s.bushes.push(bush);
  g.alice = { ...bush };
  s.guards[0] = { x: X + 3, y: bush.y - 2, dir: 1 };
  for (let k = 0; k < L.SNEAK.every * 3; k++) assert.ok(!L.tick(g).some((e) => e.type === 'spotted'));
  // Out in the open as he marches up to her: caught on his step.
  g.alice = { x: X + 4, y: 6 };
  s.guards[0] = { x: X + 3, y: 2, dir: 1 };
  s.beats = 0;
  let caught = [];
  for (let k = 0; k < L.SNEAK.every * 2 && !caught.length; k++) caught = L.tick(g).filter((e) => e.type === 'spotted');
  assert.equal(caught.length, 1, 'caught as he steps');
  assert.deepEqual(g.alice, s.back);
  // Out of the clearing, into the wood: past them, and they never see her again.
  s.chained = 0;
  s.key = true;
  g.alice = { x: s.x1, y: mid };
  s.guards.forEach((q, i) => { s.guards[i] = { x: X + L.SNEAK.guards[i], y: 1, dir: -1 }; });
  ev = L.move(g, 'right');
  assert.ok(ev.some((e) => e.type === 'sneaked'));
  assert.ok(s.done);
  g.alice = { x: X + 4, y: 4 };
  s.guards[0] = { x: X + 4, y: 3, dir: 1 };
  assert.equal(L.spotter(g), null);
  assert.equal(L.fireflyTrail(soldierGame(11)).length, 0, 'no fireflies while she’s sneaking (the soldiers would see them)');
});

test('one soldier now and then turns round and looks the other way a moment, standing still, then marches on', () => {
  const g = soldierGame(31, 'medium'), s = g.sneak, { every, beats } = L.SNEAK.glance, q = s.guards[s.glancer];
  q.y = 5;
  q.dir = 1;
  s.beats = (((every - 1 - s.glanceAt) % every) + every) % every;
  L.tick(g);
  assert.deepEqual([q.dir, q.y, q.hold], [-1, 5, beats], 'turned round, standing');
  for (let k = 1; k < beats; k++) { L.tick(g); assert.equal(q.y, 5); }
  L.tick(g);
  assert.deepEqual([q.dir, q.y, q.hold], [1, 5, 0], 'and back the way he was going');
});

test('on Easy, no soldier turns round on the way: only at the top and bottom of the clearing', () => {
  for (const seed of SEEDS.slice(0, 20)) {
    const g = soldierGame(seed), s = g.sneak;
    for (let k = 0; k < 400; k++) {
      const before = s.guards.map((q) => ({ ...q }));
      L.guardBeat(s, g.height);
      s.guards.forEach((q, i) => {
        if (q.dir !== before[i].dir) assert.equal(before[i].y, before[i].dir > 0 ? g.height - 2 : 1, `seed ${seed}: only at an end`);
        assert.equal(q.hold, 0, 'nobody stops');
      });
    }
  }
});

test('the golden key: in one bush, the same one on a restart, a different one from game to game', () => {
  const where = new Set();
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS) {
      const s = woodGame(seed, difficulty).sneak, i = s.bushes.findIndex((b) => b.x === s.keyAt.x && b.y === s.keyAt.y);
      assert.ok(i >= 0, 'in a bush');
      assert.deepEqual(woodGame(seed, difficulty).sneak.keyAt, s.keyAt);
      assert.ok(!s.key);
      where.add(i);
    }
  }
  assert.equal(where.size, 13, 'every bush gets its turn');
});

test('the soldiers’ gate: locked till Samyra finds the key in its bush; caught, she keeps it', () => {
  const g = soldierGame(37), s = g.sneak, mid = s.start.y, step = (at) => {   // into bush `at`, from above or below
    const up = at.y > 1 ? 1 : -1;
    g.alice = { x: at.x, y: at.y - up };
    s.guards.forEach((q, i) => Object.assign(q, { y: i % 2 ? g.height - 2 : 1, dir: i % 2 ? 1 : -1 }));   // all looking away
    return L.move(g, up > 0 ? 'down' : 'up');
  };
  const gate = () => {
    g.alice = { x: s.x1, y: mid };
    return L.move(g, 'right');
  };
  assert.deepEqual(s.gate, { x: s.x1 + 1, y: mid });
  assert.deepEqual(gate().map((e) => [e.type, e.first]), [['gateLocked', true]]);
  assert.deepEqual(g.alice, { x: s.x1, y: mid }, 'no way through');
  assert.deepEqual(gate().map((e) => [e.type, e.first]), [['gateLocked', false]]);
  const empty = s.bushes.find((b) => b.x !== s.keyAt.x || b.y !== s.keyAt.y);
  assert.deepEqual(step(empty).map((e) => e.type), ['moved', 'noKey']);
  assert.deepEqual(step(empty).map((e) => e.type), ['moved'], 'an empty bush says so once');
  assert.deepEqual(step(s.keyAt).map((e) => e.type), ['moved', 'foundKey']);
  assert.ok(s.key);
  g.alice = { x: s.x0 + 1, y: mid };
  s.bushes = s.bushes.filter((b) => b.x !== s.x0 + 1);
  Object.assign(s.guards[0], { y: mid - 3, dir: 1 });
  assert.ok(L.move(g, 'right').some((e) => e.type === 'spotted'));
  assert.ok(s.key, 'caught, she still has it');
  s.chained = 0;
  assert.ok(gate().some((e) => e.type === 'sneaked'), 'the key opens the gate');
  assert.deepEqual(g.alice, s.gate);
});

test('the key hunt, with the soldiers put away: nobody catches her anywhere, the key opens the gate, and its bush glows after a few empty ones', () => {
  for (const difficulty of DIFFS) {
    const g = woodGame(37, difficulty), s = g.sneak, into = (b) => {
      const down = b.y > 1;
      g.alice = { x: b.x, y: b.y + (down ? -1 : 1) };
      return L.move(g, down ? 'down' : 'up').map((e) => e.type);
    };
    for (let y = 1; y < g.height - 1; y++) for (let x = s.x0; x <= s.x1; x++) {
      g.alice = { x, y };
      assert.ok(!L.tick(g).some((e) => e.type === 'spotted'), `safe at ${x},${y}`);
    }
    const empty = s.bushes.filter((b) => b.x !== s.keyAt.x || b.y !== s.keyAt.y).slice(0, L.SNEAK.searchHelp);
    for (const b of empty) {
      assert.equal(L.sneakHint(g), null, 'no glow yet');
      assert.deepEqual(into(b), ['moved', 'noKey']);
    }
    assert.deepEqual(L.sneakHint(g), s.keyAt, 'then the key’s own bush glows');
    assert.deepEqual(into(s.keyAt), ['moved', 'foundKey']);
    assert.equal(L.sneakHint(g), null);
    g.alice = { x: s.x1, y: s.gate.y };
    assert.ok(L.move(g, 'right').some((e) => e.type === 'sneaked'));
    assert.ok(s.done);
  }
});

test('caught three times, the soldiers march a beat slower', () => {
  const steps = (caught) => {
    const g = soldierGame(41), q = g.sneak.guards[0];
    g.sneak.caught = caught;
    q.y = 1;
    q.dir = 1;
    let n = 0;
    for (let k = 0; k < 12; k++) { const y = q.y; L.tick(g); if (q.y !== y) n++; }
    return n;
  };
  assert.equal(steps(0), 12 / L.SNEAK.every);
  assert.equal(steps(L.SNEAK.easeAfter), 12 / (L.SNEAK.every + 1));
});

test('caught: chained up with a padlock and back at the bush; not a step till it breaks loose, 20 seconds on', () => {
  const g = soldierGame(23), s = g.sneak, X = s.x0 - 1, mid = s.start.y, beats = Math.ceil(L.SNEAK.chainMs / g.cfg.tickMs);
  assert.equal(L.SNEAK.chainMs, 20000);
  g.alice = { ...s.start };
  s.guards[0] = { x: X + 3, y: mid - 3, dir: 1 };
  for (let i = 1; i < s.guards.length; i++) s.guards[i] = { x: X + L.SNEAK.guards[i], y: 1, dir: -1 };
  s.bushes = s.bushes.filter((b) => !(b.x === X + 2 && b.y === mid));
  const caught = L.move(g, 'right').at(-1);
  assert.equal(caught.type, 'spotted');
  assert.match(caught.text, /chain.*padlock.*20 seconds/);
  assert.deepEqual([g.alice, s.chained], [s.back, beats], 'pushed back into the bushes, chained');
  for (const dir of ['right', 'up', 'left']) {
    assert.deepEqual(L.move(g, dir).map((e) => e.type), ['chained'], 'the padlock holds');
    assert.deepEqual(g.alice, s.back);
  }
  const freed = [];
  for (let k = 0; k < beats + 3; k++) if (L.tick(g).some((e) => e.type === 'unchained')) freed.push(k);
  assert.deepEqual(freed, [beats - 1], 'it breaks loose once, after 20 seconds of beats');
  assert.equal(s.chained, 0);
  assert.ok(!L.move(g, 'left').some((e) => e.type === 'chained'), 'free to walk again');
});

test('out of the bush maze, the White Rabbit is waiting in the bush before the soldiers (once)', () => {
  const g = woodGame(29), hz = g.hedges, mid = g.sneak.start.y;
  g.alice = { x: hz.x1 - 1, y: mid };
  assert.deepEqual(L.move(g, 'right').map((e) => e.type), ['moved', 'rabbitMeets']);
  L.move(g, 'left');
  assert.ok(!L.move(g, 'right').some((e) => e.type === 'rabbitMeets'), 'only the first time');
  assert.ok(g.sneak.met);
});

test('the bridge: a plank missing in the middle stops Alice, till the fed fish push it back; then she crosses', () => {
  const g = woodGame(13), br = g.bridge;
  g.sneak.done = true;
  g.alice = { x: br.x0, y: br.y };
  const told = [];
  for (let x = br.x0 + 1; x < br.gap; x++) if (L.move(g, 'right').some((e) => e.type === 'gap')) told.push(x);
  assert.deepEqual(told, [br.gap - 1], 'at the edge of the gap, she’s told (once on the way)');
  for (let k = 0; k < 3; k++) {
    assert.equal(L.move(g, 'right')[0].type, 'gap', 'no way over the gap');
    assert.deepEqual(g.alice, { x: br.gap - 1, y: br.y });
  }
  assert.deepEqual(L.mendBridge(g).map((e) => e.type), ['mended']);
  assert.ok(br.fixed);
  assert.deepEqual(L.mendBridge(g), [], 'mended only once');
  for (let x = br.gap; x <= br.x1 + 1; x++) {
    assert.ok(!L.move(g, 'right').some((e) => e.type === 'gap'));
    assert.deepEqual(g.alice, { x, y: br.y }, 'over the plank and off the bridge');
  }
  const back = woodGame(13);
  back.sneak.done = true;
  back.alice = { x: back.bridge.gap - 1, y: back.bridge.y };
  assert.deepEqual(L.move(back, 'left').map((e) => e.type), ['moved'], 'stepping away from the gap is fine');
});

test('the fish: koi swim slowly in their lanes; three glowing fish and a greedy one swim to and fro under the gap', () => {
  const g = woodGame(17), br = g.bridge, { n, glows } = L.FISH;
  assert.equal(L.GREEDY, n + glows.length);
  const zs = new Map();
  for (let t = 0; t < 60; t += 0.05) {
    for (let i = 0; i < n; i++) {
      const f = L.fishAt(g, i, t);
      assert.ok(f.x > br.x0 && f.x < br.x1 + 1 && f.z > 0 && f.z < g.height, 'koi stay in the river');
    }
    for (let i = n; i <= L.GREEDY; i++) {
      const f = L.fishAt(g, i, t);
      assert.ok(f.x > br.gap && f.x < br.gap + 1, 'the glowing fish and the greedy one swim under the gap');
      zs.set(i, [...(zs.get(i) || []), f.z]);
    }
  }
  for (const [, z] of zs) assert.ok(Math.min(...z) < br.y + 0.5 - 2 && Math.max(...z) > br.y + 0.5 + 2, 'to and fro, well away from the gap and back');
  const a = L.fishAt(g, 0, 10), b = L.fishAt(g, 0, 10.5);
  assert.ok(Math.abs(a.z - b.z) < 0.8, 'the koi move slowly');
  // Each glowing fish has its chances: under the gap with the greedy fish away.
  for (let k = 0; k < glows.length; k++) {
    let chances = 0;
    for (let t = 0; t < 60; t += 0.05) if (L.underGap(g, n + k, t) && !L.underGap(g, L.GREEDY, t)) chances++;
    assert.ok(chances > 20, `the ${glows[k].name} fish gets fed now and then`);
  }
});

test('feeding the fish: each glowing fish under the gap brings a piece; a koi’s gulp is harmless, the greedy one’s and the last piece slips back', () => {
  const g = woodGame(19), br = g.bridge, { n, glows, pieces } = L.FISH;
  const when = (ok) => { for (let t = 0; t < 200; t += 0.02) if (ok(t)) return t; assert.fail('never'); };
  // A koi gets them: nothing to slip back yet.
  const koi = L.feedFish(g, when((t) => L.crumbsTo(g, t) === null));
  assert.deepEqual([koi[0].type, koi[0].slipped, br.fed.length], ['missed', null, 0]);
  // The first glowing fish under the gap: a piece.
  const t1 = when((t) => L.crumbsTo(g, t) !== null && L.crumbsTo(g, t) !== L.GREEDY), first = L.crumbsTo(g, t1);
  const ev = L.feedFish(g, t1);
  assert.deepEqual([ev[0].type, ev[0].fish, ev[0].piece], ['piece', first, 0]);
  assert.match(ev[0].text, new RegExp(`${glows[first - n].name} fish.*1 of ${pieces}`));
  assert.ok(L.crumbsTo(g, t1) !== first, 'a fish who’s helped doesn’t take more');
  // The greedy fish: he steals them, and the piece slips back; that glowing fish must be fed again.
  const stolen = L.feedFish(g, when((t) => L.crumbsTo(g, t) === L.GREEDY));
  assert.deepEqual([stolen[0].type, stolen[0].slipped, stolen[0].piece, br.fed.length], ['stolen', first - n, 0, 0]);
  assert.match(stolen[0].text, /greedy.*slips back/);
  // All three glowing fish, and the plank is whole.
  let last = [];
  while (br.fed.length < pieces) last = L.feedFish(g, when((t) => { const who = L.crumbsTo(g, t); return who !== null && who !== L.GREEDY; }));
  assert.deepEqual(last.map((e) => e.type), ['piece', 'mended']);
  assert.ok(br.fixed);
  assert.deepEqual([...br.fed].sort(), [0, 1, 2], 'each of the three, once');
  assert.deepEqual(L.feedFish(g, 0), [], 'nothing more to do');
  assert.equal(L.underGap(g, n, 0), Math.abs(L.fishAt(g, n, 0).z - (br.y + 0.5)) < L.FISH.under);
});

test('feeding the fish: a koi’s gulp costs nothing; three misses in a row bring a tip, and the greedy fish swims off', () => {
  const g = woodGame(23), br = g.bridge, { tipAfter, away, ease } = L.FISH;
  const when = (ok, from = 0) => { for (let t = from; t < from + 400; t += 0.02) if (ok(t)) return t; assert.fail('never'); };
  const glowing = (t) => { const who = L.crumbsTo(g, t); return who !== null && who !== L.GREEDY; };
  const t1 = when(glowing);
  assert.equal(L.feedFish(g, t1)[0].type, 'piece');
  // A koi gets the next crumbs: the piece stays put.
  const koi = L.feedFish(g, when((t) => L.crumbsTo(g, t) === null, t1));
  assert.deepEqual([koi[0].type, koi[0].slipped, br.fed.length], ['missed', null, 1]);
  assert.match(koi[0].text, /in the ring/);
  // A success clears the misses; then misses in a row, up to the tip.
  assert.equal(br.misses, 1);
  const t2 = when(glowing, t1 + 1);
  L.feedFish(g, t2);
  assert.equal(br.misses, 0, 'a piece clears the misses');
  let t = t2, last = [];
  for (let k = 0; k < tipAfter; k++) {
    t = when((s) => L.crumbsTo(g, s) === null, t + 0.5);
    last = L.feedFish(g, t);
    assert.equal(last.some((e) => e.type === 'fishTip'), k === tipAfter - 1, `the tip comes after ${tipAfter} misses`);
  }
  assert.deepEqual([br.fed.length, br.misses, br.shooed], [2, 0, t], 'koi took nothing; the count starts again');
  // While he's away, the greedy fish is never under the gap; he eases back afterwards.
  for (let s = t; s < t + away; s += 0.05) assert.ok(!L.underGap(g, L.GREEDY, s), 'the greedy fish keeps away');
  for (let s = t + ease; s < t + away - ease; s += 0.05) assert.ok(L.fishAt(g, L.GREEDY, s).z > br.y + 0.5 + 3, 'down at the far end');
  let back = false;
  for (let s = t + away; s < t + away + 60; s += 0.05) if (L.underGap(g, L.GREEDY, s)) back = true;
  assert.ok(back, 'and then he’s back');
  assert.ok(L.fishAt(g, L.GREEDY, t + away / 2).z < g.height, 'still in the river');
});

test('feeding the fish on screen: the bread rests a moment after each tap, a gold ring marks the gap, and the bread says “Now!”', () => {
  const tap = html.slice(html.indexOf("el.fishCrumbs.addEventListener('click'"), html.indexOf('function openPresent('));
  assert.match(tap, /el\.fishCrumbs\.disabled \|\|[^;]*\) return;/, 'a tap while it rests does nothing');
  assert.match(tap, /el\.fishCrumbs\.disabled = true;[\s\S]*BREAD_PAUSE_MS\)/, 'it rests after each tap');
  assert.match(tap, /if \(tip\) rabbitTip\(/, 'the Rabbit gives the tip');
  assert.match(html, /BREAD_PAUSE_MS = (\d+)/);
  assert.ok(Number(html.match(/BREAD_PAUSE_MS = (\d+)/)[1]) >= 1000);
  assert.match(html, /RingGeometry\(L\.FISH\.under/, 'the ring is the size of the gap’s catch');
  assert.match(html, /classList\.toggle\('now', ready\)/);
  assert.match(html, /#teacups:has\(#cups-fish:not\(\[hidden\]\)\) \.card \{ zoom: \.6/, 'a smaller card');
});

test('200 Tulgey Woods: there is always a way to creep to the golden key, then out through the gate', () => {
  for (const seed of SEEDS) for (const difficulty of DIFFS) assert.ok(sneakable(soldierGame(seed, difficulty)), `${difficulty} seed ${seed}`);
});

test('the sticker book: the Cat’s sticker kept after the teapot, in story order', () => {
  assert.deepEqual(L.stickersKept(['tea'], 'wood'), ['tea', 'wood']);
  assert.deepEqual(L.stickersKept(['wood'], 'tea'), ['tea', 'wood']);
  assert.equal(L.CHAPTERS.find((c) => c.id === 'wood').sticker, '😸');
});

test('the Tulgey Wood: a different soldier turns round, at a different time, and the Jabberwock wakes somewhere new each game', () => {
  const glancers = new Set(), wakes = [];
  for (let seed = 1; seed <= 60; seed++) {
    const g = soldierGame(seed, 'medium'), again = soldierGame(seed, 'medium'), s = g.sneak;
    assert.ok(Number.isInteger(s.glancer) && s.glancer >= 0 && s.glancer < s.guards.length);
    assert.ok(Number.isInteger(s.glanceAt) && s.glanceAt >= 0 && s.glanceAt < L.SNEAK.glance.every);
    assert.deepEqual([s.glancer, s.glanceAt, g.jabberwock.wakes], [again.sneak.glancer, again.sneak.glanceAt, again.jabberwock.wakes], 'a restart keeps them');
    glancers.add(s.glancer);
    const way = g.mainPath.slice(g.mainPath.findIndex((p) => p.x >= g.sneak.x1 + 1)), at = way.findIndex((p) => p.x === g.jabberwock.wakes.x && p.y === g.jabberwock.wakes.y);
    wakes.push(at / (way.length - 1));
  }
  assert.equal(glancers.size, L.SNEAK.guards.length, 'each soldier gets a turn at turning round');
  assert.ok(Math.min(...wakes) > 0.6 && Math.max(...wakes) < 0.9, `it wakes near the end (${Math.min(...wakes).toFixed(2)}–${Math.max(...wakes).toFixed(2)})`);
  assert.ok(Math.max(...wakes) - Math.min(...wakes) > 0.05, 'and not always in the same place');
});

test('the Tulgey Wood: no shrinking or growing; the riddle, then where the Jabberwock wakes, along the way', () => {
  for (const difficulty of DIFFS) {
    const g = woodGame(3, difficulty);
    assert.equal(g.small, false, 'she stays her proper size');
    assert.equal(g.hearts, null);
    const si = indexOn(g, g.secret), wi = indexOn(g, g.jabberwock.wakes);
    assert.ok(si > 0 && wi > si, 'the riddle first, then where it wakes');
    const a = g.mainPath[si - 1], b = g.mainPath[si + 1];   // the hidden path across a straight bit of corridor, so it blocks it all
    assert.equal(a.x + b.x, 2 * g.secret.x);
    assert.equal(a.y + b.y, 2 * g.secret.y);
  }
});

test('the Tulgey Wood: the Cat waits one step before the portal, his tree beside him; creatures off the way', () => {
  const g = woodGame(5), last = g.mainPath.length - 1, cat = g.creatures[0];
  assert.equal(g.creatures.length, 1);
  assert.equal(cat.type, 'cat');
  assert.deepEqual({ x: cat.x, y: cat.y }, g.mainPath[last - 1]);
  assert.equal(Math.abs(g.catTree.x - cat.x) + Math.abs(g.catTree.y - cat.y), 1);
  assert.equal(L.isOpen(g, g.catTree.x, g.catTree.y), false);
  const onWay = new Set(g.mainPath.map((p) => key(g, p.x, p.y)));
  assert.deepEqual(g.props.map((p) => p.kind), L.WOOD.critters);
  for (const p of g.props) assert.ok(!onWay.has(key(g, p.x, p.y)), 'the creatures never stand in the way');
  g.alice = { x: g.props[0].x, y: g.props[0].y };   // bumping into one: it answers, and Alice stays put
  const next = Object.keys(L.DIRS).find((d) => L.isOpen(g, g.alice.x + L.DIRS[d][0], g.alice.y + L.DIRS[d][1]));
  const by = { x: g.alice.x + L.DIRS[next][0], y: g.alice.y + L.DIRS[next][1] };
  g.alice = by;
  assert.equal(L.move(g, L.opposite(next))[0].type, 'prop');
  assert.deepEqual(g.alice, by);
});

test('the Tulgey Wood: the grin’s riddle opens the hidden path', () => {
  const g = woodGame(9);
  const si = indexOn(g, g.secret);
  g.alice = { ...g.mainPath[si - 1] };
  assert.equal(L.isOpen(g, g.secret.x, g.secret.y), false, 'trees, until the riddle is answered');
  const sdir = dirBetween(g.alice, g.secret);
  assert.equal(L.move(g, sdir)[0].type, 'catRiddle');
  assert.deepEqual(L.move(g, sdir), [], 'no walking off while asked');
  for (let k = 0; k < 5; k++) assert.equal(L.answer(g, false)[0].triesLeft, null, 'as many tries as she needs');
  assert.deepEqual(g.alice, g.mainPath[si - 1], 'never sent back');
  L.answer(g, true);
  assert.equal(g.secret.open, true);
  assert.equal(L.move(g, sdir)[0].type, 'moved');
});

test('the Tulgey Wood: walking on (↑ in 3D) always heads into the hidden path’s trees, so the riddle can begin', () => {
  // Play-test: the tile before the trees is often a bend or a side turning, and walking on used to steer her away.
  let bends = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const g = woodGame(seed), si = indexOn(g, g.secret), before = g.mainPath[si - 1], into = dirBetween(before, g.secret);
    g.alice = { ...before };
    const ways = Object.keys(L.DIRS).filter((d) => L.isOpen(g, before.x + L.DIRS[d][0], before.y + L.DIRS[d][1]));
    if (ways.length === 1) bends++;
    assert.equal(L.followCorridor(g, before.x, before.y, into), into, `seed ${seed}: facing the trees, she walks into them`);
    const from = g.mainPath[si - 2], along = dirBetween(from, before);   // coming up the path to them
    g.alice = { ...from };
    L.move(g, along);
    const way = L.followCorridor(g, g.alice.x, g.alice.y, along);
    if (way !== along) assert.equal(way, into, `seed ${seed}: round the bend, into the trees`);
    assert.equal(L.move(g, into)[0].type, 'catRiddle', `seed ${seed}: and the riddle begins`);
  }
  assert.ok(bends > 0, 'some of these used to be the play-test dead end');
});

test('the Tulgey Wood: the grin shows the way to the riddle, then the Cat; found, the Cat opens the portal', () => {
  const g = woodGame(11), si = indexOn(g, g.secret), last = g.mainPath.length - 1;
  const towards = (goal) => {   // the grin's spot and arrow lie along the way to `goal`
    const at = L.guide(g), way = L.pathTo(g, L.bfs(g, at.x, at.y), goal.x, goal.y);
    return way && way.length > 1 && way[1].x === at.x + L.DIRS[at.dir][0] && way[1].y === at.y + L.DIRS[at.dir][1];
  };
  assert.ok(towards(g.mainPath[si - 1]), 'first, the way to the hidden path');
  g.secret.open = true;
  g.grid[key(g, g.secret.x, g.secret.y)] = 0;
  g.alice = { ...g.mainPath[si + 2] };
  assert.ok(towards(g.creatures[0]), 'then the way to the Cat');
  g.alice = { ...g.mainPath[last - 2] };
  const events = L.move(g, dirBetween(g.alice, g.creatures[0]));
  assert.equal(events[0].type, 'cleared');
  assert.match(events[0].text, /You found me/);
  assert.equal(g.catFound, true);
  L.move(g, dirBetween(g.alice, g.mainPath[last - 1]));
  assert.ok(L.move(g, dirBetween(g.alice, g.exit)).some((ev) => ev.type === 'won'));
  assert.equal(g.status, 'won');
});

test('the Tulgey Wood: past the riddle the Jabberwock bursts out behind Alice, once, a little slower than she walks', () => {
  const g = woodGame(13), j = g.jabberwock, last = j.wakes;
  const ti = indexOn(g, last);
  assert.deepEqual({ x: j.x, y: j.y }, g.mainPath[ti - L.WOOD.jabberwock.behind], 'it waits in the trees behind where it wakes');
  assert.ok(L.WOOD.jabberwock.stepMs > L.WALK.stepMs, 'slower than Alice walks');
  assert.equal(g.cfg.tickMs, L.WOOD.jabberwock.stepMs, 'one step a beat');
  g.sneak.done = true;
  g.alice = { ...g.mainPath[ti - 2] };
  assert.ok(!L.move(g, dirBetween(g.alice, g.mainPath[ti - 1])).some((ev) => ev.type === 'jabberwock'), 'not before');
  assert.equal(j.out, false);
  L.tick(g);
  assert.deepEqual({ x: j.x, y: j.y }, g.mainPath[ti - L.WOOD.jabberwock.behind], 'it stays hidden till then');
  g.alice = { ...g.mainPath[ti - 1] };
  assert.ok(L.move(g, dirBetween(g.alice, last)).some((ev) => ev.type === 'jabberwock'));
  assert.equal(j.out, true);
  L.tick(g);
  assert.deepEqual({ x: j.x, y: j.y }, g.mainPath[ti - L.WOOD.jabberwock.behind + 1], 'one step along the way to her');
  let events = [];
  for (let k = 0; k < 10 && !events.length; k++) events = L.tick(g);   // she stands still: it catches up
  assert.equal(events[0].type, 'jabberwockCaught');
  assert.deepEqual(g.alice, g.mainPath[ti - L.WOOD.jabberwock.back], 'she tumbles back along the way');
  assert.equal(j.gone, true);
  const at = { x: j.x, y: j.y };
  for (let k = 0; k < 5; k++) assert.deepEqual(L.tick(g), [], 'it never comes back');
  assert.deepEqual({ x: j.x, y: j.y }, at);
  g.alice = { ...g.mainPath[ti - 1] };
  assert.ok(!L.move(g, dirBetween(g.alice, last)).some((ev) => ev.type === 'jabberwock'), 'only once');
});

test('the Tulgey Wood: walking into the Jabberwock gets Alice caught, straying too; finding the Cat first sends it off', () => {
  const g = woodGame(17), j = g.jabberwock, last = g.mainPath.length - 1;
  j.out = true;
  g.alice = { ...g.mainPath[last - 6] };
  Object.assign(j, g.mainPath[last - 5]);
  assert.equal(L.move(g, dirBetween(g.alice, j))[0].type, 'jabberwockCaught');
  assert.deepEqual(g.alice, g.mainPath[last - 6 - L.WOOD.jabberwock.back]);
  const onWay = new Set(g.mainPath.map((p) => key(g, p.x, p.y)));   // strayed into a dead end: back from where she left the way
  const off = g.props[0], way = L.pathTo(g, L.bfs(g, off.x, off.y), g.creatures[0].x, g.creatures[0].y);
  const left = way.find((p) => onWay.has(key(g, p.x, p.y))), stray = way[way.indexOf(left) - 1];
  const h = woodGame(17);
  h.jabberwock.out = true;
  h.alice = { ...stray };
  Object.assign(h.jabberwock, left);
  assert.equal(L.tick(h)[0].type, 'jabberwockCaught');
  assert.deepEqual(h.alice, h.mainPath[indexOn(h, left) - L.WOOD.jabberwock.back]);
  const f = woodGame(19), end = f.mainPath.length - 1;
  f.jabberwock.out = true;
  f.alice = { ...f.mainPath[end - 2] };
  Object.assign(f.jabberwock, f.mainPath[end - 8]);
  const events = L.move(f, dirBetween(f.alice, f.creatures[0]));
  assert.equal(f.catFound, true);
  assert.ok(events.some((ev) => ev.type === 'jabberwockGone'));
  assert.equal(f.jabberwock.gone, true);
});

test('the Tulgey Wood: the fireflies show the next few tiles of the way, never past the hidden path until it opens', () => {
  const g = woodGame(23), si = indexOn(g, g.secret);
  g.sneak.done = true;   // (none while she's sneaking past the soldiers)
  assert.deepEqual(L.fireflyTrail(g), g.mainPath.slice(1, 1 + L.WOOD.trail));
  g.alice = { ...g.mainPath[si - 3] };
  assert.deepEqual(L.fireflyTrail(g), g.mainPath.slice(si - 2, si + 1).slice(0, L.WOOD.trail), 'up to the hidden path, and on its trees');
  g.alice = { ...g.mainPath[si - 1] };
  assert.deepEqual(L.fireflyTrail(g), [{ x: g.secret.x, y: g.secret.y }], 'there: they gather on the trees, never past them');
  g.secret.open = true;
  g.grid[key(g, g.secret.x, g.secret.y)] = 0;
  assert.deepEqual(L.fireflyTrail(g), g.mainPath.slice(si, si + L.WOOD.trail), 'then on to the Cat');
});

test('200 Tulgey Wood mazes per difficulty: always winnable along the way, and the same seed gives the same wood', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS) {
      const g = walkWood(woodGame(seed, difficulty), 2);
      assert.equal(g.status, 'won', `${difficulty} seed ${seed}`);
      assert.ok(g.jabberwock.out && g.jabberwock.gone, 'the Jabberwock chased her, and gave up when she found the Cat');
    }
  }
  assert.deepEqual(woodGame(42).mainPath, woodGame(42).mainPath);
});

// ---------- The Story's chapters ----------
test('the Story’s chapters: in order, each with a name and picture, played by its story step', () => {
  assert.deepEqual(L.CHAPTERS.map((c) => c.id), ['bunny', 'tea', 'wood', 'board', 'candy', 'pole']);
  assert.deepEqual(L.CHAPTERS.map((c) => c.name), ['Follow the White Rabbit', 'The Tea Party', 'The Tulgey Wood', 'The Looking-Glass', 'The Land of Sweets', 'The North Pole']);
  for (const c of L.CHAPTERS) assert.ok(c.icon);
  assert.ok(L.createGame({ seed: 1, story: true }).tea);
  assert.ok(L.createGame({ seed: 1, wood: true }).wood);
  assert.ok(L.createGame({ seed: 1, board: true }).board);
  assert.ok(L.createGame({ seed: 1, candy: true }).candy);
  assert.ok(L.createGame({ seed: 1, pole: true }).pole);
});

test('the Story’s chapters reached: Chapter 1 always, each once, in story order; a bad save opens only Chapter 1', () => {
  assert.deepEqual(L.chaptersReached([]), ['bunny']);
  assert.deepEqual(L.chaptersReached(['bunny'], 'tea'), ['bunny', 'tea']);
  assert.deepEqual(L.chaptersReached(['wood', 'bunny'], 'wood'), ['bunny', 'wood'], 'entering one already reached adds nothing');
  assert.deepEqual(L.chaptersReached(['wood', 'tea', 'tea']), ['bunny', 'tea', 'wood']);
  for (const bad of [null, undefined, 'tea', 42, {}, ['dragon', 7]]) assert.deepEqual(L.chaptersReached(bad), ['bunny']);
  assert.deepEqual(L.chaptersReached(null, 'nowhere'), ['bunny']);
});

// ---------- The Looking-Glass ----------
const boardGame = (seed, difficulty = 'easy') => L.createGame({ seed, difficulty, board: true });
const N8 = L.BOARD.n;

// Alice stands on square `sq` (on its far left tile, where she stands at the start and after a wobble).
function standOn(g, sq) {
  g.alice = { ...L.squareSpot(sq) };
  g.board.square = sq;
}

// Walks Alice one square on, `dir`: steps until she's crossed into the next square (or it's tipped her back).
function walkSquare(g, dir) {
  const from = L.squareAt(g.alice.x, g.alice.y);
  let events = [];
  for (let k = 0; k < L.BOARD.square && L.squareAt(g.alice.x, g.alice.y) === from && g.status === 'playing' && !events.some((ev) => ev.type === 'wobble'); k++) events = L.move(g, dir);
  return events;
}

// Walks Alice (once the path is walked, so the whole board is safe) to (x, y), round the guards, the kitten, the chess
// pieces and the side strips of lawn, then a step `dir` on.
function walkTo(g, x, y, dir) {
  const guards = new Set(g.guards.map((gd) => key(g, gd.x, gd.y))), pieces = new Set(g.board.pieces.map((p) => p.sq));
  const blocked = (tx, ty) => guards.has(key(g, tx, ty)) || (tx === g.board.kitten.x && ty === g.board.kitten.y)
    || (L.squareAt(tx, ty) < 0 ? !(ty < L.BOARD.y0 && ty >= L.BOARD.y0 - L.BOARD.far) : pieces.has(L.squareAt(tx, ty)));
  const way = L.pathTo(g, L.bfs(g, g.alice.x, g.alice.y, blocked), x, y);
  for (let k = 1; k < way.length; k++) L.move(g, dirBetween(g.alice, way[k]));
  assert.deepEqual(g.alice, { x, y });
  return L.move(g, dir);
}

// The way from one square to the one beside it; a way off the path from where Alice stands (onto a square not yet walked).
const squareDir = (from, to) => ({ [-N8]: 'up', [N8]: 'down', [-1]: 'left', 1: 'right' })[to - from];
function wrongDir(g) {
  const b = g.board, at = L.squareAt(g.alice.x, g.alice.y), c = at % N8;
  const next = [[at - N8, 'up'], [c ? at - 1 : -1, 'left'], [c < N8 - 1 ? at + 1 : -1, 'right'], [at + N8, 'down']]
    .find(([sq]) => sq >= 0 && sq < N8 * N8 && sq !== b.path[b.walked] && sq !== b.start && !b.path.slice(0, b.walked).includes(sq) && !b.pieces.some((p) => p.sq === sq));
  return next && next[1];
}
// An event list's types, leaving out the chess pieces' talk (which comes wherever a piece happens to stand).
const types = (events) => events.filter((e) => e.type !== 'pieceTalk').map((e) => e.type);
// Walks Alice along the next `count` squares of the path; the events of each square.
function walkPath(g, count = g.board.path.length - g.board.walked) {
  const all = [];
  for (let k = 0; k < count; k++) all.push(walkSquare(g, squareDir(L.squareAt(g.alice.x, g.alice.y), g.board.path[g.board.walked])));
  return all;
}

test('the Looking-Glass: an 8×8 board of 2-step squares on a lawn (strips down its sides, and past its far edge the kitten behind a row of three guards); Alice on the near row, the Rabbit beside her', () => {
  const { x0, y0, square, width, height } = L.BOARD, span = N8 * square;
  assert.deepEqual([width, height], [x0 + span + 2, y0 + span + 1]);
  assert.deepEqual([x0, y0], [2, 3]);
  assert.ok(span * span / ((width - 2) * (height - 2)) >= 0.75, 'the board covers about 80% of the lawn');
  for (const difficulty of DIFFS) {
    const g = boardGame(3, difficulty), kitten = g.board.kitten;
    assert.deepEqual([g.width, g.height], [width, height]);
    for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) assert.ok(L.isOpen(g, x, y), 'open all over, no hedges inside');
    assert.ok(!L.isOpen(g, 0, 5) && !L.isOpen(g, width - 1, 5) && !L.isOpen(g, 5, 0) && !L.isOpen(g, 5, height - 1), 'a low hedge round the lawn');
    assert.deepEqual(kitten, { x: x0 + L.BOARD.kitten, y: 1 }, 'the kitten out past the far edge');
    assert.equal(L.squareAt(kitten.x, kitten.y), -1);
    assert.deepEqual(g.guards.map(({ x, y }) => [x, y]), [[kitten.x - 1, 2], [kitten.x, 2], [kitten.x + 1, 2]], 'a row of guards in front of her');
    assert.ok(g.guards.every((gd) => L.squareAt(gd.x, gd.y) === -1), 'the guards off the board too');
    assert.deepEqual(g.exit, kitten);
    assert.equal(L.squareAt(g.alice.x, g.alice.y), (N8 - 1) * N8 + Math.floor(L.BOARD.kitten / square), 'Alice starts on the near row, below the kitten');
    assert.deepEqual(g.alice, L.squareSpot(g.board.start));
    assert.deepEqual([g.fog, g.hearts, g.cfg.tickMs], [false, null, L.BOARD.tickMs]);
    assert.deepEqual([g.rabbit.gone, g.rabbit.x, g.rabbit.y], [true, g.alice.x + 2, g.alice.y - 1], 'the Rabbit pops up beside her to explain');
    assert.deepEqual([g.board.walked, g.board.misses, g.board.found], [0, 0, false]);
  }
  assert.deepEqual([L.squareAt(x0, y0), L.squareAt(x0 + 1, y0 + 1), L.squareAt(x0 + 2, y0), L.squareAt(x0 - 1, y0), L.squareAt(x0, y0 - 1)], [0, 0, 1, -1, -1]);
  assert.deepEqual(L.squareMid(9), { x: x0 + 2.5, y: y0 + 2.5 }, 'a square’s middle, between its tiles');
  assert.deepEqual(boardGame(42, 'hard').board.path, boardGame(42, 'hard').board.path, 'the same seed, the same path');
  assert.equal(L.CHAPTERS.find((c) => c.id === 'board').sticker, '🐱');
});

test('the Looking-Glass: the strips of lawn down the board’s sides are only to look at; past its far edge the strip (two rows) is walked, but the kitten’s pikes stay shut', () => {
  const g = boardGame(4), { x0, y0 } = L.BOARD;
  g.board.walked = g.board.path.length;   // (the path walked: any square is safe)
  standOn(g, (N8 - 1) * N8);   // the near left corner
  assert.deepEqual(L.move(g, 'left'), [{ type: 'wall' }], 'not onto the side strip');
  assert.deepEqual(g.alice, L.squareSpot((N8 - 1) * N8));
  standOn(g, 0);   // the far left corner
  assert.deepEqual(types(L.move(g, 'up')), ['moved'], 'off the far edge, onto the lawn');
  assert.deepEqual(g.alice, { x: x0, y: y0 - 1 });
  assert.deepEqual(types(L.move(g, 'left')), ['moved'], 'the far strip runs right across');
  assert.deepEqual(L.move(g, 'down'), [{ type: 'wall' }], 'but not down the sides');
  assert.deepEqual(types(L.move(g, 'up')), ['moved'], 'and the row behind the guards too');
  assert.deepEqual(L.move(g, 'up'), [{ type: 'wall' }], 'up to the far hedge');
  const kitten = g.board.kitten;
  for (const [x, y, dir] of [[kitten.x - 1, kitten.y, 'right'], [kitten.x + 1, kitten.y, 'left']]) {
    const [ev] = walkTo(g, x, y, dir);
    assert.equal(ev.type, 'wall', 'round behind the guards, the pikes are still crossed');
    assert.match(ev.text, /all three guards/);
  }
  assert.equal(g.board.found, false);
});

test('200 Looking-Glass paths per difficulty: square to square from the start to the far row (only at the end), never crossing itself; some step back down a row', () => {
  for (const difficulty of DIFFS) {
    const bends = new Set();
    let downs = 0;
    for (const seed of SEEDS) {
      const { path, start } = boardGame(seed, difficulty).board, label = `${difficulty} seed ${seed}`, all = [start, ...path];
      assert.equal(path.length, L.BOARD.steps[difficulty], label);
      assert.equal(new Set(all).size, path.length + 1, `${label}: never the same square twice`);
      assert.equal(Math.floor(path[path.length - 1] / N8), 0, `${label}: it ends on the far row`);
      assert.ok(path.slice(0, -1).every((sq) => sq >= N8), `${label}: and only reaches it at the end`);
      let down = false;
      all.forEach((sq, k) => {
        if (!k) return;
        const dc = (sq % N8) - (all[k - 1] % N8), dr = Math.floor(sq / N8) - Math.floor(all[k - 1] / N8);
        assert.ok((Math.abs(dr) === 1 && dc === 0) || (dr === 0 && Math.abs(dc) === 1), `${label}: a square at a time, up, along or down`);
        if (dr === 1) down = true;
        all.slice(0, Math.max(0, k - 3)).forEach((old) => assert.ok(squareDir(old, sq) === undefined, `${label}: never beside its own older squares`));
      });
      if (down) downs++;
      bends.add(path.join());
    }
    assert.ok(bends.size > 100, 'different paths for different seeds');
    assert.ok(downs >= 20, `${difficulty}: ${downs} of 200 paths step back down a row`);
  }
});

test('the Looking-Glass: the path shows 4 squares at a time, later stretches quicker; the right squares chime, and the next stretch shows', () => {
  const g = boardGame(5, 'medium'), b = g.board;
  assert.deepEqual(L.pathStretch(g), { index: 0, squares: b.path.slice(0, 4), ms: L.BOARD.showMs[0], stay: false });
  L.move(g, 'down');
  assert.deepEqual(L.move(g, 'down'), [{ type: 'wall' }], 'the low hedge behind the board');
  L.move(g, 'up');
  const steps = walkPath(g, 4).map((evs) => evs.filter((e) => e.type !== 'pieceTalk'));
  assert.deepEqual(steps[0].map((e) => [e.type, e.n]), [['moved', undefined], ['pathStep', 1]]);
  assert.deepEqual(steps[1].map((e) => e.type), ['moved', 'pathStep']);
  assert.deepEqual(steps[2].map((e) => e.type), ['moved', 'pathStep']);
  const four = steps[3];
  assert.deepEqual(four.map((e) => e.type), ['moved', 'pathStep', 'pathShown']);
  assert.deepEqual([four[2].index, four[2].squares, four[2].ms], [1, b.path.slice(4, 8), L.BOARD.showMs[1]]);
  assert.ok(L.BOARD.showMs.every((ms, k, all) => !k || ms < all[k - 1]), 'each stretch shows a little quicker');
  assert.match(four[2].text, /Well remembered/);
  assert.equal(b.walked, 4);
  const back = walkSquare(g, squareDir(b.path[3], b.path[2]));   // back over a square she's walked, and on again: nothing new
  assert.deepEqual(types(back), ['moved']);
  assert.deepEqual(types(walkSquare(g, squareDir(b.path[2], b.path[3]))), ['moved']);
  assert.equal(b.walked, 4);
  assert.deepEqual(L.pathStretch({ board: { ...b, walked: 99 } }).ms, L.BOARD.showMs[L.BOARD.showMs.length - 1], 'never quicker than the last pace');
});

test('the Looking-Glass: a wrong square wobbles and sends Alice back to the start of the stretch, which shows again; missed 3 times, it stays lit', () => {
  const g = boardGame(5, 'medium'), b = g.board;
  let events = walkSquare(g, wrongDir(g));
  assert.deepEqual(types(events), ['moved', 'wobble', 'pathShown']);
  assert.match(events[1].text, /Wobble, wobble!/);
  assert.deepEqual(g.alice, L.squareSpot(b.start), 'back to the start');
  assert.deepEqual([b.walked, b.misses, events[2].index, events[2].stay], [0, 1, 0, false]);
  assert.equal(g.status, 'playing', 'no losing');
  walkPath(g, 5);
  assert.equal(b.misses, 0, 'a stretch walked: the misses are forgotten');
  events = walkSquare(g, wrongDir(g));
  assert.deepEqual(g.alice, L.squareSpot(b.path[3]), 'back to where the second stretch began');
  assert.deepEqual([b.walked, events[2].index], [4, 1]);
  assert.deepEqual(events[2].squares, b.path.slice(4, 8));
  walkSquare(g, wrongDir(g));
  events = walkSquare(g, wrongDir(g));
  assert.match(events[1].text, /stay lit/);
  assert.equal(events[2].stay, true);
  assert.equal(L.pathStretch(g).stay, true);
  const last = walkPath(g).pop().filter((e) => e.type !== 'pieceTalk');
  assert.deepEqual(types(last), ['moved', 'pathStep', 'pathDone']);
  assert.match(last[2].text, /kitten/);
  assert.deepEqual(types(walkSquare(g, 'down')), ['moved'], 'the path walked: every square is safe now');
});

test('the Looking-Glass: the path is 12 squares long on Easy (the game’s only setting), shown 4 at a time in 3 stretches', () => {
  assert.equal(L.BOARD.steps.easy, 12);
  assert.equal(L.BOARD.stretch, 4);
  assert.equal(L.BOARD.showMs.length, 3);
  assert.equal(boardGame(11).board.path.length, 12);
});

test('the Looking-Glass: missed twice in one stretch, the wobble names the right square (the kitten mews there); not the first or third time', () => {
  let checked = 0;
  for (const seed of SEEDS.slice(0, 40)) {
    const g = boardGame(seed), b = g.board, hints = [];
    walkPath(g, 1);
    for (let k = 0; k < 3; k++) {
      walkPath(g, b.walked % L.BOARD.stretch);   // back to where she went wrong
      const right = b.path[b.walked], wrong = wrongDir(g);
      if (!wrong) break;   // (in a tight U-turn every way on is the path, or walked: try another board)
      hints.push([walkSquare(g, wrong).find((e) => e.type === 'wobble').hint, right]);
    }
    if (hints.length < 3) continue;
    checked++;
    assert.equal(hints[0][0], null, `seed ${seed}: not the first time`);
    assert.equal(hints[1][0], hints[1][1], `seed ${seed}: the second time, the square she should have stepped on`);
    assert.equal(hints[2][0], null, `seed ${seed}: not the third time (the stretch stays lit then)`);
  }
  assert.ok(checked >= 25, `${checked} boards checked`);
  assert.equal(L.BOARD.hintAfter, 2);
});

test('200 Looking-Glass boards: a White Knight, a Bishop and a Rook, low, middle and high, each beside the path and never on it', () => {
  for (const seed of SEEDS) {
    const g = boardGame(seed), b = g.board, label = `seed ${seed}`;
    const out = new Set([b.start, ...b.path]);
    assert.deepEqual(b.pieces.map((p) => [p.kind, Math.floor(p.sq / N8), p.said]), L.PIECES.map(([kind, row]) => [kind, row, false]), label);
    assert.equal(new Set(b.pieces.map((p) => p.sq)).size, 3, `${label}: a square each`);
    for (const p of b.pieces) {
      assert.ok(!out.has(p.sq), `${label}: ${p.kind} off the path`);
      assert.ok(b.path.some((sq) => Math.abs(Math.floor(sq / N8) - Math.floor(p.sq / N8)) <= 1 && Math.abs((sq % N8) - (p.sq % N8)) <= 1), `${label}: ${p.kind} beside the path`);
      assert.ok(L.PIECE_TALK[p.kind], p.kind);
    }
    assert.deepEqual(g.props, b.pieces.map((p) => ({ kind: p.kind, ...L.squareMid(p.sq) })), `${label}: drawn where they stand`);
  }
});

test('the Looking-Glass: walking the path, each chess piece has its say once, as Alice comes next to it; they can’t be walked through', () => {
  for (const seed of SEEDS.slice(0, 30)) {
    const g = boardGame(seed), said = walkPath(g).flat().filter((e) => e.type === 'pieceTalk');
    assert.deepEqual(said.map((e) => e.piece).sort(), ['bishop', 'knight', 'rook'], `seed ${seed}: each once`);
    assert.ok(said.every((e) => e.text === L.PIECE_TALK[e.piece]));
    assert.ok(g.board.pieces.every((p) => p.said));
  }
  for (const seed of SEEDS.slice(0, 30)) {
    const g = boardGame(seed), b = g.board, knight = b.pieces[0];
    const beside = [knight.sq - 1, knight.sq + 1].find((sq) => b.path.includes(sq) && Math.floor(sq / N8) === Math.floor(knight.sq / N8));
    if (beside === undefined) continue;
    b.walked = b.path.length;   // (the path walked: any square is safe)
    standOn(g, beside);
    const events = walkSquare(g, squareDir(beside, knight.sq));
    assert.equal(events[0].type, 'pieceBump');
    assert.equal(events[0].piece, 'knight');
    assert.match(events[0].text, /Mind my toes/);
    assert.equal(L.squareAt(g.alice.x, g.alice.y), beside, 'she stays on her square');
    return;
  }
  assert.fail('a knight beside the path along its row');
});

test('the Looking-Glass: a lullaby sends a guard to sleep (3, then 4, then 5 notes): he sits down by the hedge, and back to his post when he wakes; once all three sleep they sleep on, and the kitten can be reached from any side', () => {
  const g = boardGame(7), [left, front, right] = g.guards, kitten = g.board.kitten;
  g.board.walked = g.board.path.length;
  standOn(g, 2);   // on the far row
  assert.equal(walkTo(g, front.x, front.y + 1, 'up')[0].type, 'lullaby');
  assert.equal(L.move(g, 'down').length, 0, 'no walking off mid-song');
  L.lull(g, false);
  assert.equal(g.asking, null, 'given up: he stays awake');
  assert.equal(front.sleep, 0);
  let ev = L.move(g, 'up')[0];
  assert.deepEqual([ev.type, ev.notes], ['lullaby', 3]);
  assert.match(L.lull(g, true)[0].text, /sits down against the hedge/);
  assert.equal(front.sleep, L.BOARD.sleep);
  assert.deepEqual([front.x, front.y], [kitten.x + L.BOARD.seats[1], kitten.y], 'he steps aside and sits down, his back to the hedge');
  assert.deepEqual(types(L.move(g, 'up')), ['moved'], 'his post is free');
  assert.equal(L.move(g, 'up')[0].type, 'wall', 'but the pikes are still crossed');
  L.move(g, 'down');
  assert.equal(walkTo(g, front.x, front.y + 1, 'up')[0].type, 'guardSnores', 'sat by the hedge, fast asleep');
  assert.deepEqual(L.lull(g, true), [], 'only while asked');
  ev = walkTo(g, left.x, left.y + 1, 'up')[0];
  assert.deepEqual([ev.type, ev.notes], ['lullaby', 4]);
  L.lull(g, true);
  for (let k = 1; k < L.BOARD.sleep; k++) L.tick(g);
  const woke = L.tick(g);
  assert.deepEqual(woke.map((e) => e.type), ['guardWakes', 'guardWakes'], `${L.BOARD.sleep} beats, then the two asleep wake`);
  assert.match(woke[0].text, /snort/);
  assert.deepEqual([front, left].map((gd) => [gd.x, gd.y]), [[kitten.x, kitten.y + 1], [kitten.x - 1, kitten.y + 1]], 'back at their posts');
  for (const gd of [front, left]) {
    walkTo(g, gd.x, gd.y + 1, 'up');
    L.lull(g, true);
  }
  ev = walkTo(g, right.x, right.y + 1, 'up')[0];
  assert.deepEqual([ev.type, ev.notes], ['lullaby', 5]);
  const open = L.lull(g, true).find((e) => e.type === 'pikesOpen');
  assert.match(open.text, /pikes sink/);
  assert.deepEqual(g.guards.map((gd) => [gd.x, gd.y]), L.BOARD.seats.map((dx) => [kitten.x + dx, kitten.y]), 'all three sat by the hedge');
  for (let k = 0; k < 3 * L.BOARD.sleep; k++) assert.deepEqual(L.tick(g), [], 'all three asleep: they sleep on');
  assert.ok(g.guards.every((gd) => gd.sleep > 0));
  const events = walkTo(g, kitten.x - 1, kitten.y, 'right');   // (play-test: from the side, not only straight up)
  assert.deepEqual(events.map((e) => e.type).slice(-2), ['kitten', 'won']);
  assert.equal(g.status, 'won');
  assert.equal(g.board.found, true);
});

test('the Looking-Glass: a guard whose post Alice is standing on dozes on until she moves', () => {
  const g = boardGame(7), front = g.guards[1], kitten = g.board.kitten;
  g.board.walked = g.board.path.length;
  standOn(g, 2);
  walkTo(g, front.x, front.y + 1, 'up');
  L.lull(g, true);
  L.move(g, 'up');
  assert.deepEqual(g.alice, front.post, 'on his post');
  for (let k = 0; k < 3 * L.BOARD.sleep; k++) assert.deepEqual(L.tick(g), []);
  assert.equal(front.sleep, 1, 'still asleep');
  L.move(g, 'down');
  assert.equal(L.tick(g)[0].type, 'guardWakes');
  assert.deepEqual([front.x, front.y], [kitten.x, kitten.y + 1]);
});

// The chessboard played through: the glowing path walked square by square, every guard sung to sleep from the far row,
// then straight up to the kitten.
function playBoard(g) {
  for (const events of walkPath(g)) assert.ok(!events.some((ev) => ev.type === 'wobble'), 'never a wobble on the path');
  assert.equal(g.board.walked, g.board.path.length);
  for (const gd of g.guards) {
    assert.equal(walkTo(g, gd.x, gd.y + 1, 'up')[0].type, 'lullaby');
    L.lull(g, true);
  }
  return walkTo(g, g.board.kitten.x, g.board.kitten.y + 1, 'up');   // straight up, through the middle guard's place
}

test('30 Looking-Glass boards per difficulty played through: along the path, past the guards, to the kitten', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS.slice(0, 30)) {
      const g = boardGame(seed, difficulty);
      assert.ok(playBoard(g).some((ev) => ev.type === 'kitten'), `${difficulty} seed ${seed}`);
      assert.equal(g.status, 'won');
    }
  }
});

// The castle: a hedge maze the kitten leads Alice through, to the White Queen's yard.
const castleGame = (seed, difficulty = 'easy') => L.createGame({ seed, difficulty, castle: true });

// Walk the castle: along the route (where the kitten leads), then across the yard to the Queen. Returns every event.
function walkCastle(g) {
  const events = [];
  for (let i = g.castle.progress + 1; i < g.castle.route.length; i++) events.push(...L.move(g, dirBetween(g.alice, g.castle.route[i])));
  for (let steps = 0; !g.castle.arrived && steps < 100; steps++) {
    const q = g.castle.queen;
    const step = q.x !== g.alice.x ? { x: g.alice.x + Math.sign(q.x - g.alice.x), y: g.alice.y } : { x: g.alice.x, y: g.alice.y + Math.sign(q.y - g.alice.y) };
    events.push(...L.move(g, dirBetween(g.alice, step)));
  }
  return events;
}

test('the castle: a hedge maze from the corner, Dinah on the route, then a yard with the White Queen in front of her castle', () => {
  for (const difficulty of DIFFS) {
    const g = castleGame(7, difficulty), [mw, h] = L.CASTLE.size[difficulty];
    assert.deepEqual([g.width, g.height], [mw + L.CASTLE.yard + 1, h]);
    assert.deepEqual([g.alice.x, g.alice.y], [1, 1], 'Alice starts in the maze’s corner');
    assert.equal(g.status, 'playing');
    assert.equal(g.fog, false);
    const kitten = g.props.find((p) => p.kind === 'dinah'), queen = g.props.find((p) => p.kind === 'whitequeen');
    assert.ok(kitten && queen, 'Dinah and the White Queen');
    assert.ok(g.castle.route.some((p) => p.x === kitten.x && p.y === kitten.y), 'Dinah sits on the route');
    assert.deepEqual([queen.x, queen.y], [g.exit.x, g.exit.y]);
    assert.ok(L.isOpen(g, queen.x, queen.y), 'the Queen stands on the yard');
    assert.ok(!L.isOpen(g, g.width - 1, queen.y), 'the castle’s wall is behind her');
  }
});

test('200 castle mazes per difficulty: one route from the corner to the gate, square by square, no square twice', () => {
  for (const difficulty of DIFFS) {
    const [mw, h] = L.CASTLE.size[difficulty];
    for (const seed of SEEDS) {
      const { route } = castleGame(seed, difficulty).castle, label = `${difficulty} seed ${seed}`;
      assert.deepEqual(route[0], { x: 1, y: 1 }, label);
      assert.deepEqual(route[route.length - 1], { x: mw - 1, y: h - 2 }, label);
      assert.equal(new Set(route.map((p) => `${p.x},${p.y}`)).size, route.length, label);
      for (let i = 1; i < route.length; i++) assert.ok(dirBetween(route[i - 1], route[i]), label);
    }
  }
});

test('castle: Dinah leads the way, two steps ahead of Alice along the route (at most the gate)', () => {
  for (const seed of SEEDS.slice(0, 40)) {
    const g = castleGame(seed, 'hard'), { route } = g.castle;
    for (let i = 1; i < route.length; i++) {
      const kit = g.props.find((p) => p.kind === 'dinah'), ki = route.findIndex((p) => p.x === kit.x && p.y === kit.y);
      assert.equal(ki, Math.min(g.castle.progress + L.CASTLE.lead, route.length - 1), `seed ${seed}: just ahead of Alice, on the route`);
      L.move(g, dirBetween(g.alice, route[i]));
      assert.equal(g.castle.progress, i);
    }
  }
});

test('castle: a side path is a dead end, and sends Alice back to the last turn she got right', () => {
  const g = castleGame(SEEDS[3], 'medium'), { route } = g.castle;
  let at = -1, dead = null;
  for (let k = 1; k < route.length - 1 && !dead; k++) {
    const off = Object.values(L.DIRS).map(([dx, dy]) => ({ x: route[k].x + dx, y: route[k].y + dy }))
      .find((n) => L.isOpen(g, n.x, n.y) && !route.slice(k - 1, k + 2).some((p) => p.x === n.x && p.y === n.y));
    if (off) { at = k; dead = off; }
  }
  assert.ok(dead, 'a maze has side paths');
  for (let i = 1; i <= at; i++) L.move(g, dirBetween(g.alice, route[i]));
  assert.deepEqual(g.alice, route[at]);
  assert.deepEqual(L.move(g, dirBetween(g.alice, dead)).map((e) => e.type), ['wrongTurn']);
  assert.deepEqual(g.alice, route[at], 'back to the last turn');
  assert.equal(g.castle.progress, at);
});

test('200 castle mazes per difficulty walked through: no wrong turns, then Alice arrives beside the White Queen', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS) {
      const g = castleGame(seed, difficulty), events = walkCastle(g), label = `${difficulty} seed ${seed}`;
      assert.ok(!events.some((e) => e.type === 'wrongTurn'), label);
      assert.equal(events.filter((e) => e.type === 'arrive').length, 1, label);
      assert.ok(g.castle.arrived, label);
      assert.deepEqual(L.move(g, Object.keys(L.DIRS)[0]), [], 'no walking once she has arrived');
    }
  }
});

// Recorded voices.
test('who leads: every line names her, and lines naming all the sisters have a telling for each', () => {
  assert.equal(L.told('Samyra found the golden key! Go, Samyra!', 'samyra'), 'Samyra found the golden key! Go, Samyra!');
  assert.equal(L.told('Samyra found the golden key! Go, Samyra!', 'arya'), 'Arya found the golden key! Go, Arya!');
  const both = 'Then [Samyra|Arya, Samyra] and Arianna set off after Samyra';
  assert.equal(L.told(both, 'samyra'), 'Then Samyra and Arianna set off after Samyra');
  assert.equal(L.told(both, 'arya'), 'Then Arya, Samyra and Arianna set off after Arya');
});

test('Arya leading: nobody is left reading on the lawn, only her book; the maze is the same', () => {
  const hers = L.createGame({ seed: 7, chase: true }), aryas = L.createGame({ seed: 7, chase: true, lead: 'arya' });
  assert.deepEqual(hers.props.map((p) => p.kind), ['sister', 'dinah']);
  assert.deepEqual(aryas.props.map((p) => p.kind), ['picnic', 'dinah']);
  assert.deepEqual(aryas.props.map((p) => [p.x, p.y]), hers.props.map((p) => [p.x, p.y]));
  assert.deepEqual([...aryas.grid], [...hers.grid]);
  assert.ok(L.PROP_SAYS.picnic);
});

test('Samyra is said suh-MY-ruh: respelled for the voices only', () => {
  assert.equal(L.saidAs('Samyra Didi, are we lost? Samyra’s kitten!'), 'Suh-Myra Didi, are we lost? Suh-Myra’s kitten!');
  assert.equal(L.saidAs('Oh dear! I shall be late!'), 'Oh dear! I shall be late!');
  assert.equal(L.spokenWords('“Follow me, Samyra!” 🐇'), 'Follow me, Samyra!', 'her own spelling names the recording');
});

test('recorded voices: a line’s words drop emoji and curly quotes; its recording is named for who says it and the words', () => {
  assert.equal(L.spokenWords('“Hide in the bushes 🌳,   and wait!” ⛓️'), 'Hide in the bushes , and wait!');
  assert.equal(L.spokenWords('🪞'), '');
  assert.match(L.voiceKey('rabbit', 'Follow me, Alice!'), /^rabbit-[0-9a-f]{8}$/);
  assert.equal(L.voiceKey('rabbit', '🐇 Follow me, Alice!'), L.voiceKey('rabbit', 'Follow me, Alice!'), 'the same words, the same recording');
  assert.notEqual(L.voiceKey('rabbit', 'Follow me, Alice!'), L.voiceKey('narrator', 'Follow me, Alice!'));
  assert.notEqual(L.voiceKey('rabbit', 'Follow me, Alice!'), L.voiceKey('rabbit', 'Follow me, Alice'));
  assert.deepEqual(Object.keys(L.RECORDED), ['narrator', 'rabbit', 'whitequeen']);
});

test('recorded voices: every recording listed in voices/index.json is there, and is for the storyteller, the Rabbit or the White Queen', () => {
  const dir = path.join(__dirname, '..', 'voices'), names = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  assert.ok(names.length > 30);
  for (const name of names) {
    assert.match(name, /^(narrator|rabbit|whitequeen)-[0-9a-f]{8}$/);
    assert.ok(fs.statSync(path.join(dir, `${name}.mp3`)).size > 2000, `${name}.mp3`);
  }
  assert.ok(names.includes(L.voiceKey('rabbit', 'Oh dear! Oh dear! I shall be late!')), 'a line in the game has its recording');
  // (Lines with Samyra's name are said in the device's voice till they're recorded again; this is the old recording.)
  assert.ok(names.includes(L.voiceKey('whitequeen', 'Ah, Alice! And you’ve brought Dinah’s kitten. Welcome to my castle! Come and sit at my table.')), 'the White Queen’s greeting');
});

// Croquet with the Queen, after the tea.
function rollOut(c) {
  const events = [];
  for (let i = 0; i < 5000 && c.moving; i++) events.push(...L.croquetStep(c, 1 / 60));
  return events;
}

test('croquet: a fresh game, Alice first, and hits only on your own turn with nothing rolling', () => {
  const c = L.croquetGame();
  assert.equal(c.turn, 'alice');
  assert.deepEqual([c.balls.alice.next, c.balls.queen.next, c.won], [0, 0, null]);
  assert.equal(L.croquetHit(c, 'queen', 0, -50), false, 'not the Queen’s turn');
  assert.equal(L.croquetHit(c, 'alice', 0, 0), false, 'no pull, no hit');
  assert.equal(L.croquetHit(c, 'alice', 0, -10000), true);
  assert.ok(Math.abs(Math.hypot(c.balls.alice.vx, c.balls.alice.vy) - L.CROQUET.top) < 1e-9, 'never faster than the top speed');
  assert.equal(L.croquetHit(c, 'alice', 0, -50), false, 'not while it rolls');
  assert.deepEqual(L.croquetStep(L.croquetGame(), 0.1), [], 'nothing rolls before a hit');
});

test('croquet: a true hit goes through the next soldier and earns another go; a short one passes the turn', () => {
  const c = L.croquetGame(), aim = L.croquetAim(c, 'alice', true);
  L.croquetHit(c, 'alice', aim.vx, aim.vy);
  const events = rollOut(c);
  assert.deepEqual(events.map((e) => e.type), ['hoop', 'turn']);
  assert.deepEqual([events[0].n, c.balls.alice.next, c.turn], [1, 1, 'alice']);
  const short = L.croquetAim(c, 'alice', false);
  L.croquetHit(c, 'alice', short.vx, short.vy);
  assert.deepEqual(rollOut(c).map((e) => [e.type, e.who]), [['turn', 'queen']]);
  assert.equal(c.balls.alice.next, 1);
});

test('croquet: only the next soldier counts, and hedgehogs bounce off his hands and feet and the lawn’s edge', () => {
  const C = L.CROQUET, c = L.croquetGame(), b = c.balls.alice, [hx, hy] = c.hoops[1];
  Object.assign(b, { x: hx, y: hy + 10 });
  L.croquetHit(c, 'alice', 0, -80);   // straight under soldier 2, but soldier 1 is next
  assert.ok(!rollOut(c).some((e) => e.type === 'hoop'));
  assert.ok(b.y < hy, 'it went on under him');
  c.turn = 'alice';
  Object.assign(b, { x: hx - C.gap / 2, y: hy + 12 });
  L.croquetHit(c, 'alice', 0, -100);   // straight at his left hand
  rollOut(c);
  assert.ok(b.y > hy, 'bounced back');
  c.turn = 'alice';
  Object.assign(b, { x: 10, y: 120 });
  L.croquetHit(c, 'alice', -160, 0);   // into the left edge
  rollOut(c);
  assert.ok(b.x >= C.ball && b.x <= C.w - C.ball && b.y >= C.ball && b.y <= C.h - C.ball, 'still on the lawn');
  assert.ok(b.x > 10, 'bounced off the edge');
});

test('croquet: through all three in order, and Alice wins; the Queen never gets ahead of her or wins', () => {
  let seed = 1;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let game = 0; game < 200; game++) {
    const c = L.croquetGame(game * 7919);   // every course, nudged every which way
    let hoops = 0;
    for (let turn = 0; turn < 300 && !c.won; turn++) {
      const who = c.turn, sure = who === 'alice' ? rand() < 0.6 : c.balls.queen.next < c.balls.alice.next;
      const aim = L.croquetAim(c, who, sure), wobble = who === 'alice' ? (rand() - 0.5) * 0.5 : 0;
      const a = Math.atan2(aim.vy, aim.vx) + wobble, speed = Math.hypot(aim.vx, aim.vy);
      assert.ok(L.croquetHit(c, who, Math.cos(a) * speed, Math.sin(a) * speed));
      for (const e of rollOut(c)) if (e.type === 'hoop' && e.who === 'alice') assert.equal(e.n, ++hoops, 'in order');
      assert.ok(c.balls.queen.next <= c.balls.alice.next, 'the Queen is never ahead');
    }
    assert.equal(c.won, 'alice', `game ${game}: Alice wins`);
    assert.equal(c.balls.alice.next, c.hoops.length);
    assert.equal(L.croquetHit(c, 'alice', 0, -50), false, 'no more hits once it’s won');
  }
});

test('croquet: the swing’s power rises to full, falls back, and rises again; never below the softest hit', () => {
  const { cycle, least } = L.CROQUET.swing;
  assert.equal(L.croquetSwing(0), least, 'let go at once: the softest hit');
  assert.equal(L.croquetSwing(cycle / 2), 1, 'at the top: full power');
  assert.ok(L.croquetSwing(cycle / 4) > least && L.croquetSwing(cycle / 4) < 1, 'on the way up');
  assert.ok(Math.abs(L.croquetSwing(cycle / 4) - L.croquetSwing((3 * cycle) / 4)) < 1e-9, 'it falls as it rose');
  assert.ok(Math.abs(L.croquetSwing(cycle + cycle / 4) - L.croquetSwing(cycle / 4)) < 1e-9, 'and goes round again');
  for (let ms = -100; ms < 4000; ms += 37) {
    const p = L.croquetSwing(ms);
    assert.ok(p >= least && p <= 1, `${ms} ms: ${p}`);
  }
  const c = L.croquetGame(), speed = L.croquetSwing(cycle / 2) * L.CROQUET.top;
  assert.ok(L.croquetHit(c, 'alice', 0, -speed), 'a full swing is a hit at the fastest roll');
  assert.equal(Math.hypot(c.balls.alice.vx, c.balls.alice.vy), L.CROQUET.top);
});

test('croquet: beside a soldier, the aim goes to a spot in front of him first', () => {
  const c = L.croquetGame(), [hx, hy] = c.hoops[0];
  Object.assign(c.balls.alice, { x: hx + 20, y: hy + 2 });
  const aim = L.croquetAim(c, 'alice', true);
  assert.ok(aim.vx < 0 && aim.vy > 0, 'back and across, to below him');
  Object.assign(c.balls.alice, { x: hx + 20, y: hy - 2 });
  assert.ok(L.croquetAim(c, 'alice', true).vy < 0, 'or above, from above');
});

test('croquet: each game its own course, nudged a little; the same seed, the same course; all on the lawn', () => {
  const C = L.CROQUET, seen = new Set();
  assert.deepEqual(L.croquetGame().hoops, C.courses[0], 'no seed: the first course as drawn');
  for (let seed = 1; seed <= 300; seed++) {
    const { hoops } = L.croquetGame(seed);
    assert.deepEqual(L.croquetGame(seed).hoops, hoops, 'a restart keeps it');
    const course = C.courses.findIndex((k) => k.every(([x, y], i) => Math.abs(hoops[i][0] - x) <= C.nudge[0] && Math.abs(hoops[i][1] - y) <= C.nudge[1]));
    assert.ok(course >= 0, `seed ${seed}: a nudged course`);
    seen.add(course);
    for (const [x, y] of hoops) assert.ok(x - C.gap / 2 - C.post > C.ball && x + C.gap / 2 + C.post < C.w - C.ball && y > 20 && y < C.start.alice[1] - 10);
    for (let i = 1; i < hoops.length; i++) assert.ok(hoops[i][1] < hoops[i - 1][1], 'each soldier further up the lawn');
  }
  assert.equal(seen.size, C.courses.length, 'every course comes up');
  assert.notDeepEqual(L.croquetGame(1).hoops, L.croquetGame(2).hoops);
});

// The mud slide, from the Tea Party's gate into the Tulgey Wood.
function ride(steer) {   // the whole ride at 60 frames a second, steered by steer(ride) → -1, 0 or 1
  const s = L.slideGame(), events = [];
  let most = 0, frames = 0;
  while (!s.done && frames++ < 60 * 60) {
    events.push(...L.slideStep(s, steer(s), 1 / 60));
    most = Math.max(most, Math.abs(s.lean));
  }
  return { s, events, most, secs: frames / 60 };
}
const toNextFly = (s) => {
  const next = L.SLIDE.flies.find(([at]) => at > s.p), want = next ? next[1] : 0;
  return Math.abs(want - s.lean) < 0.08 ? 0 : Math.sign(want - s.lean);
};

test('mud slide: the bends twist both ways, straight at the top and bottom; it always ends, on time, with nothing held', () => {
  assert.equal(L.slideBend(0), 0, 'straight at the top');
  assert.equal(L.slideBend(1), 0, 'and at the bottom');
  for (const [at, way] of L.SLIDE.bends) assert.equal(L.slideBend(at), way, 'a full bend at its middle');
  assert.ok(L.SLIDE.bends.some(([, w]) => w > 0) && L.SLIDE.bends.some(([, w]) => w < 0), 'left and right');
  const { s, events, secs } = ride(() => 0);
  assert.ok(s.done && s.p === 1);
  assert.ok(Math.abs(secs - L.SLIDE.ms / 1000) < 0.1, `takes ${L.SLIDE.ms} ms`);
  assert.deepEqual(events.filter((e) => e.type === 'done'), [{ type: 'done', caught: s.caught.length }], 'ends just once');
  assert.equal(events.filter((e) => e.type === 'whee').length, L.SLIDE.bends.length, 'a Wheee! at each bend, once');
  assert.deepEqual(L.slideStep(s, 1, 1), [], 'and nothing more once over');
});

test('mud slide: bends fling her outwards, she settles back to the middle, and she never leaves the chute', () => {
  for (const hold of [-1, 0, 1]) assert.ok(ride(() => hold).most <= 1, `holding ${hold}: within the walls`);
  assert.equal(ride(() => 1).s.lean, 1, 'held right all the way: up the right wall');
  const s = L.slideGame();
  while (s.p < L.SLIDE.bends[0][0]) L.slideStep(s, 0, 1 / 60);
  assert.ok(s.lean * L.SLIDE.bends[0][1] < -0.2, 'a bend pushes her to its outside');
  const [last] = L.SLIDE.bends.at(-1);
  while (s.p < last + L.SLIDE.span + 0.1) L.slideStep(s, 0, 1 / 60);
  assert.ok(Math.abs(s.lean) < 0.25, 'and past the last bend she drifts back towards the middle');
});

test('mud slide: fireflies need steering: leaning to each catches all of them, sitting still catches none', () => {
  const steered = ride(toNextFly);
  assert.deepEqual(steered.s.caught, L.SLIDE.flies.map((_, i) => i), 'all caught, in order');
  assert.equal(steered.events.filter((e) => e.type === 'fly').length, L.SLIDE.flies.length, 'each once');
  assert.deepEqual(ride(() => 0).s.caught, [], 'none without leaning');
  assert.deepEqual(ride(() => 1).s.caught, [], 'nor by just holding one way');
});

// Chapter 2's extras for younger children: the singing flowers, pouring the tea, and the sticker book.
test('singing flowers: in every Tea Party maze, in a dead end off the route, never on a rose bush or the Caterpillar', () => {
  for (const difficulty of DIFFS) {
    for (const seed of SEEDS) {
      const g = L.createGame({ seed, difficulty, story: true }), f = g.choir;
      assert.ok(f, `${difficulty} seed ${seed}: there are flowers`);
      assert.equal(f.sung, false);
      assert.equal(Object.values(L.DIRS).filter(([dx, dy]) => L.isOpen(g, f.x + dx, f.y + dy)).length, 1, 'a dead end');
      assert.ok(!g.mainPath.some((p) => p.x === f.x && p.y === f.y), 'off the route');
      assert.ok(!L.inRoom(g, f.x, f.y));
      assert.ok(!g.roses.some((r) => r.x === f.x && r.y === f.y), 'not on a rose bush');
      assert.ok(!(f.x === g.caterpillar.x && f.y === g.caterpillar.y));
    }
  }
  assert.ok(!L.createGame({ seed: 1, difficulty: 'easy', chase: true }).choir, 'none in Follow the White Rabbit');
});

test('singing flowers: they stand in the way and ask Alice to sing; once she has, they’ve sung (just the once)', () => {
  const g = L.createGame({ seed: 4, difficulty: 'easy', story: true }), f = g.choir;
  g.alice = adjacentTo(g, f);
  const from = { ...g.alice };
  assert.deepEqual(L.move(g, dirBetween(g.alice, f)).map((e) => [e.type, e.done]), [['choir', false]]);
  assert.deepEqual(g.alice, from, 'the flowers stay put, and so does she');
  assert.deepEqual(L.sing(g).map((e) => e.type), ['sung']);
  assert.equal(f.sung, true);
  assert.deepEqual(L.sing(g), [], 'only once');
  assert.deepEqual(L.move(g, dirBetween(g.alice, f)).map((e) => [e.type, e.done]), [['choir', true]]);
  assert.deepEqual(L.sing(L.createGame({ seed: 1, difficulty: 'easy', chase: true })), [], 'no flowers, no song');
});

test('pour the tea: it fills as the teapot’s held, counts from the gold line, and spills at the brim', () => {
  let cup = L.pour(0, L.POUR.fill / 2);
  assert.deepEqual(cup, { level: 0.5, spilt: false });
  assert.equal(L.poured(cup.level), false, 'half a cup: a little more');
  cup = L.pour(cup.level, L.POUR.fill * 0.25);
  assert.equal(L.poured(cup.level), true, 'up to the gold line');
  assert.deepEqual(L.pour(cup.level, L.POUR.fill * 0.25), { level: 0, spilt: true }, 'to the brim: spilt, and emptied');
  assert.deepEqual(L.pour(0, 0), { level: 0, spilt: false });
  assert.ok(L.POUR.line > 0 && L.POUR.line < 1);
});

test('the sticker book: every chapter has a sticker; kept ones are known chapters, each once, in story order', () => {
  for (const c of L.CHAPTERS) assert.ok(c.sticker, `${c.id} has a sticker`);
  assert.deepEqual(L.stickersKept(), []);
  assert.deepEqual(L.stickersKept('tea'), [], 'not a list: an empty book');
  assert.deepEqual(L.stickersKept([], 'tea'), ['tea']);
  assert.deepEqual(L.stickersKept(['board', 'nonsense', 'tea'], 'tea'), ['tea', 'board']);
  assert.deepEqual(L.stickersKept(['tea'], 'wood'), ['tea', 'wood']);
});

// ---------- The Land of Sweets ----------
const sweets = (seed, difficulty = 'easy') => L.createGame({ seed, difficulty, candy: true });
const same = (a, b) => a.x === b.x && a.y === b.y;
const finishDoor = (g) => {
  const events = [];
  while (!g.candy.door.open) events.push(...L.sweeten(g, g.candy.rows[g.candy.done].next));
  return events;
};

test('200 lands of sweets per difficulty: a long way, square by square, that is the only way from the start to the sleigh', () => {
  for (const difficulty of DIFFS) for (const seed of SEEDS) {
    const g = sweets(seed, difficulty), { route, door, river } = g.candy, at = `${difficulty} seed ${seed}`;
    assert.ok(route.length >= 230, `${at}: a decent long walk (${route.length} steps)`);
    assert.ok(same(route[0], g.start) && same(route.at(-1), g.exit), at);
    assert.equal(new Set(route.map((p) => key(g, p.x, p.y))).size, route.length, `${at}: no square twice`);
    for (let i = 1; i < route.length; i++) assert.ok(dirBetween(route[i - 1], route[i]), `${at}: one step at a time`);
    const way = L.pathTo(g, L.bfs(g, g.start.x, g.start.y), g.exit.x, g.exit.y);
    assert.ok(way.length === route.length || way.length === route.length - 1, `${at}: no short cut`);
    for (const [a, b] of [[door.at - 2, door.at + L.CANDY.house], [river.from, river.to]]) {
      assert.ok(route.slice(a, b + 1).every((p) => p.y === route[a].y), `${at}: straight through the house and over the bridge`);
    }
    assert.ok(!g.creatures.length && !g.hearts && !g.fog, `${at}: nothing to fear`);
  }
});

test('200 lands of sweets per difficulty: candy canes she can reach, and friends beside the way, never on it', () => {
  for (const difficulty of DIFFS) for (const seed of SEEDS) {
    const g = sweets(seed, difficulty), { canes, friends, route } = g.candy, at = `${difficulty} seed ${seed}`, prev = L.bfs(g, g.start.x, g.start.y);
    assert.equal(canes.length, L.CANDY.onWay + L.CANDY.nooks, at);
    assert.equal(new Set(canes.map((k) => key(g, k.x, k.y))).size, canes.length, `${at}: each in its own place`);
    for (const k of canes) {
      assert.notEqual(prev[key(g, k.x, k.y)], -1, `${at}: reachable`);
      assert.equal(route.some((p) => same(p, k)), !k.nook, `${at}: on the way, or up a side path`);
    }
    assert.deepEqual(friends.map((f) => f.kind), ['snowman', 'gingergirl', 'gingerboy']);
    for (const f of friends) {
      assert.ok(!L.isOpen(g, f.x, f.y), `${at}: ${f.kind} isn’t in the way`);
      assert.ok(route.some((p) => dirBetween(p, f)), `${at}: ${f.kind} is beside it`);
    }
  }
});

test('lands of sweets walked through: every friend says hello once, the kitten leads, the door needs its sweets, and the sleigh wins', () => {
  for (const difficulty of DIFFS) for (const seed of SEEDS) {
    const g = sweets(seed, difficulty), { route, door } = g.candy, met = [];
    for (let i = 1; i < route.length; i++) {
      let events = L.move(g, dirBetween(route[i - 1], route[i]));
      if (i === door.at) {
        assert.equal(events[0].type, 'sweetDoor');
        assert.deepEqual(g.alice, route[i - 1], 'she stays outside');
        assert.equal(finishDoor(g).at(-1).type, 'sweetDoorOpens');
        events = L.move(g, dirBetween(route[i - 1], route[i]));
      }
      assert.deepEqual(g.alice, route[i]);
      met.push(...events.filter((e) => e.type === 'candyFriend').map((e) => e.friend));
      const spot = route[Math.min(i + L.CANDY.lead, route.length - 1)];
      assert.ok(same(g.props[0], spot), 'the kitten trots on ahead');
      assert.equal(events.some((e) => e.type === 'won'), i === route.length - 1);
    }
    assert.deepEqual(met, ['snowman', 'gingergirl', 'gingerboy']);
    assert.equal(g.candy.found, L.CANDY.onWay, 'the candy canes on the way picked up as she goes');
    assert.equal(g.status, 'won');
  }
});

test('the gingerbread door: each row goes on as it began, the right sweet is always there, and a wrong one costs nothing', () => {
  for (const difficulty of DIFFS) for (const seed of SEEDS) {
    const g = sweets(seed, difficulty), { rows } = g.candy;
    assert.equal(rows.length, L.CANDY.rows[difficulty].length);
    rows.forEach(({ row, next, picks }, i) => {
      const n = L.CANDY.rows[difficulty][i].length, all = [...row, next];
      assert.ok(row.length >= n * 2, 'the pattern shown at least twice');
      for (let k = n; k < all.length; k++) assert.equal(all[k], all[k - n], 'it repeats');
      assert.equal(picks.length, L.CANDY.picks[difficulty]);
      assert.equal(new Set(picks).size, picks.length);
      assert.ok(picks.includes(next));
      assert.deepEqual(L.sweeten(g, picks.find((p) => p !== next)), [{ type: 'notThatSweet' }]);
      assert.equal(g.candy.done, i, 'try again');
      assert.equal(L.sweeten(g, next)[0].type, 'rowDone');
    });
    assert.ok(g.candy.door.open);
    assert.deepEqual(L.sweeten(g, rows[0].next), [], 'nothing more once open');
  }
});

test('the Land of Sweets: the same seed makes the same land; bumping into a friend is only a friendly word', () => {
  assert.deepEqual(sweets(5), sweets(5));
  assert.notDeepEqual(sweets(5).candy.route, sweets(6).candy.route);
  const g = sweets(5), f = g.candy.friends[0], i = g.candy.route.findIndex((p) => dirBetween(p, f));
  g.alice = { ...g.candy.route[i] };
  assert.equal(L.move(g, dirBetween(g.alice, f))[0].type, 'candyBump');
  assert.deepEqual(g.alice, g.candy.route[i]);
});

test('Santa’s sleigh: flies the whole way on time with nothing held, and steering catches every sweet', () => {
  const fly = (hold) => {
    const s = L.slideGame();
    let secs = 0;
    while (!s.done && secs < 60) { L.slideStep(s, hold(s), 1 / 60, L.SLEIGH); secs += 1 / 60; }
    return { s, secs };
  };
  const alone = fly(() => 0);
  assert.ok(alone.s.done && Math.abs(alone.secs - L.SLEIGH.ms / 1000) < 0.1);
  const steered = fly((s) => {
    const next = L.SLEIGH.flies.find(([at], i) => at > s.p && !s.caught.includes(i));
    return next && Math.abs(next[1] - s.lean) > 0.08 ? Math.sign(next[1] - s.lean) : 0;
  });
  assert.deepEqual(steered.s.caught, L.SLEIGH.flies.map((_, i) => i));
});

test('the Land of Sweets: open to whoever finished the Looking-Glass before there was one; its own story step wakes her at home', () => {
  assert.deepEqual(L.chaptersReached(['bunny', 'board'], 'candy'), ['bunny', 'board', 'candy']);
  assert.match(fn('loadReached'), /stickers\.includes\('board'\) \? 'candy'/);
  assert.match(page, /if \(!game\.waking\) \{ feast = null; startGate\('candy'\); return; \}/, 'the feast leads to the sweets, not home');
  assert.match(fn('startChapter'), /step === 'home'\) \{ wakeUp\(\); return; \}/, 'the sleigh leads home');
});

// ---------- The North Pole ----------
const poleGame = (seed, difficulty = 'easy') => L.createGame({ seed, difficulty, pole: true });

test('200 North Poles per difficulty: one trail at each fork with the shape in the sky, played through to the star', () => {
  for (const difficulty of DIFFS) {
    const turns = new Set();
    for (const seed of SEEDS) {
      const g = poleGame(seed, difficulty), p = g.pole, at = `${difficulty} seed ${seed}`;
      assert.deepEqual(p.forks.map((f) => f.ways.length), L.POLE.ways[difficulty], at);
      p.forks.forEach((f, i) => {
        assert.equal(f.ways[f.right], f.sky, at);
        assert.equal(new Set(f.ways).size, f.ways.length, `${at}: every trail its own shape`);
        assert.ok(f.ways.every((s) => L.POLE.shapes.includes(s)), at);
        if (i) assert.notEqual(f.sky, p.forks[i - 1].sky, `${at}: a new shape each time`);
        turns.add(`${f.ways.length}:${f.right}`);
      });
      assert.deepEqual(L.poleGear(g, 0, 0), [], 'no gears before the workshop');
      assert.deepEqual(L.poleStar(g), [], 'nor the star');
      p.forks.forEach((f, i) => {
        const [ev] = L.poleTrail(g, f.right);
        assert.deepEqual([ev.type, ev.last], ['rightTrail', i === p.forks.length - 1], at);
      });
      assert.equal(p.part, 'workshop');
      assert.equal(p.pegs.length, L.POLE.gears[difficulty]);
      assert.deepEqual([...p.tray].sort(), [...p.pegs].sort(), `${at}: a gear for every ring`);
      p.pegs.forEach((size, peg) => {
        const events = L.poleGear(g, size, peg).map((ev) => ev.type);
        assert.deepEqual(events, peg === p.pegs.length - 1 ? ['gearFits', 'machineOn'] : ['gearFits'], at);
      });
      assert.equal(g.status, 'playing');
      assert.deepEqual(L.poleStar(g).map((ev) => ev.type), ['starOn']);
      assert.equal(g.status, 'won');
    }
    assert.ok(turns.has('3:0') && turns.has('3:1') && turns.has('3:2'), 'the right trail can be any of them');
  }
  assert.deepEqual(poleGame(7).pole, poleGame(7).pole);
  assert.notDeepEqual(poleGame(7).pole.forks, poleGame(8).pole.forks);
});

test('the North Pole: a wrong trail or gear costs nothing, and can be tried again for ever', () => {
  const g = poleGame(3, 'hard'), p = g.pole, f = p.forks[0], wrong = (f.right + 1) % f.ways.length;
  for (let i = 1; i <= 20; i++) {
    const [ev] = L.poleTrail(g, wrong);
    assert.deepEqual([ev.type, ev.shape, p.at, p.misses, g.status], ['wrongTrail', f.ways[wrong], 0, i, 'playing']);
  }
  assert.deepEqual(L.poleTrail(g, 7), [], 'no such trail');
  assert.deepEqual(L.move(g, 'up'), [], 'she rides: no walking about');
  for (const { right } of p.forks) L.poleTrail(g, right);
  assert.equal(p.misses, 0);
  const small = p.pegs.indexOf(0), big = p.pegs.indexOf(4);
  assert.equal(L.poleGear(g, 4, small)[0].tooBig, true);
  assert.equal(L.poleGear(g, 0, big)[0].tooBig, false);
  assert.ok(p.placed.every((on) => !on));
  assert.equal(L.poleGear(g, 0, small)[0].type, 'gearFits');
  assert.deepEqual(L.poleGear(g, 0, big), [], 'that gear is already on');
  assert.equal(p.part, 'workshop');
});

test('the North Pole: after the Land of Sweets, open to whoever finished that before there was one; then the sleigh home', () => {
  assert.deepEqual(L.chaptersReached(['bunny', 'candy'], 'pole'), ['bunny', 'candy', 'pole']);
  assert.match(fn('loadReached'), /'pole'/);
  assert.match(page, /startGate\('pole'\)/, 'the sweets lead to the North Pole');
  assert.match(fn('starLit'), /chapterSticker\('pole'[^]*startGate\('home'\)/, 'the star, the sticker, then home');
});

// ---------- Voices: one speaker at a time, with a clear pause between them (playtest fixes) ----------
// The scene code lives in the page's other script, which Node can't run, so these read it as text.
const page = html.slice(html.indexOf('</script>', startAt));
const fn = (name) => {
  const at = page.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `${name} is in the page`);
  return page.slice(at, page.indexOf('\n  }\n', at));
};

test('voices: at least half a second between one speaker’s line and the next, timed from the end of the voice', () => {
  const gap = Number((page.match(/const SPEAKER_GAP = (\d+)/) || [])[1]);
  assert.ok(gap >= 500, `SPEAKER_GAP is ${gap} ms`);
  assert.match(fn('lineUp'), /voiceEndedAt/, 'the scenes wait SPEAKER_GAP after the voice itself ends');
  assert.match(fn('afterSaid'), /voiceEndedAt < SPEAKER_GAP/, 'afterSaid waits SPEAKER_GAP after the voice too');
  assert.match(fn('afterSaid'), /LINE_HOLD_MAX/, 'and never waits for ever');
  assert.match(fn('playClip'), /voiceEndedAt = performance\.now\(\)/, 'a recording that ends says when');
  assert.match(fn('voice'), /onend = \(\) => \{ line\.done = true; voiceEndedAt/, 'so does the device’s voice');
});

test('voices: Alice’s scream down the rabbit hole waits till the storyteller has said the sticker line', () => {
  const fall = page.slice(page.indexOf("case 'fall': {"), page.indexOf("case 'grow':"));
  assert.match(fall, /narrate\('A stopwatch sticker for your book!'\)/);
  assert.match(fall, /afterSaid\(\d+, \(\) => \{ if \(game === from\) startFall\(\); \}\)/);
});

test('voices: the White Rabbit’s welcome in the Tea Party waits for each line, like the other scenes', () => {
  for (const scene of ['playIntro', 'playWoodIntro', 'playFeast', 'playTea', 'playWelcome']) {
    assert.match(fn(scene), /busy = lineUp\(now\)/, `${scene} holds its clock while a line is still up or being said`);
  }
});

test('voices: once the bridge is mended, the fish’s thanks waits for the Rabbit to finish (and he for the storyteller)', () => {
  const mended = page.slice(page.indexOf("el.fishCrumbs.addEventListener('click'"), page.indexOf('function openPresent('));
  const rabbit = mended.indexOf("rabbitTip('Well done"), fish = mended.indexOf('bubble the fish');
  assert.ok(rabbit > 0 && fish > rabbit);
  assert.match(mended.slice(0, rabbit), /afterSaid\(\d+, \(\) => \{[^]*$/, 'the Rabbit after the storyteller');
  assert.match(mended.slice(rabbit, fish), /afterSaid\(\d+, \(\) => \{ if \(game === from\) \{ caption\(/, 'the fish after the Rabbit');
});

test('voices: croquet’s card (and the storyteller with it) waits for the Queen to finish asking', () => {
  assert.match(fn('startCroquet'), /afterSaid\(\d+, \(\) => \{ if \(tea\) openCroquet\(\); \}\)/);
  assert.match(fn('openCroquet'), /caption\('The balls were live hedgehogs[^']*', \d+, true\)/);
});

test('voices: the mud slide’s storyteller finishes before Alice lands in the Tulgey Wood (landing hushes every voice)', () => {
  assert.match(fn('newGame'), /hush\(\)/);
  assert.match(fn('drawFall'), /const telling = talking\(\)[^\n]*\n\s*if \(done && el\.menu\.hidden && !telling\) land\(\);/);
});

test('voices: the Cat’s party line isn’t cut off by the portal’s card either (every card between chapters waits)', () => {
  assert.match(fn('catParty'), /speak\('grin', 'A party, for finding me!/);
  assert.doesNotMatch(fn('drawFall'), /const telling = fall\.slide/, 'not only the mud slide');
});

test('voices: with the golden key, croquet waits till the Hatter has finished saying “Quite right!”', () => {
  assert.match(fn('playTea'), /now - tea\.keyAt >= TEA_STAND_MS && !lineUp\(now\)\) startCroquet\(\)/);
});

test('voices: after the unbirthday present, “Now for the garden gate!” waits for the sticker line', () => {
  const present = page.slice(page.indexOf("el.presentBox.addEventListener('click'"), page.indexOf('function skipTea('));
  assert.match(present, /afterSaid\(\d+, \(\) => \{ closeCups\(\); standUp\(\); \}\)/);
});

test('voices: a chess piece waits till the last voice has finished (and SPEAKER_GAP) before having its say', () => {
  const piece = page.slice(page.indexOf("case 'pieceTalk':"), page.indexOf("case 'pieceBump':"));
  assert.match(piece, /talking\(\) \|\| at - voiceEndedAt < SPEAKER_GAP\) && at - voiceBegunAt < LINE_HOLD_MAX/);
  assert.ok(Number(page.match(/LINE_HOLD_MAX = (\d+)/)[1]) >= 13000, 'longer than the longest line (a chess piece’s, 12.5 s), so his bubble stays up while he speaks');
  assert.match(piece, /if \(pathBusy\(\) \|\| voiced\) \{ setTimeout\(talk, \d+\); return; \}/);
});

test('voices: LINE_HOLD_MAX lets go of one stuck line, not of a run of lines said one after another', () => {
  assert.match(fn('voice'), /voiceBegunAt = performance\.now\(\)/);
  assert.match(fn('lineUp'), /if \(!lineHeldSince \|\| lineHeldSince < voiceBegunAt\) lineHeldSince = now;/);
});

test('iPad: the bar’s buttons (restart, sound, music, menu) are at least 44 px, big enough for a finger', () => {
  const css = html.slice(0, html.indexOf('</style>')), rule = css.slice(css.indexOf('.icon-btn {'), css.indexOf('}', css.indexOf('.icon-btn {')));
  assert.ok(Number(rule.match(/width: (\d+)px/)[1]) >= 44 && Number(rule.match(/height: (\d+)px/)[1]) >= 44, rule);
});

test('voices: after croquet, the Hatter’s present waits till the Queen has finished “You win!”', () => {
  assert.match(fn('rollCroquet'), /game\.wonAt !== null && now - game\.wonAt > \d+ && !lineUp\(now\)\) \{[^]*?openPresent\(\);/);
});

// Riddles: Easy keeps the simple ones (three answers); Medium and Hard ask real riddles with four.
const riddlePools = (name) => {
  const from = page.indexOf(`const ${name} = {`), to = page.indexOf('\n  };', from);
  return new Function(`return ${page.slice(page.indexOf('{', from), to)}\n};`)();
};

test('riddles: Medium and Hard have their own pool for every friend, four answers each, the right one spread about', () => {
  const easy = riddlePools('RIDDLES'), hard = riddlePools('HARD_RIDDLES');
  assert.deepEqual(Object.keys(hard).sort(), Object.keys(easy).sort(), 'a harder pool for every easy one');
  for (const [set, pool] of Object.entries(hard)) {
    assert.ok(pool.length >= 6, `${set}: enough to not repeat`);
    const rights = new Set();
    for (const r of pool) {
      assert.equal(r.answers.length, 4, `${set}: “${r.q}” has four answers`);
      assert.ok(Number.isInteger(r.right) && r.right >= 0 && r.right < 4);
      assert.equal(new Set(r.answers.map(([, label]) => label)).size, 4, 'four different answers');
      assert.ok(r.q.split(/\s+/).length <= 22, `${set}: short enough to read aloud`);
      rights.add(r.right);
    }
    assert.ok(rights.size >= 3, `${set}: the right answer isn’t always in the same place`);
  }
  for (const pool of Object.values(easy)) for (const r of pool) assert.equal(r.answers.length, 3, 'Easy: three answers, as before');
  assert.match(fn('openRiddle'), /\(game\.difficulty === 'easy' \? RIDDLES : HARD_RIDDLES\)\[set\]/, 'the pool picked by level');
});

test('the lullaby: the music box has four bells; the singing flowers still sing on three', () => {
  assert.match(page, /const BELL_NOTES = \[72, 76, 79, 81\]/);
  const open = fn('openLullaby');
  assert.match(open, /const bells = flowers \? FLOWER_FACES\.length : BELL_NOTES\.length/);
  assert.match(open, /Math\.floor\(Math\.random\(\) \* bells\)/, 'the tune uses every bell there is');
  assert.match(html, /#cups-bells \.bell:nth-child\(4\)/, 'the fourth bell has its own colour');
});

test('the Looking-Glass: the next squares wait till nobody is talking, and a pause more; a piece stops after its sentence when Alice steps on', () => {
  assert.match(page, /const PATH_PAUSE = \d{3,4};/);
  assert.match(page, /case 'pathShown': \{[^]*?talking\(\) \|\| at - voiceEndedAt < PATH_PAUSE[^]*?showPath\(ev/);
  assert.match(fn('tryMove'), /if \(pieceLine\) pieceLine\.stop = true;/);
  assert.match(fn('pieceSays'), /mine\.stop/);
  assert.match(page, /pieceSays\(ev\.piece, ev\.text\)/);
});

test('soldier sneak stuck help: caught twice, the Rabbit’s tip as the padlock breaks; from the third catch, the next bush on the way glows', () => {
  const g = soldierGame(41), s = g.sneak, X = s.x0 - 1;
  const freed = (caught) => {
    Object.assign(s, { caught, chained: 1 });
    return L.tick(g).find((e) => e.type === 'unchained');
  };
  assert.equal(freed(1).hint, null, 'caught once: no help yet');
  assert.equal(freed(L.SNEAK.tipAfter).hint, 'tip');
  assert.equal(freed(L.SNEAK.glowAfter).hint, 'glow');
  assert.equal(freed(L.SNEAK.glowAfter + 2).hint, 'glow');
  s.bushes = [[2, 3], [5, 2], [5, 9], [5, 3], [9, 6], [9, 10]].map(([c, y]) => ({ x: X + c, y, searched: false }));
  s.keyAt = { x: X + 9, y: 10 };
  Object.assign(s, { caught: 1, chained: 0, done: false });
  g.alice = { x: X + 2, y: 3 };
  assert.equal(L.sneakHint(g), null, 'not before the third catch');
  s.caught = L.SNEAK.glowAfter;
  assert.deepEqual(L.sneakHint(g), s.bushes[3], 'the nearest bush in the next column');
  g.alice = { x: X + 5, y: 4 };
  assert.deepEqual(L.sneakHint(g), s.keyAt, 'then the key’s bush, though another is nearer');
  g.alice = { x: X + 14, y: 4 };
  assert.deepEqual(L.sneakHint(g), s.keyAt, 'gone too far: back to it');
  s.chained = 5;
  assert.equal(L.sneakHint(g), null, 'not while she’s chained up');
  s.chained = 0;
  s.key = true;
  g.alice = { x: X + 5, y: 4 };
  assert.deepEqual(L.sneakHint(g), s.bushes[4], 'with the key: the nearest one on towards the gate');
  g.alice = { x: X + 10, y: 6 };
  assert.equal(L.sneakHint(g), null, 'past the last bush: nothing to glow');
  Object.assign(s, { caught: 0, key: false });
  s.bushes.slice(0, L.SNEAK.searchHelp - 1).forEach((b) => { b.searched = true; });
  assert.equal(L.sneakHint(g), null, 'never caught: not till she’s looked in a few bushes');
  s.bushes[4].searched = true;
  assert.deepEqual(L.sneakHint(g), s.keyAt, 'then the way to the key glows');
  s.done = true;
  assert.equal(L.sneakHint(g), null);
});

test('soldier sneak stuck help in the page: the Rabbit’s tip (recordable), and a gold ring round the bush to hide in', () => {
  assert.match(page, /ev\.hint === 'tip'[^]*?rabbitTip\('Psst, Samyra! Wait inside a green bush[^']*', spot, 6000\)/);
  assert.match(page, /const hint = L\.sneakHint\(game\);[^]*?sk\.hintRing\.visible = !!hint/);
});

test('the Christmas dressing is up through 31 December 2026, and gone from 1 January 2027 on', () => {
  assert.equal(L.isChristmas(new Date(2026, 11, 25)), true);
  assert.equal(L.isChristmas(new Date(2026, 11, 31, 23, 59, 59)), true);
  assert.equal(L.isChristmas(new Date(2027, 0, 1)), false);
  assert.equal(L.isChristmas(new Date(2027, 11, 25)), false);
});
