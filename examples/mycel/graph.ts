// The graph: a radial tree around the focused note, laid out by arithmetic (fixed ring radii,
// angles from the tree), so every frame is the same on every run. One inline <svg> holds it: thin
// branch curves, small dots, horizontal labels placed clear of each other, and radial labels on the
// outer ring. `update(time)` draws the state of the pass at that time by changing attributes only.

const NS = "http://www.w3.org/2000/svg";
const CX = 330;
const CY = 400;
const R1 = 92;
const R2 = 176;
const R3 = 256;
const LIME = [185, 240, 74];

interface Topic {
  name: string;
  notes: string[];
}

interface Cluster {
  name: string;
  topics: Topic[];
}

export const CLUSTERS: Cluster[] = [
  {
    name: "Memory",
    topics: [
      { name: "Tree rings", notes: ["Fire scars", "Drought years", "Latewood", "Carbon dating"] },
      { name: "Seed banks", notes: ["Dormancy", "Soil cache", "Serotiny"] },
      { name: "Scar tissue", notes: ["Callus wood", "Compartments", "Resin ducts"] },
      { name: "Epigenetics", notes: ["Stress marks", "Cold priming", "Heritable?"] },
      { name: "Old growth", notes: ["Legacy trees", "Snags", "Canopy gaps"] },
    ],
  },
  {
    name: "Networks",
    topics: [
      { name: "Mycorrhiza", notes: ["Hyphae", "Sugar trade", "Fungal partners"] },
      { name: "Mother trees", notes: ["Kin bias", "Carbon flow", "Hub trees", "Shade seedlings"] },
      { name: "Root grafts", notes: ["Shared xylem", "Living stumps", "Clonal stands"] },
      { name: "Common nets", notes: ["Arbuscular", "Ecto nets", "Net topology"] },
      { name: "Exchange", notes: ["Nitrogen", "Phosphorus", "Water share"] },
    ],
  },
  {
    name: "Signals",
    topics: [
      { name: "Alarm scents", notes: ["Volatiles", "Herbivory", "Priming"] },
      { name: "Electrical pulses", notes: ["Action potentials", "Calcium waves", "Wound signals"] },
      { name: "Hormones", notes: ["Jasmonate", "Ethylene", "Salicylate"] },
      { name: "Light cues", notes: ["Red far-red", "Shade avoidance", "Photoperiod"] },
      { name: "Neighbours", notes: ["Crown shyness", "Kin sensing", "Root talk"] },
    ],
  },
  {
    name: "Decay",
    topics: [
      { name: "Nurse logs", notes: ["Seedling beds", "Moisture store", "Moss mats"] },
      { name: "Leaf litter", notes: ["Humus", "Litter fall", "Detritivores"] },
      { name: "Fungal succession", notes: ["Brown rot", "White rot", "Pioneers"] },
      { name: "Deadwood", notes: ["Cavities", "Beetles", "Standing dead"] },
      { name: "Soil carbon", notes: ["Stable pools", "Turnover", "Char"] },
    ],
  },
  {
    name: "Water",
    topics: [
      { name: "Hydraulic lift", notes: ["Night flow", "Deep roots", "Redistribution"] },
      { name: "Fog drip", notes: ["Canopy capture", "Cloud forest", "Needle shape"] },
      { name: "Sap flow", notes: ["Xylem tension", "Embolism", "Refilling"] },
      { name: "Transpiration", notes: ["Stomata", "Vapour deficit", "Rain recycling"] },
      { name: "Water table", notes: ["Riparian", "Drought refuge", "Seasonal rise"] },
    ],
  },
];

