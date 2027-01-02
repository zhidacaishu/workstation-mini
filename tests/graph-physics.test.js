const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createSimulation, defaults } = require('../src/public/graph-physics');

function state(sim) {
  return sim.nodes.map(({ id, x, y, vx, vy }) => [id, x, y, vx, vy]);
}

const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const byId = (sim, id) => sim.nodes.find(n => n.id === id);

function assertFinite(sim) {
  for (const n of sim.nodes) for (const k of ['x', 'y', 'vx', 'vy', 'r']) {
    assert.ok(Number.isFinite(n[k]), `${n.id}.${k}: ${n[k]}`);
  }
}

test('无 require/DOM/RAF 的浏览器环境和 CommonJS 导出相同的确定性推演', () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/public/graph-physics'), 'utf8'), context);
  const nodes = [{ id: '研究' }, { id: 'tag:阅读' }, { id: 'missing:下一篇' }];
  const edges = [{ source: '研究', target: 'tag:阅读' }, { source: '研究', target: 'missing:下一篇' }];
  const a = createSimulation(nodes, edges);
  const b = context.window.workstationGraphPhysics.createSimulation([...nodes].reverse(), [...edges].reverse());
  assert.deepEqual(state(a), JSON.parse(JSON.stringify(state(b))));
  const hub = byId(a, '研究');
  assert.deepEqual([hub.x, hub.y], [0, 0], '连线最多的节点从画面中央起步');
  for (const n of a.nodes) if (n !== hub) {
    assert.ok(distance(hub, n) > defaults.linkDistance && distance(hub, n) < defaults.linkDistance * 1.5);
  }
  a.settle(90);
  for (let i = 0; i < 90; i++) b.tick();
  assert.deepEqual(state(a), JSON.parse(JSON.stringify(state(b))));
  assert.equal(nodes[0].x, undefined, '物理状态不应写入原始 JSON，切换筛选后仍可重新布局');
});

test('Barnes–Hut 远簇的斥力接近成对精确解，不含测试节点自身质量', () => {
  const sources = Array.from({ length: 150 }, (_, i) => ({
    id: `源${i}`, fx: 1000 + 3 * (i % 15), fy: 800 + 5 * Math.floor(i / 15)
  }));
  const sim = createSimulation([...sources, { id: '测试', x: 0, y: 0 }], [], { centerStrength: 0 });
  sim.tick();
  let dx = 0, dy = 0;
  for (const { fx, fy } of sources) {
    const f = defaults.repelStrength / Math.hypot(fx, fy) ** 3;
    dx -= 0.5 * f * fx; dy -= 0.5 * f * fy; // velocity Verlet 的第一个半步冲量
  }
  const p = byId(sim, '测试');
  assert.ok(Math.hypot(dx - p.x, dy - p.y) < 0.005 * Math.hypot(dx, dy));
});

test('极近点分布在多个象限时，四叉树扩容后仍逐个计算碰撞范围内的节点', () => {
  const sources = Array.from({ length: 32 }, (_, i) => {
    const k = Math.floor(i / 2);
    return { id: i, fx: 4 * (k % 4) - 6 + (i % 2) * 0.0001, fy: 4 * Math.floor(k / 4) - 6, r: 1 };
  });
  const sim = createSimulation([...sources, { id: '中心', x: 0.25, y: 0, r: 8 }], [], { centerStrength: 0 });
  sim.tick();
  let x = 0.25, y = 0;
  for (const { fx, fy } of sources) {
    const dx = 0.25 - fx, dy = -fy;
    const d = Math.hypot(dx, dy);
    const f = (defaults.repelStrength / Math.max(64, d * d) + 0.42 * (12 - d)) / d;
    x += dx * f * 0.5; y += dy * f * 0.5;
  }
  const center = byId(sim, '中心');
  assert.ok(Math.hypot(center.x - x, center.y - y) < 1e-10);
  assertFinite(sim.settle(10));
});

test('重合与极近点可确定性分开；软碰撞为不同半径和自定义软化距离留白', () => {
  const pair = [{ id: 'a', x: 0, y: 0, r: 22 }, { id: 'b', x: 0, y: 0, radius: 18 }];
  const sim = createSimulation(pair, [], { repelStrength: 50, minDist: 100 });
  sim.tick();
  const [a, b] = sim.nodes;
  assert.ok(distance(a, b) > 5, '软化后的静电力近零，仍有碰撞力分开节点');
  assert.ok(Math.hypot(a.x + b.x, a.y + b.y) < 1e-9, '微扰不应产生净漂移');
  sim.settle();
  assert.ok(distance(a, b) >= a.r + b.r);

  const overlap = Array.from({ length: 100 }, (_, i) => ({ id: i, x: i === 0 ? 1e-7 : 0, y: 0 }));
  const crowded = createSimulation(overlap, []).settle();
  assertFinite(crowded);
  assert.equal(new Set(crowded.nodes.map(n => `${n.x}/${n.y}`)).size, 100);
});

