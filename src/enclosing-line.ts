/**
 * Enclosing function lookup by line number.
 *
 * `findEnclosingFunction` answers "which function/method/arrow body contains
 * line N?" with a single streaming lexical scan instead of a structural map.
 * That is deliberate: mapping a generated 100k-line JavaScript bundle with the
 * ts-morph mapper takes minutes and hundreds of MB, while this scan is linear
 * in the bytes it reads, skips strings/comments/regex/template literals, and
 * keeps only a brace stack.
 *
 * Scope: brace-delimited function bodies (JavaScript/TypeScript and other
 * C-like sources). Files without such bodies report `top-level`.
 */

export type EnclosingKind = "function" | "method" | "arrow";

export interface EnclosingFunctionRange {
  kind: EnclosingKind;
  name?: string;
  /** 1-based line where the declaration starts (signature line, not `{`). */
  startLine: number;
  /** 1-based line of the closing brace (or the last file line when unclosed). */
  endLine: number;
  /** 1-based line of the opening brace of the body. */
  bodyStartLine: number;
}

export type EnclosingLookupResult =
  | { found: true; range: EnclosingFunctionRange }
  | { found: false; reason: "top-level" | "scan-limit" };

/** Hard ceiling for a single lookup scan. Far above any real source file. */
export const ENCLOSING_MAX_SCAN_LINES = 2_000_000;

type FrameKind = "block" | EnclosingKind | "template-expr";

interface Frame {
  kind: FrameKind;
  startLine: number;
  bodyStartLine: number;
  name?: string;
}

interface Token {
  text: string;
  ident: boolean;
  line: number;
}

type LexMode = "code" | "block-comment" | "template" | "squote" | "dquote" | "regex";

const CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "with",
  "synchronized",
  "foreach",
  "using",
  "lock",
  "when",
]);

const FUNCTION_KEYWORDS = new Set(["function", "fn", "func", "fun", "def", "sub"]);

const DECL_KEYWORDS = new Set(["const", "let", "var"]);

const MODIFIER_KEYWORDS = new Set([
  "async",
  "export",
  "default",
  "static",
  "public",
  "private",
  "protected",
  "abstract",
  "declare",
  "readonly",
  "override",
  "get",
  "set",
]);

/** Tokens allowed between a parameter list `)` and the body `{` (return types). */
const TYPE_TAIL_PUNCT = new Set([":", "<", ">", "[", "]", "?", ".", ",", "|", "&", "*", "!", "->"]);

/** Previous significant token values after which `/` starts a regex literal. */
const REGEX_PRECEDERS = new Set([
  "(",
  "[",
  "{",
  "}",
  ",",
  "=",
  ":",
  ";",
  "!",
  "&",
  "|",
  "?",
  "+",
  "-",
  "*",
  "%",
  "~",
  "^",
  "<",
  ">",
  "=>",
  "->",
]);

const REGEX_KEYWORD_PRECEDERS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

const MAX_STATEMENT_TOKENS = 256;

/** Synthetic previous-token markers for literals, kept distinct from identifiers. */
const STRING_MARKER = "\u0000str";
const NUMBER_MARKER = "\u0000num";
const REGEX_MARKER = "\u0000regex";

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code === 35 // `#private` members
  );
}

