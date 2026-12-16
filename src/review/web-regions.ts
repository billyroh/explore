import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import type { ExploreMap } from "../types.js";
import { maxColorDistance, type DecodedFrame } from "../shared/png-evidence.js";
import { elementsMovedIntact, type Rect, type RegionShift } from "./region-shift.js";
import type { VisualDiffRegion } from "./visual-evidence.js";

/**
 * Changed regions for web captures, computed in Explore from the two screenshots and the element boxes each page
 * reported in its snapshot.
 *
 * agent-device clusters differing pixels on its own: it cuts a large cluster into horizontal bands and keeps at most
 * eight, so a card that grew and the content it pushed down read as bands across the column, and a change lower on
 * the page can go unreported. A web page says where its elements are, so here each differing pixel belongs to the
 * smallest element of After's page that holds it, and each element with differing pixels is one region. An element
 * that is in Before's page with the same text and size at another place, and whose pixels match once moved, is a
 * region that moved (with its `shift`), not one that changed. Differing pixels no element of After holds are where
 * Before's content was: counted with the element of After that took its place, or a region of their own where nothing
 * did (removed content). The rest (backgrounds of elements that report nothing, such as a plain view) are grouped by
 * nearness, with no limit on how many; a group that holds element regions takes them in, so a card's outline is the
 * card. Without element boxes, every region comes from that grouping.
 */

/** One element of a page snapshot, as the web capture saves it: its box in CSS pixels. */
export type WebSnapshotNode = {
  index: number;
  parentIndex?: number;
  type: string;
  label?: string;
  identifier?: string;
  rect: Rect;
};
export type WebSnapshot = { nodes: WebSnapshotNode[] };

/** A region as computed here: agent-device's fields, and how far its content moved when it only moved. */
export type WebDiffRegion = VisualDiffRegion & { shift?: RegionShift };

/** An element box this large (a share of the screenshot) is a page container, not something that changed. */
const MAX_ELEMENT_SHARE = 0.5;
/** Pixels are grouped in cells this large: differing pixels a cell or so apart are one change. */
const CELL = 8;
/** Moved regions this close (in CSS pixels) and moved alike are one block of content that moved. */
const MOVED_GAP = 24;
/** A pixel differs from the backdrop around an element, and so is drawn by it, by more than this in some channel. */
const INK_CHANNEL = 10;
/** agent-device's shape rule: a band is at least this many times longer than it is thick. */
const BAND_RATIO = 2.5;

type Box = { x0: number; y0: number; x1: number; y1: number };
type Element = { node: WebSnapshotNode; box: Box; area: number };
type Group = {
  box?: Box;
  pixels: number;
  shift?: RegionShift;
  sums: [number, number, number, number, number, number];
};

const boxOf = (rect: Rect, scale: number, width: number, height: number): Box | undefined => {
  const x0 = Math.max(0, Math.floor(rect.x * scale)), y0 = Math.max(0, Math.floor(rect.y * scale));
  const x1 = Math.min(width, Math.ceil((rect.x + rect.width) * scale)), y1 = Math.min(height, Math.ceil((rect.y + rect.height) * scale));
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : undefined;
};
const areaOf = (box: Box) => (box.x1 - box.x0) * (box.y1 - box.y0);
const unite = (a: Box | undefined, b: Box | undefined): Box | undefined => !a ? b : !b ? a
  : { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
const intersect = (a: Box, b: Box): Box | undefined => {
  const box = { x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) };
  return box.x1 > box.x0 && box.y1 > box.y0 ? box : undefined;
};
const overlapArea = (a: Box, b: Box) => { const box = intersect(a, b); return box ? areaOf(box) : 0; };
const contains = (outer: Box, inner: Box, slack: number) => inner.x0 >= outer.x0 - slack && inner.y0 >= outer.y0 - slack
  && inner.x1 <= outer.x1 + slack && inner.y1 <= outer.y1 + slack;
