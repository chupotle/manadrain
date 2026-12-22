const WUBRG_ORDER: Record<string, number> = {
  W: 0,
  U: 1,
  B: 2,
  R: 3,
  G: 4,
};

/**
 * Layouts where Scryfall omits top-level `image_uris` and stores front/back
 * artwork on `card_faces[0].image_uris` / `card_faces[1].image_uris`.
 */
export const DFC_IMAGE_LAYOUTS = new Set([
  'modal_dfc',
  'transform',
  'reversible_card',
]);

/**
 * Sorts a WUBRG color identity array or string into canonical order (e.g. 'UB', 'WUBRG', '').
 */
export function normalizeColorIdentity(
  colors: ReadonlyArray<string> | string | null | undefined,
): string {
  if (!colors) {
    return '';
  }
  const letters =
    typeof colors === 'string'
      ? colors.toUpperCase().split('')
      : colors.map((c) => c.toUpperCase());

  const unique = new Set<string>();
  for (const ch of letters) {
    if (ch in WUBRG_ORDER) {
      unique.add(ch);
    }
  }

  return Array.from(unique)
    .sort((a, b) => (WUBRG_ORDER[a] ?? 99) - (WUBRG_ORDER[b] ?? 99))
    .join('');
}

/**
 * Extracts the front face name of a card for `oracle_cards.front_name`.
 */
export function extractFrontName(
  name: string,
  cardFaces?: ReadonlyArray<{ name?: string | null }>,
): string {
  const firstFace = cardFaces?.[0]?.name?.trim();
  if (firstFace) {
    return firstFace;
  }
  const splitIdx = name.indexOf(' // ');
  if (splitIdx !== -1) {
    return name.slice(0, splitIdx).trim();
  }
  return name.trim();
}