function isIdentChar(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function regexAllowedAfter(prev: string | undefined): boolean {
  if (prev === undefined) return true;
  if (prev === STRING_MARKER || prev === NUMBER_MARKER || prev === REGEX_MARKER) return false;
  if (REGEX_PRECEDERS.has(prev)) return true;
  if (REGEX_KEYWORD_PRECEDERS.has(prev)) return true;
  return false;
}

function isTypeTail(token: Token): boolean {
  if (token.ident) return true;
  return TYPE_TAIL_PUNCT.has(token.text);
}

/** Walk back over declaration modifiers (`export`, `async`, `get`, `*`, ...). */
function declarationStartLine(tokens: Token[], anchorIdx: number): number {
  let start = tokens[anchorIdx]?.line ?? 1;
  for (let j = anchorIdx - 1; j >= 0; j--) {
    const token = tokens[j]!;
    if (token.ident && MODIFIER_KEYWORDS.has(token.text)) {
      start = Math.min(start, token.line);
      continue;
    }
    if (!token.ident && token.text === "*") {
      start = Math.min(start, token.line);
      continue;
    }
    break;
  }
  return start;
}

/**
 * Infer a name and declaration line for an anonymous function/arrow from the
 * assignment or property that introduces it (`const f = function () {}`,
 * `{ f: () => {} }`). `beforeIdx` points at the token just before the
 * parameters/`function` keyword.
 */
function inferAssignedName(
  tokens: Token[],
  beforeIdx: number,
): { name?: string; startLine?: number } {
  const marker = tokens[beforeIdx];
  if (!marker || marker.ident) return {};
  if (marker.text !== "=" && marker.text !== ":") return {};
  const nameToken = tokens[beforeIdx - 1];
  if (!nameToken || !nameToken.ident) return {};
  if (CONTROL_KEYWORDS.has(nameToken.text) || FUNCTION_KEYWORDS.has(nameToken.text)) return {};
  let startLine = nameToken.line;
  const keyword = tokens[beforeIdx - 2];
  if (marker.text === "=" && keyword && keyword.ident && DECL_KEYWORDS.has(keyword.text)) {
    startLine = keyword.line;
  }
  return { name: nameToken.text, startLine };
}

function classifyArrow(tokens: Token[], arrowIdx: number): { kind: EnclosingKind; name?: string; startLine: number } {
  const arrowLine = tokens[arrowIdx]!.line;
  let cursor = arrowIdx - 1;
  const prev = tokens[cursor];
  if (!prev) return { kind: "arrow", startLine: arrowLine };
  if (!prev.ident && prev.text === ")") {
    let depth = 0;
    let openIdx = -1;
    for (let j = cursor; j >= 0; j--) {
      const token = tokens[j]!;
      if (!token.ident && token.text === ")") depth++;
      else if (!token.ident && token.text === "(") {
        depth--;
        if (depth === 0) {
          openIdx = j;
          break;
        }
      }
    }
    cursor = openIdx - 1;
  } else if (prev.ident) {
    // single parameter without parentheses: `x => {`
    cursor -= 1;
  } else {
    return { kind: "arrow", startLine: arrowLine };
  }

  // `async (a) => {}`: the modifier sits between the assignment and params.
  if (cursor >= 0 && tokens[cursor]?.ident && tokens[cursor]?.text === "async") cursor -= 1;

  const inferred = inferAssignedName(tokens, cursor);
  if (inferred.name !== undefined || inferred.startLine !== undefined) {
    return {
      kind: "arrow",
      ...(inferred.name !== undefined ? { name: inferred.name } : {}),
      startLine: inferred.startLine ?? arrowLine,
    };
  }
  return { kind: "arrow", startLine: arrowLine };
}

function classifyParenBrace(
  tokens: Token[],
  closeIdx: number,
): { kind: EnclosingKind; name?: string; startLine: number } | null {
  let depth = 0;
  let openIdx = -1;
  for (let j = closeIdx; j >= 0; j--) {
    const token = tokens[j]!;
    if (!token.ident && token.text === ")") depth++;
    else if (!token.ident && token.text === "(") {
      depth--;
      if (depth === 0) {
        openIdx = j;
        break;
      }
    }
  }
  if (openIdx < 0) return null;

  let functionKeywordIdx = -1;
  for (let j = 0; j < openIdx; j++) {
    const token = tokens[j]!;
    if (!token.ident) continue;
    if (CONTROL_KEYWORDS.has(token.text)) return null;
    if (FUNCTION_KEYWORDS.has(token.text)) functionKeywordIdx = j;
  }

  const prev = tokens[openIdx - 1];
  if (!prev) return null;

  if (prev.ident) {
    if (FUNCTION_KEYWORDS.has(prev.text)) {
      // `function (a) {` — anonymous function expression/declaration
      const inferred = inferAssignedName(tokens, openIdx - 2);
      return {
        kind: "function",
        ...(inferred.name !== undefined ? { name: inferred.name } : {}),
        startLine: inferred.startLine ?? declarationStartLine(tokens, openIdx - 1),
      };
    }
    if (functionKeywordIdx >= 0) {
      return {
        kind: "function",
        name: prev.text,
        startLine: declarationStartLine(tokens, functionKeywordIdx),
      };
    }
    return {
      kind: "method",
      name: prev.text,
      startLine: declarationStartLine(tokens, openIdx - 1),
    };
  }

  // Computed methods `[sym](a) {` and similar callable openers without an
  // identifier immediately before `(`.
  if (prev.text === "*" || prev.text === "]" || prev.text === ">") {
    return { kind: "method", startLine: declarationStartLine(tokens, openIdx - 1) };
  }
  return null;
}

function classifyBrace(
  tokens: Token[],
): { kind: EnclosingKind; name?: string; startLine: number } | null {
  const lastIdx = tokens.length - 1;
  if (lastIdx < 0) return null;
  const last = tokens[lastIdx]!;
  if (!last.ident && last.text === "=>") return classifyArrow(tokens, lastIdx);

  let closeIdx = -1;
  for (let j = lastIdx; j >= 0; j--) {
    const token = tokens[j]!;
    if (!token.ident && token.text === ")") {
      closeIdx = j;
      break;
    }
    if (!isTypeTail(token)) return null;
  }
  if (closeIdx < 0) return null;
  return classifyParenBrace(tokens, closeIdx);
}

/**
 * Find the innermost brace-delimited function/method/arrow body containing
 * `targetLine` (1-based) in `allLines` (already split, no trailing newline
 * elements required).
 */
export function findEnclosingFunction(
  allLines: string[],
  targetLine: number,
  options: { maxScanLines?: number } = {},
): EnclosingLookupResult {
  const totalLines = allLines.length;
  const maxScanLines = Math.max(1, options.maxScanLines ?? ENCLOSING_MAX_SCAN_LINES);
  if (totalLines === 0 || targetLine < 1 || targetLine > totalLines) {
    return { found: false, reason: "top-level" };
  }
  if (targetLine > maxScanLines) return { found: false, reason: "scan-limit" };
  const scanLimit = Math.min(totalLines, maxScanLines);

  const frames: Frame[] = [];
  const ranges: EnclosingFunctionRange[] = [];
  const tokens: Token[] = [];
  let mode: LexMode = "code";
  let prevSignificant: string | undefined;

  const pushToken = (text: string, ident: boolean, line: number): void => {
    tokens.push({ text, ident, line });
    if (tokens.length > MAX_STATEMENT_TOKENS) tokens.shift();
  };

  for (let lineIdx = 0; lineIdx < scanLimit; lineIdx++) {
    const line = allLines[lineIdx] ?? "";
    const lineNo = lineIdx + 1;
    const len = line.length;
    let i = 0;

    while (i < len) {
      const code = line.charCodeAt(i);

      if (mode === "block-comment") {
        const end = line.indexOf("*/", i);
        if (end < 0) i = len;
        else {
          i = end + 2;
          mode = "code";
        }
        continue;
      }

      if (mode === "template") {
        const ch = line[i]!;
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === "`") {
          mode = "code";
          prevSignificant = STRING_MARKER;
          i++;
          continue;
        }
        if (ch === "$" && line[i + 1] === "{") {
          frames.push({ kind: "template-expr", startLine: lineNo, bodyStartLine: lineNo });
          mode = "code";
          tokens.length = 0;
          prevSignificant = "{";
          i += 2;
          continue;
        }
        i++;
        continue;
      }

      if (mode === "squote" || mode === "dquote") {
        const quote = mode === "squote" ? 39 : 34;
        if (code === 92) {
          i += 2;
          continue;
        }
        if (code === quote) {
          mode = "code";
          prevSignificant = STRING_MARKER;
          i++;
          continue;
        }
        i++;
        continue;
      }

      if (mode === "regex") {
        if (code === 92) {
          i += 2;
          continue;
        }
        if (code === 91) {
          // character class: `[` ... `]` never ends the literal
          i++;
          while (i < len) {
            const inner = line.charCodeAt(i);
            if (inner === 92) {
              i += 2;
              continue;
            }
            if (inner === 93) {
              i++;
              break;
            }
            i++;
          }
          continue;
        }
        if (code === 47) {
          i++;
          while (i < len && isIdentChar(line.charCodeAt(i))) i++;
          mode = "code";
          prevSignificant = REGEX_MARKER;
          continue;
        }
        i++;
        continue;
      }

      // ---- code mode ----
      const ch = line[i]!;

      if (code <= 32) {
        // whitespace never carries meaning for brace classification
        i++;
        continue;
      }

      if (code === 47) {
        // `/`
        const next = line[i + 1];
        if (next === "/") break; // line comment runs to end of line
        if (next === "*") {
          mode = "block-comment";
          i += 2;
          continue;
        }
        if (regexAllowedAfter(prevSignificant)) {
          mode = "regex";
          i++;
          continue;
        }
        pushToken("/", false, lineNo);
        prevSignificant = "/";
        i++;
        continue;
      }

      if (code === 39) {
        mode = "squote";
        pushToken("'", false, lineNo);
        i++;
        continue;
      }
      if (code === 34) {
        mode = "dquote";
        pushToken('"', false, lineNo);
        i++;
        continue;
      }
      if (code === 96) {
        mode = "template";
        pushToken("`", false, lineNo);
        i++;
        continue;
      }

      if (code === 123) {
        // `{`
        const info = classifyBrace(tokens);
        frames.push({
          kind: info ? info.kind : "block",
          startLine: info ? info.startLine : lineNo,
          bodyStartLine: lineNo,
          ...(info?.name !== undefined ? { name: info.name } : {}),
        });
        tokens.length = 0;
        prevSignificant = "{";
        i++;
        continue;
      }

      if (code === 125) {
        // `}`
        const frame = frames.pop();
        if (frame?.kind === "template-expr") {
          mode = "template";
          tokens.length = 0;
          prevSignificant = "}";
          i++;
          continue;
        }
        if (frame && frame.kind !== "block") {
          ranges.push({
            kind: frame.kind,
            ...(frame.name !== undefined ? { name: frame.name } : {}),
            startLine: frame.startLine,
            endLine: lineNo,
            bodyStartLine: frame.bodyStartLine,
          });
        }
        tokens.length = 0;
        prevSignificant = "}";
        i++;
        continue;
      }

      if (code === 59) {
        // `;`
        tokens.length = 0;
        prevSignificant = ";";
        i++;
        continue;
      }

      if (isIdentStart(code)) {
        let j = i + 1;
        while (j < len && isIdentChar(line.charCodeAt(j))) j++;
        const text = line.slice(i, j);
        pushToken(text, true, lineNo);
        prevSignificant = text;
        i = j;
        continue;
      }

      if (isDigit(code)) {
        let j = i + 1;
        while (j < len) {
          const inner = line.charCodeAt(j);
          if (isIdentChar(inner) || inner === 46) j++;
          else break;
        }
        pushToken(line.slice(i, j), true, lineNo);
        prevSignificant = NUMBER_MARKER;
        i = j;
        continue;
      }

      if (ch === "=" && line[i + 1] === ">") {
        pushToken("=>", false, lineNo);
        prevSignificant = "=>";
        i += 2;
        continue;
      }
      if (ch === "-" && line[i + 1] === ">") {
        pushToken("->", false, lineNo);
        prevSignificant = "->";
        i += 2;
        continue;
      }

      pushToken(ch, false, lineNo);
      prevSignificant = ch;
      i++;
    }

    // Regular strings and regex literals never span lines in JS.
    if (mode === "squote" || mode === "dquote" || mode === "regex") mode = "code";
  }

  for (const frame of frames) {
    if (frame.kind === "block" || frame.kind === "template-expr") continue;
    ranges.push({
      kind: frame.kind,
      ...(frame.name !== undefined ? { name: frame.name } : {}),
      startLine: frame.startLine,
      endLine: totalLines,
      bodyStartLine: frame.bodyStartLine,
    });
  }

  let best: EnclosingFunctionRange | undefined;
  for (const range of ranges) {
    if (range.startLine > targetLine || targetLine > range.endLine) continue;
    if (!best) {
      best = range;
      continue;
    }
    const span = range.endLine - range.startLine;
    const bestSpan = best.endLine - best.startLine;
    if (span < bestSpan || (span === bestSpan && range.startLine > best.startLine)) best = range;
  }

  if (best) return { found: true, range: best };
  return { found: false, reason: "top-level" };
}
