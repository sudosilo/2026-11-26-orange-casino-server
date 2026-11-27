const http = require("http");
const crypto = require("crypto");
const PORT = process.env.PORT || 3000;

const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const SUITS = ["S", "H", "D", "C"];
const DECKS = 6;
const CUT = 78;
const START_CHIPS = 1000;
const TURN_MS = 30000;

const players = new Map();
const clients = new Set();
const holdem = require("./holdem")(players, broadcast, crypto);

function makeId() { return crypto.randomBytes(6).toString("hex"); }

function newShoe() {
  const cards = [];
  for (let d = 0; d < DECKS; d++) for (const s of SUITS) for (const r of RANKS) cards.push({ r, s });
  for (let i = cards.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    const t = cards[i]; cards[i] = cards[j]; cards[j] = t;
  }
  return cards;
}

function handValue(hand) {
  let total = 0, aces = 0;
  for (const c of hand) {
    if (c.r === "A") { total += 11; aces++; }
    else if (c.r === "J" || c.r === "Q" || c.r === "K") total += 10;
    else total += Number(c.r);
  }
  while (total > 21 && aces > 0) { total -= 10; aces--; }
  return total;
}

const bj = { shoe: newShoe(), shoeNumber: 1, phase: "betting", seats: [], dealer: [], turn: -1, turnEndsAt: 0, timer: null, log: [] };

function log(text) { bj.log.push(text); if (bj.log.length > 12) bj.log.shift(); }

function draw() {
  if (bj.shoe.length === 0) { bj.shoe = newShoe(); bj.shoeNumber++; log("Shoe ran out, new shoe"); }
  return bj.shoe.pop();
}

function seatPlayers() { return bj.seats.map(id => players.get(id)).filter(Boolean); }

function startTimer(p) {
  clearTimeout(bj.timer);
  bj.turnEndsAt = Date.now() + TURN_MS;
  bj.timer = setTimeout(() => {
    p.bj.status = "stand";
    log(p.name + " ran out of time and stands");
    nextTurn();
    broadcast();
  }, TURN_MS);
}

function nextTurn() {
  clearTimeout(bj.timer);
  for (let i = bj.turn + 1; i < bj.seats.length; i++) {
    const p = players.get(bj.seats[i]);
    if (p && p.bj.status === "playing") { bj.turn = i; startTimer(p); return; }
  }
  bj.turn = -1;
  dealerPlay();
}

function dealerPlay() {
  const live = seatPlayers().some(p => p.bj.status === "stand");
  if (live) while (handValue(bj.dealer) < 17) bj.dealer.push(draw());
  finishRound();
}

function finishRound() {
  clearTimeout(bj.timer);
  bj.turn = -1;
  const dv = handValue(bj.dealer);
  const dealerBJ = dv === 21 && bj.dealer.length === 2;
  seatPlayers().forEach(p => {
    const b = p.bj;
    if (b.bet === 0 || b.status === "sitting") return;
    const pv = handValue(b.hand);
    if (b.status === "blackjack" && dealerBJ) { p.chips += b.bet; b.result = "Push"; }
    else if (b.status === "blackjack") { p.chips += Math.floor(b.bet * 2.5); b.result = "Blackjack! +" + Math.floor(b.bet * 1.5); }
    else if (dealerBJ) { b.result = "Lose " + b.bet; }
    else if (b.status === "bust") { b.result = "Bust, lose " + b.bet; }
    else if (dv > 21 || pv > dv) { p.chips += b.bet * 2; b.result = "Win +" + b.bet; }
    else if (pv === dv) { p.chips += b.bet; b.result = "Push"; }
    else { b.result = "Lose " + b.bet; }
    b.status = "done";
    b.bet = 0;
    if (p.chips < 10) { p.chips = START_CHIPS; b.result += " (rebuy " + START_CHIPS + ")"; }
  });
  bj.phase = "betting";
  log("Round over, dealer " + (dv > 21 ? "busts" : "has " + dv));
}

function startRound() {
  bj.seats = bj.seats.filter(id => { const p = players.get(id); return p && (p.conn > 0 || p.bj.bet > 0); });
  const active = seatPlayers().filter(p => p.bj.bet > 0);
  if (active.length === 0) return "place a bet first";
  if (bj.shoe.length < CUT) { bj.shoe = newShoe(); bj.shoeNumber++; log("Cut card reached, shuffled shoe " + bj.shoeNumber); }
  seatPlayers().forEach(p => { p.bj.hand = []; p.bj.result = ""; p.bj.status = p.bj.bet > 0 ? "playing" : "sitting"; });
  bj.dealer = [];
  for (let pass = 0; pass < 2; pass++) {
    active.forEach(p => p.bj.hand.push(draw()));
    bj.dealer.push(draw());
  }
  bj.phase = "playing";
  active.forEach(p => { if (handValue(p.bj.hand) === 21) p.bj.status = "blackjack"; });
  if (handValue(bj.dealer) === 21) { log("Dealer has blackjack"); finishRound(); return null; }
  bj.turn = -1;
  nextTurn();
  return null;
}

