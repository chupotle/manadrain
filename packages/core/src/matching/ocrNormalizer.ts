/**
 * OCR title normalization and collector number normalization utilities.
 * Pure TypeScript with zero platform or native dependencies.
 */

const SPECIAL_ASCII_FOLD: Record<string, string> = {
  æ: 'ae',
  Æ: 'ae',
  œ: 'oe',
  Œ: 'oe',
  ß: 'ss',
  ø: 'o',
  Ø: 'o',
  ł: 'l',
  Ł: 'l',
  đ: 'd',
  Đ: 'd',
  ð: 'd',
  Ð: 'd',
  þ: 'th',
  Þ: 'th',
};

const SPECIAL_ASCII_RE = /[æÆœŒßøØłŁđĐðÐþÞ]/g;

/**
 * Strips diacritics and folds special Latin ligatures/characters to plain ASCII.
 */
export function foldToAscii(raw: string): string {
  return raw
    .replace(SPECIAL_ASCII_RE, (ch) => SPECIAL_ASCII_FOLD[ch] ?? ch)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Normalizes a canonical card name to lowercase ASCII suitable for exact
 * `oracle_cards.name_norm` lookups and fuzzy similarity comparisons.
 *
 * - Folds diacritics & ligatures (`Lim-Dûl's Vault` -> `lim duls vault`, `Æther` -> `aether`).
 * - Removes possessive/internal apostrophes and quotes without inserting spaces.
 * - Converts hyphens, slashes, commas, and punctuation separators into single spaces.
 */
export function normalizeTitleForMatch(raw: string): string {
  if (!raw) return '';

  return foldToAscii(raw)
    .toLowerCase()
    .replace(/['’‘‚‛`´"]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strips stray mana-cost glyphs/tokens commonly captured by OCR on the right
 * edge of a Magic card's title bar (e.g. `Rhystic Study {2}{U}`,
 * `Rhystic Study 2U`, `Sol Ring ①`, `Wrath of God 2 WW`, `Counterspell UU`).
 *
 * Preserves legitimate card names including leading `+2` (`+2 Mace`),
 * embedded numbers (`Borrowing 100,000 Arrows`), and short names (`X`).
 */
export function stripTrailingManaCost(raw: string): string {
  let text = raw.trim();
  if (!text) return '';

  // 1. Strip explicit brace-formatted mana symbols at the end: e.g. `{2}{U}`, `{W/U}`
  const afterBraces = text.replace(/(?:\s*\{[0-9WUBRGXCSPTQE/\s]+\})+\s*$/i, '').trim();
  if (afterBraces.length >= 2) {
    text = afterBraces;
  }

  // 2. Strip trailing circled numerals, copyright/symbol artifacts, and mana icon glyphs
  const afterGlyphs = text
    .replace(/[\s|]*[\u2460-\u2473\u24EA\u25CF\u25CB\u25CE\u25C9\u2022\u00A9\u00AE\u2122\u2600-\u26FF\u2700-\u27BF]+(?:\s*[\u2460-\u2473\u24EA\u25CF\u25CB\u25CE\u25C9\u2022\u00A9\u00AE\u2122\u2600-\u26FF\u2700-\u27BF]+)*\s*$/g, '')
    .trim();
  if (afterGlyphs.length >= 2) {
    text = afterGlyphs;
  }

  // 3. Strip trailing parenthesized mana costs like `(2)(U)` or `(1)` or `(W/P)`
  const afterParens = text
    .replace(
      /(?:\s*\((?:[0-9]{1,2}|[WUBRGXC]{1,3}|[0-9]\/[WUBRG]|[WUBRG]\/[WUBRG]|[WUBRG]\/P)\))+\s*$/g,
      '',
    )
    .trim();
  if (afterParens.length >= 2) {
    text = afterParens;
  }

  // 4. Strip trailing space/gap-separated uppercase mana tokens or digit+mana combos
  //    e.g. `Rhystic Study 2U`, `Rhystic Study 2 U`, `Wrath of God 2WW`,
  //    `Atraxa, Praetors' Voice GWUB`, `Sol Ring 1`, `Rhystic Study   2 O`
  //    Only strip when a meaningful card title remains before the mana cluster.
  const trailingManaPattern =
    /(?:\s{2,}|\s+\|\s*|\s+)(?:(?:[0-9]{1,2}[WUBRGXCO@©®]{0,6}|[WUBRGXC]{1,6}|X[0-9]{0,2}[WUBRGXC]{0,5})(?:\s+(?:[0-9]{1,2}|[WUBRGXC]{1,4}|[O@©®•]))*)\s*$/;

  // Run iteratively in case a trailing symbol cluster was separated into two groups
  for (let i = 0; i < 3; i++) {
    const match = trailingManaPattern.exec(text);
    if (!match) break;

    const candidatePrefix = text.slice(0, match.index).trim();
    const strippedSegment = match[0].trim();

    // Guard: keep prefix only if it still looks like a card title (>= 2 letters)
    if (candidatePrefix.replace(/[^a-zA-Z]/g, '').length < 2) {
      break;
    }

    // Guard: don't strip a single standalone 'X' or 'I' if preceded by 'and' / 'of' / comma
    if (/^(?:and|of|the|in|to)$/i.test(candidatePrefix.split(/\s+/).pop() ?? '')) {
      break;
    }

    // Guard: don't strip a standalone uppercase Roman numeral if it's purely I/V/X (I/V aren't mana anyway)
    // Only strip standalone `O` if preceded by another mana token or >=2 spaces
    if (strippedSegment === 'O' && !/\s{2,}O\s*$/.test(text)) {
      break;
    }

    text = candidatePrefix;
  }

  return text.trim();
}

/**
 * Fixes OCR digit/symbol substitutions inside tokens that are clearly alphabetic
 * words (e.g. `5tudy` -> `study`, `S0l` -> `Sol`, `Rhyst!c` -> `Rhystic`).
 *
 * Pure numeric tokens (`1996`, `100,000`, `+2`) are left untouched.
 */
function repairOcrWordToken(token: string): string {
  // Only repair tokens containing at least one ASCII letter
  if (!/[a-zA-Z]/.test(token)) {
    return token;
  }

  // Preserve ordinal numbers like `1st`, `2nd`, `3rd`, `4th`
  if (/^\d+(?:st|nd|rd|th)$/i.test(token)) {
    return token;
  }

  return token
    .replace(/0/g, 'o')
    .replace(/1/g, 'l')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/6/g, 'g')
    .replace(/8/g, 'b')
    .replace(/\$/g, 's')
    .replace(/\|/g, 'l')
    .replace(/!/g, 'i')
    .replace(/@/g, 'a');
}

/**
 * Normalizes a noisy OCR card title string into a clean, lowercase ASCII string
 * ready for exact lookup or fuzzy ranking against `oracle_cards`.
 *
 * Steps:
 * 1. Picks the best non-empty line if OCR produced stray multi-line fragments.
 * 2. Strips leading/trailing frame border artifacts and right-side mana cost junk.
 * 3. Folds diacritics & ligatures to ASCII.
 * 4. Repairs common OCR digit/symbol confusions inside alphabetic word tokens (`5tudy` -> `study`).
 * 5. Normalizes punctuation and whitespace identically to `normalizeCardName`.
 */
export function normalizeOcrTitle(raw: string): string {
  if (!raw) return '';

  // Handle multi-line top-ROI captures: prefer the first substantial line
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) return '';

  let selectedLine = lines[0]!;
  if (lines.length > 1 && selectedLine.replace(/[^a-zA-Z0-9]/g, '').length < 3) {
    const better = lines.find((line) => line.replace(/[^a-zA-Z0-9]/g, '').length >= 3);
    if (better) selectedLine = better;
  }

  // Strip leading/trailing frame border artifacts (pipes, brackets, underscores, bullets)
  let cleaned = selectedLine
    .replace(/^[\s|[\]_=—–~•·*]+/, '')
    .replace(/[\s|[\]_=—–~•·*]+$/, '')
    .trim();

  // Strip stray mana symbols on the right side of the title bar
  cleaned = stripTrailingManaCost(cleaned);

  // Fold diacritics and ligatures to ASCII
  cleaned = foldToAscii(cleaned);

  // Remove apostrophes/quotes before tokenizing so `Lim-Dul's` -> `Lim-Duls`
  cleaned = cleaned.replace(/['’‘‚‛`´"]/g, '');

  // Split into rough tokens preserving intra-word OCR symbols (`5tudy`, `Rhyst!c`, `So|`)
  // while breaking on whitespace and standard punctuation separators
  const rawTokens = cleaned
    .replace(/[.,:;/?\\()[\]{}<>—–\-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  const repairedTokens = rawTokens
    .map(repairOcrWordToken)
    .map((tok) => tok.toLowerCase().replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);

  return repairedTokens.join(' ').trim();
}

/**
 * Normalizes a Magic collector number into lowercase ASCII form for reliable
 * matching between OCR bottom strips, CSV imports, and `printings.collector_norm`.
 *
 * Examples:
 * - `"0183"` -> `"183"`
 * - `"000"` -> `"0"`
 * - `"007p"` -> `"7p"`
 * - `"183A"` -> `"183a"`
 * - `"0110★"` -> `"110"`
 * - `"110★"` -> `"110"`
 * - `"183/249"` -> `"183"`
 * - `"007p/249"` -> `"7p"`
 * - `"#042"` -> `"42"`
 */
export function normalizeCollectorNumber(raw: string): string {
  if (!raw) return '';

  let value = raw.trim();
  if (!value) return '';

  // Strip leading '#'
  value = value.replace(/^#+/, '').trim();

  // If fraction format like `183/249` or `007p/249`, keep numerator only
  const slashIdx = value.indexOf('/');
  if (slashIdx > 0) {
    value = value.slice(0, slashIdx).trim();
  }

  // Fold diacritics to ASCII and lowercase
  value = foldToAscii(value).toLowerCase();

  // Strip promo stars and non-alphanumeric decorative glyphs (★, ☆, *, †, ‡, •, ·, spaces)
  value = value.replace(/[★☆*†‡•·\s]+/g, '');

  // Keep only ASCII alphanumeric and internal hyphens (e.g. `a-123` for Alchemy)
  value = value.replace(/[^a-z0-9-]/g, '');
  value = value.replace(/^-+|-+$/g, '');

  if (!value) return '';

  // Strip leading zeros from leading numeric segment (preserving `"0"` if all zeros)
  value = value.replace(/^0+(?=\d)/, '');

  // Strip leading zeros after an internal hyphen (e.g. `a-012` -> `a-12`)
  value = value.replace(/-0+(?=\d)/g, '-');

  return value;
}