test('实时连线距离改变收敛点，其它滑杆独立生效并只接受范围内的有限数值', () => {
  const sim = createSimulation([{ id: 1 }, { id: 2 }], [{ source: 1, target: 2 }], { linkDistance: 30 }).settle();
  const len = () => distance(...sim.nodes);
  const small = len();
  assert.ok(small > 34 && small < 45);
  sim.setOptions({ linkDistance: 220 }).settle();
  assert.ok(len() > 210 && len() < 240);
  sim.setOptions({ centerStrength: 999, repelStrength: -5, linkStrength: Infinity, linkDistance: NaN });
  assert.deepEqual(sim.options, { ...defaults, centerStrength: 0.30, repelStrength: 50, linkDistance: 220 });

  const repel = strength => createSimulation([{ id: 1, x: 25, y: 0 }, { id: 2, x: -25, y: 0 }], [],
    { centerStrength: 0, repelStrength: strength }).settle(1);
  assert.ok(distance(...repel(800).nodes) > distance(...repel(50).nodes));
  const isolated = createSimulation([{ id: 1, x: 150, y: -150 }], []).settle();
  assert.ok(Math.hypot(isolated.nodes[0].x, isolated.nodes[0].y) < 150);
});

test('星形网络的弹力按度数分摊，叶片比枢纽灵动', () => {
  const nodes = [{ id: 'hub', x: 0, y: 0 }, { id: 'pull', x: 198, y: 0 },
    { id: 'up', x: 0, y: -98 }, { id: 'down', x: 0, y: 98 }, { id: 'left', x: -98, y: 0 }];
  const edges = nodes.slice(1).map(n => ({ source: 'hub', target: n.id }));
  const step = linkStrength => createSimulation(nodes, edges, { centerStrength: 0, linkStrength }).settle(1);
  const weak = step(0.05), strong = step(0.5);
  const dx = id => byId(strong, id).x - byId(weak, id).x;
  assert.ok(dx('hub') > 0 && dx('pull') < 0);
  assert.ok(Math.abs(dx('pull') / dx('hub') + 4) < 1e-6);
});

test('冷却休眠，固定节点拖拽时维持热量并牵引邻居；松手后自然减速', () => {
  const sim = createSimulation([{ id: 'a' }, { id: 'b' }], [{ source: 'a', target: 'b' }]).settle();
  assert.equal(sim.alpha, 0);
  const before = state(sim);
  assert.equal(sim.tick(), false);
  assert.deepEqual(state(sim), before);
  const a = byId(sim, 'a'), b = byId(sim, 'b'), previousX = b.x;
  a.fx = 450; a.fy = -30;
  sim.setAlphaTarget(0.30).settle(200);
  assert.equal(a.x, 450); assert.equal(a.y, -30); assert.equal(a.vx, 0);
  assert.ok(b.x > previousX + 150 && sim.alpha >= 0.299);
  a.fx = a.fy = null;
  sim.setAlphaTarget(0).settle(200);
  assert.equal(sim.alpha, 0);
  assert.notEqual(a.x, 450);
  assertFinite(sim);
  assert.equal(sim.reheat(0.5).alpha, 0.5);
});

test('空集、自环、筛去的端点以及千节点混合度数网络均保持稳定', () => {
  const empty = createSimulation([], []).setAlphaTarget(0.3);
  assert.equal(empty.tick(), false);
  const nodes = Array.from({ length: 1200 }, (_, id) => ({ id }));
  const edges = nodes.slice(1).map(n => ({ source: Math.floor((n.id - 1) / 3), target: n.id }));
  const ordinary = createSimulation(nodes, edges);
  const withIgnored = createSimulation(nodes, [...edges, { source: 1, target: 1 }, { source: 0, target: -1 }]);
  ordinary.settle(6); withIgnored.settle(6);
  assert.deepEqual(state(withIgnored), state(ordinary));
  assertFinite(ordinary);
  assert.ok(ordinary.nodes.every(n => Math.hypot(n.x, n.y) < 4000));
});

test('推演结束后叶片围满自己的中心，不相连的簇和孤立节点留在外面', () => {
  const nodes = [], edges = [];
  const star = (hub, leaves) => {
    nodes.push({ id: hub });
    for (let i = 0; i < leaves; i++) {
      nodes.push({ id: `${hub}/${i}` });
      edges.push({ source: `${hub}/${i}`, target: hub });
    }
  };
  star('甲', 16); star('乙', 3);
  for (let i = 0; i < 6; i++) nodes.push({ id: `孤立${i}` });
  const sim = createSimulation(nodes, edges).settle(1000);
  const hub = byId(sim, '甲');
  const leaves = sim.nodes.filter(n => n.id.startsWith('甲/'));
  const angles = leaves.map(n => Math.atan2(n.y - hub.y, n.x - hub.x)).sort((a, b) => a - b);
  const widest = Math.max(angles[0] + 2 * Math.PI - angles.at(-1), ...angles.slice(1).map((a, i) => a - angles[i]));
  assert.ok(widest < Math.PI / 2, `最大空白 ${(widest * 180 / Math.PI).toFixed(0)}°`);
  const ring = Math.min(...leaves.map(n => distance(hub, n)));
  for (const n of sim.nodes) if (!n.id.startsWith('甲')) assert.ok(distance(hub, n) > ring, `${n.id} 不应困在甲的圈里`);
});

test('切换筛选时已有节点留在原处，新节点从相关节点旁边起步', () => {
  const nodes = [{ id: 'a', x: 500, y: 40 }, { id: 'b', x: 620, y: 40 }, { id: 'tag' }, { id: 'leaf' }];
  const edges = ['a', 'b', 'leaf'].map(source => ({ source, target: 'tag' }));
  const sim = createSimulation(nodes, edges);
  const at = id => [byId(sim, id).x, byId(sim, id).y];
  assert.deepEqual([at('a'), at('b')], [[500, 40], [620, 40]]);
  assert.deepEqual(at('tag'), [560, 40]);
  assert.ok(distance(byId(sim, 'leaf'), byId(sim, 'tag')) < defaults.linkDistance * 1.5);
});
