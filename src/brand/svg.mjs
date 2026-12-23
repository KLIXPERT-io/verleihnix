// Logos arrive as SVG files and leave as PDF vectors. react-pdf draws SVG only as its own
// primitives (<Svg>, <Path>, <G> …), never from a file, so the engine reads each logo once,
// resolves what the renderer cannot (CSS classes, inherited fills, currentColor, <use>), and
// keeps a plain tree a template or the brand sheet turns into elements. Anything the renderer
// would silently drop — live text, a raster, a mask, a filter, a script — is reported instead,
// because a logo that loses a part in print is worse than one that fails the check.

const ENTITY = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: String.fromCharCode(0xa0) };

function decode(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, body) => {
    if (body[0] === "#") {
      const code = body[1].toLowerCase() === "x" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITY[body.toLowerCase()] ?? m;
  });
}

/**
 * A small, forgiving XML reader: elements, attributes, text and CDATA. Comments, processing
 * instructions and the doctype are dropped. Throws on markup it cannot balance.
 * @returns {{ name: string, attrs: Record<string,string>, children: object[], text: string }}
 */
export function parseXml(source) {
  let text = String(source);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const root = { name: "#document", attrs: {}, children: [], text: "" };
  const stack = [root];
  const tag = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>|<\/\s*([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/gi;
  let last = 0;
  let m;
  while ((m = tag.exec(text)) !== null) {
    const between = text.slice(last, m.index);
    if (between.trim() !== "") stack[stack.length - 1].text += decode(between);
    last = tag.lastIndex;
    if (m[1] !== undefined) {
      stack[stack.length - 1].text += m[1];
      continue;
    }
    if (m[2] !== undefined) {
      const name = m[2].toLowerCase();
      const open = stack[stack.length - 1];
      if (stack.length === 1 || open.name !== name) {
        throw new Error(`unbalanced markup: </${m[2]}> closes <${open.name}>`);
      }
      stack.pop();
      continue;
    }
    if (m[3] === undefined) continue;
    const node = { name: m[3].toLowerCase(), attrs: readAttrs(m[4] ?? ""), children: [], text: "" };
    stack[stack.length - 1].children.push(node);
    if (m[5] !== "/") stack.push(node);
  }
  if (stack.length !== 1) throw new Error(`unbalanced markup: <${stack[stack.length - 1].name}> is never closed`);
  return root;
}

function readAttrs(source) {
  const attrs = {};
  const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    attrs[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

// ==========================================================================
// what the renderer can draw
// ==========================================================================

/** SVG element → react-pdf primitive. Everything else is either skipped or a problem. */
export const PRIMITIVE = Object.freeze({
  svg: "Svg",
  g: "G",
  path: "Path",
  rect: "Rect",
  circle: "Circle",
  ellipse: "Ellipse",
  line: "Line",
  polyline: "Polyline",
  polygon: "Polygon",
  defs: "Defs",
  lineargradient: "LinearGradient",
  radialgradient: "RadialGradient",
  stop: "Stop",
  clippath: "ClipPath",
});

const SKIPPED = new Set(["title", "desc", "metadata", "style", "symbol"]);
const SHAPES = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon"]);
const KEEPS_ID = new Set(["lineargradient", "radialgradient", "clippath"]);

/** Why the renderer cannot take an element, in the words a brand author can act on. */
const REFUSED = {
  text: "live text — outline the lettering into paths; a font is not part of a logo file",
  tspan: "live text — outline the lettering into paths",
  image: "an embedded or linked raster — a logo is drawn in vectors",
  script: "a script",
  foreignobject: "embedded HTML (foreignObject)",
  mask: "a mask, which the PDF renderer does not draw — flatten it into explicit shapes",
  filter: "a filter (blur, shadow), which the PDF renderer does not draw",
  pattern: "a pattern fill, which the PDF renderer does not draw",
  animate: "animation",
  animatetransform: "animation",
  animatemotion: "animation",
  set: "animation",
};

// Presentation attributes the renderer understands, and which of them children inherit.
const INHERITED = ["fill", "fill-rule", "fill-opacity", "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset", "clip-rule", "color"];
const OWN = ["opacity", "transform", "clip-path", "stop-color", "stop-opacity", "offset", "d", "x", "y", "width", "height", "rx", "ry", "cx", "cy", "r", "x1", "y1", "x2", "y2", "points", "fx", "fy", "gradienttransform", "gradientunits", "id", "viewbox", "preserveaspectratio"];
const KNOWN = new Set([...INHERITED, ...OWN]);

const CAMEL = { viewbox: "viewBox", gradienttransform: "gradientTransform", gradientunits: "gradientUnits", preserveaspectratio: "preserveAspectRatio" };
const camel = (name) => CAMEL[name] ?? name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

/** The declarations of an inline style attribute or a CSS rule body. */
function declarations(text) {
  const out = {};
  for (const part of String(text ?? "").split(";")) {
    const at = part.indexOf(":");
    if (at < 0) continue;
    const key = part.slice(0, at).trim().toLowerCase();
    const value = part.slice(at + 1).replace(/!important/i, "").trim();
    if (key && value) out[key] = value;
  }
  return out;
}

/**
 * The top-level rules of every <style> block, for simple selectors only — .class, tag,
 * tag.class. At-rules (@media, @keyframes) are skipped whole: a print logo has no colour
 * scheme and no motion, so the base rule is the one that holds.
 */
export function styleRules(tree) {
  const rules = [];
  const visit = (node) => {
    if (node.name === "style") collectRules(node.text, rules);
    for (const child of node.children) visit(child);
  };
  visit(tree);
  return rules;
}

function collectRules(css, rules) {
  const text = String(css).replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) break;
    const selector = text.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth > 0) {
      if (text[j] === "{") depth += 1;
      else if (text[j] === "}") depth -= 1;
      j += 1;
    }
    const body = text.slice(open + 1, j - 1);
    i = j;
    if (selector.startsWith("@")) continue;
    for (const one of selector.split(",")) {
      const sel = one.trim();
      const m = /^([a-z][a-z0-9-]*)?((?:\.[\w-]+)*)$/i.exec(sel);
      if (!m || sel === "") continue;
      rules.push({ tag: m[1]?.toLowerCase() ?? null, classes: m[2] ? m[2].split(".").filter(Boolean) : [], decls: declarations(body) });
    }
  }
}

function matches(rule, node) {
  if (rule.tag && rule.tag !== node.name) return false;
  if (rule.classes.length === 0) return Boolean(rule.tag);
  const own = String(node.attrs.class ?? "").split(/\s+/).filter(Boolean);
  return rule.classes.every((c) => own.includes(c));
}

/** Presentation attributes, then CSS rules, then the inline style: the cascade, in that order. */
function cascaded(node, rules) {
  const out = {};
  for (const [k, v] of Object.entries(node.attrs)) if (KNOWN.has(k)) out[k] = v;
  for (const rule of rules) if (matches(rule, node)) Object.assign(out, pick(rule.decls));
  Object.assign(out, pick(declarations(node.attrs.style)));
  return out;
}

function pick(decls) {
  const out = {};
  for (const [k, v] of Object.entries(decls)) if (KNOWN.has(k)) out[k] = v;
  return out;
}

function byId(tree) {
  const map = new Map();
  const visit = (node) => {
    if (node.attrs?.id) map.set(node.attrs.id, node);
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return map;
}

const numbers = (text) => String(text ?? "").trim().split(/[\s,]+/).filter((s) => s !== "").map(Number).filter((n) => Number.isFinite(n));

function readLength(value) {
  if (value === undefined || value === null || value === "") return null;
  const m = /^\s*([\d.]+)\s*(px|pt)?\s*$/i.exec(String(value));
  return m ? Number(m[1]) : null;
}

/**
 * Read one logo. Returns the drawable tree (react-pdf primitive names, resolved props, no CSS
 * left), its view box, and the problems that make it undrawable. A tree with problems is still
 * returned so the brand sheet can show what is there.
 *
 * @returns {{ ok: boolean, problems: string[], viewBox: number[]|null, width: number|null,
 *             height: number|null, tree: object|null, colors: string[] }}
 */
export function readSvg(source) {
  let doc;
  try {
    doc = parseXml(source);
  } catch (err) {
    return { ok: false, problems: [`not well-formed: ${err.message}`], viewBox: null, width: null, height: null, tree: null, colors: [] };
  }
  const svg = doc.children.find((c) => c.name === "svg");
  if (!svg) {
    return { ok: false, problems: ["no <svg> root element"], viewBox: null, width: null, height: null, tree: null, colors: [] };
  }

  const problems = new Set();
  const rules = styleRules(svg);
  const ids = byId(svg);
  const colors = new Set();
  let shapes = 0;

  let viewBox = numbers(svg.attrs.viewbox);
  const width = readLength(svg.attrs.width);
  const height = readLength(svg.attrs.height);
  if (viewBox.length !== 4) viewBox = width && height ? [0, 0, width, height] : null;
  if (!viewBox) problems.add("no viewBox and no width/height, so it cannot be sized");
  else if (viewBox[2] <= 0 || viewBox[3] <= 0) problems.add("an empty viewBox");

  // `drawn` is false inside <defs>: what lives there is drawn only through a reference — a
  // gradient, a clip path, or a <use> (resolved above by id) — so it is neither counted nor listed.
  const convert = (node, inherited, depth, drawn = true) => {
    if (depth > 64) {
      problems.add("nesting deeper than 64 levels");
      return null;
    }
    if (REFUSED[node.name]) {
      problems.add(REFUSED[node.name]);
      return null;
    }
    for (const [k, v] of Object.entries(node.attrs)) {
      if ((k === "href" || k === "xlink:href") && !String(v).startsWith("#")) problems.add(`a link to ${v}`);
      if (k.startsWith("on")) problems.add(`an event handler (${k})`);
      if ((k === "mask" || k === "filter") && v && v !== "none") problems.add(REFUSED[k]);
    }

    if (node.name === "use") {
      const ref = String(node.attrs.href ?? node.attrs["xlink:href"] ?? "").replace(/^#/, "");
      const target = ids.get(ref);
      if (!target || target === node) {
        problems.add(`a <use> whose target #${ref} is not in the file`);
        return null;
      }
      const dx = Number(node.attrs.x ?? 0) || 0;
      const dy = Number(node.attrs.y ?? 0) || 0;
      const transform = [node.attrs.transform, dx || dy ? `translate(${dx} ${dy})` : null].filter(Boolean).join(" ");
      const attrs = { ...node.attrs };
      for (const key of ["href", "xlink:href", "x", "y", "transform"]) delete attrs[key];
      if (transform) attrs.transform = transform;
      const inner = target.name === "symbol" ? { ...target, name: "g", attrs: { ...target.attrs, id: undefined } } : target;
      return convert({ name: "g", attrs, children: [inner], text: "" }, inherited, depth + 1, drawn);
    }
    if (SKIPPED.has(node.name)) return null;
    const tag = PRIMITIVE[node.name];
    if (!tag) {
      problems.add(`an element the PDF renderer does not draw (<${node.name}>)`);
      return null;
    }

    const own = cascaded(node, rules);
    const scope = { ...inherited };
    for (const key of INHERITED) if (own[key] !== undefined) scope[key] = own[key];

    const props = {};
    for (const [k, v] of Object.entries(own)) {
      if (INHERITED.includes(k) || v === undefined) continue;
      if (k === "id" && !KEEPS_ID.has(node.name)) continue;
      props[camel(k)] = v;
    }
    if (SHAPES.has(node.name)) {
      if (drawn) shapes += 1;
      let fill = scope.fill ?? "#000000";
      if (fill === "currentColor" && scope.color && scope.color !== "currentColor") fill = scope.color;
      props.fill = fill;
      for (const key of INHERITED) {
        if (key === "fill" || key === "color") continue;
        if (scope[key] !== undefined) props[camel(key)] = scope[key];
      }
      if (props.stroke === "currentColor" && scope.color && scope.color !== "currentColor") props.stroke = scope.color;
      for (const paint of drawn ? [props.fill, props.stroke] : []) {
        if (paint && paint !== "none" && !String(paint).startsWith("url(") && paint !== "currentColor") colors.add(String(paint).toUpperCase());
      }
    }
    if (node.name === "stop" && own["stop-color"]) colors.add(String(own["stop-color"]).toUpperCase());

    const inDefs = node.name === "defs";
    const children = [];
    for (const child of node.children) {
      // A <defs> keeps only what react-pdf can reference: gradients and clip paths.
      if (inDefs && !KEEPS_ID.has(child.name)) continue;
      const c = convert(child, scope, depth + 1, drawn && !inDefs && node.name !== "clippath");
      if (c) children.push(c);
    }
    return { tag, props, children };
  };

  const tree = convert(svg, { fill: "#000000" }, 0);
  if (tree) {
    for (const key of ["width", "height", "x", "y"]) delete tree.props[key];
    if (viewBox) tree.props.viewBox = viewBox.join(" ");
  }
  if (shapes === 0) problems.add("nothing to draw: no path, rect, circle, ellipse, line or polygon");

  return {
    ok: problems.size === 0,
    problems: [...problems],
    viewBox,
    width: viewBox ? viewBox[2] : null,
    height: viewBox ? viewBox[3] : null,
    tree,
    colors: [...colors].sort(),
  };
}

/**
 * The tree with every paint replaced: currentColor by current, and — when mono is given —
 * every fill and stroke that is not "none" by that one colour (a logo on a photo, or in one ink).
 */
export function repaint(tree, { current = "#000000", mono = null } = {}) {
  if (!tree) return null;
  const paint = (value) => {
    if (value === undefined || value === null || value === "none") return value;
    if (mono && !String(value).startsWith("url(")) return mono;
    return value === "currentColor" ? current : value;
  };
  const visit = (node) => {
    const props = { ...node.props };
    for (const key of ["fill", "stroke", "stopColor"]) if (key in props) props[key] = paint(props[key]);
    return { tag: node.tag, props, children: node.children.map(visit) };
  };
  return visit(tree);
}