const gapBetween = (a: Box, b: Box) => Math.max(0, Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1), Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1));
const sameShift = (a?: RegionShift, b?: RegionShift) => a !== undefined && b !== undefined && a.x === b.x && a.y === b.y;

/** The snapshot's elements as boxes in screenshot pixels, without the page root, page-sized containers and dots. */
function elementsOf(snapshot: WebSnapshot | undefined, frame: DecodedFrame): Element[] {
  const root = snapshot?.nodes.find(node => node.type === "Application") ?? snapshot?.nodes[0];
  if (!snapshot || !root || root.rect.width <= 0 || root.rect.height <= 0) return [];
  const scale = frame.width / root.rect.width;
  // A screenshot of more than the viewport (or of another size) does not line up with the boxes.
  if (Math.abs(frame.height / root.rect.height - scale) > 0.02 * scale) return [];
  const limit = frame.width * frame.height * MAX_ELEMENT_SHARE;
  return snapshot.nodes.flatMap(node => {
    if (node === root || node.type === "Application") return [];
    const box = boxOf(node.rect, scale, frame.width, frame.height);
    if (!box || areaOf(box) < 9 || areaOf(box) > limit) return [];
    return [{ node, box, area: areaOf(box) }];
  });
}

/** For each pixel, the index of the smallest element holding it, or -1. */
function owners(elements: readonly Element[], width: number, height: number): Int32Array {
  const owner = new Int32Array(width * height).fill(-1);
  const order = elements.map((_, index) => index).sort((a, b) => elements[b]!.area - elements[a]!.area);
  for (const index of order) {
    const { box } = elements[index]!;
    for (let y = box.y0; y < box.y1; y += 1) owner.fill(index, y * width + box.x0, y * width + box.x1);
  }
  return owner;
}

/** The part of an element's box that it draws on: pixels unlike the backdrop just outside the box. */
function inkBox(frame: DecodedFrame, box: Box): Box | undefined {
  const around: number[][] = [[], [], []];
  const add = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) return;
    const offset = (y * frame.width + x) * 4;
    for (let channel = 0; channel < 3; channel += 1) around[channel]!.push(frame.data[offset + channel]!);
  };
  for (let x = box.x0 - 1; x <= box.x1; x += 1) { add(x, box.y0 - 1); add(x, box.y1); }
  for (let y = box.y0; y < box.y1; y += 1) { add(box.x0 - 1, y); add(box.x1, y); }
  if (!around[0]!.length) return undefined;
  const backdrop = around.map(values => values.sort((a, b) => a - b)[values.length >> 1]!);
  let ink: Box | undefined;
  for (let y = box.y0; y < box.y1; y += 1) {
    for (let x = box.x0; x < box.x1; x += 1) {
      const offset = (y * frame.width + x) * 4;
      if (Math.abs(frame.data[offset]! - backdrop[0]!) > INK_CHANNEL || Math.abs(frame.data[offset + 1]! - backdrop[1]!) > INK_CHANNEL
        || Math.abs(frame.data[offset + 2]! - backdrop[2]!) > INK_CHANNEL) {
        if (!ink) ink = { x0: x, y0: y, x1: x + 1, y1: y + 1 };
        else { ink.x0 = Math.min(ink.x0, x); ink.y0 = Math.min(ink.y0, y); ink.x1 = Math.max(ink.x1, x + 1); ink.y1 = Math.max(ink.y1, y + 1); }
      }
    }
  }
  return ink;
}

const key = (node: WebSnapshotNode) => node.label || node.identifier ? `${node.type}\u0000${node.label ?? ""}\u0000${node.identifier ?? ""}` : undefined;

/**
 * After's elements that are Before's elements moved: the same type, text and size at another place, the nearest such
 * one, whose pixels match once moved. Keyed by the index into `head`; the value is the move, and Before's element.
 */