function act(p, action) {
  if (bj.phase !== "playing") return "no hand in play";
  if (bj.seats[bj.turn] !== p.id) return "not your turn";
  const b = p.bj;
  if (action === "hit") {
    b.hand.push(draw());
    const v = handValue(b.hand);
    if (v > 21) { b.status = "bust"; log(p.name + " busts with " + v); nextTurn(); }
    else if (v === 21) { b.status = "stand"; nextTurn(); }
    else startTimer(p);
    return null;
  }
  if (action === "stand") { b.status = "stand"; nextTurn(); return null; }
  if (action === "double") {
    if (b.hand.length !== 2) return "double only on first two cards";
    if (p.chips < b.bet) return "not enough chips to double";
    p.chips -= b.bet;
    b.bet *= 2;
    b.hand.push(draw());
    b.status = handValue(b.hand) > 21 ? "bust" : "stand";
    log(p.name + " doubles down");
    nextTurn();
    return null;
  }
  return "unknown action";
}

function bjState(forId) {
  const hide = bj.phase === "playing" && bj.dealer.length === 2;
  return {
    phase: bj.phase,
    shoe: { left: bj.shoe.length, total: DECKS * 52, decks: DECKS, number: bj.shoeNumber, cut: CUT },
    dealer: hide ? [bj.dealer[0], { r: "?", s: "?" }] : bj.dealer,
    dealerValue: hide || bj.dealer.length === 0 ? null : handValue(bj.dealer),
    seats: seatPlayers().map((p, i) => ({
      name: p.name, chips: p.chips, bet: p.bj.bet, hand: p.bj.hand,
      value: p.bj.hand.length ? handValue(p.bj.hand) : null,
      status: p.bj.status, result: p.bj.result,
      isTurn: i === bj.turn, isYou: p.id === forId
    })),
    turnEndsAt: bj.turnEndsAt,
    log: bj.log
  };
}

function broadcast() {
  for (const client of clients) {
    const p = players.get(client.id);
    const data = { you: p ? { name: p.name, chips: p.chips } : null, bj: bjState(client.id), he: holdem.state(client.id) };
    client.res.write("data: " + JSON.stringify(data) + "\n\n");
  }
}

function readBody(req) {
  return new Promise(resolve => {
    let raw = "";
    req.on("data", chunk => raw += chunk);
    req.on("end", () => { try { resolve(JSON.parse(raw || "{}")); } catch (e) { resolve({}); } });
  });
}

function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    return res.end();
  }
  if (req.method === "GET" && url.pathname === "/") return send(res, 200, { ok: true, casino: true });
  if (req.method === "GET" && url.pathname === "/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "Access-Control-Allow-Origin": "*"
    });
    const client = { id: url.searchParams.get("id"), res };
    clients.add(client);
    const p = players.get(client.id);
    if (p) p.conn++;
    broadcast();
    const ping = setInterval(() => res.write(": ping\n\n"), 20000);
    req.on("close", () => { clearInterval(ping); clients.delete(client); if (p) p.conn--; });
    return;
  }
  if (req.method !== "POST") return send(res, 404, { error: "not found" });
  const body = await readBody(req);
  if (url.pathname === "/join") {
    const p = { id: makeId(), name: String(body.name || "Player").slice(0, 16), chips: START_CHIPS, conn: 0, bj: { bet: 0, hand: [], status: "sitting", result: "" } };
    players.set(p.id, p);
    return send(res, 200, { id: p.id });
  }
  const p = players.get(body.id);
  if (!p) return send(res, 403, { error: "join first" });
  let error = null;
  if (url.pathname === "/bj/sit") {
    if (!bj.seats.includes(p.id)) { bj.seats.push(p.id); log(p.name + " sits down"); }
  } else if (url.pathname === "/bj/bet") {
    if (bj.phase !== "betting") error = "wait for the hand to finish";
    else if (!bj.seats.includes(p.id)) error = "sit down first";
    else {
      const amount = Math.floor(Number(body.amount));
      p.chips += p.bj.bet;
      p.bj.bet = 0;
      if (!(amount >= 10 && amount <= 500)) error = "bet 10 to 500";
      else if (amount > p.chips) error = "not enough chips";
      else { p.chips -= amount; p.bj.bet = amount; }
    }
  } else if (url.pathname === "/bj/deal") {
    if (bj.phase !== "betting") error = "hand already in play";
    else error = startRound();
  } else if (url.pathname === "/bj/act") {
    error = act(p, body.action);
  } else if (url.pathname.startsWith("/he/")) {
    error = holdem.handle(url.pathname, p, body);
  } else {
    return send(res, 404, { error: "not found" });
  }
  broadcast();
  if (error) return send(res, 400, { error });
  send(res, 200, { ok: true });
});

server.listen(PORT, () => console.log("casino server on " + PORT));
