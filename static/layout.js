function graphOrder(nodes, edges) {
  const links = new Map(nodes.map(({ id }) => [id, { incoming: [], outgoing: [] }]));
  for (const [from, to] of edges) {
    if (!links.has(from) || !links.has(to)) throw new Error('В графе есть связь с отсутствующей гипотезой.');
    links.get(from).outgoing.push(to);
    links.get(to).incoming.push(from);
  }
  const remaining = new Map(nodes.map(({ id }) => [id, links.get(id).incoming.length]));
  const order = nodes.map(({ id }) => id).filter(id => !remaining.get(id));
  const depth = new Map(nodes.map(({ id }) => [id, 0]));
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    for (const next of links.get(id).outgoing) {
      depth.set(next, Math.max(depth.get(next), depth.get(id) + 1));
      remaining.set(next, remaining.get(next) - 1);
      if (!remaining.get(next)) order.push(next);
    }
  }
  if (order.length !== nodes.length) throw new Error('В связях графа обнаружен цикл.');
  return { order, depth, links };
}

const palette = [[-10,[25,25,26]], [-3,[185,45,56]], [0,[209,216,200]], [10,[50,201,99]]];

function fill(value) {
  if (value === null) return 'var(--paper)';
  const bounded = Math.max(-10, Math.min(10, value));
  const index = palette.findIndex(([stop], i) => i > 0 && bounded <= stop);
  const [low, first] = palette[index - 1];
  const [high, second] = palette[index];
  const fraction = (bounded - low) / (high - low);
  return 'rgb(' + first.map((channel, i) => Math.round(channel + (second[i] - channel) * fraction)).join(' ') + ')';
}

function radius(count) {
  return count <= 1 ? 10 : Math.min(80, 11 * Math.sqrt(count) + 9);
}

export function graphMarkup(nodes, connections, escape, percent, tone, statusText) {
  const counts = new Map(nodes.map(node => [node.id, node.inclusions]));
  const nodeRadius = id => radius(counts.get(id));
  const topology = graphOrder(nodes, connections);
  const layout = layoutGraph(topology, connections, nodeRadius);
  const edges = drawEdges(layout, nodeRadius, escape);
  const points = nodes.map(node => drawNode(node, layout.points.get(node.id), escape, percent, tone, statusText)).join('');
  return { width: layout.width, height: layout.height, order: topology.order, edges, points };
}

function layoutGraph({ order, depth, links }, connections, radius) {
  let maxRadius = 10;
  let maxDepth = 0;
  for (const id of order) {
    maxRadius = Math.max(maxRadius, radius(id));
    maxDepth = Math.max(maxDepth, depth.get(id));
  }
  const columnGap = Math.max(170, 2 * maxRadius + 60);
  const margin = Math.max(100, maxRadius + 18);
  const points = new Map(order.map(id => [id, { id, prior: [], neighbors: [] }]));
  const routes = connections.map(([from, to, type], index) => ({ from, to, type, index, waypoints: [] }));
  const seen = new Set();
  const routesBySource = new Map(order.map(id => [id, []]));
  for (const route of routes) routesBySource.get(route.from).push(route);
  const orderIndex = new Map(order.map((id, index) => [id, index]));
  let height = 12;

  // Pack disconnected components independently and use intermediate points
  // to reserve space for arrows spanning more than one dependency step.
  for (const root of order) {
    if (seen.has(root)) continue;
    const ids = new Set([root]);
    for (const id of ids) {
      const { incoming, outgoing } = links.get(id);
      for (const neighbor of [...incoming, ...outgoing]) ids.add(neighbor);
      seen.add(id);
    }
    const columns = [];
    for (const id of [...ids].sort((a, b) => orderIndex.get(a) - orderIndex.get(b))) {
      (columns[depth.get(id)] ??= []).push(points.get(id));
    }
    for (const route of [...ids].flatMap(id => routesBySource.get(id)).sort((a, b) => a.index - b.index)) {
      const start = points.get(route.from);
      const end = points.get(route.to);
      let previous = start;
      for (let step = depth.get(route.from) + 1; step < depth.get(route.to); step++) {
        const waypoint = { prior: [previous] };
        columns[step].push(waypoint);
        route.waypoints.push(waypoint);
        previous = waypoint;
      }
      end.prior.push(previous);
      start.neighbors.push(route.waypoints[0] ?? end);
      end.neighbors.push(previous);
    }
    const rows = columns.reduce((largest, column) => Math.max(largest, column.length), 0);
    const rowGap = columns.reduce((gap, column) => {
      const [first = 0, second = 0] = column.map(point => point.id !== undefined ? radius(point.id) : 0).sort((a, b) => b - a);
      return Math.max(gap, first + second + 46);
    }, 104);
    const averageY = point => point.prior.length
      ? point.prior.reduce((total, parent) => total + parent.y, 0) / point.prior.length
      : height + rows * rowGap / 2;
    columns.forEach((column, step) => {
      column.sort((a, b) => averageY(a) - averageY(b));
      let previousY = height - rowGap / 2;
      column.forEach((point, index) => {
        const centered = height + (rows - column.length) * rowGap / 2 + (index + .5) * rowGap;
        const desired = (centered + averageY(point)) / 2;
        const ceiling = height + (rows - column.length + index + .5) * rowGap;
        point.x = margin + step * columnGap;
        point.y = Math.min(ceiling, Math.max(previousY + rowGap, desired));
        previousY = point.y;
      });
    });
    height += rows * rowGap + 16;
  }
  const width = 2 * margin + maxDepth * columnGap;
  return { points, routes, width, height };
}