function elementMoves(base: DecodedFrame, head: DecodedFrame, baseElements: readonly Element[], headElements: readonly Element[]):
  Map<number, { shift: RegionShift; from: number }> {
  const byKey = new Map<string, number[]>();
  baseElements.forEach((element, index) => {
    const name = key(element.node);
    if (name) byKey.set(name, [...(byKey.get(name) ?? []), index]);
  });
  const candidates: Array<{ head: number; from: number; rect: Rect; shift: RegionShift }> = [];
  headElements.forEach((element, index) => {
    const name = key(element.node);
    const matches = (name ? byKey.get(name) ?? [] : []).filter(from => {
      const other = baseElements[from]!.box;
      return Math.abs((other.x1 - other.x0) - (element.box.x1 - element.box.x0)) <= 2 && Math.abs((other.y1 - other.y0) - (element.box.y1 - element.box.y0)) <= 2;
    });
    if (!matches.length) return;
    const shiftFrom = (from: number) => ({ x: element.box.x0 - baseElements[from]!.box.x0, y: element.box.y0 - baseElements[from]!.box.y0 });
    const from = matches.sort((a, b) => Math.hypot(shiftFrom(a).x, shiftFrom(a).y) - Math.hypot(shiftFrom(b).x, shiftFrom(b).y))[0]!;
    const shift = shiftFrom(from);
    // An element still where it was did not move: whatever differs in it changed.
    if (shift.x === 0 && shift.y === 0) return;
    const { box } = element;
    candidates.push({ head: index, from, rect: { x: box.x0, y: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0 }, shift });
  });
  const intact = elementsMovedIntact(base, head, candidates);
  return new Map(candidates.flatMap((candidate, index) => intact[index] ? [[candidate.head, { shift: candidate.shift, from: candidate.from }] as const] : []));
}

/** agent-device's location words for a point: a third of the screen each way, "center" in the middle. */
function location(x: number, y: number, width: number, height: number): string {
  const column = x < width / 3 ? "left" : x > (width * 2) / 3 ? "right" : "center";
  const row = y < height / 3 ? "top" : y > (height * 2) / 3 ? "bottom" : "middle";
  return column === "center" && row === "middle" ? "center" : `${row}-${column}`;
}

/** agent-device's rule for how a region's average colour changed. */
function dominantChange(sums: Group["sums"], pixels: number): string {
  const before = [sums[0] / pixels, sums[1] / pixels, sums[2] / pixels].map(Math.round) as [number, number, number];
  const after = [sums[3] / pixels, sums[4] / pixels, sums[5] / pixels].map(Math.round) as [number, number, number];
  const luminance = (rgb: [number, number, number]) => rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  const delta = luminance(after) - luminance(before);
  if (Math.abs(delta) >= 12) return delta > 0 ? "brighter" : "darker";
  return Math.max(Math.abs(after[0] - before[0]), Math.abs(after[1] - before[1]), Math.abs(after[2] - before[2])) >= 12 ? "color-shift" : "mixed";
}

/**
 * The changed regions between two same-sized web screenshots, largest first. `baseSnapshot` and `headSnapshot` are
 * each page's elements; either may be absent, and with neither the regions are the differing pixels grouped by
 * nearness. Undefined when the screenshots differ in size.
 */
