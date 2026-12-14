export type TerminalKey =
  | "up"
  | "down"
  | "left"
  | "right"
  | "tab"
  | "backtab"
  | "enter"
  | "ctrl-s"
  | "escape"
  | "backspace"
  | "delete"
  | "pageup"
  | "pagedown"
  | "home"
  | "end";

export type TerminalEvent =
  | { kind: "key"; key: TerminalKey }
  | { kind: "char"; text: string }
  | { kind: "paste"; text: string }
  | { kind: "noop" };

const tiCsiKeys: Readonly<Record<string, TerminalKey>> = {
  "\x1b[115;5u": "ctrl-s",
  "\x1b[115;5:1u": "ctrl-s",
  "\x1b[27;5;115~": "ctrl-s",
  "\x1b[A": "up",
  "\x1b[B": "down",
  "\x1b[C": "right",
  "\x1b[D": "left",
  "\x1b[Z": "backtab",
  "\x1b[1;2Z": "backtab",
  "\x1b[27u": "escape",
  "\x1b[3~": "delete",
  "\x1b[5~": "pageup",
  "\x1b[6~": "pagedown",
  "\x1b[H": "home",
  "\x1b[1~": "home",
  "\x1b[F": "end",
  "\x1b[4~": "end",
};
const tiSs3Keys: Readonly<Record<string, TerminalKey>> = {
  "\x1bOA": "up",
  "\x1bOB": "down",
  "\x1bOC": "right",
  "\x1bOD": "left",
  "\x1bOH": "home",
  "\x1bOF": "end",
};

const tiIsControl = (code: number) => code < 0x20 || code === 0x7f;

/** Stateful terminal input parser handling CSI/SS3/CSI-u, coalesced chunks, and split bracketed paste. */
export function createTerminalInputParser(): (data: string) => TerminalEvent[] {
  let inPaste = false;
  let pasteBuffer = "";
  return (data: string): TerminalEvent[] => {
    const events: TerminalEvent[] = [];
    let i = 0;
    while (i < data.length) {
      if (inPaste) {
        const end = data.indexOf("\x1b[201~", i);
        if (end === -1) {
          pasteBuffer += data.slice(i);
          break;
        }
        pasteBuffer += data.slice(i, end);
        events.push({ kind: "paste", text: pasteBuffer });
        pasteBuffer = "";
        inPaste = false;
        i = end + 6;
        continue;
      }
      const ch = data[i];
      if (ch === "\x1b") {
        if (i === data.length - 1) {
          events.push({ kind: "key", key: "escape" });
          i++;
          continue;
        }
        const next = data[i + 1];
        if (next === "[") {
          if (data.startsWith("\x1b[200~", i)) {
            inPaste = true;
            pasteBuffer = "";
            i += 6;
            continue;
          }
          if (data.startsWith("\x1b[201~", i)) {
            events.push({ kind: "noop" });
            i += 6;
            continue;
          }
          let j = i + 2;
          while (j < data.length) {
            const c = data.charCodeAt(j);
            if (c >= 0x40 && c <= 0x7e) break;
            if (c < 0x20 || c > 0x3f) {
              j = data.length;
              break;
            }
            j++;
          }
          if (j < data.length) {
            const seq = data.slice(i, j + 1);
            const mapped = tiCsiKeys[seq];
            events.push(mapped ? { kind: "key", key: mapped } : { kind: "noop" });
            i = j + 1;
          } else {
            events.push({ kind: "noop" });
            i = data.length;
          }
          continue;
        }
        if (next === "O") {
          if (i + 2 < data.length) {
            const seq = data.slice(i, i + 3);
            const mapped = tiSs3Keys[seq];
            events.push(mapped ? { kind: "key", key: mapped } : { kind: "noop" });
            i += 3;
          } else {
            events.push({ kind: "noop" });
            i = data.length;
          }
          continue;
        }
        if (next === "]") {
          let j = i + 2;
          while (j < data.length) {
            if (data[j] === "\x07") {
              j++;
              break;
            }
            if (data[j] === "\x1b" && data[j + 1] === "\\") {
              j += 2;
              break;
            }
            j++;
          }
          events.push({ kind: "noop" });
          i = j;
          continue;
        }
        // Alt+key or unknown escape prefix: never treat as Escape or raw shortcut.
        const cp = data.codePointAt(i + 1);
        i += 1 + (cp !== undefined && cp > 0xffff ? 2 : 1);
        events.push({ kind: "noop" });
        continue;
      }
      if (ch === "\x13") {
        events.push({ kind: "key", key: "ctrl-s" });
        i++;
        continue;
      }
      if (ch === "\t") {
        events.push({ kind: "key", key: "tab" });
        i++;
        continue;
      }
      if (ch === "\r") {
        events.push({ kind: "key", key: "enter" });
        i += data[i + 1] === "\n" ? 2 : 1;
        continue;
      }
      if (ch === "\n") {
        events.push({ kind: "key", key: "enter" });
        i++;
        continue;
      }
      if (ch === "\x7f" || ch === "\b") {
        events.push({ kind: "key", key: "backspace" });
        i++;
        continue;
      }
      if (tiIsControl(ch.charCodeAt(0))) {
        events.push({ kind: "noop" });
        i++;
        continue;
      }
      let j = i;
      while (j < data.length && !tiIsControl(data.charCodeAt(j))) j++;
      const run = data.slice(i, j);
      const chars = Array.from(run);
      events.push(chars.length === 1 ? { kind: "char", text: chars[0] } : { kind: "paste", text: run });
      i = j;
    }
    return events;
  };
}

