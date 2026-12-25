import { describe, expect, it } from 'vitest';
import {
  computeTitleSimilarity,
  InMemoryTrigramIndex,
  MultiFrameVoter,
  normalizeCollectorNumber,
  normalizeOcrTitle,
  normalizeTitleForMatch,
  parseCollectorStrip,
  rankTitleCandidates,
  scoreRegularPrintingPreference,
  selectPrinting,
  stripTrailingManaCost,
} from '../src/matching/index.js';
import type { OracleCard, Printing } from '../src/types/index.js';

// ---------------------------------------------------------------------------
// Test Fixtures
// ---------------------------------------------------------------------------

function makeOracleCard(overrides: Partial<OracleCard> & { id: number; oracleId: string; name: string }): OracleCard {
  const frontName = overrides.frontName ?? overrides.name.split(' // ')[0]!;
  return {
    canonicalScryfallId: overrides.canonicalScryfallId ?? `scry-${overrides.oracleId}-canon`,
    frontName,
    nameNorm: overrides.nameNorm ?? normalizeTitleForMatch(overrides.name),
    layout: overrides.layout ?? 'normal',
    edhrecSlug: overrides.edhrecSlug ?? overrides.oracleId,
    edhrecRank: overrides.edhrecRank ?? 500,
    globalNumDecks: null,
    globalPotentialDecks: null,
    globalPlayratePct: null,
    salt: null,
    colorIdentity: 'U',
    typeLine: 'Enchantment',
    manaCost: '{2}{U}',
    isLegalCommander: false,
    pairRole: 'none',
    ...overrides,
  };
}

function makePrinting(overrides: Partial<Printing> & { scryfallId: string; oracleId: string; setCode: string; collectorNumber: string }): Printing {
  return {
    setName: overrides.setName ?? overrides.setCode.toUpperCase(),
    collectorNorm: overrides.collectorNorm ?? normalizeCollectorNumber(overrides.collectorNumber),
    releasedAt: overrides.releasedAt ?? '2024-02-09',
    rarity: overrides.rarity ?? 'rare',
    finishesMask: overrides.finishesMask ?? 3,
    borderColor: overrides.borderColor ?? 'black',
    frameEffects: overrides.frameEffects ?? [],
    promoTypes: overrides.promoTypes ?? [],
    tcgplayerId: overrides.tcgplayerId ?? null,
    tcgplayerEtchedId: overrides.tcgplayerEtchedId ?? null,
    cardmarketId: overrides.cardmarketId ?? null,
    imageSmall: null,
    imageNormal: null,
    ...overrides,
  };
}

const SAMPLE_ORACLE_CARDS: OracleCard[] = [
  makeOracleCard({
    id: 1,
    oracleId: 'oracle-rhystic-study',
    name: 'Rhystic Study',
    edhrecRank: 12,
  }),
  makeOracleCard({
    id: 2,
    oracleId: 'oracle-rhystic-cave',
    name: 'Rhystic Cave',
    edhrecRank: 18500,
  }),
  makeOracleCard({
    id: 3,
    oracleId: 'oracle-sol-ring',
    name: 'Sol Ring',
    edhrecRank: 1,
  }),
  makeOracleCard({
    id: 4,
    oracleId: 'oracle-lim-duls-vault',
    name: "Lim-Dûl's Vault",
    edhrecRank: 420,
  }),
  makeOracleCard({
    id: 5,
    oracleId: 'oracle-delver',
    name: 'Delver of Secrets // Insectile Aberration',
    frontName: 'Delver of Secrets',
    layout: 'transform',
    edhrecRank: 950,
  }),
  makeOracleCard({
    id: 6,
    oracleId: 'oracle-esika',
    name: 'Esika, God of the Tree // The Prismatic Bridge',
    frontName: 'Esika, God of the Tree',
    layout: 'modal_dfc',
    edhrecRank: 210,
  }),
  makeOracleCard({
    id: 7,
    oracleId: 'oracle-plus-two-mace',
    name: '+2 Mace',
    edhrecRank: 12000,
  }),
  makeOracleCard({
    id: 8,
    oracleId: 'oracle-mystic-remora',
    name: 'Mystic Remora',
    edhrecRank: 34,
  }),
];

// ---------------------------------------------------------------------------
// 1. OCR Title & Collector Number Normalization
// ---------------------------------------------------------------------------