export function webDiffRegions(base: DecodedFrame, head: DecodedFrame, options: {
  threshold: number; baseSnapshot?: WebSnapshot | undefined; headSnapshot?: WebSnapshot | undefined;
}): WebDiffRegion[] | undefined {
  const { width, height } = head;
  if (base.width !== width || base.height !== height) return undefined;
  const total = width * height;
  const distance = maxColorDistance(options.threshold);
  const changed = new Uint8Array(total);
  let differentPixels = 0;
  for (let index = 0; index < total; index += 1) {
    const offset = index * 4;
    const r = base.data[offset]! - head.data[offset]!, g = base.data[offset + 1]! - head.data[offset + 1]!, b = base.data[offset + 2]! - head.data[offset + 2]!;
    if (Math.sqrt(r * r + g * g + b * b) > distance) { changed[index] = 1; differentPixels += 1; }
  }
  if (differentPixels === 0) return [];

  const headElements = elementsOf(options.headSnapshot, head);
  const baseElements = elementsOf(options.baseSnapshot, base);
  // Only boxes of the same scale line up: both pages are screenshots of one viewport size.
  const scale = (() => {
    const root = options.headSnapshot?.nodes.find(node => node.type === "Application");
    return root && root.rect.width > 0 ? width / root.rect.width : 1;
  })();
  const headOwner = owners(headElements, width, height);
  const baseOwner = owners(baseElements, width, height);
  const moves = elementMoves(base, head, baseElements, headElements);
  const movedFrom = new Map([...moves].map(([headIndex, move]) => [move.from, headIndex] as const));
  const moveSources = new Set(movedFrom.keys());

  const newGroup = (box?: Box, shift?: RegionShift): Group => ({ ...(box ? { box } : {}), ...(shift ? { shift } : {}), pixels: 0, sums: [0, 0, 0, 0, 0, 0] });
  const addPixel = (group: Group, index: number) => {
    const offset = index * 4;
    group.pixels += 1;
    group.sums[0] += base.data[offset]!; group.sums[1] += base.data[offset + 1]!; group.sums[2] += base.data[offset + 2]!;
    group.sums[3] += head.data[offset]!; group.sums[4] += head.data[offset + 1]!; group.sums[5] += head.data[offset + 2]!;
    const x = index % width, y = (index - x) / width;
    const box = group.box;
    if (!box) group.box = { x0: x, y0: y, x1: x + 1, y1: y + 1 };
    else {
      if (x < box.x0) box.x0 = x; if (x + 1 > box.x1) box.x1 = x + 1;
      if (y < box.y0) box.y0 = y; if (y + 1 > box.y1) box.y1 = y + 1;
    }
  };
  const absorb = (into: Group, from: Group) => {
    into.pixels += from.pixels;
    for (let channel = 0; channel < 6; channel += 1) into.sums[channel]! += from.sums[channel]!;
  };

  // 1. Pixels After's elements hold: one group per element.
  const byHead = new Map<number, Group>();
  const pending: number[] = [];
  for (let index = 0; index < total; index += 1) {
    if (!changed[index]) continue;
    const owner = headOwner[index]!;
    if (owner < 0) { pending.push(index); continue; }
    let group = byHead.get(owner);
    if (!group) { group = newGroup(undefined, moves.get(owner)?.shift); byHead.set(owner, group); }
    addPixel(group, index);
  }
  // An element's region is what it draws, where its pixels differ: a block-wide paragraph is outlined at its text.
  const regions: Group[] = [];
  for (const [owner, group] of byHead) {
    const element = headElements[owner]!;
    const ink = inkBox(head, element.box);
    group.box = intersect(unite(ink, group.box)!, element.box) ?? group.box!;
    regions.push(group);
  }

  // 2. Pixels no element of After holds, where an element of Before was: the content that left. Taken in by the
  // region of After that took its place, or a region of its own (outlined at Before's element) when nothing did.
  // Where content that moved left, the place is grouped with whatever After draws there.
  const loose: number[] = [];
  const byBase = new Map<number, Group>();
  for (const index of pending) {
    const owner = baseOwner[index]!;
    if (owner < 0 || moveSources.has(owner)) { loose.push(index); continue; }
    let group = byBase.get(owner);
    if (!group) { group = newGroup(); byBase.set(owner, group); }
    addPixel(group, index);
  }
  for (const [owner, group] of byBase) {
    const { box } = baseElements[owner]!;
    let best: Group | undefined, most = 0;
    for (const region of regions) {
      const overlap = overlapArea(region.box!, box);
      if (overlap > most) { most = overlap; best = region; }
    }
    if (best) { absorb(best, group); continue; }
    const ink = inkBox(base, box);
    group.box = intersect(unite(ink, group.box)!, box) ?? group.box!;
    regions.push(group);
  }

  // 3. The rest, grouped by nearness: cells with differing pixels that touch are one group.
  const columns = Math.ceil(width / CELL), rows = Math.ceil(height / CELL);
  const cellOn = new Uint8Array(columns * rows);
  for (const index of loose) {
    const x = index % width, y = (index - x) / width;
    cellOn[Math.floor(y / CELL) * columns + Math.floor(x / CELL)] = 1;
  }
  const cellGroup = new Int32Array(columns * rows).fill(-1);
  const groups: Group[] = [];
  const queue = new Int32Array(columns * rows);
  for (let start = 0; start < cellOn.length; start += 1) {
    if (!cellOn[start] || cellGroup[start]! >= 0) continue;
    const id = groups.length;
    groups.push(newGroup());
    let next = 0, tail = 0;
    queue[tail++] = start; cellGroup[start] = id;
    while (next < tail) {
      const cell = queue[next++]!;
      const cx = cell % columns, cy = (cell - cx) / columns;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= columns || ny >= rows) continue;
          const neighbour = ny * columns + nx;
          if (cellOn[neighbour] && cellGroup[neighbour]! < 0) { cellGroup[neighbour] = id; queue[tail++] = neighbour; }
        }
      }
    }
  }
  // Which moved element of After each group is only the old place of, if it is: -1 when anything else is in it.
  const leftBy = new Array<number | undefined>(groups.length).fill(undefined);
  for (const index of loose) {
    const x = index % width, y = (index - x) / width;
    const id = cellGroup[Math.floor(y / CELL) * columns + Math.floor(x / CELL)]!;
    addPixel(groups[id]!, index);
    const mover = movedFrom.get(baseOwner[index]!) ?? -1;
    if (leftBy[id] === undefined) leftBy[id] = mover;
    else if (leftBy[id] !== mover) leftBy[id] = -1;
  }
  // A group that is only where moved content was, now showing what lay behind it, is part of that move.
  groups.forEach((group, id) => {
    const moved = leftBy[id] !== undefined && leftBy[id]! >= 0 ? byHead.get(leftBy[id]!) : undefined;
    if (moved) absorb(moved, group);
    else regions.push(group);
  });

  // 4. One outline per change: a region inside another (or mostly over it) is part of it. A changed region that
  // takes in a moved one is still a change.
  const merged = mergeRegions(regions, (a, b) => contains(a.box!, b.box!, 2) || contains(b.box!, a.box!, 2)
    || overlapArea(a.box!, b.box!) >= 0.5 * Math.min(areaOf(a.box!), areaOf(b.box!)), () => true);
  // Content that moved alike and lies together moved as one block, unless that block would cover a change.
  const gap = MOVED_GAP * scale;
  const final = mergeRegions(merged, (a, b) => sameShift(a.shift, b.shift) && gapBetween(a.box!, b.box!) <= gap,
    (box, all) => !all.some(region => !region.shift && overlapArea(region.box!, box) > 0));

  const percent = (value: number, of: number) => Math.round((value / of) * 10_000) / 100;
  return final
    .filter(region => region.pixels > 0 && region.box)
    .sort((a, b) => b.pixels - a.pixels || a.box!.y0 - b.box!.y0 || a.box!.x0 - b.box!.x0)
    .map((region, index) => {
      const box = region.box!;
      const rect = { x: box.x0, y: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0 };
      const area = rect.width * rect.height;
      const share = area / total;
      return {
        index: index + 1,
        rect,
        normalizedRect: { x: percent(rect.x, width), y: percent(rect.y, height), width: percent(rect.width, width), height: percent(rect.height, height) },
        differentPixels: region.pixels,
        shareOfDiffPercentage: percent(region.pixels, differentPixels),
        densityPercentage: percent(region.pixels, area),
        shape: rect.width >= width * 0.55 && rect.height >= height * 0.12 ? "large-area"
          : rect.width >= rect.height * BAND_RATIO ? "horizontal-band" : rect.height >= rect.width * BAND_RATIO ? "vertical-band" : "compact",
        size: share >= 0.04 ? "large" : share >= 0.01 ? "medium" : "small",
        location: location(Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2), width, height),
        dominantChange: dominantChange(region.sums, region.pixels),
        ...(region.shift ? { shift: { ...region.shift } } : {}),
      };
    });

  /** Merges pairs that `joins` until none do; `allowed` vetoes a merged box. A merge keeps a move only both share. */
  function mergeRegions(list: Group[], joins: (a: Group, b: Group) => boolean, allowed: (box: Box, all: readonly Group[]) => boolean): Group[] {
    const current = list.filter(region => region.box);
    for (let i = 0; i < current.length; i += 1) {
      // After a merge, the merged region is checked against every other again.
      for (let j = 0; j < current.length; j += 1) {
        if (j === i) continue;
        const a = current[i]!, b = current[j]!;
        if (!joins(a, b)) continue;
        const box = unite(a.box, b.box)!;
        if (!allowed(box, current.filter(region => region !== a && region !== b))) continue;
        const group = newGroup(box, sameShift(a.shift, b.shift) ? a.shift : undefined);
        absorb(group, a); absorb(group, b);
        current[i] = group;
        current.splice(j, 1);
        if (j < i) i -= 1;
        j = -1;
      }
    }
    return current;
  }
}

