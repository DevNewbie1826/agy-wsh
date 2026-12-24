const MAX_LINE_FRAGMENT_CHARS = 65_536;
const SEARCH_STEP_CHARS = 8_192;
const SEARCH_CONTEXT_CHARS = 256;
const MAX_FALSE_ENDS = 10;
const CUT_STEP_CHARS = 16_384;
const MATCH_LEAD_CHARS = 200;

function toWellFormedString(value) {
  return typeof value.toWellFormed === "function" ? value.toWellFormed() : value;
}

/** Where a stream is with respect to ANSI/terminal escape codes. */
function nextEscapeState(state, code) {
  if (state !== "text" && (code === 0x18 || code === 0x1a)) return "text";
  switch (state) {
    case "text":
      if (code === 0x1b) return "escape";
      if (code === 0x9b) return "csi";
      if (code === 0x9d) return "osc";
      return code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f ? "string" : undefined;
    case "escape":
      if (code === 0x5b) return "csi";
      if (code === 0x5d) return "osc";
      if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) return "string";
      if (code >= 0x20 && code <= 0x2f) return "escape-rest";
      return (code >= 0x30 && code <= 0x7e) || code === 0x9c ? "text" : nextEscapeState("text", code);
    case "escape-rest":
      return code === 0x1b ? "escape" : "text";
    case "csi":
      if (code === 0x1b) return "escape";
      return (code >= 0x40 && code <= 0x7e) || code === 0x9c ? "text" : "csi";
    case "osc":
      if (code === 0x1b) return "osc-escape";
      return code === 0x07 || code === 0x9c ? "text" : "osc";
    case "string":
      if (code === 0x1b) return "string-escape";
      return code === 0x9c ? "text" : "string";
    case "osc-escape":
    case "string-escape":
      return code === 0x5c ? "text" : nextEscapeState("escape", code);
    default:
      return "text";
  }
}

export class EscapeStripper {
  #state = "text";

  reset() {
    this.#state = "text";
  }

  strip(chunk) {
    if (this.#state === "text" && !/[\x1b\x80-\x9f]/.test(chunk)) return chunk;
    let text = "";
    let from = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      const wasText = this.#state === "text";
      const next = nextEscapeState(this.#state, chunk.charCodeAt(index));
      if (next === undefined && !wasText) from = index;
      if (next !== undefined && wasText) text += chunk.slice(from, index);
      if (next === "text") from = index + 1;
      this.#state = next ?? "text";
    }
    return this.#state === "text" ? text + chunk.slice(from) : text;
  }
}

export function sanitizeTerminalText(text) {
  const stripper = new EscapeStripper();
  const stripped = stripper.strip(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return toWellFormedString(stripped.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ""));
}

export function monitorLineText(line) {
  return typeof line === "string" ? line : line.text;
}

function characterStart(text, at) {
  return /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(Math.max(0, at - 1), at + 1)) ? at - 1 : at;
}

export function showMonitorLine(line, maxChars = Number.POSITIVE_INFINITY) {
  const text = monitorLineText(line);
  const missing = typeof line === "string" ? 0 : line.missing;
  const total = (typeof line === "string" ? undefined : line.total) ?? missing + text.length;
  if (total === text.length && total <= maxChars) return text;
  const mark = (shown) => ` [line cut: characters ${missing + 1} to ${missing + shown} of ${total} shown]`;
  const shown = characterStart(text, Math.min(text.length, Math.max(0, maxChars - mark(text.length).length)));
  return `${text.slice(0, shown)}${mark(shown)}`;
}

const PRINTABLE = String.fromCharCode(...Array.from({ length: 95 }, (_, index) => index + 0x20));
const CONTINUATIONS = [`x${PRINTABLE}`, ` ${PRINTABLE}`];