describe('ocrNormalizer', () => {
  it('strips diacritics, folds ligatures, and normalizes punctuation in card names', () => {
    expect(normalizeTitleForMatch("Lim-Dûl's Vault")).toBe('lim duls vault');
    expect(normalizeTitleForMatch('Séance')).toBe('seance');
    expect(normalizeTitleForMatch('Dandân')).toBe('dandan');
    expect(normalizeTitleForMatch('Æther Vial')).toBe('aether vial');
    expect(normalizeTitleForMatch("K'rrik, Son of Yawgmoth")).toBe('krrik son of yawgmoth');
    expect(normalizeTitleForMatch('+2 Mace')).toBe('2 mace');
  });

  it('cleans stray right-side mana-cost junk without corrupting legitimate titles', () => {
    expect(stripTrailingManaCost('Rhystic Study {2}{U}')).toBe('Rhystic Study');
    expect(stripTrailingManaCost('Rhystic Study 2U')).toBe('Rhystic Study');
    expect(stripTrailingManaCost('Rhystic Study   2 U')).toBe('Rhystic Study');
    expect(stripTrailingManaCost('Wrath of God 2WW')).toBe('Wrath of God');
    expect(stripTrailingManaCost('Sol Ring ①')).toBe('Sol Ring');
    expect(stripTrailingManaCost('Sol Ring (1)')).toBe('Sol Ring');
    expect(stripTrailingManaCost("Atraxa, Praetors' Voice GWUB")).toBe("Atraxa, Praetors' Voice");
    expect(stripTrailingManaCost('Force of Will')).toBe('Force of Will');
    expect(stripTrailingManaCost('+2 Mace')).toBe('+2 Mace');
    expect(stripTrailingManaCost('Borrowing 100,000 Arrows')).toBe('Borrowing 100,000 Arrows');
  });

  it('repairs noisy OCR titles with digit/symbol confusions and border artifacts', () => {
    expect(normalizeOcrTitle('Rhystlc 5tudy')).toBe('rhystlc study');
    expect(normalizeOcrTitle('| S0l Ring  1 |')).toBe('sol ring');
    expect(normalizeOcrTitle('  Rhyst!c 5tudy {2}{U}  ')).toBe('rhystic study');
    expect(normalizeOcrTitle('Lim-Dûl’s Vault UB')).toBe('lim duls vault');
    // Multi-line capture where line 1 is stray border noise
    expect(normalizeOcrTitle('|\nRhystic Study 2U')).toBe('rhystic study');
    // Preserves numeric tokens not mixed with letters
    expect(normalizeOcrTitle('+2 Mace 1W')).toBe('2 mace');
  });

  it('normalizes collector numbers: strips leading zeros, preserves suffixes, strips promo stars', () => {
    expect(normalizeCollectorNumber('0183')).toBe('183');
    expect(normalizeCollectorNumber('0001')).toBe('1');
    expect(normalizeCollectorNumber('000')).toBe('0');
    expect(normalizeCollectorNumber('007p')).toBe('7p');
    expect(normalizeCollectorNumber('7P')).toBe('7p');
    expect(normalizeCollectorNumber('0183A')).toBe('183a');
    expect(normalizeCollectorNumber('0110★')).toBe('110');
    expect(normalizeCollectorNumber('110★')).toBe('110');
    expect(normalizeCollectorNumber('183/249')).toBe('183');
    expect(normalizeCollectorNumber('007p/249')).toBe('7p');
    expect(normalizeCollectorNumber('#042')).toBe('42');
    expect(normalizeCollectorNumber('A-012')).toBe('a-12');
    expect(normalizeCollectorNumber('   ')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// 2. Collector Strip Parser
// ---------------------------------------------------------------------------

describe('parseCollectorStrip', () => {
  it('parses post-2023 strips (`R 0183 MKM · EN`, `M 0042 · DSK · EN`)', () => {
    const mkm = parseCollectorStrip('R 0183 MKM · EN');
    expect(mkm).not.toBeNull();
    expect(mkm!.setCode).toBe('mkm');
    expect(mkm!.collectorNumber).toBe('0183');
    expect(mkm!.collectorNorm).toBe('183');
    expect(mkm!.rarityCode).toBe('R');
    expect(mkm!.rarity).toBe('rare');
    expect(mkm!.language).toBe('en');
    expect(mkm!.confidence).toBeGreaterThanOrEqual(0.95);

    const dsk = parseCollectorStrip('M 0042 · DSK · EN');
    expect(dsk).not.toBeNull();
    expect(dsk!.setCode).toBe('dsk');
    expect(dsk!.collectorNumber).toBe('0042');
    expect(dsk!.collectorNorm).toBe('42');
    expect(dsk!.rarityCode).toBe('M');
    expect(dsk!.rarity).toBe('mythic');
    expect(dsk!.language).toBe('en');
    expect(dsk!.confidence).toBeGreaterThanOrEqual(0.95);
  });

  it('parses two-line bottom-left strips with copyright boilerplate', () => {
    const strip = parseCollectorStrip(
      'R 0413\n2X2 • EN  🖌 Magali Villeneuve\n™ & © 2022 Wizards of the Coast',
    );
    expect(strip).not.toBeNull();
    expect(strip!.setCode).toBe('2x2');
    expect(strip!.collectorNumber).toBe('0413');
    expect(strip!.collectorNorm).toBe('413');
    expect(strip!.rarityCode).toBe('R');
    expect(strip!.rarity).toBe('rare');
    expect(strip!.language).toBe('en');
  });

  it('parses classic M15 fraction variants (`183/249 MKM`, `183/249 C`, `007p/249`)', () => {
    const withSet = parseCollectorStrip('183/249 MKM');
    expect(withSet).not.toBeNull();
    expect(withSet!.setCode).toBe('mkm');
    expect(withSet!.collectorNumber).toBe('183');
    expect(withSet!.collectorNorm).toBe('183');
    expect(withSet!.confidence).toBeGreaterThanOrEqual(0.8);

    const withRarity = parseCollectorStrip('183/249 C');
    expect(withRarity).not.toBeNull();
    expect(withRarity!.setCode).toBeNull();
    expect(withRarity!.collectorNumber).toBe('183');
    expect(withRarity!.collectorNorm).toBe('183');
    expect(withRarity!.rarityCode).toBe('C');
    expect(withRarity!.rarity).toBe('common');

    const promoFrac = parseCollectorStrip('007p/249');
    expect(promoFrac).not.toBeNull();
    expect(promoFrac!.setCode).toBeNull();
    expect(promoFrac!.collectorNumber).toBe('007p');
    expect(promoFrac!.collectorNorm).toBe('7p');
  });

  it('parses promo star strips (`P 0110★ LTR`) and OCR O->0 confusion', () => {
    const promo = parseCollectorStrip('P 0110★ LTR');
    expect(promo).not.toBeNull();
    expect(promo!.setCode).toBe('ltr');
    expect(promo!.collectorNumber).toBe('0110★');
    expect(promo!.collectorNorm).toBe('110');
    expect(promo!.rarityCode).toBe('P');
    expect(promo!.rarity).toBe('promo');
    expect(promo!.confidence).toBeGreaterThanOrEqual(0.88);

    const ocrZero = parseCollectorStrip('R O183 MKM · EN');
    expect(ocrZero).not.toBeNull();
    expect(ocrZero!.collectorNorm).toBe('183');
    expect(ocrZero!.setCode).toBe('mkm');

    const wh40k = parseCollectorStrip('R 0042 40K · EN');
    expect(wh40k).not.toBeNull();
    expect(wh40k!.setCode).toBe('40k');
    expect(wh40k!.collectorNorm).toBe('42');

    const tenth = parseCollectorStrip('183/383 10E');
    expect(tenth).not.toBeNull();
    expect(tenth!.setCode).toBe('10e');
    expect(tenth!.collectorNorm).toBe('183');
  });

  it('returns null on blank text or copyright-only / gibberish lines', () => {
    expect(parseCollectorStrip('')).toBeNull();
    expect(parseCollectorStrip('   \n  ')).toBeNull();
    expect(parseCollectorStrip('™ & © 2024 Wizards of the Coast')).toBeNull();
    expect(parseCollectorStrip('Illustrated by Kev Walker')).toBeNull();
  });

  it('parses real white-chute stack bottom strips including peeking-card duplicate lines (TLE 0156, TLA 0149, MAR 0096)', () => {
    const coastalPiracy = parseCollectorStrip(
      'U 0156\nTLE · EN NATHANIEL HIMAWAN\nTLE · EN NATHANIEL HIMAWAN',
    );
    expect(coastalPiracy).not.toBeNull();
    expect(coastalPiracy!.setCode).toBe('tle');
    expect(coastalPiracy!.collectorNumber).toBe('0156');
    expect(coastalPiracy!.collectorNorm).toBe('156');
    expect(coastalPiracy!.rarityCode).toBe('U');
    expect(coastalPiracy!.rarity).toBe('uncommon');
    expect(coastalPiracy!.language).toBe('en');
    expect(coastalPiracy!.confidence).toBeGreaterThanOrEqual(0.95);

    const priceOfFreedom = parseCollectorStrip('U 0149\nTLA · EN KOTAKAN');
    expect(priceOfFreedom).not.toBeNull();
    expect(priceOfFreedom!.setCode).toBe('tla');
    expect(priceOfFreedom!.collectorNumber).toBe('0149');
    expect(priceOfFreedom!.collectorNorm).toBe('149');
    expect(priceOfFreedom!.rarityCode).toBe('U');
    expect(priceOfFreedom!.rarity).toBe('uncommon');
    expect(priceOfFreedom!.language).toBe('en');
    expect(priceOfFreedom!.confidence).toBeGreaterThanOrEqual(0.95);

    const warleadersCall = parseCollectorStrip('M 0096\nMAR · EN GEORGE PÉREZ & TOM SMITH');
    expect(warleadersCall).not.toBeNull();
    expect(warleadersCall!.setCode).toBe('mar');
    expect(warleadersCall!.collectorNumber).toBe('0096');
    expect(warleadersCall!.collectorNorm).toBe('96');
    expect(warleadersCall!.rarityCode).toBe('M');
    expect(warleadersCall!.rarity).toBe('mythic');
    expect(warleadersCall!.language).toBe('en');
    expect(warleadersCall!.confidence).toBeGreaterThanOrEqual(0.95);
  });

  it('parses Seasoned Cryomancer FRA #0324 collector strip and OCR kerning/delimiter variants cleanly', () => {
    const withArtist = parseCollectorStrip('M 0324\nFRA · EN CHRIS RALLIS');
    expect(withArtist).not.toBeNull();
    expect(withArtist!.setCode).toBe('fra');
    expect(withArtist!.collectorNumber).toBe('0324');
    expect(withArtist!.collectorNorm).toBe('324');
    expect(withArtist!.rarityCode).toBe('M');
    expect(withArtist!.rarity).toBe('mythic');
    expect(withArtist!.language).toBe('en');

    const withDotArtist = parseCollectorStrip('M 0324\nFRA · EN · CHRIS RALLIS');
    expect(withDotArtist?.setCode).toBe('fra');
    expect(withDotArtist?.collectorNorm).toBe('324');
    expect(withDotArtist?.rarityCode).toBe('M');

    const fused = parseCollectorStrip('M0324\nFRA • EN');
    expect(fused?.setCode).toBe('fra');
    expect(fused?.collectorNorm).toBe('324');
    expect(fused?.rarityCode).toBe('M');

    const fusedAlone = parseCollectorStrip('M0324');
    expect(fusedAlone?.collectorNorm).toBe('324');
    expect(fusedAlone?.rarityCode).toBe('M');

    const spacedAlone = parseCollectorStrip('M 0324');
    expect(spacedAlone?.collectorNorm).toBe('324');
    expect(spacedAlone?.rarityCode).toBe('M');

    const paddedAlone = parseCollectorStrip('0324');
    expect(paddedAlone?.collectorNorm).toBe('324');

    expect(parseCollectorStrip('FRA • EN')?.setCode).toBe('fra');
    expect(parseCollectorStrip('FRA - EN')?.setCode).toBe('fra');
    expect(parseCollectorStrip('FRA · EN')?.setCode).toBe('fra');

    // Ensure set codes starting with a rarity letter (e.g. M21) are NOT misparsed as fused collector numbers
    const m21 = parseCollectorStrip('M21 · EN');
    expect(m21?.setCode).toBe('m21');
    expect(m21?.collectorNorm).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. Fuzzy Title Similarity & Candidate Ranking
// ---------------------------------------------------------------------------

describe('computeTitleSimilarity & rankTitleCandidates', () => {
  it('scores noisy OCR `Rhystlc 5tudy` high against `Rhystic Study` and ranks it #1', () => {
    const sim = computeTitleSimilarity('Rhystlc 5tudy', 'Rhystic Study');
    expect(sim).toBeGreaterThan(0.88);

    const ranked = rankTitleCandidates('Rhystlc 5tudy', SAMPLE_ORACLE_CARDS);
    expect(ranked.length).toBeGreaterThanOrEqual(1);
    expect(ranked[0]!.oracleId).toBe('oracle-rhystic-study');
    expect(ranked[0]!.score).toBeGreaterThan(0.88);
    expect(ranked[0]!.matchKind).toBe('fuzzy');
  });

  it('gives exact score 1.0 for exact name_norm and DFC front-face matches', () => {
    const exact = rankTitleCandidates('Rhystic Study 2U', SAMPLE_ORACLE_CARDS);
    expect(exact[0]!.oracleId).toBe('oracle-rhystic-study');
    expect(exact[0]!.score).toBe(1);
    expect(exact[0]!.matchKind).toBe('exact');

    const dfc = rankTitleCandidates('Delver of Secrets', SAMPLE_ORACLE_CARDS);
    expect(dfc[0]!.oracleId).toBe('oracle-delver');
    expect(dfc[0]!.score).toBe(1);
    expect(dfc[0]!.matchKind).toBe('exact');

    const mdfc = rankTitleCandidates('Esika, God of the Tree 1GG', SAMPLE_ORACLE_CARDS);
    expect(mdfc[0]!.oracleId).toBe('oracle-esika');
    expect(mdfc[0]!.score).toBe(1);
    expect(mdfc[0]!.matchKind).toBe('exact');
  });

  it('filters out low-similarity noise below minScore threshold', () => {
    expect(computeTitleSimilarity('Sol Ring', 'Rhystic Study')).toBeLessThan(0.3);
    const ranked = rankTitleCandidates('Completely Unrelated Card', SAMPLE_ORACLE_CARDS, 0.78);
    expect(ranked).toEqual([]);
  });

  it('handles diacritics and punctuation seamlessly', () => {
    const ranked = rankTitleCandidates('Lim-Duls Vault', SAMPLE_ORACLE_CARDS);
    expect(ranked[0]!.oracleId).toBe('oracle-lim-duls-vault');
    expect(ranked[0]!.score).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 4. MultiFrameVoter (Clean Frame 1 Fast Commit vs 3-Frame Foil Glare Vote)
// ---------------------------------------------------------------------------

describe('MultiFrameVoter', () => {
  it('immediately commits on Frame 1 in Quick Mode when confidence >= 0.92 and collector strip matches', () => {
    const voter = new MultiFrameVoter({ quickMode: true });
    const decision = voter.addFrame(
      {
        titleText: 'Rhystic Study 2U',
        bottomStripText: 'R 0025 WOT · EN',
        titleConfidence: 0.96,
        bottomConfidence: 0.94,
        timestampMs: 1000,
      },
      SAMPLE_ORACLE_CARDS,
    );

    expect(decision.status).toBe('committed');
    expect(decision.reason).toBe('fast_commit');
    expect(decision.framesSeen).toBe(1);
    expect(decision.winner?.oracleId).toBe('oracle-rhystic-study');
    expect(decision.parsedCollector?.setCode).toBe('wot');
    expect(decision.parsedCollector?.collectorNorm).toBe('25');
    expect(decision.confidence).toBeGreaterThanOrEqual(0.92);
  });

  it('immediately commits on Frame 1 in Quick Mode for exact full-card-name matches (len >= 4, conf >= 0.90) even without a collector strip, while keeping short/fuzzy/low-conf cards on multi-frame voting', () => {
    const realStackCards: OracleCard[] = [
      ...SAMPLE_ORACLE_CARDS,
      makeOracleCard({ id: 9, oracleId: 'oracle-coastal-piracy', name: 'Coastal Piracy' }),
      makeOracleCard({ id: 10, oracleId: 'oracle-price-of-freedom', name: 'Price of Freedom' }),
      makeOracleCard({ id: 11, oracleId: 'oracle-warleaders-call', name: "Warleader's Call" }),
      makeOracleCard({ id: 12, oracleId: 'oracle-opt', name: 'Opt' }),
    ];

    const voter = new MultiFrameVoter({ quickMode: true });

    // Borderless Warleader's Call with exact title and no collector strip -> Frame-1 fast commit!
    const dBorderless = voter.addFrame(
      {
        titleText: "Warleader's Call",
        bottomStripText: '',
        titleConfidence: 0.95,
        timestampMs: 1000,
      },
      realStackCards,
    );
    expect(dBorderless.status).toBe('committed');
    expect(dBorderless.reason).toBe('fast_commit');
    expect(dBorderless.framesSeen).toBe(1);
    expect(dBorderless.winner?.oracleId).toBe('oracle-warleaders-call');

    // Exact Coastal Piracy at 0.90 confidence without bottom strip -> Frame-1 fast commit!
    voter.reset();
    const dCoastal = voter.addFrame(
      {
        titleText: 'Coastal Piracy',
        bottomStripText: '',
        titleConfidence: 0.9,
        timestampMs: 1100,
      },
      realStackCards,
    );
    expect(dCoastal.status).toBe('committed');
    expect(dCoastal.reason).toBe('fast_commit');
    expect(dCoastal.winner?.oracleId).toBe('oracle-coastal-piracy');

    // Very short 3-letter card ("Opt") without collector strip -> waits for multi-frame consensus
    voter.reset();
    const dShort = voter.addFrame(
      {
        titleText: 'Opt',
        bottomStripText: '',
        titleConfidence: 0.96,
        timestampMs: 1200,
      },
      realStackCards,
    );
    expect(dShort.status).toBe('pending');

    // Fuzzy title ("Rhystlc 5tudy", score ~0.907 < 0.92) without collector strip -> waits for multi-frame consensus
    voter.reset();
    const dFuzzy = voter.addFrame(
      {
        titleText: 'Rhystlc 5tudy',
        bottomStripText: '',
        titleConfidence: 0.96,
        timestampMs: 1300,
      },
      realStackCards,
    );
    expect(dFuzzy.status).toBe('pending');

    // Clean 1-char OCR typo ("Rhystic 5tudy", score >= 0.92) with clear margin >= 0.12 over #2 -> Frame-1 fast commit!
    voter.reset();
    const dClearMargin = voter.addFrame(
      {
        titleText: 'Rhystic 5tudy',
        bottomStripText: '',
        titleConfidence: 0.96,
        timestampMs: 1400,
      },
      realStackCards,
    );
    expect(dClearMargin.status).toBe('committed');
    expect(dClearMargin.reason).toBe('fast_commit');
    expect(dClearMargin.framesSeen).toBe(1);
    expect(dClearMargin.winner?.oracleId).toBe('oracle-rhystic-study');

    // Ambiguous close #2 candidate (margin < 0.12) -> stays pending for Frame-2 consensus!
    voter.reset();
    const ambiguousPool: OracleCard[] = [
      makeOracleCard({ id: 20, oracleId: 'oracle-elvish-mystic', name: 'Elvish Mystic' }),
      makeOracleCard({ id: 21, oracleId: 'oracle-elvish-mystics', name: 'Elvish Mystics' }),
    ];
    const dAmbiguous = voter.addFrame(
      {
        titleText: 'Elvish Myst1c',
        bottomStripText: '',
        titleConfidence: 0.97,
        timestampMs: 1500,
      },
      ambiguousPool,
    );
    expect(dAmbiguous.status).toBe('pending');
  });

  it('does NOT fast-commit on Frame 1 when collector strip is missing or confidence is low; votes across 3 foil-glare frames', () => {
    const voter = new MultiFrameVoter({ quickMode: true, maxFrames: 3, consensusVotes: 2 });

    // Frame 1: heavy foil glare -> garbled title, no match
    const d1 = voter.addFrame(
      {
        titleText: '### glare ###',
        bottomStripText: '',
        titleConfidence: 0.4,
        timestampMs: 1000,
      },
      SAMPLE_ORACLE_CARDS,
    );
    expect(d1.status).toBe('pending');
    expect(d1.reason).toBe('awaiting_frames');
    expect(d1.framesSeen).toBe(1);

    // Frame 2: slight hand tilt -> noisy title matches Rhystic Study, low OCR confidence, no collector yet
    const d2 = voter.addFrame(
      {
        titleText: 'Rhystlc 5tudy',
        bottomStripText: '',
        titleConfidence: 0.78,
        timestampMs: 1085,
      },
      SAMPLE_ORACLE_CARDS,
    );
    expect(d2.status).toBe('pending');
    expect(d2.framesSeen).toBe(2);

    // Frame 3: glare shifts off title & bottom strip -> consensus reached!
    const d3 = voter.addFrame(
      {
        titleText: 'Rhystic 5tudy',
        bottomStripText: 'R 0025 WOT · EN',
        titleConfidence: 0.88,
        timestampMs: 1170,
      },
      SAMPLE_ORACLE_CARDS,
    );
    expect(d3.status).toBe('committed');
    expect(d3.reason).toBe('consensus');
    expect(d3.framesSeen).toBe(3);
    expect(d3.voteCount).toBe(2);
    expect(d3.winner?.oracleId).toBe('oracle-rhystic-study');
    expect(d3.parsedCollector?.setCode).toBe('wot');
    expect(d3.parsedCollector?.collectorNorm).toBe('25');
  });

  it('picks majority winner when 3 frames disagree (2 votes vs 1 vote) and resets cleanly', () => {
    const voter = new MultiFrameVoter({ quickMode: false, maxFrames: 3, consensusVotes: 2 });

    const d1 = voter.addFrame(
      { titleText: 'Mystic Remora', titleConfidence: 0.85, timestampMs: 0 },
      SAMPLE_ORACLE_CARDS,
    );
    expect(d1.status).toBe('pending');

    const d2 = voter.addFrame(
      { titleText: 'Rhystlc 5tudy', titleConfidence: 0.84, timestampMs: 80 },
      SAMPLE_ORACLE_CARDS,
    );
    expect(d2.status).toBe('pending');

    const d3 = voter.addFrame(
      { titleText: 'Rhystic Study', titleConfidence: 0.91, timestampMs: 160 },
      SAMPLE_ORACLE_CARDS,
    );
    expect(d3.status).toBe('committed');
    expect(d3.winner?.oracleId).toBe('oracle-rhystic-study');
    expect(d3.voteCount).toBe(2);

    voter.reset();
    expect(voter.frameCount).toBe(0);
  });

  it('rejects single low-confidence vote on window timeout (250ms) and commits high-confidence (>= 0.92) vote on timeout', () => {
    const voter = new MultiFrameVoter({ quickMode: true, maxFrames: 3, windowMs: 250 });

    // Single 0.85 vote + unreadable glare after 250ms -> rejected (no false commit)
    const d1 = voter.addFrame(
      { titleText: 'Sol Ring', titleConfidence: 0.85, timestampMs: 100 },
      SAMPLE_ORACLE_CARDS,
    );
    expect(d1.status).toBe('pending');

    const d2 = voter.addFrame(
      { titleText: 'unreadable glare', titleConfidence: 0.3, timestampMs: 360 },
      SAMPLE_ORACLE_CARDS,
    );
    expect(d2.status).toBe('rejected');
    expect(d2.reason).toBe('no_match');
    expect(d2.winner).toBeNull();

    // Strict mode (quickMode=false): single >= 0.92 confidence vote commits on timeout
    const strictVoter = new MultiFrameVoter({ quickMode: false, maxFrames: 3, windowMs: 250 });
    const s1 = strictVoter.addFrame(
      { titleText: 'Sol Ring', titleConfidence: 0.95, timestampMs: 100 },
      SAMPLE_ORACLE_CARDS,
    );
    expect(s1.status).toBe('pending');
    const s2 = strictVoter.addFrame(
      { titleText: 'unreadable glare', titleConfidence: 0.3, timestampMs: 360 },
      SAMPLE_ORACLE_CARDS,
    );
    expect(s2.status).toBe('committed');
    expect(s2.reason).toBe('window_timeout');
    expect(s2.winner?.oracleId).toBe('oracle-sol-ring');

    // All frames fail
    voter.reset();
    voter.addFrame({ titleText: '???', timestampMs: 0 }, SAMPLE_ORACLE_CARDS);
    voter.addFrame({ titleText: '!!!', timestampMs: 80 }, SAMPLE_ORACLE_CARDS);
    const rejected = voter.addFrame({ titleText: '...', timestampMs: 160 }, SAMPLE_ORACLE_CARDS);
    expect(rejected.status).toBe('rejected');
    expect(rejected.reason).toBe('no_match');
    expect(rejected.winner).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 5. Printing Selection & Set Lock Disambiguation
// ---------------------------------------------------------------------------

describe('selectPrinting', () => {
  const printings: Printing[] = [
    makePrinting({
      scryfallId: 'p-pcy-45',
      oracleId: 'oracle-rhystic-study',
      setCode: 'pcy',
      collectorNumber: '45',
      releasedAt: '2000-06-05',
    }),
    makePrinting({
      scryfallId: 'p-jmp-169',
      oracleId: 'oracle-rhystic-study',
      setCode: 'jmp',
      collectorNumber: '169',
      releasedAt: '2020-07-17',
    }),
    makePrinting({
      scryfallId: 'p-wot-25',
      oracleId: 'oracle-rhystic-study',
      setCode: 'wot',
      collectorNumber: '25',
      releasedAt: '2023-09-08',
    }),
    makePrinting({
      scryfallId: 'p-wot-67',
      oracleId: 'oracle-rhystic-study',
      setCode: 'wot',
      collectorNumber: '67',
      releasedAt: '2023-09-08',
    }),
  ];

  it('selects exact (setCode, collectorNorm) match with zero disambiguation', () => {
    const res = selectPrinting(printings, {
      setCode: 'WOT',
      collectorNorm: '0025',
      quickMode: false,
    });
    expect(res.printing?.scryfallId).toBe('p-wot-25');
    expect(res.matchSource).toBe('exact_printing');
    expect(res.needsDisambiguation).toBe(false);
  });

  it('uses Set Lock when bottom collector strip is absent (e.g. pre-M15 / occluded)', () => {
    const res = selectPrinting(printings, {
      setLockCodes: ['jmp'],
      quickMode: false,
    });
    expect(res.printing?.scryfallId).toBe('p-jmp-169');
    expect(res.matchSource).toBe('set_lock_fallback');
    expect(res.needsDisambiguation).toBe(false);
  });

  it('combines Set Lock with collectorNorm when setCode was occluded', () => {
    const res = selectPrinting(printings, {
      collectorNorm: '67',
      setLockCodes: ['wot'],
      quickMode: false,
    });
    expect(res.printing?.scryfallId).toBe('p-wot-67');
    expect(res.matchSource).toBe('set_lock_fallback');
    expect(res.needsDisambiguation).toBe(false);
  });

  it('falls back to canonicalScryfallId or most recent (releasedAt DESC) in Quick Mode', () => {
    const withCanonical = selectPrinting(printings, {
      canonicalScryfallId: 'p-jmp-169',
      quickMode: true,
    });
    expect(withCanonical.printing?.scryfallId).toBe('p-jmp-169');
    expect(withCanonical.matchSource).toBe('canonical_fallback');
    expect(withCanonical.needsDisambiguation).toBe(false);

    const mostRecent = selectPrinting(printings, {
      quickMode: true,
    });
    expect(mostRecent.printing?.setCode).toBe('wot');
    expect(mostRecent.matchSource).toBe('canonical_fallback');
    expect(mostRecent.needsDisambiguation).toBe(false);
  });

  it('flags needsDisambiguation: true in Strict Mode when multiple printings match', () => {
    const strictRes = selectPrinting(printings, {
      canonicalScryfallId: 'p-wot-25',
      quickMode: false,
    });
    expect(strictRes.matchSource).toBe('ambiguous');
    expect(strictRes.needsDisambiguation).toBe(true);
    expect(strictRes.candidatePrintings).toHaveLength(4);
    // Still suggests canonical printing as default preview selection
    expect(strictRes.printing?.scryfallId).toBe('p-wot-25');
  });

  it('prefers regular black-border base-set #57 over same-date Extended Art #402, Borderless, Showcase, Foil-Only, and Serialized Promo variants even when canonicalScryfallId pointed to a promo/variant', () => {
    const serialized = makePrinting({
      scryfallId: '00000001-serialized', // lowest UUID would have won under old random UUID tie-break!
      oracleId: 'oracle-agent-coulson',
      setCode: 'msh',
      collectorNumber: '510',
      releasedAt: '2026-06-15',
      finishesMask: 2, // foil-only
      borderColor: 'borderless',
      frameEffects: ['showcase'],
      promoTypes: ['serialized', 'boosterfun'],
    });
    const borderlessPromo = makePrinting({
      scryfallId: '00000002-borderless',
      oracleId: 'oracle-agent-coulson',
      setCode: 'msh',
      collectorNumber: '450',
      releasedAt: '2026-06-15',
      finishesMask: 3,
      borderColor: 'borderless',
      frameEffects: [],
      promoTypes: ['boosterfun'],
    });
    const showcase = makePrinting({
      scryfallId: '00000003-showcase',
      oracleId: 'oracle-agent-coulson',
      setCode: 'msh',
      collectorNumber: '380',
      releasedAt: '2026-06-15',
      finishesMask: 3,
      borderColor: 'black',
      frameEffects: ['showcase'],
      promoTypes: [],
    });
    const extendedArt = makePrinting({
      scryfallId: '00000004-extendedart',
      oracleId: 'oracle-agent-coulson',
      setCode: 'msh',
      collectorNumber: '402',
      releasedAt: '2026-06-15',
      finishesMask: 3,
      borderColor: 'black',
      frameEffects: ['extendedart'],
      promoTypes: [],
    });
    const foilOnlyRegular = makePrinting({
      scryfallId: '00000005-foilonly',
      oracleId: 'oracle-agent-coulson',
      setCode: 'msh',
      collectorNumber: '57★',
      releasedAt: '2026-06-15',
      finishesMask: 2,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
    });
    const collectorNumberVariant = makePrinting({
      scryfallId: '00000006-highcol',
      oracleId: 'oracle-agent-coulson',
      setCode: 'msh',
      collectorNumber: '402',
      releasedAt: '2026-06-15',
      finishesMask: 3,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
    });
    const regularBase = makePrinting({
      scryfallId: 'ffffffff-regular-57', // highest UUID — MUST still win!
      oracleId: 'oracle-agent-coulson',
      setCode: 'msh',
      collectorNumber: '57',
      releasedAt: '2026-06-15',
      finishesMask: 3,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
    });

    // Strict lexicographic score ordering
    expect(scoreRegularPrintingPreference(regularBase)).toBeGreaterThan(
      scoreRegularPrintingPreference(foilOnlyRegular),
    );
    expect(scoreRegularPrintingPreference(foilOnlyRegular)).toBeGreaterThan(
      scoreRegularPrintingPreference(extendedArt),
    );
    expect(scoreRegularPrintingPreference(extendedArt)).toBeGreaterThan(
      scoreRegularPrintingPreference(borderlessPromo),
    );
    expect(scoreRegularPrintingPreference(borderlessPromo)).toBeGreaterThan(
      scoreRegularPrintingPreference(serialized),
    );

    const allVariants = [
      serialized,
      borderlessPromo,
      showcase,
      extendedArt,
      foilOnlyRegular,
      collectorNumberVariant,
      regularBase,
    ];

    // Even when an existing snapshot's canonicalScryfallId pointed to Serialized, Extended Art,
    // or a higher collector-number variant in the same set, selectPrinting MUST pick regular #57!
    for (const staleCanonical of [
      serialized.scryfallId,
      borderlessPromo.scryfallId,
      showcase.scryfallId,
      extendedArt.scryfallId,
      collectorNumberVariant.scryfallId,
      null,
    ]) {
      const res = selectPrinting(allVariants, {
        canonicalScryfallId: staleCanonical,
        quickMode: true,
      });
      expect(res.printing?.scryfallId).toBe(regularBase.scryfallId);
      expect(res.matchSource).toBe('canonical_fallback');
    }

    // Set-only and Set-Lock fallbacks also pick regular #57
    const setOnly = selectPrinting(allVariants, {
      setCode: 'msh',
      canonicalScryfallId: extendedArt.scryfallId,
      quickMode: true,
    });
    expect(setOnly.printing?.scryfallId).toBe(regularBase.scryfallId);

    const setLock = selectPrinting(allVariants, {
      setLockCodes: ['msh'],
      canonicalScryfallId: serialized.scryfallId,
      quickMode: true,
    });
    expect(setLock.printing?.scryfallId).toBe(regularBase.scryfallId);

    // Exact (setCode, collectorNorm) match still selects Extended Art #402 when explicitly read!
    const exactExtended = selectPrinting([regularBase, extendedArt], {
      setCode: 'msh',
      collectorNorm: '0402',
      quickMode: true,
    });
    expect(exactExtended.printing?.scryfallId).toBe(extendedArt.scryfallId);
    expect(exactExtended.matchSource).toBe('exact_printing');
  });

  it('penalizes Secret Lair / Masterpiece / prerelease sets and prefers cheapest regular printing on ambiguous fallback while preserving exact collector match', () => {
    const cheapCommander = makePrinting({
      scryfallId: 'p-cmm-regular',
      oracleId: 'oracle-sol-ring',
      setCode: 'cmm',
      collectorNumber: '410',
      releasedAt: '2023-08-04',
      finishesMask: 3,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
    });
    const expensiveOld = makePrinting({
      scryfallId: 'p-rev-old',
      oracleId: 'oracle-sol-ring',
      setCode: '3ed',
      collectorNumber: '274',
      releasedAt: '1994-04-11',
      finishesMask: 1,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
    });
    const expensiveRecentRegular = makePrinting({
      scryfallId: 'p-fdn-regular',
      oracleId: 'oracle-sol-ring',
      setCode: 'fdn',
      collectorNumber: '120',
      releasedAt: '2024-11-15',
      finishesMask: 3,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
    });
    const secretLair = makePrinting({
      scryfallId: 'p-sld-1420',
      oracleId: 'oracle-sol-ring',
      setCode: 'sld',
      collectorNumber: '1420',
      releasedAt: '2026-01-10', // newest!
      finishesMask: 3,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
    });
    const prereleasePromo = makePrinting({
      scryfallId: 'p-pmkm-10',
      oracleId: 'oracle-sol-ring',
      setCode: 'pmkm',
      collectorNumber: '10',
      releasedAt: '2026-02-01',
      finishesMask: 3,
      borderColor: 'black',
      frameEffects: [],
      promoTypes: [],
    });

    // Special collector sets score strictly lower than standard retail sets
    expect(scoreRegularPrintingPreference(cheapCommander)).toBeGreaterThan(
      scoreRegularPrintingPreference(secretLair),
    );
    expect(scoreRegularPrintingPreference(cheapCommander)).toBeGreaterThan(
      scoreRegularPrintingPreference(prereleasePromo),
    );

    const all = [secretLair, prereleasePromo, expensiveRecentRegular, expensiveOld, cheapCommander];
    const priceCentsByScryfallId = {
      [cheapCommander.scryfallId]: 40, // $0.40
      [expensiveRecentRegular.scryfallId]: 350, // $3.50
      [expensiveOld.scryfallId]: 2500, // $25.00
      [secretLair.scryfallId]: 4500, // $45.00
      [prereleasePromo.scryfallId]: 1200, // $12.00
    };

    // Ambiguous fallback (no collector strip): $0.40 regular printing beats newer $45 Secret Lair,
    // newer $3.50 regular, prerelease $12 promo, AND older $25 printing!
    const fallbackRes = selectPrinting(all, {
      canonicalScryfallId: secretLair.scryfallId,
      quickMode: true,
      priceCentsByScryfallId,
    });
    expect(fallbackRes.printing?.scryfallId).toBe(cheapCommander.scryfallId);
    expect(fallbackRes.matchSource).toBe('canonical_fallback');

    // Exact (setCode: 'sld', collectorNorm: '1420') collector read STILL picks the Secret Lair!
    const exactSld = selectPrinting(all, {
      setCode: 'sld',
      collectorNorm: '1420',
      quickMode: true,
      priceCentsByScryfallId,
    });
    expect(exactSld.printing?.scryfallId).toBe(secretLair.scryfallId);
    expect(exactSld.matchSource).toBe('exact_printing');
  });
});

describe('Alt-name / flavor_name alias matching & trigram deduplication', () => {
  it('ranks exact and fuzzy flavor_name aliases (e.g. Star Trek Mutavault = Galactic Menagerie) and attaches matchedAlias', () => {
    const mutavault = makeOracleCard({
      id: 501,
      oracleId: 'orc-mutavault',
      name: 'Mutavault',
      edhrecRank: 420,
      aliasNames: ['Galactic Menagerie'],
    });
    const other = makeOracleCard({
      id: 502,
      oracleId: 'orc-other',
      name: 'Galactic Wayfarer',
      edhrecRank: 3000,
    });

    const exactAlias = rankTitleCandidates('Galactic Menagerie', [mutavault, other]);
    expect(exactAlias).toHaveLength(1);
    expect(exactAlias[0]?.oracleId).toBe('orc-mutavault');
    expect(exactAlias[0]?.score).toBe(1);
    expect(exactAlias[0]?.matchKind).toBe('exact');
    expect(exactAlias[0]?.matchedAlias).toBe('Galactic Menagerie');

    const fuzzyAlias = rankTitleCandidates('Gaiactic Menagerle', [mutavault, other]);
    expect(fuzzyAlias[0]?.oracleId).toBe('orc-mutavault');
    expect(fuzzyAlias[0]?.score).toBeGreaterThanOrEqual(0.85);
    expect(fuzzyAlias[0]?.matchedAlias).toBe('Galactic Menagerie');

    // Canonical title match does NOT set matchedAlias
    const canonical = rankTitleCandidates('Mutavault', [mutavault, other]);
    expect(canonical[0]?.oracleId).toBe('orc-mutavault');
    expect(canonical[0]?.score).toBe(1);
    expect(canonical[0]?.matchedAlias).toBeUndefined();
  });

  it('deduplicates canonical + alias trigram entries by oracleId keeping the best score', () => {
    const idx = new InMemoryTrigramIndex([
      { oracleId: 'orc-mutavault', nameNorm: 'mutavault', edhrecRank: 420 },
      { oracleId: 'orc-mutavault', nameNorm: 'galactic menagerie', edhrecRank: 420 },
      { oracleId: 'orc-sol-ring', nameNorm: 'sol ring', edhrecRank: 1 },
    ]);

    const hits = idx.query('8alactic Menagerie', 5);
    expect(hits.filter((h) => h.oracleId === 'orc-mutavault')).toHaveLength(1);
    expect(hits[0]?.oracleId).toBe('orc-mutavault');
    expect(hits[0]?.score).toBeGreaterThan(0.75);
  });
});