// When each matching note brightens: as the word of the query that finds it is completed.
const WORDS = [120, 240, 560, 920];
const FOUND: [string, number][] = [
  ["Memory", 0],
  ["Tree rings", 0],
  ["Seed banks", 1],
  ["Old growth", 1],
  ["Legacy trees", 1],
  ["Mother trees", 2],
  ["Mycorrhiza", 2],
  ["Nurse logs", 2],
  ["Common nets", 2],
  ["Epigenetics", 3],
  ["Scar tissue", 3],
];
const ARRIVING = ["Heritable?", "Shade seedlings", "Root talk", "Char", "Rain recycling", "Net topology"];
const EXISTING: [string, string][] = [
  ["Fire scars", "Char"],
  ["Hyphae", "Brown rot"],
  ["Deep roots", "Shared xylem"],
  ["Volatiles", "Kin bias"],
  ["Humus", "Stable pools"],
  ["Stomata", "Photoperiod"],
  ["Snags", "Standing dead"],
  ["Dormancy", "Cold priming"],
];

// The pass, in milliseconds. app.tsx reads the same times for the panels beside the graph.
export const QUERY = "how do forests remember";
export const KEY = 40;
export const CHOSEN_AT = 940;
export const LINK_SPAN = 380;
export const LINKS_AT = [1040, 1340, 1640];
export const FORMING_SPAN = 420;
export const FORMING_AT = [1500, 1800, 2100];
export const NOTES_AT = 1400;
export const NOTE_GAP = 80;
export const HOLD_UNTIL = 5000;
export const CLEAR = 250;
export const PASS = 5800;