function findMatch(filter, text, from, to, endsLine) {
  const search = new RegExp(filter.source, `${filter.flags.replace(/[gy]/g, "")}g`);
  const atStart = new RegExp(filter.source, `${filter.flags.replace(/[gy]/g, "")}y`);
  search.lastIndex = from;
  for (let tries = 0; tries < MAX_FALSE_ENDS; tries += 1) {
    const start = search.exec(text)?.index;
    if (start === undefined || start >= to) return undefined;
    const holds = (following) => {
      atStart.lastIndex = start;
      return atStart.test(text + following);
    };
    if (endsLine || CONTINUATIONS.every(holds)) return start;
    search.lastIndex = characterStart(text, start + 1) === start ? start + 2 : start + 1;
  }
  return undefined;
}

/**
 * Splits streamed stdout/stderr chunks into sanitized lines matching wsh's LineSplitter.
 */
export class LineSplitter {
  #escapes = new EscapeStripper();
  #heldReturn = "";
  #tail = "";
  #missing = 0;
  #unsearched = "";
  #searchFrom = 0;
  #lead = 0;
  #match = undefined;
  #filter;

  constructor(filter) {
    this.#filter = filter;
  }

  #endLine() {
    const text = toWellFormedString(this.#tail);
    const missing = this.#missing;
    if (missing > 0) this.#search(text, true);
    const match = this.#match;
    this.#escapes.reset();
    this.#tail = "";
    this.#missing = 0;
    this.#unsearched = "";
    this.#searchFrom = 0;
    this.#lead = 0;
    this.#match = undefined;
    if (missing === 0) return { line: text };
    return {
      line: { text, missing },
      ...(match ? { match: { ...match, total: missing + text.length } } : {}),
    };
  }

  #search(added, endsLine) {
    if (!this.#filter || this.#match) return;
    this.#unsearched += added;
    while (this.#searchFrom < this.#missing) {
      const lead = this.#lead;
      const size = lead + 2 * SEARCH_STEP_CHARS + SEARCH_CONTEXT_CHARS;
      if (!endsLine && this.#unsearched.length < size) return;
      const windowText = this.#unsearched.slice(0, characterStart(this.#unsearched, size));
      const stepEnd = characterStart(windowText, lead + SEARCH_STEP_CHARS);
      const found = findMatch(
        this.#filter,
        windowText,
        lead,
        stepEnd,
        endsLine && windowText.length === this.#unsearched.length,
      );
      if (found !== undefined) {
        const start = characterStart(windowText, Math.max(0, found - MATCH_LEAD_CHARS));
        this.#match = { text: windowText.slice(start), missing: this.#searchFrom - lead + start };
        this.#unsearched = "";
        return;
      }
      const contextStart = characterStart(windowText, Math.max(0, stepEnd - SEARCH_CONTEXT_CHARS));
      this.#searchFrom += stepEnd - lead;
      this.#lead = stepEnd - contextStart;
      this.#unsearched = this.#unsearched.slice(contextStart);
    }
  }

  #add(raw) {
    this.#tail += this.#escapes.strip(raw).replace(/\r/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  }

  append(chunk) {
    if (chunk.length === 0) return [];
    const lines = [];
    let remaining = this.#heldReturn + chunk;
    for (;;) {
      const nl = remaining.indexOf("\n");
      if (nl < 0) break;
      this.#add(remaining.slice(0, remaining[nl - 1] === "\r" ? nl - 1 : nl));
      lines.push(this.#endLine());
      remaining = remaining.slice(nl + 1);
    }
    this.#heldReturn = remaining.endsWith("\r") ? "\r" : "";
    this.#add(this.#heldReturn ? remaining.slice(0, -1) : remaining);
    if (this.#tail.length > MAX_LINE_FRAGMENT_CHARS + CUT_STEP_CHARS) {
      const cut = characterStart(this.#tail, this.#tail.length - MAX_LINE_FRAGMENT_CHARS);
      this.#missing += cut;
      this.#search(toWellFormedString(this.#tail.slice(0, cut)), false);
      this.#tail = this.#tail.slice(cut);
    }
    return lines;
  }

  flush() {
    this.#heldReturn = "";
    this.#escapes.reset();
    if (this.#tail.length === 0) return [];
    const split = this.#endLine();
    return split.line === "" ? [] : [split];
  }
}