/**
 * The element snapshot a web capture saved for one screen of an exported side, or undefined when it has none (or it
 * is not a browser snapshot). Read from the observation's accessibility artifact, as `snapshotBackend` reads it.
 */
export function webSnapshotFor(directory: string, map: ExploreMap | undefined, screenId: string): WebSnapshot | undefined {
  const observationId = map?.screens.find(screen => screen.id === screenId)?.observationIds[0];
  const observation = map?.observations.find(entry => entry.id === observationId);
  const artifact = map?.artifacts.find(entry => entry.id === observation?.accessibilityArtifactId && entry.kind === "accessibility");
  if (!artifact || isAbsolute(artifact.path)) return undefined;
  const root = resolve(directory);
  const path = resolve(root, artifact.path);
  if (!path.startsWith(root + sep)) return undefined;
  try {
    if (statSync(path).size > 32 * 1024 * 1024) return undefined;
    const value = JSON.parse(readFileSync(path, "utf8")) as { data?: { nodes?: unknown } };
    if (!Array.isArray(value.data?.nodes)) return undefined;
    const finite = (entry: unknown) => typeof entry === "number" && Number.isFinite(entry);
    const nodes = (value.data.nodes as unknown[]).flatMap((entry): WebSnapshotNode[] => {
      if (entry === null || typeof entry !== "object") return [];
      const node = entry as Record<string, unknown>;
      const rect = node.rect as Record<string, unknown> | undefined;
      if (!finite(node.index) || typeof node.type !== "string" || !rect || !finite(rect.x) || !finite(rect.y) || !finite(rect.width) || !finite(rect.height)) return [];
      return [{ index: node.index as number, type: node.type, rect: { x: rect.x as number, y: rect.y as number, width: rect.width as number, height: rect.height as number },
        ...(finite(node.parentIndex) ? { parentIndex: node.parentIndex as number } : {}),
        ...(typeof node.label === "string" ? { label: node.label } : {}),
        ...(typeof node.identifier === "string" ? { identifier: node.identifier } : {}) }];
    });
    return nodes.length ? { nodes } : undefined;
  } catch {
    return undefined;
  }
}
