import { describe, expect, it } from 'vitest';
import { normalizeOcrTitle, parseCollectorStrip } from '@manadrain/core';
import {
  cleanCandidateTitleLine,
  combineCollectorLines,
  extractTitleAndCollectorFromLines,
  extractTitleFromLines,
  looksLikeCollectorLine,
  type OcrDetectedLine,
} from '../src/camera';

function line(
  text: string,
  left: number,
  top: number,
  right = left + 240,
  bottom = top + 28,
  confidence = 0.96,
): OcrDetectedLine {
  return { text, left, top, right, bottom, confidence };
}

describe('Full-frame OCR bounding-box line extractor', () => {
  const W = 640;
  const H = 1138;
  const BW = 640;
  const BH = 626;

  it('extracts Slice from the Shadows + C 0103 MKM·EN (skipping X mana cost and flavor text)', () => {
    const taskALines: OcrDetectedLine[] = [
      line('X', 518, 178, 560, 206),
      line('Slice from the Shadows X', 76, 180, 490, 212),
      line('Instant', 78, 632, 195, 658),
      line('Suspect target creature. It gets -X/-X until end of turn.', 78, 688, 548, 720),
      line('"You will never see the blade."', 78, 820, 440, 846),
      line('™ & © 2024 Wizards of the Coast', 310, 998, 560, 1020),
    ];

    const taskBLines: OcrDetectedLine[] = [
      line('"You will never see the blade."', 78, 140, 440, 166),
      line('C 0103', 72, 410, 165, 434),
      line('MKM · EN JASON A. ENGLE', 72, 444, 340, 468),
      line('™ & © 2024 Wizards of the Coast', 310, 456, 560, 476),
    ];

    const extracted = extractTitleAndCollectorFromLines(taskALines, W, H, taskBLines, BW, BH);
    expect(extracted.titleText).toBe('Slice from the Shadows');
    expect(normalizeOcrTitle(extracted.titleText)).toBe('slice from the shadows');
    expect(extracted.candidateLines[0]).toBe('Slice from the Shadows');

    const collector = parseCollectorStrip(extracted.collectorText);
    expect(collector).not.toBeNull();
    expect(collector?.setCode).toBe('mkm');
    expect(collector?.collectorNorm).toBe('103');
    expect(collector?.rarityCode).toBe('C');
    expect(collector?.language).toBe('en');
  });

  it("extracts Dina's Guidance + R 0184 SOS·EN (stripping merged 1BG mana cost)", () => {
    const taskALines: OcrDetectedLine[] = [
      line("Dina's Guidance 1BG", 82, 202, 520, 234),
      line('Sorcery', 82, 650, 200, 676),
      line('Look at the top five cards of your library.', 82, 704, 530, 732),
      line('"Even rot can nourish new growth."', 82, 836, 480, 862),
    ];

    const taskBLines: OcrDetectedLine[] = [
      line('"Even rot can nourish new growth."', 82, 160, 480, 186),
      line('R 0184', 76, 428, 170, 452),
      line('SOS · EN', 76, 460, 210, 484),
    ];

    const extracted = extractTitleAndCollectorFromLines(taskALines, W, H, taskBLines, BW, BH);
    expect(extracted.titleText).toBe("Dina's Guidance");
    expect(normalizeOcrTitle(extracted.titleText)).toBe('dinas guidance');

    const collector = parseCollectorStrip(extracted.collectorText);
    expect(collector?.setCode).toBe('sos');
    expect(collector?.collectorNorm).toBe('184');
    expect(collector?.rarityCode).toBe('R');
    expect(collector?.language).toBe('en');
  });

  it('extracts Coastal Piracy + U 0156 TLE·EN (ignoring 200 mana cost artifact)', () => {
    const taskALines: OcrDetectedLine[] = [
      line('200', 488, 188, 560, 216),
      line('Coastal Piracy', 84, 190, 390, 222),
      line('Enchantment', 84, 638, 250, 666),
      line('Whenever a creature you control deals combat damage to a player, you may draw a card.', 84, 700, 550, 760),
    ];

    const taskBLines: OcrDetectedLine[] = [
      line('U 0156', 78, 412, 175, 436),
      line('TLE · EN NATHANIEL HIMAWAN', 78, 444, 410, 468),
    ];

    const extracted = extractTitleAndCollectorFromLines(taskALines, W, H, taskBLines, BW, BH);
    expect(extracted.titleText).toBe('Coastal Piracy');
    expect(normalizeOcrTitle(extracted.titleText)).toBe('coastal piracy');

    const collector = parseCollectorStrip(extracted.collectorText);
    expect(collector?.setCode).toBe('tle');
    expect(collector?.collectorNorm).toBe('156');
    expect(collector?.rarityCode).toBe('U');
    expect(collector?.language).toBe('en');
  });

  it('extracts Price of Freedom + U 0149 TLA·EN without letting 1/1 rules text hijack collector number', () => {
    const taskALines: OcrDetectedLine[] = [
      line('Price of Freedom', 84, 194, 410, 224),
      line('1R', 510, 194, 560, 220),
      line('Instant', 84, 642, 200, 668),
      line('Create a 1/1 white Soldier creature token', 84, 702, 520, 730),
    ];

    const taskBLines: OcrDetectedLine[] = [
      line('Create a 1/1 white Soldier creature token', 84, 130, 520, 158),
      line('U 0149', 76, 422, 170, 446),
      line('TLA · EN ARTIST NAME', 76, 454, 340, 478),
    ];

    const extracted = extractTitleAndCollectorFromLines(taskALines, W, H, taskBLines, BW, BH);
    expect(extracted.titleText).toBe('Price of Freedom');
    expect(normalizeOcrTitle(extracted.titleText)).toBe('price of freedom');
    expect(extracted.collectorLines).toEqual(['U 0149', 'TLA · EN ARTIST NAME']);

    const collector = parseCollectorStrip(extracted.collectorText);
    expect(collector?.setCode).toBe('tla');
    expect(collector?.collectorNorm).toBe('149');
    expect(collector?.rarityCode).toBe('U');
    expect(collector?.language).toBe('en');
  });

  it("handles dark borderless Warleader's Call + M 0096 MAR·EN (triggers inverted fallback when Task A misses white title)", () => {
    // Task A normal polarity only sees the standalone type line and long rules text -> empty candidateLines triggers dark fallback!
    const taskANormalLines: OcrDetectedLine[] = [
      line('Enchantment', 84, 620, 260, 648),
      line('Creatures you control get +1/+1. Whenever a creature enters under your control, deal 1 damage.', 84, 680, 550, 740),
    ];
    const normalRes = extractTitleFromLines(taskANormalLines, W, H);
    expect(normalRes.titleText).toBe('');
    expect(normalRes.candidateLines).toEqual([]);

    // Dark borderless inverted pass cleanly reads the white-on-dark title + Task B reads M 0096 MAR·EN
    const invertedUpperLines: OcrDetectedLine[] = [
      line("Warleader's Call 1RW", 82, 186, 510, 218),
    ];
    const taskBLines: OcrDetectedLine[] = [
      line('M 0096', 74, 418, 170, 442),
      line('MAR · EN ARTIST', 74, 450, 310, 474),
    ];

    const extracted = extractTitleAndCollectorFromLines(invertedUpperLines, W, 680, taskBLines, BW, BH);
    expect(extracted.titleText).toBe("Warleader's Call");
    expect(normalizeOcrTitle(extracted.titleText)).toBe('warleaders call');

    const collector = parseCollectorStrip(extracted.collectorText);
    expect(collector?.setCode).toBe('mar');
    expect(collector?.collectorNorm).toBe('96');
    expect(collector?.rarityCode).toBe('M');
    expect(collector?.language).toBe('en');
  });

  it('extracts off-center bottom-half and right-shifted cards with NO vertical or horizontal cutoff', () => {
    // Card sits in the bottom-right corner (`x: 0.42..0.98`, `y: 0.62..0.98`)
    const offCenterLines: OcrDetectedLine[] = [
      line('Sol Ring', 480, 740, 610, 768),
      line('Artifact', 480, 910, 590, 934),
      line('U 0410 CMM · EN', 475, 1080, 625, 1104),
    ];

    const extracted = extractTitleAndCollectorFromLines(offCenterLines, W, H);
    expect(extracted.titleText).toBe('Sol Ring');
    expect(extracted.candidateLines).toEqual(['Sol Ring']);
    const collector = parseCollectorStrip(extracted.collectorText);
    expect(collector?.setCode).toBe('cmm');
    expect(collector?.collectorNorm).toBe('410');
  });

  it('preserves real card title in candidateLines when a peeking card sits above it', () => {
    const peekingFrameLines: OcrDetectedLine[] = [
      // Peeking card at top of frame: short flavor line + its collector strip + copyright
      line('Shadows hide every secret', 72, 24, 390, 50),
      line('C 0103', 72, 68, 160, 92),
      line('MKM · EN JASON A. ENGLE', 72, 98, 320, 120),
      line('™ & © 2024 Wizards of the Coast', 280, 102, 560, 122),
      // Actual main card below it
      line('Rhystic Study', 86, 480, 360, 512),
      line('2U', 512, 480, 558, 508),
      line('Enchantment', 86, 780, 260, 806),
    ];

    const extracted = extractTitleFromLines(peekingFrameLines, W, H);
    expect(extracted.candidateLines).toContain('Rhystic Study');
    expect(extracted.candidateLines).not.toContain('C 0103');
    expect(extracted.candidateLines).not.toContain('Enchantment');
    expect(extracted.candidateLines).not.toContain('2U');
  });

  it('cleans trailing mana costs and identifies collector vs rules lines accurately', () => {
    expect(cleanCandidateTitleLine('Slice from the Shadows X')).toBe('Slice from the Shadows');
    expect(cleanCandidateTitleLine("Dina's Guidance 1BG")).toBe("Dina's Guidance");
    expect(cleanCandidateTitleLine('Coastal Piracy {2}{U}{U}')).toBe('Coastal Piracy');
    expect(cleanCandidateTitleLine('Price of Freedom 1R')).toBe('Price of Freedom');

    expect(looksLikeCollectorLine('C 0103')).toBe(true);
    expect(looksLikeCollectorLine('MKM · EN')).toBe(true);
    expect(looksLikeCollectorLine('R 0184 SOS·EN')).toBe(true);
    expect(looksLikeCollectorLine('183/249 MKM')).toBe(true);
    expect(looksLikeCollectorLine('Create a 1/1 white Soldier token')).toBe(false);
    expect(looksLikeCollectorLine('™ & © 2024 Wizards of the Coast')).toBe(false);

    // Adjacent set-code line right below collector number when dot/lang was blurred
    const combined = combineCollectorLines(
      [line('C 0103', 70, 400), line('MKM JASON ENGLE', 70, 436)],
      BW,
      BH,
    );
    expect(combined.collectorLines).toEqual(['C 0103', 'MKM JASON ENGLE']);
    const parsed = parseCollectorStrip(combined.collectorText);
    expect(parsed?.setCode).toBe('mkm');
    expect(parsed?.collectorNorm).toBe('103');
  });
});
