import * as NodeOS from "node:os";

const executable = NodeOS.homedir() + "/.local/bin/browse";

const text = (v) => typeof v === "string" && !v.includes("\0") && v.isWellFormed();
const nonempty = (v) => text(v) && v.trim().length > 0;
const flag = (v) => typeof v === "boolean";
const coordinate = (v) => Number.isFinite(v) && Math.abs(v) <= 1_000_000;
const integer = (min, max) => (v) => Number.isInteger(v) && min <= v && v <= max;
const oneOf =
  (...values) =>
  (v) =>
    values.includes(v);
const list = (check) => (v) =>
  Array.isArray(v) && v.length > 0 && v.length <= 100 && v.every(check);
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const slug = (v) => text(v) && /^[a-z][a-z0-9-]{0,63}$/.test(v);
const tab = (v) =>
  slug(v) ||
  (Number.isSafeInteger(v) && v >= 0) ||
  (text(v) && /^[0-9]{1,19}$/.test(v) && BigInt(v) <= 9223372036854775807n);
const ref = (v) => text(v) && /^@?(?:f\d+)?[ae]\d+$/.test(v);

function webUrl(v) {
  if (v === "about:blank") return true;
  if (!text(v) || !/^https?:\/\//i.test(v) || /[\s\\\p{Cc}]/u.test(v)) return false;
  const url = URL.parse(v);
  return !!url && !url.username && !url.password;
}

// Keep the raw suffix, including empty query/fragment delimiters and escaped separators.
function localApp(value, command) {
  const match =
    /^http:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d+))?([/?#].*)?$/i.exec(value);
  if (!match) return;
  const port = Number(match[1] ?? 80);
  if (!port || port > 65535) return;
  return { port, navigate: (origin) => command(origin + (match[2] ?? "/")) };
}

export function openEdgeRequest(url) {
  if (!webUrl(url)) return;
  return localApp(url, (resolved) => [executable, "navigate", resolved, "--keepVisible"]);
}

function pageRequest(name, values) {
  const command = (args) => [executable, name, "--json", JSON.stringify(args)];
  if ((name === "navigate" || name === "tabs") && values.url) {
    const { hostname } = new URL(values.url);
    // Unsupported loopback spellings and HTTPS must never fall through to Mac localhost.
    if (
      /^(?:localhost\.?|127\.[\d.]+|0\.0\.0\.0|\[::(?:1|ffff:7f[\da-f]{2}:[\da-f]+)?\])$/.test(
        hostname,
      )
    )
      return localApp(values.url, (url) => command({ ...values, url }));
  }
  return { args: command(values) };
}

const target = { ref, selector: nonempty };
const field = { ...target, value: text, checked: flag };
const hasTarget = (v) => Object.hasOwn(v, "ref") !== Object.hasOwn(v, "selector");
const hasField = (v) => hasTarget(v) && Object.hasOwn(v, "value") !== Object.hasOwn(v, "checked");
const fields = list(
  (v) =>
    record(v) &&
    hasField(v) &&
    Object.entries(v).every(([key, value]) => Object.hasOwn(field, key) && field[key](value)),
);
const timeout = integer(0, 120_000);
const page = { tab, timeout };
const input = { ...page, ...target, frame: nonempty };
const pointer = { ...input, x: coordinate, y: coordinate, force: flag };
const opening = { url: webUrl, group: nonempty, readOnly: flag, keepVisible: flag, keepOpen: flag };
const load = ["load", "domcontentloaded", "commit", "settle"];

// The Rust CLI accepts unrecognized JSON keys. Rebuild a single tool call here even for
// positionals, so neither a value nor an option alias can become a CLI directive on the Mac.
const tools = {
  tabs: { ...opening, action: oneOf("list", "new", "close"), id: slug, tab },
  navigate: {
    ...page,
    ...opening,
    action: oneOf("goto", "back", "forward", "reload"),
    waitUntil: oneOf(...load, "none"),
    ignoreCache: flag,
  },
  snapshot: {
    ...page,
    within: nonempty,
    interactive: flag,
    compact: flag,
    find: text,
    context: integer(0, 10),
    diff: flag,
    delta: flag,
    depth: integer(1, 16),
    maxItems: integer(1, 200),
    frames: flag,
    mode: oneOf("compact", "aria"),
  },
  click: {
    ...pointer,
    button: oneOf("left", "right", "middle"),
    clickCount: integer(1, 3),
    modifiers: list(oneOf("Shift", "Control", "Alt", "Meta", "ControlOrMeta")),
  },
  fill: { ...input, ...field, fields, submit: flag, force: flag },
  type: { ...input, text, delay: integer(0, 2000), submit: flag },
  press: { ...input, key: (v) => nonempty(v) || list(nonempty)(v), count: integer(1, 100) },
  select: {
    ...input,
    values: (v) => text(v) || list((n) => text(n) || Number.isSafeInteger(n))(v),
    by: oneOf("valueOrLabel", "value", "label", "index"),
  },
  hover: pointer,
  drag: { ...page, from: nonempty, to: nonempty, steps: integer(1, 100), force: flag },
  scroll: {
    ...page,
    ...target,
    deltaX: coordinate,
    deltaY: coordinate,
    to: oneOf("top", "bottom", "left", "right"),
  },
  wait_for: {
    ...page,
    ...target,
    text,
    textGone: text,
    exact: flag,
    url: text,
    urlRegex: text,
    state: oneOf("visible", "hidden", "attached", "detached"),
    load: oneOf(...load),
    ms: timeout,
  },
  dialog: { tab, action: oneOf("status", "accept", "dismiss"), promptText: text },
  handoff: { tab, message: nonempty, timeoutSeconds: integer(1, 900) },
};

const positional = {
  tabs: ["url"],
  navigate: ["url"],
  snapshot: ["within"],
  click: ["selector"],
  fill: ["value"],
  type: ["text"],
  press: ["key"],
  select: ["values"],
  hover: ["selector"],
  drag: ["from", "to"],
  scroll: ["to"],
  wait_for: ["text"],
  handoff: ["message"],
};

function complete(name, values) {
  const { action, tab, url } = values;
  if (name === "tabs") {
    if (action === "close") return tab !== undefined && Object.keys(values).length === 2;
    if (action === "new") return tab === undefined;
    return Object.keys(values).every((key) => key === "action" || key === "group");
  }
  if (name === "navigate") {
    if (tab !== undefined && Object.keys(opening).some((key) => key !== "url" && key in values))
      return false;
    return !action || action === "goto" ? !!url : tab !== undefined && !url;
  }
  if (tab === undefined || (values.ref && values.selector) || (values.frame && !values.selector))
    return false;
  switch (name) {
    case "snapshot":
      return true;
    case "click":
    case "hover":
      return hasTarget(values)
        ? values.x === undefined && values.y === undefined
        : values.x !== undefined && values.y !== undefined;
    case "fill":
      return values.fields ? !Object.keys(field).some((key) => key in values) : hasField(values);
    case "select":
      return hasTarget(values) && values.values !== undefined;
    case "type":
      return values.text !== undefined;
    case "press":
      return values.key !== undefined;
    case "drag":
      return !!values.from && !!values.to;
    case "scroll":
      return hasTarget(values) || !!(values.deltaX || values.deltaY || values.to);
    case "wait_for":
      return (
        hasTarget(values) ||
        ["text", "textGone", "url", "urlRegex", "load", "ms"].some((key) => key in values)
      );
    case "dialog":
      return values.promptText === undefined || action === "accept";
    case "handoff":
      return !!values.message;
    default:
      return false;
  }
}

function parse(name, args) {
  const schema = tools[name];
  const values = Object.create(null);
  const positionals = [];
  function set(key, value, raw = false) {
    if (!Object.hasOwn(schema, key) || key in values) return false;
    const check = schema[key];
    if (raw && (!check(value) || (["key", "values"].includes(key) && value.startsWith("["))))
      value = JSON.parse(value);
    if (!check(value)) return false;
    values[key] = value;
    return true;
  }
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (!word.startsWith("-")) {
      positionals.push(word);
      continue;
    }
    const match = /^--(no-)?([a-zA-Z][a-zA-Z0-9_-]*)(?:=(.*))?$/s.exec(word);
    if (!match) return;
    const [, negate, spelling, inline] = match;
    const key = spelling.replace(/[-_]([a-z])/g, (_, c) => c.toUpperCase());
    if (negate) {
      if (inline !== undefined || schema[key] !== flag || !set(key, false)) return;
    } else if (
      schema[key] === flag &&
      inline === undefined &&
      !["true", "false"].includes(args[i + 1])
    ) {
      if (!set(key, true)) return;
    } else {
      const raw = inline ?? args[++i];
      if (raw === undefined || (inline === undefined && raw.startsWith("--"))) return;
      if (key === "json") {
        const json = JSON.parse(raw);
        if (!record(json) || !Object.entries(json).every(([k, v]) => set(k, v))) return;
      } else if (!set(key, raw, true)) return;
    }
  }
  for (const word of positionals) {
    if (schema.ref && ref(word) && !values.ref && !values.selector) values.ref = word;
    else if (schema.action?.(word) && !values.action) values.action = word;
    else if (name !== "tabs" && name !== "navigate" && values.tab === undefined) {
      if (!set("tab", word)) return;
    } else {
      const key = positional[name]?.find((k) => !(k in values));
      if (!key || !set(key, word, true)) return;
    }
  }
  if (complete(name, values)) return values;
}

