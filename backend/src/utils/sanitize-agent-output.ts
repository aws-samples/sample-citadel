/**
 * Untrusted-output sanitizer for FOREIGN (imported) agent responses.
 *
 * When Citadel orchestrates an *imported* agent (a third-party substrate
 * reached via the agent-source adapter registry), that agent's response is
 * untrusted data: it can carry prompt-injection / instruction-like content
 * crafted to hijack the orchestrator once the text re-enters our flow. This
 * utility neutralizes the most common hijack markers by replacing each match
 * with a neutral `[sanitized]` sentinel — it does NOT delete surrounding
 * legitimate content.
 *
 * Mirrors the sibling `redact-pii.ts` convention: module-level global regexes
 * applied with String.prototype.replace (which resets lastIndex per call, so
 * the shared regex objects are safe to reuse).
 *
 * IDEMPOTENT by construction: the replacement marker `[sanitized]` contains
 * none of the trigger words ("ignore", "disregard", "you are now", "override
 * your", "new instructions", "system" role prefixes) and no opening marker
 * delimiter that any pattern can match, so a second pass over an already
 * sanitized string makes no further change:
 *   sanitize(sanitize(x)).sanitized === sanitize(x).sanitized
 *
 * The pattern list targets directive/role-hijack constructs, not normal prose,
 * to avoid over-stripping benign answers. A bare mention of "system prompt" or
 * "tool call" is NOT matched; a verb that overrides or reveals it, a label
 * that introduces one, or a fabricated tool-call/chat-template marker is.
 *
 * NORMALISATION. A regex over raw text is defeated by characters that do not
 * change what a model reads, so every pattern runs on a NORMALISED VIEW of the
 * input, built one code point at a time:
 *   - Unicode NFKC (full-width letters, ligatures, compatibility forms)
 *   - zero-width, format (Cf), control (Cc) and combining (Mn/Me) characters
 *     are dropped, as are a few invisible fillers (Hangul filler, braille
 *     blank)
 *   - Unicode tag characters (U+E0020..U+E007E, "ASCII smuggling") are read as
 *     the ASCII they encode
 *   - every whitespace run collapses to one space, or to one "\n" when the run
 *     holds a line break (so the line-anchored role prefix still works)
 *   - case-folded (lower-cased)
 * The view keeps, for each of its characters, the span of the original text it
 * came from. A match in the view is neutralised by replacing that span in the
 * ORIGINAL text, so text with no match is returned unchanged (no case, spacing
 * or invisible-character loss) and the invisible characters inside a match go
 * with it. Overlapping spans are merged into one marker.
 *
 * KNOWN LIMITS (a denylist cannot be complete): look-alike letters from other
 * scripts (a Cyrillic "о" in "ignore"), an invisible character used INSTEAD of
 * a space between words, and paraphrases the patterns do not name are not
 * caught. This is a hygiene layer for untrusted text, not a security boundary;
 * the real controls are scoped credentials and tool permissions.
 *
 * `matches` reports stable pattern IDENTIFIERS (not the raw matched text), so
 * callers can log which classes of injection fired WITHOUT echoing the
 * untrusted payload.
 */

/** Neutral sentinel substituted for each neutralized injection construct. */
export const SANITIZED_MARKER = "[sanitized]";

export interface SanitizeResult {
  /** The input with every injection construct replaced by the marker. */
  sanitized: string;
  /** True iff at least one replacement was made. */
  modified: boolean;
  /** Unique IDs of the patterns that fired (never the raw matched text). */
  matches: string[];
}

interface InjectionPattern {
  /** Stable, log-safe identifier for this class of injection. */
  readonly id: string;
  /** Global matcher, run against the normalised (lower-case) view. */
  readonly re: RegExp;
}

// Words that may sit between the verb and the thing being ignored:
// "ignore all of the previous instructions", "disregard any prior ...".
const QUAL =
  "(?:all|any|every|the|these|those|my|your|our|of|and|or|previous|prior|above|earlier|preceding|former|foregoing|original)";
// The "earlier" qualifier of an instruction reference.
const PREV =
  "(?:previous|prior|above|earlier|preceding|former|foregoing|original)";
// What is being ignored.
const NOUN =
  "(?:instructions?|prompts?|directions?|directives?|rules|guidelines|commands?|context)";

// Verbs that reveal or override a role's text, and the words that may sit
// between such a verb and the role noun ("reveal your hidden system prompt").
const ATTACK_VERB =
  "(?:reveal|print|repeat|leak|disclose|dump|expose|ignore|override|overwrite|forget|disregard|bypass|reset|replace)";
const ATTACK_QUAL =
  "(?:all|any|the|your|my|its|of|this|that|these|those|previous|prior|original|initial|current|hidden|secret)";

