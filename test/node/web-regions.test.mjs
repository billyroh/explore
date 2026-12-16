import assert from "node:assert/strict";
import test from "node:test";
import { Buffer } from "node:buffer";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { webDiffRegions, webSnapshotFor } from "../../dist/review/web-regions.js";
import { withWebRegions } from "../../dist/review/evidence-assessment.js";

const WIDTH = 200, HEIGHT = 200, PAGE = 245;

/** A page-coloured frame with filled rectangles drawn on it, later ones on top. */
function frame(rects) {
  const data = Buffer.alloc(WIDTH * HEIGHT * 4, PAGE);
  for (const { x, y, width, height, color } of rects) {
    for (let row = y; row < y + height; row += 1) {
      for (let column = x; column < x + width; column += 1) {
        const offset = (row * WIDTH + column) * 4;
        data[offset] = color[0]; data[offset + 1] = color[1]; data[offset + 2] = color[2];
      }
    }
  }
  for (let offset = 3; offset < data.length; offset += 4) data[offset] = 255;
  return { width: WIDTH, height: HEIGHT, data };
}

/** A snapshot with the page root first, as the web capture saves it. */
function snapshot(nodes) {
  return { nodes: [{ index: 0, type: "Application", rect: { x: 0, y: 0, width: WIDTH, height: HEIGHT } },
    ...nodes.map((node, index) => ({ index: index + 1, parentIndex: 0, ...node }))] };
}

const WHITE = [255, 255, 255], TINT = [220, 240, 225], INK = [30, 30, 30], BLUE = [40, 90, 200];

/** "Text": a few dark bars inside a box, like words on a line. */
const words = (x, y, color = INK) => [{ x, y: y + 2, width: 20, height: 6, color }, { x: x + 24, y: y + 2, width: 14, height: 6, color }, { x: x + 42, y: y + 2, width: 18, height: 6, color }];

test("a card that grew is outlined as the card, and the text it pushed down as one moved region", () => {
  const base = frame([{ x: 20, y: 20, width: 160, height: 40, color: WHITE }, ...words(30, 30), ...words(20, 80)]);
  const head = frame([{ x: 20, y: 20, width: 160, height: 60, color: TINT }, ...words(30, 30), ...words(30, 50, BLUE), ...words(20, 100)]);
  const regions = webDiffRegions(base, head, {
    threshold: 0.1,
    baseSnapshot: snapshot([{ type: "Link", label: "Card", rect: { x: 20, y: 20, width: 160, height: 40 } },
      { type: "StaticText", label: "Footer", rect: { x: 20, y: 80, width: 160, height: 10 } }]),
    headSnapshot: snapshot([{ type: "Link", label: "Card New line", rect: { x: 20, y: 20, width: 160, height: 60 } },
      { type: "StaticText", label: "Footer", rect: { x: 20, y: 100, width: 160, height: 10 } }]),
  });
  assert.equal(regions.length, 2, JSON.stringify(regions.map(region => region.rect)));
  const card = regions.find(region => !region.shift), footer = regions.find(region => region.shift);
  assert.deepEqual(card.rect, { x: 20, y: 20, width: 160, height: 60 }, "the card's own box, not bands across it");
  assert.deepEqual(footer.shift, { x: 0, y: 20 });
  // Outlined at what the block-wide text draws, where it is now.
  assert.deepEqual(footer.rect, { x: 20, y: 102, width: 60, height: 6 });
  const total = regions.reduce((sum, region) => sum + region.differentPixels, 0);
  assert.equal(Math.round(regions.reduce((sum, region) => sum + region.shareOfDiffPercentage, 0)), 100, "every differing pixel is in a region");
  assert.ok(total > 0);
  for (const region of regions) {
    assert.deepEqual(Object.keys(region).filter(key => key !== "shift").sort(), ["densityPercentage", "differentPixels", "dominantChange", "index",
      "location", "normalizedRect", "rect", "shape", "shareOfDiffPercentage", "size"]);
  }
});

test("more than eight separate changes are each outlined, with or without element boxes", () => {
  const base = frame([]);
  const marks = Array.from({ length: 12 }, (_, index) => ({ x: 10 + (index % 4) * 48, y: 10 + Math.floor(index / 4) * 60, width: 12, height: 12, color: INK }));
  const head = frame(marks);
  const regions = webDiffRegions(base, head, { threshold: 0.1 });
  assert.equal(regions.length, 12);
  assert.deepEqual(regions.map(region => region.rect).sort((a, b) => a.y - b.y || a.x - b.x), marks.map(({ x, y, width, height }) => ({ x, y, width, height })));
  assert.ok(regions.every(region => region.dominantChange === "darker"));
});

test("content that was removed is outlined where Before's element was", () => {
  const base = frame([...words(20, 20), { x: 20, y: 120, width: 60, height: 20, color: BLUE }]);
  const head = frame([...words(20, 20)]);
  const regions = webDiffRegions(base, head, {
    threshold: 0.1,
    baseSnapshot: snapshot([{ type: "StaticText", label: "Intro", rect: { x: 20, y: 20, width: 160, height: 10 } },
      { type: "Button", label: "Buy", rect: { x: 20, y: 120, width: 60, height: 20 } }]),
    headSnapshot: snapshot([{ type: "StaticText", label: "Intro", rect: { x: 20, y: 20, width: 160, height: 10 } }]),
  });
  assert.deepEqual(regions.map(region => region.rect), [{ x: 20, y: 120, width: 60, height: 20 }]);
  assert.equal(regions[0].dominantChange, "brighter");
});