export function tokenizeTerminalInput(data: string): TerminalEvent[] {
  return createTerminalInputParser()(data);
}

function tiCodePointWidth(cp: number): number {
  if (
    cp === 0x200d ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  )
    return 0;
  if (
    cp >= 0x1f000 ||
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6)
  )
    return 2;
  return 1;
}

export function visibleTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += tiCodePointWidth(ch.codePointAt(0)!);
  return width;
}

export function clipConfigText(text: string, width: number): string {
  if (width <= 0) return "";
  if (visibleTextWidth(text) <= width) return text;
  if (width === 1) {
    for (const ch of text) return tiCodePointWidth(ch.codePointAt(0)!) <= 1 ? ch : "…";
    return "";
  }
  const budget = width - 1;
  let out = "",
    used = 0;
  for (const ch of text) {
    const w = tiCodePointWidth(ch.codePointAt(0)!);
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

export function padConfigText(text: string, width: number): string {
  const pad = width - visibleTextWidth(text);
  return pad > 0 ? `${text}${" ".repeat(pad)}` : text;
}

/** Wraps all text across explicit newlines with no truncation cap. */
export function wrapConfigLines(text: string, width: number): string[] {
  const limit = Math.max(1, width);
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (!paragraph) {
      out.push("");
      continue;
    }
    let line = "",
      lineWidth = 0;
    const words = paragraph.split(/(\s+)/);
    for (const token of words) {
      if (!token) continue;
      const isSpace = /^\s+$/.test(token);
      if (isSpace && !line) continue;
      const tw = visibleTextWidth(token);
      if (lineWidth + tw <= limit) {
        line += token;
        lineWidth += tw;
        continue;
      }
      if (line.trimEnd()) {
        out.push(line.trimEnd());
        line = "";
        lineWidth = 0;
      }
      if (isSpace) continue;
      if (tw <= limit) {
        line = token;
        lineWidth = tw;
      } else {
        for (const ch of token) {
          const cw = tiCodePointWidth(ch.codePointAt(0)!);
          if (lineWidth + cw > limit && line) {
            out.push(line);
            line = ch;
            lineWidth = cw;
          } else {
            line += ch;
            lineWidth += cw;
          }
        }
      }
    }
    if (line.trimEnd()) out.push(line.trimEnd());
  }
  return out;
}

export function wrapConfigText(text: string, width: number, limit: number): string[] {
  if (!text || limit <= 0) return [];
  const all = wrapConfigLines(text, width);
  if (all.length <= limit) return all;
  const kept = all.slice(0, limit - 1);
  kept.push(clipConfigText(all.slice(limit - 1).join(" "), Math.max(1, width)));
  return kept;
}

/** Section tabs: the active section always shows; neighbours join while they fit, and ‹ › mark hidden ones. */
export function configSectionStrip(names: readonly string[], active: number, width: number): string {
  if (!names.length) return "";
  const span = (first: number, last: number) =>
    `${first > 0 ? "‹ " : ""}${names
      .slice(first, last + 1)
      .map((name, k) => (first + k === active ? `[${name}]` : name))
      .join("  /  ")}${last < names.length - 1 ? " ›" : ""}`;
  let from = active,
    to = active;
  for (let grew = true; grew;) {
    grew = false;
    if (from > 0 && visibleTextWidth(span(from - 1, to)) <= width) {
      from--;
      grew = true;
    }
    if (to < names.length - 1 && visibleTextWidth(span(from, to + 1)) <= width) {
      to++;
      grew = true;
    }
  }
  return clipConfigText(span(from, to), width);
}