interface Place {
  angle: number;
  x: number;
  y: number;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

// A colour that moves from one value to another, and optionally on to a third.
interface Tint {
  node: Element;
  attribute: string;
  from: number[];
  to: number[];
  at: number;
  span: number;
  then: number[];
  thenAt: number;
  last: string;
}

interface Fade {
  node: Element;
  at: number;
  span: number;
  last: string;
}

interface Link {
  path: Element;
  head: Element;
  length: number;
  share: number;
  at: number;
  span: number;
  dashed: boolean;
  last: number;
}

function unit(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

// The CSS cubic-bezier(x1, y1, x2, y2) timing function.
function bezier(x1: number, y1: number, x2: number, y2: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let t = x;
  for (let i = 0; i < 8; i++) {
    const u = 1 - t;
    const at = 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t - x;
    const slope = 3 * u * u * x1 + 6 * u * t * (x2 - x1) + 3 * t * t * (1 - x2);
    if (Math.abs(at) < 0.00001 || slope === 0) break;
    t = Math.max(0, Math.min(1, t - at / slope));
  }
  const u = 1 - t;
  return 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t;
}

function rgb(color: number[]): string {
  return "rgb(" + String(Math.round(color[0])) + "," + String(Math.round(color[1])) + "," + String(Math.round(color[2])) + ")";
}

function grey(hex: number): number[] {
  return [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255];
}

function make(name: string, parent: Element, attributes: string[]): Element {
  const node = document.createElementNS(NS, name);
  for (let i = 0; i < attributes.length; i += 2) node.setAttribute(attributes[i], attributes[i + 1]);
  parent.appendChild(node);
  return node;
}

function polar(angle: number, radius: number): number[] {
  return [CX + Math.cos(angle) * radius, CY + Math.sin(angle) * radius];
}

function at(point: number[]): string {
  return point[0].toFixed(1) + " " + point[1].toFixed(1);
}

// A branch from one ring to the next: it leaves along its own radius and arrives along the child's.
function branch(angle0: number, radius0: number, angle1: number, radius1: number): string {
  const middle = (radius0 + radius1) / 2;
  return "M" + at(polar(angle0, radius0)) + "C" + at(polar(angle0, middle)) + " " + at(polar(angle1, middle)) + " " + at(polar(angle1, radius1));
}

export class Graph {
  private places = new Map<string, Place>();
  private boxes: Box[] = [];
  private tints: Tint[] = [];
  private fades: Fade[] = [];
  private links: Link[] = [];
  private ring: Element;
  private ringLast = "";
  private edges: Element;
  private crossings: Element;
  private nodes: Element;
  private labels: Element;

  constructor(svg: Element) {
    const guides = make("g", svg, []);
    this.edges = make("g", svg, ["fill", "none"]);
    this.crossings = make("g", svg, ["fill", "none"]);
    this.nodes = make("g", svg, []);
    this.labels = make("g", svg, []);

    for (const radius of [R1, R2, R3]) {
      make("circle", guides, ["cx", String(CX), "cy", String(CY), "r", String(radius), "fill", "none", "stroke", "#1f2023", "stroke-width", "1", "stroke-dasharray", "2 4"]);
    }

    const found = new Map<string, number>();
    for (const entry of FOUND) found.set(entry[0], WORDS[entry[1]]);
    const sector = (Math.PI * 2) / CLUSTERS.length;
    const gap = 0.16;
    const topicDots: Element[] = [];
    const topicNames: string[] = [];

    for (let k = 0; k < CLUSTERS.length; k++) {
      const cluster = CLUSTERS[k];
      const hubAngle = -Math.PI / 2 + k * sector;
      const hub = polar(hubAngle, R1);
      make("path", this.edges, ["d", "M" + String(CX) + " " + String(CY) + "L" + at(hub), "stroke", "#6a6b72", "stroke-width", "1.1"]);
      this.places.set(cluster.name, { angle: hubAngle, x: hub[0], y: hub[1] });

      let total = 0;
      for (const topic of cluster.topics) total += topic.notes.length;
      let before = 0;
      const span = sector - gap;
      const start = hubAngle - span / 2;

      for (const topic of cluster.topics) {
        const count = topic.notes.length;
        const from = start + span * (before / total);
        const to = start + span * ((before + count) / total);
        const angle = (from + to) / 2;
        before += count;
        const topicAt = found.get(topic.name) ?? -1;
        const limb = make("path", this.edges, ["d", branch(hubAngle, R1, angle, R2), "stroke", "#4a4b51", "stroke-width", "1"]);
        if (topicAt >= 0) this.tint(limb, "stroke", 0x4a4b51, 0x8d8e95, topicAt);
        const point = polar(angle, R2);
        this.places.set(topic.name, { angle: angle, x: point[0], y: point[1] });

        for (let i = 0; i < count; i++) {
          const note = topic.notes[i];
          const noteAngle = from + (to - from) * ((i + 0.5) / count);
          const arriving = ARRIVING.indexOf(note);
          const noteAt = found.get(note) ?? -1;
          const leaf = polar(noteAngle, R3);
          this.places.set(note, { angle: noteAngle, x: leaf[0], y: leaf[1] });
          const stem = make("path", this.edges, ["d", branch(angle, R2, noteAngle, R3), "stroke", arriving >= 0 ? "#b9f04a" : "#35363b", "stroke-width", "1"]);
          if (arriving >= 0) stem.setAttribute("stroke-dasharray", "3 2.5");
          const outer = polar(noteAngle, R3 + 26);
          this.boxes.push({ x: leaf[0] - 5, y: leaf[1] - 5, w: 10, h: 10 });
          this.boxes.push({ x: outer[0] - 13, y: outer[1] - 7, w: 26, h: 14 });
          const dot = make("circle", this.nodes, ["cx", leaf[0].toFixed(1), "cy", leaf[1].toFixed(1), "r", arriving >= 0 ? "2.6" : "2", "fill", arriving >= 0 ? "#b9f04a" : "#5d5e65"]);
          // The outer ring's labels run along their radius, turned to read from the left.
          const degrees = (noteAngle * 180) / Math.PI;
          const flipped = Math.cos(noteAngle) < 0;
          const text = make("text", this.labels, [
            "x", "0",
            "y", "0",
            "font-size", "9.2",
            "fill", arriving >= 0 ? "#b9f04a" : "#72737a",
            "text-anchor", flipped ? "end" : "start",
            "dominant-baseline", "central",
            "transform", "translate(" + leaf[0].toFixed(1) + " " + leaf[1].toFixed(1) + ") rotate(" + (flipped ? degrees + 180 : degrees).toFixed(2) + ") translate(" + (flipped ? "-7" : "7") + " 0)",
          ]);
          text.textContent = (arriving >= 0 ? "+ " : "") + note;
          if (arriving >= 0) {
            const appear = NOTES_AT + arriving * NOTE_GAP;
            this.fade(stem, appear, 120);
            this.fade(dot, appear, 120);
            this.fade(text, appear, 120);
          } else if (noteAt >= 0) {
            this.tint(stem, "stroke", 0x35363b, 0x7a7b82, noteAt);
            this.tint(dot, "fill", 0x5d5e65, 0xd6d7da, noteAt);
            this.tint(text, "fill", 0x72737a, 0xd6d7da, noteAt);
          }
        }
        const topicDot = make("circle", this.nodes, ["cx", point[0].toFixed(1), "cy", point[1].toFixed(1), "r", "3", "fill", "#8a8b92"]);
        if (topicAt >= 0) this.tint(topicDot, "fill", 0x8a8b92, 0xededef, topicAt);
        topicDots.push(topicDot);
        topicNames.push(topic.name);
      }
      make("circle", this.nodes, ["cx", hub[0].toFixed(1), "cy", hub[1].toFixed(1), "r", "4.5", "fill", "#ededef"]);
    }

    // Links that were already there, drawn quietly through the middle.
    for (const pair of EXISTING) this.cross(pair[0], pair[1], "#292a2e", "1", 0.42);

    // The links this pass makes: three that complete, three that stop partway.
    const made: [string, string][] = [
      ["Mother trees", "Tree rings"],
      ["Mother trees", "Nurse logs"],
      ["Mother trees", "Hydraulic lift"],
    ];
    for (let i = 0; i < made.length; i++) this.link(made[i][0], made[i][1], 1, LINKS_AT[i], LINK_SPAN, false);
    const forming: [string, string, number][] = [
      ["Mother trees", "Alarm scents", 0.62],
      ["Mother trees", "Seed banks", 0.45],
      ["Mycorrhiza", "Fungal succession", 0.5],
    ];
    const tips: DOMPoint[] = [];
    for (let i = 0; i < forming.length; i++) tips.push(this.link(forming[i][0], forming[i][1], forming[i][2], FORMING_AT[i], FORMING_SPAN, true));

    // The focused note, and the ring that marks the note being linked.
    make("circle", this.nodes, ["cx", String(CX), "cy", String(CY), "r", "13", "fill", "#101113"]);
    make("circle", this.nodes, ["cx", String(CX), "cy", String(CY), "r", "8", "fill", "none", "stroke", "#b9f04a", "stroke-width", "1.6"]);
    make("circle", this.nodes, ["cx", String(CX), "cy", String(CY), "r", "2.6", "fill", "#b9f04a"]);
    const chosen = this.place("Mother trees");
    this.ring = make("circle", this.nodes, ["cx", chosen.x.toFixed(1), "cy", chosen.y.toFixed(1), "r", "0", "fill", "none", "stroke", "#b9f04a", "stroke-width", "1.2"]);

    // Horizontal labels, each on a backing, placed where they clear what is already there.
    this.boxes.push({ x: CX - 14, y: CY - 14, w: 28, h: 28 });
    for (const cluster of CLUSTERS) {
      const hub = this.place(cluster.name);
      this.boxes.push({ x: hub.x - 4, y: hub.y - 4, w: 8, h: 8 });
      for (const topic of cluster.topics) {
        const point = this.place(topic.name);
        this.boxes.push({ x: point.x - 3, y: point.y - 3, w: 6, h: 6 });
      }
    }
    this.label("How forests remember", CX, CY, 13, "600", "#ededef", [[-76, 16]], false);
    const caption = make("text", this.labels, ["x", String(CX), "y", String(CY + 50), "font-size", "8.5", "fill", "#b9f04a", "text-anchor", "middle", "letter-spacing", ".1em", "font-family", "Geist Mono"]);
    caption.textContent = "FOCUSED NOTE";
    this.boxes.push({ x: CX - 45, y: CY + 42, w: 90, h: 14 });

    for (const cluster of CLUSTERS) {
      const hub = this.place(cluster.name);
      const outX = Math.cos(hub.angle);
      const outY = Math.sin(hub.angle);
      const w = cluster.name.length * 12 * 0.56 + 10;
      this.label(cluster.name, hub.x, hub.y, 12, "600", "#ededef", [[outX > 0.3 ? 9 : outX < -0.3 ? -w - 9 : -w / 2, outY < -0.5 ? -28 : outY > 0.5 ? 9 : -9.5], [9, -9.5], [-w - 9, -9.5]], false);
    }
    for (let i = 0; i < topicNames.length; i++) {
      const name = topicNames[i];
      const point = this.place(name);
      const w = name.length * 10.5 * 0.56 + 10;
      const h = 17.5;
      const right = [8, -h / 2];
      const left = [-w - 8, -h / 2];
      const up = [-w / 2, -h - 7];
      const down = [-w / 2, 7];
      const outX = Math.cos(point.angle);
      const outY = Math.sin(point.angle);
      const candidates = Math.abs(outX) > 0.45 ? (outX > 0 ? [left, up, down, right] : [right, up, down, left]) : outY > 0 ? [up, left, right, down] : [down, right, left, up];
      const text = this.label(name, point.x, point.y, 10.5, name === "Mother trees" ? "600" : "450", "#a3a4aa", candidates, false);
      const topicAt = found.get(name) ?? -1;
      if (text !== null && topicAt >= 0) {
        const tint = this.tint(text, "fill", 0xa3a4aa, 0xededef, topicAt);
        if (name === "Mother trees") {
          tint.then = LIME;
          tint.thenAt = CHOSEN_AT;
        }
      }
    }
    for (let i = 0; i < tips.length; i++) {
      const chip = this.label("+ link", tips[i].x, tips[i].y, 9, "550", "#b9f04a", [[7, -8], [-45, -8], [-19, 7], [-19, -23]], true);
      if (chip !== null) this.fade(chip.parentNode as Element, FORMING_AT[i] + FORMING_SPAN - 120, 120);
    }
  }

  private place(name: string): Place {
    return this.places.get(name) ?? { angle: 0, x: CX, y: CY };
  }

  private tint(node: Element, attribute: string, from: number, to: number, at: number): Tint {
    const tint: Tint = { node: node, attribute: attribute, from: grey(from), to: grey(to), at: at, span: 120, then: [], thenAt: 0, last: "" };
    this.tints.push(tint);
    return tint;
  }

  private fade(node: Element, at: number, span: number): void {
    node.setAttribute("opacity", "0");
    this.fades.push({ node: node, at: at, span: span, last: "0" });
  }

  // A link across the graph, bowed towards the centre.
  private cross(from: string, to: string, color: string, width: string, bend: number): Element {
    const a = this.place(from);
    const b = this.place(to);
    const mx = CX + ((a.x + b.x) / 2 - CX) * bend;
    const my = CY + ((a.y + b.y) / 2 - CY) * bend;
    const d = "M" + a.x.toFixed(1) + " " + a.y.toFixed(1) + "Q" + mx.toFixed(1) + " " + my.toFixed(1) + " " + b.x.toFixed(1) + " " + b.y.toFixed(1);
    return make("path", this.crossings, ["d", d, "stroke", color, "stroke-width", width]);
  }

  // A link that draws from its first note towards its second, as far as `share` of the way, with
  // a dot at its head. Answers where it stops.
  private link(from: string, to: string, share: number, at: number, span: number, dashed: boolean): DOMPoint {
    const path = this.cross(from, to, "#b9f04a", dashed ? "1.2" : "1.1", 0.2);
    const length = (path as SVGPathElement).getTotalLength();
    path.setAttribute("stroke-dasharray", "0 " + (length + 1).toFixed(1));
    const head = make("circle", this.nodes, ["r", "2.2", "fill", "#b9f04a", "opacity", "0"]);
    this.links.push({ path: path, head: head, length: length, share: share, at: at, span: span, dashed: dashed, last: -1 });
    return (path as SVGPathElement).getPointAtLength(length * share);
  }

  private label(text: string, x: number, y: number, size: number, weight: string, fill: string, candidates: number[][], chip: boolean): Element | null {
    const w = text.length * size * 0.56 + 10;
    const h = size + 7;
    for (const offset of candidates) {
      const box: Box = { x: x + offset[0], y: y + offset[1], w: w, h: h };
      let clear = true;
      for (const other of this.boxes) {
        if (!(box.x > other.x + other.w + 2 || box.x + box.w < other.x - 2 || box.y > other.y + other.h + 1 || box.y + box.h < other.y - 1)) {
          clear = false;
          break;
        }
      }
      if (!clear) continue;
      this.boxes.push(box);
      const group = make("g", this.labels, []);
      const backing = make("rect", group, ["x", box.x.toFixed(1), "y", box.y.toFixed(1), "width", w.toFixed(1), "height", h.toFixed(1), "rx", "3", "fill", "#101113", "fill-opacity", chip ? "1" : "0.9"]);
      if (chip) backing.setAttribute("stroke", "#3d4a22");
      const label = make("text", group, [
        "x", (box.x + w / 2).toFixed(1),
        "y", (box.y + h / 2 + 0.5).toFixed(1),
        "font-size", String(size),
        "font-weight", weight,
        "fill", fill,
        "text-anchor", "middle",
        "dominant-baseline", "central",
      ]);
      label.textContent = text;
      return label;
    }
    return null;
  }

  // Draws the pass at `time`. `clearing` runs from 0 to 1 as the pass ends and the graph goes
  // back to rest.
  update(time: number, clearing: number): void {
    const keep = 1 - clearing;

    for (const tint of this.tints) {
      const first = unit((time - tint.at) / tint.span) * keep;
      let r = tint.from[0] + (tint.to[0] - tint.from[0]) * first;
      let g = tint.from[1] + (tint.to[1] - tint.from[1]) * first;
      let b = tint.from[2] + (tint.to[2] - tint.from[2]) * first;
      if (tint.then.length === 3) {
        const second = unit((time - tint.thenAt) / 160) * keep;
        r += (tint.then[0] - r) * second;
        g += (tint.then[1] - g) * second;
        b += (tint.then[2] - b) * second;
      }
      const value = rgb([r, g, b]);
      if (value !== tint.last) {
        tint.last = value;
        tint.node.setAttribute(tint.attribute, value);
      }
    }

    for (const fade of this.fades) {
      const value = (unit((time - fade.at) / fade.span) * keep).toFixed(2);
      if (value !== fade.last) {
        fade.last = value;
        fade.node.setAttribute("opacity", value);
      }
    }

    const ring = (7 * bezier(0, 0, 0.58, 1, (time - CHOSEN_AT) / 160) * keep).toFixed(2);
    if (ring !== this.ringLast) {
      this.ringLast = ring;
      this.ring.setAttribute("r", ring);
    }

    for (const link of this.links) {
      const progress = bezier(0.2, 0, 0, 1, (time - link.at) / link.span);
      const drawn = link.length * link.share * progress;
      const state = Math.round(drawn * 20) + Math.round(keep * 100) * 100000;
      if (state === link.last) continue;
      link.last = state;
      if (link.dashed) {
        // Whole dashes up to where the link has reached, then nothing.
        let pattern = "";
        let covered = 0;
        while (covered + 5.5 <= drawn) {
          pattern += "3 2.5 ";
          covered += 5.5;
        }
        pattern += Math.min(3, drawn - covered).toFixed(1) + " " + (link.length + 1).toFixed(1);
        link.path.setAttribute("stroke-dasharray", pattern);
      } else {
        link.path.setAttribute("stroke-dasharray", drawn.toFixed(1) + " " + (link.length + 1).toFixed(1));
      }
      link.path.setAttribute("opacity", keep.toFixed(2));
      const point = (link.path as SVGPathElement).getPointAtLength(drawn);
      link.head.setAttribute("cx", point.x.toFixed(1));
      link.head.setAttribute("cy", point.y.toFixed(1));
      const landed = !link.dashed && progress >= 1;
      link.head.setAttribute("opacity", progress <= 0 || landed ? "0" : keep.toFixed(2));
    }
  }
}