const help = `Use Agent Edge through an authenticated T3 session.
  browse status [--json]
  browse tabs [list | new [URL] [--id name] | close --tab ID]
  browse navigate https://example.com
  browse snapshot --tab ID
  browse click e12 --tab ID
  browse fill e5 hello --tab ID
  browse fill --tab ID --fields '[{"ref":"e5","value":"hello"}]'
  browse tools
  browse <tool> --help

Tools
  ${Object.keys(tools).join("  ")}

Use HTTP(S) URLs and numeric or named tabs. Pass options with flags or --json '<object>'.
Text and JSON go to Linux stdout. Image and file operations are unavailable.
Authenticated sessions share the Agent Edge profile. Close only tabs you opened.
The browser-only allowlist works with Host Access off and grants no Mac shell.

Use browse navigate http://localhost:5173 --keepVisible or tabs new with your session app URL.
For a shareable Mac loopback link to that app, run t3-env edge PORT.
Use t3-env edge --list to see links and t3-env edge --close PORT to close one.
Stopping the session leaves no live app behind the link.
`;

export function browseRequest(args) {
  if (
    !Array.isArray(args) ||
    args.length > 64 ||
    !args.every(text) ||
    Buffer.byteLength(JSON.stringify(args)) > 65536
  )
    return;
  if (!args.length || (args.length === 1 && ["--help", "-h", "help", "tools"].includes(args[0])))
    return { help };
  if (args[0] === "status") {
    if (args.length === 1 || (args.length === 2 && args[1] === "--json"))
      return { args: [executable, ...args] };
    if (args.length === 2 && ["-h", "--help"].includes(args[1]))
      return { help: "browse status [--json]\n" };
    return;
  }
  let index = 0;
  while (/^--(?:tab|json)(?:=|$)/.test(args[index])) index += args[index].includes("=") ? 1 : 2;
  const name = args[index] === "wait-for" ? "wait_for" : args[index];
  if (!Object.hasOwn(tools, name)) return;
  if (!index && args.length === 2 && ["-h", "--help"].includes(args[1]))
    return {
      help: `browse ${name} [options] or --json '<object>'\n  --${Object.keys(tools[name]).join("  --")}\n`,
    };
  try {
    const values = parse(name, [...args.slice(0, index), ...args.slice(index + 1)]);
    if (values) return pageRequest(name, values);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}
