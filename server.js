const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const rooms = {};

// ─── Kartendeck ───────────────────────────────────────────────────────────────
function makeDeck() {
  const colors = ['red', 'blue', 'green', 'yellow'];
  const nums = ['0','1','2','3','4','5','6','7','8','9'];
  const specials = ['skip', 'reverse', '+2'];
  let deck = [];
  colors.forEach(c => {
    nums.forEach(n => {
      deck.push({ color: c, value: n });
      if (n !== '0') deck.push({ color: c, value: n });
    });
    specials.forEach(s => {
      deck.push({ color: c, value: s });
      deck.push({ color: c, value: s });
    });
  });
  ['wild', 'wild+4', 'wild+10', '+10'].forEach(w => {
    for (let i = 0; i < 4; i++) deck.push({ color: 'black', value: w });
  });
  return deck;
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function isPlus(card) {
  return ['+2', 'wild+4', '+4', 'wild+10', '+10'].includes(card.value);
}

function canPlay(card, topCard, effectiveColor, pendingDraw) {
  if (pendingDraw > 0) return isPlus(card);
  if (card.color === 'black') return true;
  if (card.color === effectiveColor) return true;
  if (card.value === topCard.value) return true;
  return false;
}

function canInterrupt(card, topCard) {
  return card.color === topCard.color && card.value === topCard.value;
}

function effectiveColor(room) {
  const top = room.pile[room.pile.length - 1];
  if (top.color === 'black') return room.wildColor || 'red';
  return top.color;
}

function drawCards(room, playerIdx, n) {
  for (let i = 0; i < n; i++) {
    if (room.deck.length === 0) {
      const top = room.pile.pop();
      room.deck = shuffle(room.pile);
      room.pile = [top];
    }
    room.players[playerIdx].hand.push(room.deck.pop());
  }
}

function nextPlayerIdx(room, skip = false) {
  const n = room.players.length;
  let next = (room.current + room.direction + n) % n;
  if (skip) next = (next + room.direction + n) % n;
  return next;
}

// ─── Broadcast ────────────────────────────────────────────────────────────────
function broadcast(room) {
  room.players.forEach((player, idx) => {
    if (!player.ws || player.ws.readyState !== WebSocket.OPEN) return;
    const state = buildState(room, idx);
    player.ws.send(JSON.stringify({ type: 'state', state }));
  });
}

function buildState(room, viewerIdx) {
  return {
    roomId: room.id,
    phase: room.phase,
    players: room.players.map((p, i) => ({
      name: p.name,
      cardCount: p.hand.length,
      isCurrentTurn: room.current === i,
      saidUno: room.saidUno[i],
      isYou: i === viewerIdx,
    })),
    myHand: room.players[viewerIdx].hand,
    topCard: room.pile[room.pile.length - 1],
    wildColor: room.wildColor,
    pendingDraw: room.pendingDraw,
    direction: room.direction,
    deckCount: room.deck.length,
    current: room.current,
    viewerIdx,
    awaitingColor: room.awaitingColor,
    awaitingColorFrom: room.awaitingColorFrom,
    message: room.message,
    log: room.log.slice(0, 10),
    gameOver: room.gameOver,
    winner: room.winner,
  };
}

function addLog(room, msg) {
  room.log.unshift(msg);
  if (room.log.length > 20) room.log.pop();
}

// ─── Spiellogik ───────────────────────────────────────────────────────────────
function startGame(room) {
  room.deck = shuffle(makeDeck());
  room.pile = [];
  room.pendingDraw = 0;
  room.wildColor = '';
  room.awaitingColor = false;
  room.awaitingColorFrom = -1;
  room.direction = 1;
  room.current = 0;
  room.saidUno = room.players.map(() => false);
  room.log = [];
  room.gameOver = false;
  room.winner = null;
  room.message = '';
  room.phase = 'playing';

  room.players.forEach((_, i) => drawCards(room, i, 7));

  let start;
  do { start = room.deck.pop(); } while (start.color === 'black');
  room.pile.push(start);
  addLog(room, 'Spiel gestartet!');
  room.message = `${room.players[0].name} ist zuerst dran!`;
  broadcast(room);
}

function doPlayCard(room, playerIdx, cardIdx, interrupted = false) {
  const player = room.players[playerIdx];
  const card = player.hand.splice(cardIdx, 1)[0];
  room.pile.push(card);
  room.saidUno[playerIdx] = false;
  addLog(room, `${player.name} spielt ${cardLabel(card)}${interrupted ? ' [Dazwischengeworfen!]' : ''}`);

  // Check win
  if (player.hand.length === 0) {
    room.gameOver = true;
    room.winner = player.name;
    room.message = `🎉 ${player.name} hat gewonnen!`;
    broadcast(room);
    return;
  }

  if (card.color === 'black') {
    room.wildColor = '';
    const drawAmt = card.value === 'wild+10' || card.value === '+10' ? 10 : card.value === 'wild+4' ? 4 : 0;
    if (drawAmt > 0) room.pendingDraw += drawAmt;
    room.awaitingColor = true;
    room.awaitingColorFrom = playerIdx;
    room.message = `${player.name} wählt eine Farbe...`;
    broadcast(room);
    return;
  }

  if (card.value === '+2') room.pendingDraw += 2;

  if (card.value === 'reverse') {
    room.direction *= -1;
    if (room.players.length === 2) {
      room.current = playerIdx;
      advanceTurn(room, false, interrupted);
      return;
    }
  }

  const skip = card.value === 'skip';
  advanceTurn(room, skip, interrupted, playerIdx);
}

function advanceTurn(room, skip, interrupted, fromIdx) {
  const nextIdx = interrupted
    ? nextPlayerIdx(room, false)
    : nextPlayerIdx(room, skip);

  // Check if next player must draw and cannot counter
  if (room.pendingDraw > 0) {
    const nextCanCounter = room.players[nextIdx].hand.some(c => isPlus(c));
    if (!nextCanCounter) {
      const amt = room.pendingDraw;
      drawCards(room, nextIdx, amt);
      room.pendingDraw = 0;
      addLog(room, `${room.players[nextIdx].name} zieht ${amt} Karten`);
      room.current = nextPlayerIdx({ ...room, current: nextIdx }, false);
      room.message = `${room.players[nextIdx].name} zog ${amt} Karten. ${room.players[room.current].name} ist dran.`;
      broadcast(room);
      return;
    }
  }

  room.current = nextIdx;
  room.message = `${room.players[room.current].name} ist dran!`;
  broadcast(room);
}

function cardLabel(c) {
  const map = { skip: 'Aussetzen', reverse: 'Richtungswechsel', '+2': '+2', 'wild+4': '+4', 'wild+10': '+10', '+10': '+10', wild: 'Wild' };
  const label = map[c.value] || c.value;
  return c.color !== 'black' ? `${label} (${c.color})` : label;
}

// ─── WebSocket Handler ────────────────────────────────────────────────────────
wss.on('connection', ws => {
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'create') {
      const roomId = Math.random().toString(36).slice(2, 7).toUpperCase();
      const playerId = uuidv4();
      rooms[roomId] = {
        id: roomId,
        phase: 'lobby',
        players: [{ name: msg.name, hand: [], ws, id: playerId }],
        deck: [], pile: [], pendingDraw: 0, wildColor: '',
        awaitingColor: false, awaitingColorFrom: -1,
        direction: 1, current: 0, saidUno: [],
        log: [], gameOver: false, winner: null, message: '',
      };
      ws._roomId = roomId;
      ws._playerId = playerId;
      ws.send(JSON.stringify({ type: 'joined', roomId, playerIdx: 0, name: msg.name }));
      broadcast(rooms[roomId]);
    }

    if (msg.type === 'join') {
      const room = rooms[msg.roomId];
      if (!room) return ws.send(JSON.stringify({ type: 'error', message: 'Raum nicht gefunden!' }));
      if (room.phase !== 'lobby') return ws.send(JSON.stringify({ type: 'error', message: 'Spiel läuft bereits!' }));
      if (room.players.length >= 6) return ws.send(JSON.stringify({ type: 'error', message: 'Raum ist voll!' }));
      const playerId = uuidv4();
      const playerIdx = room.players.length;
      room.players.push({ name: msg.name, hand: [], ws, id: playerId });
      room.saidUno.push(false);
      ws._roomId = msg.roomId;
      ws._playerId = playerId;
      ws.send(JSON.stringify({ type: 'joined', roomId: msg.roomId, playerIdx, name: msg.name }));
      addLog(room, `${msg.name} ist dem Raum beigetreten.`);
      broadcast(room);
    }

    if (msg.type === 'start') {
      const room = rooms[ws._roomId];
      if (!room) return;
      const pIdx = room.players.findIndex(p => p.id === ws._playerId);
      if (pIdx !== 0) return;
      if (room.players.length < 2) return ws.send(JSON.stringify({ type: 'error', message: 'Mindestens 2 Spieler nötig!' }));
      startGame(room);
    }

    if (msg.type === 'play') {
      const room = rooms[ws._roomId];
      if (!room || room.gameOver || room.awaitingColor) return;
      const pIdx = room.players.findIndex(p => p.id === ws._playerId);
      const card = room.players[pIdx].hand[msg.cardIdx];
      if (!card) return;
      const ec = effectiveColor(room);
      const top = room.pile[room.pile.length - 1];

      if (pIdx === room.current) {
        // Normal play
        if (!canPlay(card, top, ec, room.pendingDraw)) {
          drawCards(room, pIdx, 2);
          addLog(room, `${room.players[pIdx].name} hat falsch gelegt → +2 Strafkarten`);
          broadcast(room);
          return;
        }
        doPlayCard(room, pIdx, msg.cardIdx);
      } else {
        // Interrupt attempt
        if (!canInterrupt(card, top)) {
          drawCards(room, pIdx, 2);
          addLog(room, `${room.players[pIdx].name} hat falsch dazwischengeworfen → +2 Strafkarten`);
          broadcast(room);
          return;
        }
        room.current = pIdx;
        doPlayCard(room, pIdx, msg.cardIdx, true);
      }
    }

    if (msg.type === 'draw') {
      const room = rooms[ws._roomId];
      if (!room || room.gameOver || room.awaitingColor) return;
      const pIdx = room.players.findIndex(p => p.id === ws._playerId);
      if (pIdx !== room.current) return;

      if (room.pendingDraw > 0) {
        const amt = room.pendingDraw;
        drawCards(room, pIdx, amt);
        room.pendingDraw = 0;
        addLog(room, `${room.players[pIdx].name} zieht ${amt} Karten`);
        room.current = nextPlayerIdx(room);
        room.message = `${room.players[room.current].name} ist dran!`;
        broadcast(room);
        return;
      }
      drawCards(room, pIdx, 1);
      addLog(room, `${room.players[pIdx].name} zieht eine Karte`);
      room.current = nextPlayerIdx(room);
      room.message = `${room.players[room.current].name} ist dran!`;
      broadcast(room);
    }

    if (msg.type === 'pickColor') {
      const room = rooms[ws._roomId];
      if (!room || !room.awaitingColor) return;
      const pIdx = room.players.findIndex(p => p.id === ws._playerId);
      if (pIdx !== room.awaitingColorFrom) return;
      room.wildColor = msg.color;
      room.awaitingColor = false;
      room.awaitingColorFrom = -1;
      addLog(room, `${room.players[pIdx].name} wählt ${msg.color}`);
      advanceTurn(room, false, false, pIdx);
    }

    if (msg.type === 'uno') {
      const room = rooms[ws._roomId];
      if (!room) return;
      const pIdx = room.players.findIndex(p => p.id === ws._playerId);
      if (room.players[pIdx].hand.length === 1) {
        room.saidUno[pIdx] = true;
        addLog(room, `${room.players[pIdx].name} sagt UNO!`);
        broadcast(room);
      }
    }
  });

  ws.on('close', () => {
    const room = rooms[ws._roomId];
    if (!room) return;
    const pIdx = room.players.findIndex(p => p.id === ws._playerId);
    if (pIdx === -1) return;
    if (room.phase === 'lobby') {
      room.players.splice(pIdx, 1);
      if (room.players.length === 0) { delete rooms[ws._roomId]; return; }
    } else {
      room.players[pIdx].ws = null;
      addLog(room, `${room.players[pIdx].name} hat die Verbindung verloren.`);
    }
    broadcast(room);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Uno-Server läuft auf Port ${PORT}`));
