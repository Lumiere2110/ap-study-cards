'use strict';

/** アプリ固有のデータ操作（科目・カード・統計） */
const Store = (() => {
  const CATEGORIES = ['テクノロジ系', 'マネジメント系', 'ストラテジ系', '午後対策', 'その他'];

  const AP_TEMPLATE = [
    ['テクノロジ系', ['基礎理論', 'アルゴリズムとプログラミング', 'コンピュータシステム', 'ヒューマンインタフェース・マルチメディア', 'データベース', 'ネットワーク', 'セキュリティ', '開発技術']],
    ['マネジメント系', ['プロジェクトマネジメント', 'サービスマネジメント', 'システム監査']],
    ['ストラテジ系', ['システム戦略・システム企画', '経営戦略', '企業活動・法務']],
    ['午後対策', ['午後問題 演習']],
  ];

  async function decks() {
    const list = await DB.getAll('decks');
    return list.sort((a, b) =>
      CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category) || a.createdAt - b.createdAt);
  }

  async function createDeck(name, category) {
    const deck = { id: uid(), name, category: CATEGORIES.includes(category) ? category : 'その他', createdAt: Date.now() };
    await DB.put('decks', deck);
    return deck;
  }

  async function createTemplateDecks() {
    const existing = new Set((await decks()).map(d => d.name));
    let t = Date.now();
    const list = [];
    for (const [category, names] of AP_TEMPLATE) {
      for (const name of names) {
        if (!existing.has(name)) list.push({ id: uid(), name, category, createdAt: t++ });
      }
    }
    await DB.putMany('decks', list);
    return list.length;
  }

  /**
   * 組み込みの一問一答問題集（QUESTION_BANK）を追加する。
   * 科目がなければ作成し、カード ID を問題文から決めることで登録済みの問題は追加しない。
   */
  async function addQuestionBank() {
    await createTemplateDecks();
    const deckByName = new Map((await decks()).map(d => [d.name, d]));
    const existing = new Set((await DB.getAll('cards')).map(c => c.id));
    const list = [];
    let t = Date.now();
    for (const [name, questions] of Object.entries(QUESTION_BANK)) {
      const deck = deckByName.get(name);
      if (!deck) continue;
      for (const [front, back, note = ''] of questions) {
        const id = 'qb-' + hashString(name + '\n' + front);
        if (existing.has(id)) continue;
        existing.add(id);
        const card = newCard(deck.id);
        Object.assign(card, { id, front, back, note, tags: ['一問一答'], createdAt: t, updatedAt: t++ });
        list.push(card);
      }
    }
    await DB.putMany('cards', list);
    return list.length;
  }

  async function deleteDeck(deck) {
    const cards = await DB.getByIndex('cards', 'deckId', deck.id);
    await DB.deleteCards(cards);
    await DB.delete('decks', deck.id);
  }

  function newCard(deckId) {
    const now = Date.now();
    return {
      id: uid(), deckId, front: '', back: '', note: '', frontImages: [], backImages: [], tags: [],
      flagged: false, createdAt: now, updatedAt: now, srs: SRS.initial(),
    };
  }

  /** 今日すでに学習を始めた新規カードの枚数（科目ごと） */
  async function newStudiedToday() {
    const start = studyDayStart();
    const logs = await DB.getRange('reviews', 'ts', start, start + DAY);
    const map = new Map();
    for (const r of logs) if (r.prevState === 'new') map.set(r.deckId, (map.get(r.deckId) || 0) + 1);
    return map;
  }

  /** 科目ごとの 新規/学習中/復習 枚数 */
  async function deckCounts() {
    const [cards, studied] = await Promise.all([DB.getAll('cards'), newStudiedToday()]);
    const now = Date.now();
    const limit = Settings.get('newPerDay');
    const counts = new Map();
    for (const c of cards) {
      if (!counts.has(c.deckId)) counts.set(c.deckId, { total: 0, newAll: 0, new: 0, learn: 0, review: 0, flagged: 0 });
      const k = counts.get(c.deckId);
      k.total++;
      if (c.flagged) k.flagged++;
      if (c.srs.state === 'new') k.newAll++;
      else if (SRS.isLearning(c.srs) && c.srs.due <= now) k.learn++;
      else if (c.srs.state === 'review' && c.srs.due <= now) k.review++;
    }
    for (const [deckId, k] of counts) k.new = Math.max(0, Math.min(k.newAll, limit - (studied.get(deckId) || 0)));
    return counts;
  }

  async function logReview(card, rating, prevState) {
    const log = { id: uid(), cardId: card.id, deckId: card.deckId, ts: Date.now(), rating, prevState };
    await DB.put('reviews', log);
    return log;
  }

  // ---- 苦手分析 --------------------------------------------------------------

  /**
   * 苦手なカード：直近 3 回の回答に「もう一度」がある、または ★苦手マーク付き。
   * logs を渡さなければ読み込む。
   */
  async function weakCardIds(logs) {
    logs = logs || await DB.getAll('reviews');
    const recent = new Map(); // cardId → 直近の rating（新しい順に最大 3 件）
    for (const l of logs.slice().sort((a, b) => b.ts - a.ts)) {
      const r = recent.get(l.cardId) || [];
      if (r.length < 3) { r.push(l.rating); recent.set(l.cardId, r); }
    }
    const ids = new Set();
    for (const [id, r] of recent) if (r.includes(1)) ids.add(id);
    for (const c of await DB.getAll('cards')) if (c.flagged) ids.add(c.id);
    return ids;
  }

  /** 科目ごとの苦手判定（直近 20 回の正答率をならした値で判定。「もう一度」以外を正解とみなす） */
  function analyzeDecks(decks, logs) {
    const RECENT = 20, MIN_N = 5;
    const by = new Map();
    for (const l of logs.slice().sort((a, b) => a.ts - b.ts)) {
      if (!by.has(l.deckId)) by.set(l.deckId, []);
      by.get(l.deckId).push(l.rating > 1 ? 1 : 0);
    }
    return decks.filter(d => by.has(d.id)).map(d => {
      const xs = by.get(d.id), rec = xs.slice(-RECENT);
      const rsum = rec.reduce((a, v) => a + v, 0);
      const score = (rsum + 1.2) / (rec.length + 2); // 回答が少ないときに極端にならないよう 60% を 2 回分混ぜる
      const level = xs.length < MIN_N ? 'few' : score < 0.6 ? 'weak' : score < 0.8 ? 'mid' : 'good';
      return { deck: d, n: xs.length, rate: xs.reduce((a, v) => a + v, 0) / xs.length, recent: rsum / rec.length, recentN: rec.length, score, level };
    }).sort((a, b) => (a.level === 'few') - (b.level === 'few') || a.score - b.score || b.n - a.n);
  }

  // ---- バックアップ ----------------------------------------------------------

  async function exportAll() {
    const [decks, cards, reviews, images] = await Promise.all(
      ['decks', 'cards', 'reviews', 'images'].map(s => DB.getAll(s)));
    const imgs = [];
    for (const img of images) imgs.push({ id: img.id, data: await blobToDataURL(img.blob) });
    return { app: 'ap-study-cards', version: 1, exportedAt: new Date().toISOString(), decks, cards, reviews, images: imgs };
  }

  /** 同じ ID のデータは上書き、それ以外は追加（マージ） */
  async function importAll(data) {
    if (data?.app !== 'ap-study-cards') throw new Error('このアプリのバックアップファイルではありません');
    const images = [];
    for (const img of data.images || []) images.push({ id: img.id, blob: await dataURLToBlob(img.data) });
    await DB.putMany('images', images);
    images.forEach(i => Images.forget(i.id));
    await DB.putMany('decks', data.decks || []);
    await DB.putMany('cards', data.cards || []);
    await DB.putMany('reviews', data.reviews || []);
    return { decks: (data.decks || []).length, cards: (data.cards || []).length };
  }

  return {
    CATEGORIES, decks, createDeck, createTemplateDecks, addQuestionBank, deleteDeck, newCard,
    newStudiedToday, deckCounts, logReview, weakCardIds, analyzeDecks, exportAll, importAll,
  };
})();
