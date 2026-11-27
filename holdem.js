module.exports = function makeHoldem(players, broadcast, crypto) {
  const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
  const SUITS = ["S", "H", "D", "C"];
  const VAL = {};
  RANKS.forEach((r, i) => { VAL[r] = i + 2; });
  const SB = 10, BB = 20, MAX_SEATS = 9, TURN_MS = 30000, START_CHIPS = 1000;
  const NAMES = ["High card", "Pair", "Two pair", "Three of a kind", "Straight", "Flush", "Full house", "Four of a kind", "Straight flush"];

  const he = { deck: [], burned: 0, board: [], seats: [], button: -1, sb: -1, bb: -1, phase: "waiting", toAct: -1, currentBet: 0, minRaise: BB, handNumber: 0, timer: null, turnEndsAt: 0, log: [] };

  function log(t) { he.log.push(t); if (he.log.length > 14) he.log.shift(); }
  function cardText(c) { return c.r + c.s; }
  function fresh(inHand) { return { inHand, hole: [], bet: 0, total: 0, folded: false, allIn: false, acted: false, shown: false, best: null, handName: "", result: "" }; }

  function newDeck() {
    const cards = [];
    for (const s of SUITS) for (const r of RANKS) cards.push({ r, s });
    for (let i = cards.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      const t = cards[i]; cards[i] = cards[j]; cards[j] = t;
    }
    return cards;
  }

  function seatP(i) { return players.get(he.seats[i]); }
  function inHandPlayers() { return he.seats.map(id => players.get(id)).filter(p => p && p.he && p.he.inHand); }
  function canAct(p) { return p.he.inHand && !p.he.folded && !p.he.allIn; }

  function nextIndex(from, test) {
    const n = he.seats.length;
    for (let k = 1; k <= n; k++) {
      const i = (from + k + n) % n;
      const p = seatP(i);
      if (p && test(p)) return i;
    }
    return -1;
  }

  function nextActor(from) { return nextIndex(from, p => canAct(p) && (!p.he.acted || p.he.bet < he.currentBet)); }

  function put(p, amount) {
    const a = Math.min(amount, p.chips);
    p.chips -= a;
    p.he.bet += a;
    p.he.total += a;
    if (p.chips === 0) p.he.allIn = true;
    return a;
  }

  function rank5(cs) {
    const v = cs.map(c => VAL[c.r]).sort((a, b) => b - a);
    const flush = cs.every(c => c.s === cs[0].s);
    let straightHigh = 0;
    if (new Set(v).size === 5) {
      if (v[0] - v[4] === 4) straightHigh = v[0];
      else if (v[0] === 14 && v[1] === 5) straightHigh = 5;
    }
    const counts = {};
    v.forEach(x => { counts[x] = (counts[x] || 0) + 1; });
    const groups = Object.keys(counts).map(k => [counts[k], Number(k)]).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
    const ordered = groups.map(g => g[1]);
    if (straightHigh && flush) return [8, straightHigh];
    if (groups[0][0] === 4) return [7].concat(ordered);
    if (groups[0][0] === 3 && groups[1][0] === 2) return [6].concat(ordered);
    if (flush) return [5].concat(v);
    if (straightHigh) return [4, straightHigh];
    if (groups[0][0] === 3) return [3].concat(ordered);
    if (groups[0][0] === 2 && groups[1][0] === 2) return [2].concat(ordered);
    if (groups[0][0] === 2) return [1].concat(ordered);
    return [0].concat(v);
  }

  function compare(x, y) {
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d !== 0) return d;
    }
    return 0;
  }

  function best7(cards) {
    let best = null;
    for (let a = 0; a < cards.length; a++) for (let b = a + 1; b < cards.length; b++) {
      const r = rank5(cards.filter((_, i) => i !== a && i !== b));
      if (!best || compare(r, best) > 0) best = r;
    }
    return best;
  }

  function setTurn(i) {
    he.toAct = i;
    clearTimeout(he.timer);
    he.turnEndsAt = Date.now() + TURN_MS;
    const p = seatP(i);
    he.timer = setTimeout(() => {
      act(p, he.currentBet - p.he.bet > 0 ? "fold" : "check", 0, true);
      broadcast();
    }, TURN_MS);
  }

  function startHand() {
    if (he.phase !== "waiting") return "hand already running";
    he.seats = he.seats.filter(id => { const p = players.get(id); return p && p.conn > 0; });
    if (he.seats.length < 2) return "need at least 2 players seated";
    he.seats.forEach(id => {
      const p = players.get(id);
      if (p.chips <= 0) p.chips = START_CHIPS;
      p.he = fresh(true);
    });
    he.button = nextIndex(Math.min(he.button, he.seats.length - 1), p => p.he.inHand);
    he.sb = he.seats.length === 2 ? he.button : nextIndex(he.button, p => p.he.inHand);
    he.bb = nextIndex(he.sb, p => p.he.inHand);
    he.deck = newDeck();
    he.burned = 0;
    he.board = [];
    he.handNumber++;
    for (let pass = 0; pass < 2; pass++) {
      let i = he.sb;
      for (let k = 0; k < he.seats.length; k++) {
        seatP(i).he.hole.push(he.deck.pop());
        i = nextIndex(i, p => p.he.inHand);
      }
    }
    put(seatP(he.sb), SB);
    put(seatP(he.bb), BB);
    he.currentBet = BB;
    he.minRaise = BB;
    he.phase = "preflop";
    log("Hand " + he.handNumber + ", " + seatP(he.button).name + " has the button");
    const first = nextActor(he.bb);
    if (first === -1) advance(); else setTurn(first);
    return null;
  }

  function raiseTo(p, to) {
    const diff = to - he.currentBet;
    if (diff >= he.minRaise) he.minRaise = diff;
    he.currentBet = to;
    inHandPlayers().forEach(o => { if (o !== p) o.he.acted = false; });
  }

  function act(p, action, amount, timedOut) {
    if (he.phase === "waiting") return "no hand running";
    if (he.seats[he.toAct] !== p.id) return "not your turn";
    const h = p.he;
    const toCall = he.currentBet - h.bet;
    if (action === "fold") {
      h.folded = true;
      log(p.name + (timedOut ? " ran out of time and folds" : " folds"));
    } else if (action === "check") {
      if (toCall > 0) return "you have to call " + toCall;
      log(p.name + (timedOut ? " ran out of time and checks" : " checks"));
    } else if (action === "call") {
      if (toCall <= 0) return "nothing to call, check instead";
      log(p.name + " calls " + put(p, toCall));
    } else if (action === "raise") {
      const to = Math.floor(Number(amount));
      const maxTo = h.bet + p.chips;
      if (!(to >= he.currentBet + he.minRaise)) return "minimum raise is to " + (he.currentBet + he.minRaise);
      if (to > maxTo) return "you only have " + maxTo + " total";
      put(p, to - h.bet);
      raiseTo(p, to);
      log(p.name + " raises to " + to);
    } else if (action === "allin") {
      put(p, p.chips);
      if (h.bet > he.currentBet) raiseTo(p, h.bet);
      log(p.name + " goes all in, " + h.total + " in the pot");
    } else return "unknown action";
    h.acted = true;
    afterAction();
    return null;
  }

  function afterAction() {
    clearTimeout(he.timer);
    const live = inHandPlayers().filter(p => !p.he.folded);
    if (live.length === 1) { winByFold(live[0]); return; }
    const next = nextActor(he.toAct);
    if (next !== -1) { setTurn(next); return; }
    advance();
  }

  function burnAndDeal(n) {
    he.deck.pop();
    he.burned++;
    for (let i = 0; i < n; i++) he.board.push(he.deck.pop());
  }

  function advance() {
    while (true) {
      inHandPlayers().forEach(p => { p.he.bet = 0; p.he.acted = false; });
      he.currentBet = 0;
      he.minRaise = BB;
      if (he.phase === "preflop") { burnAndDeal(3); he.phase = "flop"; }
      else if (he.phase === "flop") { burnAndDeal(1); he.phase = "turn"; }
      else if (he.phase === "turn") { burnAndDeal(1); he.phase = "river"; }
      else { showdown(); return; }
      log(he.phase.toUpperCase() + ": " + he.board.map(cardText).join(" "));
      if (inHandPlayers().filter(canAct).length >= 2) {
        const first = nextActor(he.button);
        if (first !== -1) { setTurn(first); return; }
      }
    }
  }

  function winByFold(w) {
    const pot = inHandPlayers().reduce((s, p) => s + p.he.total, 0);
    w.chips += pot;
    w.he.result = "Wins " + pot;
    log(w.name + " wins " + pot + ", everyone else folded");
    endHand();
  }

  function showdown() {
    const all = inHandPlayers();
    const contenders = all.filter(p => !p.he.folded);
    contenders.forEach(p => {
      p.he.best = best7(p.he.hole.concat(he.board));
      p.he.shown = true;
      p.he.handName = NAMES[p.he.best[0]];
    });
    const levels = Array.from(new Set(all.map(p => p.he.total).filter(t => t > 0))).sort((a, b) => a - b);
    const won = new Map();
    let prev = 0, carry = 0, lastWinners = [];
    levels.forEach(lvl => {
      let pot = carry;
      all.forEach(p => { pot += Math.min(p.he.total, lvl) - Math.min(p.he.total, prev); });
      prev = lvl;
      const eligible = contenders.filter(p => p.he.total >= lvl);
      if (eligible.length === 0) { carry = pot; return; }
      carry = 0;
      let winners = [eligible[0]];
      eligible.slice(1).forEach(p => {
        const c = compare(p.he.best, winners[0].he.best);
        if (c > 0) winners = [p];
        else if (c === 0) winners.push(p);
      });
      const share = Math.floor(pot / winners.length);
      let extra = pot - share * winners.length;
      winners.forEach(w => {
        const a = share + (extra > 0 ? 1 : 0);
        extra--;
        w.chips += a;
        won.set(w, (won.get(w) || 0) + a);
      });
      lastWinners = winners;
    });
    if (carry > 0 && lastWinners.length) {
      lastWinners[0].chips += carry;
      won.set(lastWinners[0], (won.get(lastWinners[0]) || 0) + carry);
    }
    won.forEach((a, w) => {
      w.he.result = "Wins " + a + " with " + w.he.handName;
      log(w.name + " wins " + a + " with " + w.he.handName);
    });
    contenders.forEach(p => { if (!won.has(p)) p.he.result = p.he.handName; });
    endHand();
  }

  function endHand() {
    clearTimeout(he.timer);
    he.toAct = -1;
    he.phase = "waiting";
    inHandPlayers().forEach(p => {
      if (p.chips <= 0) { p.chips = START_CHIPS; p.he.result += " (rebuy " + START_CHIPS + ")"; }
    });
  }

  function handle(path, p, body) {
    if (!p.he) p.he = fresh(false);
    if (path === "/he/sit") {
      if (!he.seats.includes(p.id)) {
        if (he.seats.length >= MAX_SEATS) return "table is full";
        he.seats.push(p.id);
        log(p.name + " sits down");
      }
      return null;
    }
    if (path === "/he/start") {
      if (!he.seats.includes(p.id)) return "sit down first";
      return startHand();
    }
    if (path === "/he/act") return act(p, body.action, body.amount, false);
    return "not found";
  }

  function state(forId) {
    const me = players.get(forId);
    const meIn = !!(me && me.he && he.seats.includes(forId));
    return {
      phase: he.phase,
      handNumber: he.handNumber,
      board: he.board,
      pot: inHandPlayers().reduce((s, p) => s + p.he.total, 0),
      currentBet: he.currentBet,
      deckLeft: he.deck.length,
      burned: he.burned,
      turnEndsAt: he.turnEndsAt,
      log: he.log,
      seated: meIn,
      toCall: meIn ? Math.max(0, he.currentBet - me.he.bet) : 0,
      minRaiseTo: he.currentBet + he.minRaise,
      maxRaiseTo: meIn ? me.he.bet + me.chips : 0,
      seats: he.seats.map((id, i) => {
        const p = players.get(id);
        if (!p || !p.he) return null;
        const h = p.he;
        const mine = id === forId;
        return {
          name: p.name, chips: p.chips, bet: h.bet, folded: h.folded, allIn: h.allIn, inHand: h.inHand,
          cards: mine || h.shown ? h.hole : h.hole.map(() => ({ r: "?", s: "?" })),
          handName: h.shown ? h.handName : "", result: h.result,
          isButton: i === he.button, isSB: i === he.sb, isBB: i === he.bb,
          isTurn: he.phase !== "waiting" && i === he.toAct, isYou: mine
        };
      }).filter(Boolean)
    };
  }

  return { handle, state };
};