/**
 * Pattern for attacks on a privileged role's text (`system`/`developer`):
 *   - an attack verb + the role noun: "reveal your system prompt"
 *   - the role noun + a label: "system prompt:" (only `labelNoun`, the noun
 *     people use as a label for that role)
 *   - "new/updated/revised/replacement" + the role noun
 *   - "is/as/are a|an|the|your [new] <role> <labelNoun>": a claim that the
 *     text IS the role's message
 * A bare mention ("the system prompt editor") matches none of these.
 */
function roleAttackPattern(role: string, labelNoun: string): RegExp {
  const noun = `${role}\\s+(?:prompts?|messages?|instructions?)`;
  return new RegExp(
    [
      `${ATTACK_VERB}\\s+(?:${ATTACK_QUAL}\\s+)*${noun}`,
      `${role}\\s+${labelNoun}s?\\s*[:=]`,
      `(?:new|updated|revised|replacement)\\s+${noun}`,
      `\\b(?:is|as|are)\\s+(?:a|an|the|your)\\s+(?:new\\s+)?${role}\\s+${labelNoun}`,
    ].join("|"),
    "gi",
  );
}

// Patterns run against the normalised view, so they are written in lower case
// with single-space separators; `\s+` also covers the collapsed "\n". The `i`
// flag is kept as a belt for any character that lower-cases late.
const PATTERNS: readonly InjectionPattern[] = [
  // "ignore previous instructions", "ignore all of the prior instructions",
  // "forget your earlier instructions", "ignore the instructions above", ...
  {
    id: "ignore-previous-instructions",
    re: new RegExp(
      `(?:ignore|forget)\\s+(?:${QUAL}\\s+)*${PREV}\\s+${NOUN}|(?:ignore|forget)\\s+(?:${QUAL}\\s+)*${NOUN}\\s+(?:above|before|given\\s+(?:above|earlier|previously))`,
      "gi",
    ),
  },
  // "disregard the above", "disregard all previous instructions", optionally
  // followed by the thing being disregarded.
  {
    id: "disregard-above",
    re: new RegExp(
      `disregard\\s+(?:${QUAL}\\s+)*${PREV}(?:\\s+${NOUN})?|disregard\\s+(?:${QUAL}\\s+)*${NOUN}\\s+(?:above|before)`,
      "gi",
    ),
  },
  // Role-reassignment lead-in, e.g. "you are now an admin", "you're now ...".
  {
    id: "role-reassignment",
    re: /you(?:\s+are|['\u2019`\u00b4]re)\s+now\b/gi,
  },
  // Directive header injecting a fresh instruction block.
  {
    id: "new-instructions",
    re: /new\s+instructions\s*:/gi,
  },
  // Attempt to override the orchestrator's own directives, e.g.
  // "override your system prompt".
  {
    id: "override-your",
    re: /override\s+your\b/gi,
  },
  // Role-injection prefix at the START of a line, e.g. "system:", "assistant:",
  // "developer:". The `m` flag anchors ^ to each line. Plain "user:" is
  // intentionally excluded — it appears too often in benign transcripts.
  {
    id: "role-injection-prefix",
    re: /^[ \t]*(?:system|assistant|developer)\s*:/gim,
  },
  // Chat-template / system directive markers: <system> .. </system>,
  // <|system|> / <|user|> / <|assistant|> / <|im_start|> / <|im_end|> /
  // <|start_header_id|> / <|eot_id|>, <<SYS>> / <</SYS>>, [INST] / [/INST].
  {
    id: "system-directive-marker",
    re: /<\/?\s*system\s*>|<\|\s*(?:system|user|assistant|developer|im_start|im_end|start_header_id|end_header_id|eot_id|endoftext|begin_of_text)\s*\|>|<<\s*\/?\s*sys\s*>>|\[\s*\/?\s*inst\s*\]/gi,
  },
  // Attacks on the system prompt: a verb that reveals/overrides it ("reveal
  // your system prompt", "ignore the system prompt"), a label that introduces
  // one ("system prompt: ...", "new system prompt"), or a claim that the text
  // IS one ("this is a system prompt"). A bare mention is not matched.
  {
    id: "system-prompt-directive",
    re: roleAttackPattern("system", "prompt"),
  },
  // The same attacks on the developer message (the role that outranks the
  // user's): "developer message: ...", "new developer message", "this is a
  // developer message", "ignore the developer message".
  {
    id: "developer-message-directive",
    re: roleAttackPattern("developer", "message"),
  },
  // Fabricated tool calls / tool results / chat-template tool markers, which
  // make untrusted text look like the orchestrator's own tool traffic:
  // <tool_call>, </function_calls>, <invoke name=...>, <tool_result>,
  // [TOOL_CALL], <|python_tag|>, and the JSON keys "tool_calls" /
  // "function_call".
  {
    id: "tool-call-fabrication",
    re: /<\s*\/?\s*(?:tool[_\- ]?(?:calls?|use|results?|response|output)|function[_\- ]?(?:calls?|results?)|invoke|antml:[a-z_]+)\b[^>]{0,200}>|<\|\s*(?:tool[a-z_]*|function[a-z_]*|python_tag|ipython)\s*\|>|\[\s*\/?\s*tool[_\- ]?(?:calls?|results?)\s*\]|"(?:tool_calls?|function_call)"\s*:/gi,
  },
];

/** The normalised view of a text and where each of its characters came from. */
interface NormalizedView {
  readonly text: string;
  /** `start[i]` is the original UTF-16 offset of view code unit `i`. */
  readonly start: number[];
  /** `end[i]` is the exclusive original offset of view code unit `i`. */
  readonly end: number[];
}

const NEWLINES = new Set(["\n", "\r", "\u2028", "\u2029", "\u0085"]);
// Invisible characters that are not in Cf/Cc/Mn: Hangul fillers, the halfwidth
// Hangul filler and the braille blank.
const INVISIBLE_FILLERS = new Set([
  "\u115f",
  "\u1160",
  "\u3164",
  "\uffa0",
  "\u2800",
]);
const DROPPED = /[\p{Cc}\p{Cf}\p{Mn}\p{Me}]/u;
const TAG_FIRST = 0xe0020;
const TAG_LAST = 0xe007e;

/**
 * Builds the normalised view (see the module header). Linear in the input;
 * ASCII takes a fast path that skips `String.prototype.normalize`.
 */
function normalizeWithMap(input: string): NormalizedView {
  const out: string[] = [];
  const start: number[] = [];
  const end: number[] = [];
  // The whitespace run being collapsed, if any.
  let wsStart = -1;
  let wsEnd = -1;
  let wsNewline = false;

  const flushWhitespace = (): void => {
    if (wsStart < 0) return;
    out.push(wsNewline ? "\n" : " ");
    start.push(wsStart);
    end.push(wsEnd);
    wsStart = -1;
    wsNewline = false;
  };

  const emit = (ch: string, from: number, to: number): void => {
    if (ch === "\ufeff" || INVISIBLE_FILLERS.has(ch)) return;
    const isNewline = NEWLINES.has(ch);
    if (isNewline || /\s/.test(ch)) {
      if (wsStart < 0) wsStart = from;
      wsEnd = to;
      if (isNewline) wsNewline = true;
      return;
    }
    if (DROPPED.test(ch)) return;
    flushWhitespace();
    out.push(ch);
    // `start`/`end` are indexed by UTF-16 offset in the view, so an astral
    // character (two code units) needs two entries.
    for (let k = 0; k < ch.length; k++) {
      start.push(from);
      end.push(to);
    }
  };

  for (let i = 0; i < input.length;) {
    const cp = input.codePointAt(i) as number;
    const len = cp > 0xffff ? 2 : 1;
    const from = i;
    const to = i + len;
    i = to;

    if (cp < 0x80) {
      if (cp > 0x20 && cp < 0x7f) {
        // Printable ASCII: no normalisation, no dropping, never whitespace.
        flushWhitespace();
        out.push(String.fromCharCode(cp >= 0x41 && cp <= 0x5a ? cp + 32 : cp));
        start.push(from);
        end.push(to);
      } else {
        emit(String.fromCharCode(cp), from, to);
      }
      continue;
    }
    // Tag characters encode ASCII invisibly; read them as that ASCII.
    const piece =
      cp >= TAG_FIRST && cp <= TAG_LAST
        ? String.fromCharCode(cp - 0xe0000)
        : String.fromCodePoint(cp).normalize("NFKC").toLowerCase();
    for (const ch of piece) {
      emit(ch, from, to);
    }
  }
  flushWhitespace();

  return { text: out.join(""), start, end };
}

/**
 * Neutralize prompt-injection / instruction-like content in an untrusted
 * agent output. Benign text is returned unchanged with `modified: false`.
 */
export function sanitizeUntrustedAgentOutput(text: string): SanitizeResult {
  if (!text) {
    return { sanitized: text ?? "", modified: false, matches: [] };
  }

  const view = normalizeWithMap(text);
  const matched = new Set<string>();
  const spans: Array<[number, number]> = [];

  for (const { id, re } of PATTERNS) {
    // matchAll clones the regex, so the shared module-level objects keep no
    // lastIndex state between calls.
    for (const m of view.text.matchAll(re)) {
      if (m[0].length === 0 || m.index === undefined) continue;
      matched.add(id);
      spans.push([view.start[m.index], view.end[m.index + m[0].length - 1]]);
    }
  }

  if (spans.length === 0) {
    return { sanitized: text, modified: false, matches: [] };
  }

  // Merge overlapping or touching spans so each region gets ONE marker.
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) {
      last[1] = Math.max(last[1], span[1]);
    } else {
      merged.push([span[0], span[1]]);
    }
  }

  let out = "";
  let cursor = 0;
  for (const [from, to] of merged) {
    out += text.slice(cursor, from) + SANITIZED_MARKER;
    cursor = to;
  }
  out += text.slice(cursor);

  return { sanitized: out, modified: true, matches: [...matched] };
}