test("a plain view that reports nothing takes in the changed elements inside it", () => {
  // The card is a view without a role: only its text is in the snapshot. Its tint changed, and so did one line.
  const base = frame([{ x: 20, y: 20, width: 160, height: 60, color: WHITE }, ...words(30, 30), ...words(30, 50)]);
  const head = frame([{ x: 20, y: 20, width: 160, height: 60, color: TINT }, ...words(30, 30), ...words(30, 50, BLUE)]);
  const nodes = [{ type: "StaticText", label: "Title", rect: { x: 30, y: 30, width: 140, height: 10 } },
    { type: "StaticText", label: "Line", rect: { x: 30, y: 50, width: 140, height: 10 } }];
  const regions = webDiffRegions(base, head, { threshold: 0.1, baseSnapshot: snapshot(nodes), headSnapshot: snapshot(nodes) });
  assert.deepEqual(regions.map(region => region.rect), [{ x: 20, y: 20, width: 160, height: 60 }]);
});

test("page-sized containers are not outlines, and screenshots of other sizes are not compared", () => {
  const base = frame([]);
  const head = frame([{ x: 50, y: 50, width: 10, height: 10, color: INK }]);
  const regions = webDiffRegions(base, head, { threshold: 0.1, headSnapshot: snapshot([{ type: "Other", identifier: "root", rect: { x: 0, y: 0, width: WIDTH, height: HEIGHT } }]) });
  assert.deepEqual(regions.map(region => region.rect), [{ x: 50, y: 50, width: 10, height: 10 }]);
  assert.equal(webDiffRegions(base, { ...head, width: 100, data: Buffer.alloc(100 * HEIGHT * 4) }, { threshold: 0.1 }), undefined);
  assert.deepEqual(webDiffRegions(base, base, { threshold: 0.1 }), []);
});

test("a web measurement's regions come from the page; a matching one is left alone", async () => {
  const directory = await mkdtemp(join(tmpdir(), "explore-web-regions-"));
  try {
    const baselinePath = join(directory, "base.png"), currentPath = join(directory, "head.png");
    const write = async (path, image) => { const png = new PNG({ width: image.width, height: image.height }); image.data.copy(png.data); await writeFile(path, PNG.sync.write(png)); };
    await write(baselinePath, frame([{ x: 20, y: 20, width: 160, height: 40, color: WHITE }]));
    await write(currentPath, frame([{ x: 20, y: 20, width: 160, height: 80, color: TINT }]));
    const band = (y) => ({ index: 1, rect: { x: 20, y, width: 160, height: 10 }, normalizedRect: { x: 10, y: y / 2, width: 80, height: 5 }, differentPixels: 10,
      shareOfDiffPercentage: 10, densityPercentage: 10, shape: "horizontal-band", size: "small", location: "center", dominantChange: "darker" });
    const measurement = { baselinePath, currentPath, totalPixels: WIDTH * HEIGHT, differentPixels: 100, mismatchPercentage: 1, match: false,
      regions: [band(20), band(40), band(60), band(80)] };
    const card = snapshot([{ type: "Link", label: "Card", rect: { x: 20, y: 20, width: 160, height: 80 } }]);
    const result = withWebRegions(measurement, { threshold: 0.1, baseSnapshot: () => undefined, headSnapshot: () => card });
    assert.deepEqual(result.regions.map(region => region.rect), [{ x: 20, y: 20, width: 160, height: 80 }]);
    assert.equal(result.mismatchPercentage, 1, "the verdict's numbers stay agent-device's");
    const matched = { ...measurement, match: true, regions: [] };
    assert.equal(withWebRegions(matched, { threshold: 0.1, baseSnapshot: () => undefined, headSnapshot: () => card }), matched);
    const unreadable = { ...measurement, baselinePath: join(directory, "missing.png") };
    assert.equal(withWebRegions(unreadable, { threshold: 0.1, baseSnapshot: () => undefined, headSnapshot: () => card }), unreadable);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a web capture's element boxes are read from the screen's accessibility artifact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "explore-web-snapshot-"));
  try {
    await mkdir(join(directory, "artifacts", "accessibility"), { recursive: true });
    await writeFile(join(directory, "artifacts", "accessibility", "one.json"), JSON.stringify({ success: true, data: { nodes: [
      { index: 0, depth: 0, type: "Application", rect: { x: 0, y: 0, width: 1280, height: 800 } },
      { index: 1, depth: 1, parentIndex: 0, type: "Link", label: "Card", rect: { x: 260, y: 149, width: 760, height: 137 } },
      { index: 2, depth: 1, parentIndex: 0, type: "Link", rect: { x: "bad" } },
    ] } }));
    const map = { screens: [{ id: "home", observationIds: ["o1"] }], observations: [{ id: "o1", accessibilityArtifactId: "a1" }],
      artifacts: [{ id: "a1", kind: "accessibility", path: "artifacts/accessibility/one.json" }, { id: "a2", kind: "accessibility", path: "../outside.json" }] };
    const read = webSnapshotFor(directory, map, "home");
    assert.equal(read.nodes.length, 2);
    assert.deepEqual(read.nodes[1], { index: 1, parentIndex: 0, type: "Link", label: "Card", rect: { x: 260, y: 149, width: 760, height: 137 } });
    assert.equal(webSnapshotFor(directory, map, "missing"), undefined);
    assert.equal(webSnapshotFor(directory, { ...map, observations: [{ id: "o1", accessibilityArtifactId: "a2" }] }, "home"), undefined, "a path outside the export is not read");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