function drawEdges({ routes, points }, radius, escape) {
  const ports = new Map([...points.keys()].map(id => [id, { incoming: [], outgoing: [] }]));
  for (const route of routes) {
    ports.get(route.from).outgoing.push(route);
    ports.get(route.to).incoming.push(route);
  }
  for (const [id, { incoming, outgoing }] of ports) {
    const assignOffsets = (group, nextPoint, key) => {
      group.sort((a, b) => nextPoint(a).y - nextPoint(b).y);
      group.forEach((route, index) => {
        route[key] = group.length === 1 ? 0 : radius(id) * .65 * (2 * index / (group.length - 1) - 1);
      });
    };
    assignOffsets(outgoing, route => route.waypoints[0] ?? points.get(route.to), 'dyFrom');
    assignOffsets(incoming, route => route.waypoints.at(-1) ?? points.get(route.from), 'dyTo');
  }
  return routes.map(({ from, to, type, waypoints, dyFrom, dyTo }) => {
    const start = points.get(from);
    const end = points.get(to);
    const anchors = [
      { x: start.x + Math.sqrt((radius(from) + 5) ** 2 - dyFrom ** 2), y: start.y + dyFrom },
      ...waypoints,
      { x: end.x - Math.sqrt((radius(to) + 7) ** 2 - dyTo ** 2), y: end.y + dyTo }
    ];
    let path = `M${anchors[0].x} ${anchors[0].y}`;
    for (let i = 1; i < anchors.length; i++) {
      const a = anchors[i - 1], b = anchors[i];
      const bend = (b.x - a.x) * .48;
      path += ` C${a.x + bend} ${a.y} ${b.x - bend} ${b.y} ${b.x} ${b.y}`;
    }
    return `<path class="edge ${type}" data-from="${escape(from)}" data-to="${escape(to)}" d="${path}"/>`;
  }).join('');
}

const labelContext = document.createElement('canvas').getContext('2d');
labelContext.font = '670 14px system-ui';

function shortTitle(title) {
  if (labelContext.measureText(title).width <= 192) return title;
  let label = '';
  for (const character of title) {
    if (labelContext.measureText(label + character + '…').width > 192) break;
    label += character;
  }
  return label + '…';
}

function drawNode(node, { x, y, neighbors }, escape, percent, tone, statusText) {
  const { id, title, inclusions, mean_return_pct: value, status } = node;
  const r = radius(inclusions);
  const score = value === null ? statusText[status] : percent(value);
  const labelAbove = neighbors.reduce((balance, point) => balance + Math.sign(point.y - y), 0) >= 2;
  const countSize = Math.min(19, 2.3 * r / String(inclusions).length);
  const label = inclusions > 1 ? ', включений: ' + inclusions : '';
  return `<g class="node ${status === 'checked' ? '' : 'untested'}" transform="translate(${x} ${y})"
    role="button" tabindex="0" aria-pressed="false" data-id="${escape(id)}" aria-label="${escape(title)}, ${score}${label}">
    <title>${escape(title)}</title>
    <circle r="${r + 12}" fill="transparent"/>
    <circle class="ring" r="${r + 4}"/>
    <circle class="dot" r="${r}" fill="${fill(value)}"/>
    ${inclusions > 1 ? `<text class="leaf-count number" font-size="${countSize}" y="6" fill="${value !== null && value <= -6 ? 'white' : '#17271d'}">${inclusions}</text>` : ''}
    <text class="label" y="${labelAbove ? -r - 26 : r + 21}">${escape(shortTitle(title))}</text>
    <text class="score number ${tone(value)}" y="${labelAbove ? -r - 8 : r + 40}">${score}</text>
  </g>`;
}
