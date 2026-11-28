/**
 * Group wakes by a spoken name, without @ and without a reply.
 *
 * Each comma-separated entry is a whole word. Matching is case-insensitive
 * and ё/е-insensitive, and the boundary is a Unicode letter boundary, because
 * JavaScript `\b` only knows ASCII.
 *
 * A Cyrillic nominative also accepts common case endings, so one entry covers
 * Хелен/Хелена, Эмбер/Эмбера/Эмберу, and Лиана/Лиане/Лиану/Лианой. A trailing
 * `*` is a stem (`Лиан*`, `девочк*`) and a trailing `=` is that word only.
 * Wake-all words use the same rules. Short indeclinable words such as «все»
 * stay exact, because they do not look like a nominative noun.
 */

const VOWELS = new Set([..."аеёиоуыэюяaeiouy"]);
const TOKEN = /^[\p{L}\p{M}]{2,32}$/u;
const WORDS = /[\p{L}\p{M}\p{N}_]+/gu;
const MAX_ENTRIES = 32;
const MAX_FORM = 40;

/** Endings appended to an explicit stem. */
const STEM_ENDINGS = [
  "", "а", "я", "у", "ю", "е", "ы", "и", "ой", "ей", "ою", "ею",
  "ом", "ем", "ам", "ям", "ами", "ями", "ах", "ях",
];
/** Colloquial endings on a foreign name that ends in a consonant (Эмбер → Эмбера). */
const CONSONANT_ENDINGS = ["а", "у", "е", "ы", "и", "ой", "ою", "ом"];
const A_ENDINGS = ["а", "ы", "и", "е", "у", "ой", "ою"];
const YA_ENDINGS = ["я", "и", "е", "ю", "ей", "ею"];
const SOFT_ENDINGS = ["ь", "я", "ю", "и", "е", "ем", "ей"];
const SHORT_I_ENDINGS = ["й", "я", "ю", "е", "ем", "и"];

export interface WakeNames {
  /** Folded whole words that address the bot. */
  forms: ReadonlySet<string>;
}

export function foldName(value: string): string {
  return value.toLowerCase().replaceAll("ё", "е");
}

export function emptyWakeNames(): WakeNames {
  return { forms: new Set() };
}

export function parseWakeNames(raw: string, problems: string[], problemKey: string): WakeNames {
  const forms = new Set<string>();
  if (!raw.trim()) return { forms };
  let invalid = false;
  let count = 0;
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (!token) continue;
    count += 1;
    if (count > MAX_ENTRIES) {
      invalid = true;
      break;
    }
    const parsed = formsForToken(token);
    if (!parsed) {
      invalid = true;
      continue;
    }
    for (const form of parsed) forms.add(form);
  }
  if (invalid) problems.push(problemKey);
  return { forms };
}

export function textHasWakeName(text: string, names: WakeNames): boolean {
  if (names.forms.size === 0 || !text) return false;
  const words = text.match(WORDS);
  if (!words) return false;
  for (const word of words) {
    if (names.forms.has(foldName(word))) return true;
  }
  return false;
}

function formsForToken(token: string): string[] | null {
  const exactOnly = token.endsWith("=");
  const stemMode = !exactOnly && token.endsWith("*");
  const body = exactOnly || stemMode ? token.slice(0, -1) : token;
  const folded = foldName(body);
  if (!TOKEN.test(folded)) return null;
  if (stemMode && folded.length < 3) return null;
  const forms = new Set<string>();
  if (stemMode) {
    add(forms, folded, STEM_ENDINGS);
    return [...forms];
  }
  forms.add(folded);
  if (!exactOnly && hasCyrillic(folded)) addInflections(forms, folded);
  return [...forms];
}

function addInflections(forms: Set<string>, name: string): void {
  if (name.length < 4) return;
  if (name.endsWith("а")) {
    const stem = name.slice(0, -1);
    if (stem.length >= 3) add(forms, stem, A_ENDINGS);
    return;
  }
  if (name.endsWith("я")) {
    const stem = name.slice(0, -1);
    if (stem.length >= 3) add(forms, stem, YA_ENDINGS);
    return;
  }
  if (name.endsWith("ь")) {
    const stem = name.slice(0, -1);
    if (stem.length >= 3) add(forms, stem, SOFT_ENDINGS);
    return;
  }
  if (name.endsWith("й")) {
    const stem = name.slice(0, -1);
    if (stem.length >= 3) add(forms, stem, SHORT_I_ENDINGS);
    return;
  }
  const last = name.at(-1) ?? "";
  if (!VOWELS.has(last)) add(forms, name, CONSONANT_ENDINGS);
}

function add(forms: Set<string>, stem: string, endings: readonly string[]): void {
  for (const ending of endings) {
    const form = stem + ending;
    if (form.length >= 2 && form.length <= MAX_FORM) forms.add(form);
  }
}

function hasCyrillic(value: string): boolean {
  return /\p{Script=Cyrillic}/u.test(value);
}
