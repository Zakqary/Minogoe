// Ranked minigame duels - orchestrates a best-of-3 (plus sudden death if
// needed) series across singleplayer.js's existing minigame engine, reused
// completely unmodified in gameplay terms (this file never reimplements any
// mode's rules). The only thing that makes a "duel" fair rather than a race
// against network luck is that both players run the SAME seeded RNG for a
// given round (see singleplayer.js's setRng()/setSecondaryRng()) - once a
// round starts, this file sends NO further gameplay traffic at all until
// that round ends; each side plays its own fully local, independent copy of
// the minigame and only reports its own final result once it's done.
//
// Blind Eogonim and Ascension are excluded from the duel pool per the
// user's own spec (open-ended round length / no natural "who's ahead"
// comparison that fits a duel format).
const DUEL_SIGNALING_SERVER_URL = 'wss://minogoe.onrender.com';
const DUEL_MODES = ['speedrun', 'eogonim', 'blight', 'godbot', 'curse', 'shrink', 'mutation', 'puzzle', 'gravity', 'chain', 'doublevision', 'blitz', 'tricolor'];
const COUNTDOWN_MODES = new Set(['speedrun', 'puzzle']); // these get the 5s synced countdown
const PRE_ROUND_ANNOUNCEMENT_MS = 3000; // every other mode's pre-round buffer - long enough to actually read showRoundAnnouncement()
// Modes with a 90s cap. Blitz needs none - its own 3s-per-piece clock
// already bounds the round.
const TIME_LIMITED_MODES = new Set(['eogonim', 'blight', 'gravity', 'chain', 'doublevision', 'tricolor']);
const ROUND_TIME_LIMIT_MS = 90000;
const RACE_MODES = new Set(['speedrun', 'puzzle']); // resolve the INSTANT either side completes - see tryResolveRound()
const OPPONENT_FINISH_GRACE_MS = 60000; // non-race modes only: how long the still-playing side gets once the other finishes, before auto-forfeiting
const MODE_LABEL = {
  speedrun: 'Speedrun', eogonim: 'Eogonim', blight: 'Blight', godbot: 'GodBot',
  curse: 'Curse', shrink: 'Shrink', mutation: 'Mutation', puzzle: 'Puzzle',
  gravity: 'Gravity', chain: 'Chain', doublevision: 'Double Vision', blitz: 'Blitz',
  tricolor: '3-Color',
};

const Net3 = createNet('duel');
const Engine = window.SingleplayerEngine;

const duelState = {
  active: false,           // true once matched, through match end
  isHost: false,
  opponent: { userId: null, username: 'Opponent', eloRating: 1200 },
  usedModes: [],            // regular-round modes already played (no repeats until sudden death)
  currentRound: null,       // { roundIndex, mode, seed, secondarySeed, durationMs, suddenDeath }
  myWins: 0, oppWins: 0, ties: 0,
  history: [],              // [{ roundIndex, mode, winner: 'me'|'opp'|'tie', suddenDeath }]
  myResult: null,
  oppResult: null,
  roundResolved: false,
  matchWinner: null,        // 'me' | 'opp', set once the series is decided
  matchOutcomeSubmitted: false,
};

let queueing = false;
let countdownTimer = null;
let roundTimeLimitTimer = null;
let roundTimerInterval = null;
let boardBroadcastInterval = null;
let latestOpponentSnapshot = null;
let announcementCountdownInterval = null;
let opponentFinishGraceTimer = null;

// How often the still-playing side sends a lightweight snapshot of its own
// board to the opponent - only ever actually displayed by the RECEIVING
// side once IT has already finished its own round and is just waiting (see
// maybeShowSpectate()), so there's no fairness concern with a still-active
// player seeing it early (they can't - hasResult gates it).
const BOARD_BROADCAST_INTERVAL_MS = 700;

// This page is always embedded in an iframe on index.html (see game.js's
// startDuelQueue()) - there's no queue button/status of its own here
// anymore, the parent page owns that UI and drives this document entirely
// via postMessage. setQueueStatus() relays status text back up to it
// instead of writing to a local element.
const PARENT_ORIGIN = location.origin;
function setQueueStatus(msg) {
  window.parent.postMessage({ type: 'duel-queue-status', message: msg || '' }, PARENT_ORIGIN);
}
function setBanner(msg) { document.getElementById('spBanner').textContent = msg; }

window.addEventListener('message', (e) => {
  if (e.origin !== PARENT_ORIGIN || !e.data || typeof e.data !== 'object') return;
  if (e.data.type === 'start-duel-queue') startDuelQueue();
  if (e.data.type === 'start-duel-private') startDuelPrivate(e.data.room);
});

// Renders a player's avatar/username/title/companion mino - reuses
// auth-ui.js's avatarHtml()/titleBadgeHtml()/minoVisualHtml() (already
// loaded by this page), the same helpers profile.js/leaderboard.js use.
// Requires Catalog.ready() to have resolved first (avatarHtml/
// titleBadgeHtml look up shop item data from the catalog).
function renderIdentity(nameElId, eloElId, { username, eloRating, avatarId, titleId, companion }) {
  document.getElementById(nameElId).innerHTML = `
    <div class="duel-identity">
      ${avatarHtml(avatarId, 22)}
      <span>${escapeHtml(username || 'Player')}</span>
      ${titleBadgeHtml(titleId)}
      ${companion ? minoVisualHtml(companion, 20) : ''}
    </div>
  `;
  document.getElementById(eloElId).textContent = `ELO ${eloRating}`;
}

// ---------- Queueing ----------
function startDuelQueue() {
  const user = Auth.getUser();
  if (!user) { setQueueStatus('Sign in (top right) first to queue for duels.'); return; }
  const profile = Auth.getProfile();
  const duelEloRating = profile ? (profile.duel_elo_rating ?? 1200) : 1200;
  queueing = true;
  setQueueStatus('Searching for an opponent...');
  Net3.connect({
    serverUrl: DUEL_SIGNALING_SERVER_URL,
    joinMessage: { type: 'queue', queueType: 'duel', userId: user.id, duelEloRating, accessToken: Auth.getAccessToken() },
    onStatus: setQueueStatus,
    onReady: handleReady,
    onData: handleData,
    onPeerLeft: handlePeerLeft,
    onOpponentDisconnected: handleOpponentDisconnected,
    onOpponentTimeout: handleOpponentTimeout,
    onConnectionStale: () => {},
  });
}

// A friend-vs-friend duel over a private room code instead of random ELO
// matchmaking - triggered from game.js's private-room "Minigame Duel" game
// type (see its own beginPrivateDuel()), which generates the room code and
// relays it to the joiner over the regular private room's own already-
// established connection before either side gets here. Everything past
// connect() (handleReady/handleData/round scheduling/result submission) is
// completely unaware of how the two sides found each other - a private duel
// and a queued one are indistinguishable from here on.
function startDuelPrivate(room) {
  const user = Auth.getUser();
  if (!user) { setQueueStatus('Sign in (top right) first to duel a friend.'); return; }
  // No duelEloRating in this joinMessage, unlike startDuelQueue()'s - a
  // private room is paired by room CODE, never by closest-ELO search, so
  // the server has no use for it here (handleReady() below reads the real
  // current duel_elo_rating fresh from Auth.getProfile() for both the
  // queued and private paths either way).
  queueing = true;
  setQueueStatus('Connecting to your friend...');
  Net3.connect({
    serverUrl: DUEL_SIGNALING_SERVER_URL,
    joinMessage: { type: 'join', room, mode: 'duel', userId: user.id, accessToken: Auth.getAccessToken() },
    onStatus: setQueueStatus,
    onReady: handleReady,
    onData: handleData,
    onPeerLeft: handlePeerLeft,
    onOpponentDisconnected: handleOpponentDisconnected,
    onOpponentTimeout: handleOpponentTimeout,
    onRoomFull: () => setQueueStatus('That room is already full.'),
    onConnectionStale: () => {},
  });
}

// ---------- Match start ----------
async function handleReady() {
  queueing = false;
  setQueueStatus('');

  if (duelState.active) {
    // A reconnection mid-match (Net3.isRejoin) - the room/data channel is
    // back, but neither side should restart the series from scratch. The
    // simplest robust recovery: whichever side is still authoritative for
    // round scheduling (see handleOpponentTimeout()'s "I become host if my
    // opponent is the one who vanished" note) just re-sends the current
    // round's parameters so both sides are running the identical round
    // again - a full board reset is a small cost next to the alternative of
    // trying to reconstruct exact mid-round board state over the wire.
    if (duelState.isHost && duelState.currentRound && !duelState.roundResolved) {
      Net3.send({ type: 'duel-round-start', ...duelState.currentRound });
      beginRound(duelState.currentRound);
    }
    return;
  }

  duelState.active = true;
  duelState.isHost = Net3.isHost;
  document.getElementById('duelMatchPanel').style.display = '';
  document.getElementById('duelMatchHeader').style.display = '';
  document.querySelector('.sp-mode-tabs').style.display = 'none';
  document.getElementById('spStartBtn').style.display = 'none';
  document.getElementById('spModeTitle').style.display = 'none';

  // Tells the parent (index.html) to reveal this iframe in place of the
  // lobby/game view - see game.js's showDuelView().
  window.parent.postMessage({ type: 'duel-matched' }, PARENT_ORIGIN);

  Engine.setOnRoundFinished(onMyRoundFinished);

  await Catalog.ready();
  const profile = Auth.getProfile();
  const myElo = profile ? (profile.duel_elo_rating ?? 1200) : 1200;
  renderIdentity('duelMyName', 'duelMyElo', {
    username: profile?.username || 'You', eloRating: myElo,
    avatarId: profile?.avatar_id, titleId: profile?.title_id, companion: profile?.companion,
  });
  Net3.send({
    type: 'duel-identify', userId: Auth.getUser()?.id ?? null, username: profile?.username || 'Player', eloRating: myElo,
    avatarId: profile?.avatar_id ?? null, titleId: profile?.title_id ?? null, companion: profile?.companion ?? null,
  });

  // Registers this match for third-party spectating (spectate.html, listed
  // via the Live Games panel) - sent over the signaling socket, not the P2P
  // data channel (see net.js's sendToServer()), same fire-and-forget
  // pattern game.js's own live-game-start/live-player-info already use for
  // the territory game. Each side sends its OWN identity independently
  // (matching game.js's precedent); live-game-start (which actually
  // registers the room) is host-only, matching newGame()'s own precedent,
  // and fires once here since a duel never "rematches" into the same live
  // game the way the territory game can - a new duel is always a whole new
  // room/match id.
  Net3.sendToServer({
    type: 'live-player-info', username: profile?.username || null,
    avatarId: profile?.avatar_id ?? null, titleId: profile?.title_id ?? null,
  });

  if (duelState.isHost) {
    Net3.sendToServer({ type: 'live-game-start', boardSize: BOARD_SIZE, boardShape: null, initialHand: [], hostPlayerNum: 1 });
    setBanner('Opponent found! Setting up round 1...');
    startNextRound(false);
  } else {
    setBanner('Opponent found! Waiting for round 1...');
  }
}

function handleData(msg) {
  if (msg.type === 'duel-identify') {
    duelState.opponent.userId = msg.userId;
    duelState.opponent.username = msg.username;
    duelState.opponent.eloRating = msg.eloRating;
    Catalog.ready().then(() => {
      renderIdentity('duelOppName', 'duelOppElo', {
        username: msg.username, eloRating: msg.eloRating,
        avatarId: msg.avatarId, titleId: msg.titleId, companion: msg.companion,
      });
    });
    return;
  }
  if (msg.type === 'duel-opponent-board') {
    latestOpponentSnapshot = msg;
    updateOpponentLiveScore(msg);
    maybeShowSpectate();
    return;
  }
  if (msg.type === 'duel-round-start') {
    // Defense in depth: only the host ever originates a round (via
    // startNextRound(), applied locally via its own direct beginRound()
    // call, never round-tripped through the network) - a genuine host
    // should never receive this message type from its peer at all. Also
    // ignore anything that isn't exactly the next expected round, so a
    // stray duplicate/stale resend (e.g. during a rejoin) can't rewind or
    // skip the series.
    if (duelState.isHost) return;
    if (msg.roundIndex !== duelState.history.length + 1) return;
    beginRound(msg);
    return;
  }
  if (msg.type === 'duel-round-result') {
    duelState.oppResult = msg.result;
    tryResolveRound();
    return;
  }
  if (msg.type === 'duel-round-forfeit') {
    // They forfeited (either the manual button, or their own 60s post-my-
    // finish grace period expiring) - I win this round.
    if (!duelState.currentRound || msg.roundIndex !== duelState.currentRound.roundIndex) return;
    resolveRoundAsForfeit('me');
    return;
  }
}

// ---------- Round scheduling (host-authoritative) ----------
function pickNextMode(suddenDeath) {
  if (suddenDeath) return DUEL_MODES[Math.floor(Math.random() * DUEL_MODES.length)];
  const remaining = DUEL_MODES.filter((m) => !duelState.usedModes.includes(m));
  const pool = remaining.length > 0 ? remaining : DUEL_MODES;
  return pool[Math.floor(Math.random() * pool.length)];
}

function startNextRound(suddenDeath) {
  const mode = pickNextMode(suddenDeath);
  if (!suddenDeath) duelState.usedModes.push(mode);
  const roundIndex = duelState.history.length + 1;
  const seed = Math.floor(Math.random() * 0xFFFFFFFF);
  const secondarySeed = Math.floor(Math.random() * 0xFFFFFFFF);
  // A plain RELATIVE duration, not an absolute startAtEpochMs - see
  // beginRound()'s own comment for why. Every mode gets at least
  // PRE_ROUND_ANNOUNCEMENT_MS so the big "what you're about to play"
  // announcement (see showRoundAnnouncement()) is actually readable - 250ms
  // was never enough to register anything before the round just started
  // underneath you. Speedrun/Puzzle keep their longer, real 5s pre-race
  // countdown on top of that.
  const durationMs = COUNTDOWN_MODES.has(mode) ? 5000 : PRE_ROUND_ANNOUNCEMENT_MS;
  const roundInfo = { roundIndex, mode, seed, secondarySeed, durationMs, suddenDeath };
  Net3.send({ type: 'duel-round-start', ...roundInfo });
  beginRound(roundInfo);
}

function beginRound(info) {
  // Defense in depth: Engine.setMode() silently no-ops while
  // Engine.state.running is still true (see singleplayer.js's own guard),
  // which would otherwise leave duelState.currentRound pointing at the
  // NEW mode/round while the actual engine keeps running the OLD one
  // underneath it - exactly the split-brain that made a GodBot round once
  // get silently recorded as a tied Eogonim round (root-caused to the
  // onPeerLeft/isHost bug fixed above, which could cause beginRound() to
  // be invoked twice for the same round). Refuse to start a new round
  // while one is still genuinely in progress, rather than corrupting
  // state either way.
  if (Engine.state.running) return;
  clearTimeout(countdownTimer);
  clearTimeout(roundTimeLimitTimer);
  clearTimeout(opponentFinishGraceTimer);
  opponentFinishGraceTimer = null;
  clearInterval(roundTimerInterval);
  clearInterval(boardBroadcastInterval);
  clearInterval(announcementCountdownInterval);
  hideSpectate();
  document.getElementById('duelOppLiveScore').textContent = '';
  document.getElementById('duelForfeitRoundBtn').style.display = 'none';
  duelState.currentRound = info;
  duelState.myResult = null;
  duelState.oppResult = null;
  duelState.roundResolved = false;

  // Third-party spectate feed (see handleReady()'s live-game-start comment)
  // - both sides call beginRound() with the identical info, so both sending
  // this is a harmless idempotent overwrite server-side, not a duplicate
  // round.
  Net3.sendToServer({ type: 'duel-live-round', roundIndex: info.roundIndex, mode: info.mode, suddenDeath: !!info.suddenDeath });

  Engine.setMode(info.mode);
  Engine.setRng(Engine.mulberry32(info.seed));
  Engine.setSecondaryRng(Engine.mulberry32(info.secondarySeed));
  Engine.state.duelMode = true;
  if (info.mode === 'puzzle') Engine.precomputeAllPuzzleRounds();

  updateMatchHeaderUI();
  // A plain relative delay counted from THIS client's own processing time,
  // not an absolute epoch timestamp computed by the host and compared
  // against Date.now() here - that used to make the countdown display
  // skipped or shortened on the non-host side (and on EITHER side after a
  // reconnect resend, see handleReady()) any time there was real network/
  // processing latency between the host picking the round and this client
  // actually reaching this line, since that latency ate directly into the
  // remaining delay. info.durationMs is just a fixed buffer length - both
  // sides always get the FULL announcement/countdown regardless of how
  // long the 'duel-round-start' message took to arrive. This has no
  // fairness implication: Engine.startRun() stamps its own local
  // state.startTime independently on each client (see singleplayer.js), so
  // a race mode's recorded finish time was never measured against a shared
  // wall-clock start anyway - this delay is pure UX pacing.
  const delayMs = info.durationMs;
  setBanner(`${info.suddenDeath ? 'Sudden Death' : `Round ${info.roundIndex} of 3`}: ${MODE_LABEL[info.mode]} starting${delayMs > 1000 ? ` in ${Math.ceil(delayMs / 1000)}s...` : '...'}`);
  showRoundAnnouncement(info, delayMs);

  countdownTimer = setTimeout(() => {
    hideRoundAnnouncement();
    Engine.startRun();
    startRoundTimerDisplay(info.mode, Date.now());
    boardBroadcastInterval = setInterval(broadcastBoardSnapshot, BOARD_BROADCAST_INTERVAL_MS);
    document.getElementById('duelForfeitRoundBtn').style.display = '';
    if (TIME_LIMITED_MODES.has(info.mode)) {
      roundTimeLimitTimer = setTimeout(() => {
        // Time's up - force this round to end right now with whatever
        // score is already on the board, exactly like the same mode's own
        // natural "out of legal placements" ending (same render()/
        // duelMode-guarded-save/onRoundFinished path), just triggered by
        // the clock instead.
        if (Engine.state.running && Engine.state.mode === info.mode) {
          const finishers = {
            eogonim: Engine.finishEogonimRun,
            blight: Engine.finishBlightRun,
            gravity: Engine.finishGravityRun,
            chain: Engine.finishChainRun,
            doublevision: Engine.finishDoubleVisionRun,
            tricolor: Engine.finishTricolorRun,
          };
          finishers[info.mode]();
        }
      }, ROUND_TIME_LIMIT_MS);
    }
  }, delayMs);
}

// ---------- Round timer display ----------
function formatClock(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// Shown in the match header for every mode (not just the ones singleplayer.js
// already draws its own elapsed-time readout for, like Speedrun/Puzzle's
// #spTimer) - a countdown for the two 90-second-capped modes (Eogonim/
// Blight), a plain elapsed-time stopwatch for the rest, so there's always a
// visible sense of round duration regardless of mode.
function startRoundTimerDisplay(mode, startedAtMs) {
  clearInterval(roundTimerInterval);
  const el = document.getElementById('duelRoundTimer');
  const hasCap = TIME_LIMITED_MODES.has(mode);
  const tick = () => {
    const elapsedMs = Date.now() - startedAtMs;
    el.textContent = hasCap
      ? `Time left: ${formatClock(ROUND_TIME_LIMIT_MS - elapsedMs)}`
      : `Elapsed: ${formatClock(elapsedMs)}`;
  };
  tick();
  roundTimerInterval = setInterval(tick, 250);
}

function stopRoundTimerDisplay() {
  clearInterval(roundTimerInterval);
  roundTimerInterval = null;
  document.getElementById('duelRoundTimer').textContent = '';
}

// ---------- Big mid-screen "what you're about to play" announcement ----------
// Shown for the whole pre-round delay (info.durationMs) - previously
// the only indication of the upcoming mode was the small turn-banner text,
// easy to miss, and non-countdown modes only got a 250ms buffer before the
// round just started underneath you. This is a full-screen overlay (see
// style.css's .duel-announcement, position: fixed so it covers this
// iframe's own viewport) with the mode name large and centered, plus a
// live "Starting in Ns..." countdown, hidden the instant Engine.startRun()
// actually fires.
function showRoundAnnouncement(info, delayMs) {
  clearInterval(announcementCountdownInterval);
  const startAt = Date.now() + delayMs;
  document.getElementById('duelAnnouncementSub').textContent = info.suddenDeath ? 'Sudden Death Round' : `Round ${info.roundIndex} of 3`;
  document.getElementById('duelAnnouncementMode').textContent = MODE_LABEL[info.mode];
  const countdownEl = document.getElementById('duelAnnouncementCountdown');
  const tick = () => {
    const remainingMs = startAt - Date.now();
    countdownEl.textContent = remainingMs > 150 ? `Starting in ${Math.ceil(remainingMs / 1000)}...` : 'Go!';
  };
  tick();
  announcementCountdownInterval = setInterval(tick, 100);
  document.getElementById('duelAnnouncement').style.display = '';
}

function hideRoundAnnouncement() {
  clearInterval(announcementCountdownInterval);
  document.getElementById('duelAnnouncement').style.display = 'none';
}

// ---------- Spectating your opponent after you've finished ----------
// The still-playing side broadcasts a lightweight snapshot of its own
// board every BOARD_BROADCAST_INTERVAL_MS while its round is active; the
// OTHER side only actually renders it once it has already finished its own
// round and is just waiting (see maybeShowSpectate()) - there's no
// fairness concern in a still-active player seeing this, since neither
// side's own round can be affected by watching the other after their own
// result is already locked in.
// state.totalCaptured/godbotScore1/godbotScore2 are NOT live-updated for
// every mode - Curse never touches totalCaptured at all (its score is only
// ever computed on demand from the board, see countCurseOpenSquares()'s own
// comment), and GodBot's godbotScore1/2 are only set once the run actually
// finishes (godbotFinishRun()) - solo play's own render() already knows
// this and computes each mode's live score fresh from the board instead of
// trusting those fields while running (see its own godbot branch calling
// computeGodbotFinalScores() directly). Forwarding the raw state fields
// here reproduced that same "only correct once finished" bug for the
// spectate view specifically for Curse and GodBot (and would have for any
// other mode with the same shape) - computing the same way render() does,
// fresh from the board at snapshot time, fixes every mode uniformly.
function computeLiveScoreText(mode, state) {
  const board = state.board;
  if (mode === 'godbot') {
    const { score1, score2 } = computeGodbotFinalScores(board);
    return `Them: ${score1} - Bot: ${score2}`;
  }
  if (mode === 'curse') return `Their open squares: ${countCurseOpenSquares(board)}`;
  if (mode === 'shrink') return `Their lost squares: ${countShrinkOpenSquares(board)}`;
  if (mode === 'mutation') return `Their open squares: ${countMutationOpenSquares(board)}`;
  if (mode === 'blight') return `Their captured: ${computeBlightRegions(board).score}`;
  if (mode === 'eogonim' || mode === 'gravity' || mode === 'chain' || mode === 'blitz') return `Their captured: ${computeCapturedCount(board)}`;
  if (mode === 'doublevision') return `Their open squares: ${countDoubleVisionOpen()}`;
  if (mode === 'tricolor') return `Their open squares: ${countTricolorOpen(board)}`;
  // Puzzle's mid-game "score" is which of the 3 boards they're on - far
  // more informative than a raw fill count, which says nothing about
  // overall progress toward the actual win condition (finishing all 3).
  if (mode === 'puzzle') return `Board ${state.puzzleRound} of 3`;
  // Speedrun has no meaningful mid-game score at all (its result is a
  // finish time, and there's no round count the way Puzzle has) - show
  // fill progress instead, just so the view isn't blank.
  const filled = board.reduce((n, v) => n + (v !== 0 ? 1 : 0), 0);
  return `${filled} squares filled so far`;
}

function broadcastBoardSnapshot() {
  const s = Engine.state;
  if (!s.running) return;
  const board = Array.from(s.board);
  const voidMask = Array.from(s.voidMask);
  const scoreText = computeLiveScoreText(s.mode, s);
  // Double Vision's second board only goes to the opponent - the signaling
  // server's spectator relay below only forwards a single board.
  const board2 = s.mode === 'doublevision' ? Array.from(s.board2) : null;
  // 3-Color: each placed square's color (0 = none, 1-3), so the opponent
  // sees the real colors instead of plain filled squares.
  const cellColors = s.mode === 'tricolor' ? Array.from(s.tcCellColor) : null;
  Net3.send({ type: 'duel-opponent-board', board, board2, cellColors, voidMask, boardSize: BOARD_SIZE, scoreText });
  // Same snapshot, also relayed to the signaling server (not the P2P data
  // channel a real opponent reads) for third-party spectators - see
  // server.js's duel-live-board handler. A spectator watches BOTH boards
  // live this way, unlike the in-match "spectate your opponent" feature
  // above (P2P-only, gated on my own round already being finished).
  Net3.sendToServer({ type: 'duel-live-board', board, voidMask, boardSize: BOARD_SIZE, scoreText });
}

// Always-visible, mid-round readout of the opponent's current score - runs
// continuously off the same board broadcasts the full spectate view uses,
// but (unlike maybeShowSpectate()) is never gated on my own round being
// finished, since this is just a short text line, not their actual board.
function updateOpponentLiveScore(snap) {
  const el = document.getElementById('duelOppLiveScore');
  if (el) el.textContent = snap.scoreText;
}

function renderSpectateSnapshot(snap) {
  const canvas = document.getElementById('duelSpectateCanvas');
  const ctx = canvas.getContext('2d');
  const size = snap.boardSize;
  // Double Vision sends two boards - draw them side by side with a
  // one-cell gap, vertically centered.
  const boards = snap.board2 ? [snap.board, snap.board2] : [snap.board];
  const px = canvas.width / (boards.length === 2 ? 2 * size + 1 : size);
  const yOff = (canvas.height - size * px) / 2;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  boards.forEach((b, bi) => {
    const xOff = bi * (size + 1) * px;
    for (let i = 0; i < b.length; i++) {
      const r = Math.floor(i / size), c = i % size;
      const voided = snap.voidMask && snap.voidMask[i];
      const val = b[i];
      const tc = snap.cellColors && snap.cellColors[i];
      ctx.fillStyle = voided ? '#0b0a0e' : val === 0 ? '#1e1b24' : val === 1 ? (tc ? TRICOLOR_COLORS[tc - 1] : '#5b7fd9') : val === 3 ? '#8a4a52' : '#74ae82';
      ctx.fillRect(xOff + c * px, yOff + r * px, px - 1, px - 1);
    }
  });
  document.getElementById('duelSpectateScore').textContent = snap.scoreText;
}

function maybeShowSpectate() {
  if (duelState.roundResolved) return;
  if (duelState.myResult && !duelState.oppResult && latestOpponentSnapshot) {
    document.getElementById('duelSpectatePanel').style.display = '';
    renderSpectateSnapshot(latestOpponentSnapshot);
  }
}

function hideSpectate() {
  document.getElementById('duelSpectatePanel').style.display = 'none';
  latestOpponentSnapshot = null;
}

// ---------- Round end / result exchange ----------
function normalizeResult(mode) {
  const s = Engine.state;
  if (mode === 'speedrun') return { completed: !s.failed, metric: null, timeMs: s.failed ? null : s.finalTimeMs };
  if (mode === 'puzzle') return { completed: true, metric: null, timeMs: s.finalTimeMs };
  if (mode === 'godbot') return { completed: true, metric: s.godbotScore1 - s.godbotScore2, timeMs: null };
  if (mode === 'doublevision') return { completed: true, metric: countDoubleVisionOpen(), timeMs: null };
  // Curse never keeps a running tally in totalCaptured (its score is read
  // fresh off the board), so reading totalCaptured gave both players 0 and
  // every Curse round was a tie.
  if (mode === 'curse') return { completed: true, metric: countCurseOpenSquares(s.board), timeMs: null };
  // eogonim, blight, shrink, mutation, gravity, chain, blitz, tricolor all use state.totalCaptured as
  // their live/final tally - see each mode's own finish*Run().
  return { completed: true, metric: s.totalCaptured, timeMs: null };
}

// Human-readable version of a normalizeResult() value, for the round-result
// banner and the round-history sidebar - so both players can actually see
// each other's final score, not just who won.
function formatResultValue(mode, result) {
  if (!result) return '-';
  if (mode === 'speedrun' || mode === 'puzzle') {
    return result.completed ? Engine.formatTime(result.timeMs) : 'DNF';
  }
  if (mode === 'godbot') return `${result.metric > 0 ? '+' : ''}${result.metric}`;
  return String(result.metric);
}

function onMyRoundFinished() {
  if (!duelState.currentRound || duelState.myResult) return;
  const result = normalizeResult(duelState.currentRound.mode);
  duelState.myResult = result;
  Net3.send({ type: 'duel-round-result', roundIndex: duelState.currentRound.roundIndex, result });
  setBanner('Round over on your side. Waiting for your opponent to finish...');
  maybeShowSpectate();
  tryResolveRound();
}

// Deterministic and symmetric - both clients run this same comparison
// independently (mine computed directly, theirs received over the data
// channel) and always agree, with no live vote or race needed.
function compareDuelRound(mode, mine, theirs) {
  if (mode === 'speedrun' || mode === 'puzzle') {
    if (!mine.completed && !theirs.completed) return 'tie';
    if (mine.completed !== theirs.completed) return mine.completed ? 'me' : 'opp';
    if (mine.timeMs === theirs.timeMs) return 'tie';
    return mine.timeMs < theirs.timeMs ? 'me' : 'opp';
  }
  if (mine.metric === theirs.metric) return 'tie';
  const lowerIsBetter = ['eogonim', 'curse', 'shrink', 'mutation', 'gravity', 'chain', 'doublevision', 'blitz', 'tricolor'].includes(mode);
  if (lowerIsBetter) return mine.metric < theirs.metric ? 'me' : 'opp';
  return mine.metric > theirs.metric ? 'me' : 'opp'; // blight, godbot
}

// Stops MY OWN still-running engine (if any) and every per-round timer/
// broadcast tied to it - called whenever the round is decided by anything
// OTHER than this client's own natural finish (the opponent won a race,
// this client's post-opponent-finish grace period expired, or either side
// forfeited outright), so beginRound()'s "refuse to run while
// Engine.state.running" guard never permanently stalls this client. A
// harmless no-op if I'd already finished normally (Engine.state.running is
// already false, timers already cleared).
function stopMyRoundImmediately() {
  clearTimeout(roundTimeLimitTimer);
  clearTimeout(opponentFinishGraceTimer);
  opponentFinishGraceTimer = null;
  stopRoundTimerDisplay();
  clearInterval(boardBroadcastInterval);
  if (Engine.state.running) Engine.forceEndRun();
}

// The single place a round is actually marked resolved - both the normal
// "both sides reported a result" path and every early/forced path (race-
// mode instant win, grace-period timeout, manual forfeit) funnel through
// here so the banner/history/series-advance logic never has to be
// duplicated.
function finalizeRound(mode, winner, myResult, oppResult) {
  duelState.roundResolved = true;
  hideSpectate();
  stopMyRoundImmediately();
  document.getElementById('duelForfeitRoundBtn').style.display = 'none';
  duelState.myResult = myResult;
  duelState.oppResult = oppResult;

  // Show both players' actual final score/time for this round, not just
  // who won - kept on screen for ROUND_RESULT_DISPLAY_MS before the next
  // round's own countdown/banner takes over (see advanceSeriesOrFinish()'s
  // matching delay on the "waiting for next round" messages below), so
  // there's always a real window to actually read it.
  const myVal = formatResultValue(mode, myResult);
  const oppVal = formatResultValue(mode, oppResult);
  const resultLabel = winner === 'me' ? 'You win this round!' : winner === 'opp' ? 'Opponent wins this round.' : 'This round is a tie.';
  setBanner(`${MODE_LABEL[mode]}: You ${myVal} - Opponent ${oppVal}. ${resultLabel}`);

  recordRoundOutcome(mode, winner, duelState.currentRound.suddenDeath);
  advanceSeriesOrFinish();
}

// A synthetic "didn't get a real result" placeholder - used whenever a
// round resolves before one side ever got to report an actual completion
// (a race-mode instant win, or a forfeit) so formatResultValue() still has
// something sensible to show ("DNF") instead of a bare "-".
const DNF_PLACEHOLDER = { completed: false, metric: null, timeMs: null };

function tryResolveRound() {
  if (duelState.roundResolved || !duelState.currentRound) return;
  const mode = duelState.currentRound.mode;

  if (RACE_MODES.has(mode)) {
    // Both sides start from the identical synced instant, so whoever
    // completes first in real time is mathematically guaranteed to also
    // have the lower recorded time - waiting for the slower side to also
    // finish (or fail) can never change the outcome, it just makes the
    // winner sit and watch someone else keep playing. Resolve the instant
    // EITHER side reports a genuine completion; the other side's own
    // client independently reaches this same conclusion once it receives
    // that result (see onMyRoundFinished()'s duel-round-result send) and
    // stops its own still-running engine via finalizeRound().
    if (duelState.myResult && duelState.myResult.completed) {
      const oppFinal = (duelState.oppResult && duelState.oppResult.completed) ? duelState.oppResult : DNF_PLACEHOLDER;
      finalizeRound(mode, 'me', duelState.myResult, oppFinal);
      return;
    }
    if (duelState.oppResult && duelState.oppResult.completed) {
      const myFinal = (duelState.myResult && duelState.myResult.completed) ? duelState.myResult : DNF_PLACEHOLDER;
      finalizeRound(mode, 'opp', myFinal, duelState.oppResult);
      return;
    }
    // Neither side has completed - only resolvable once BOTH have reported
    // (a genuine double-DNF tie); otherwise still waiting.
    if (duelState.myResult && duelState.oppResult) {
      finalizeRound(mode, 'tie', duelState.myResult, duelState.oppResult);
      return;
    }
    // The opponent already DNF'd (Speedrun's failRun() - the only race-mode
    // result that can be completed:false) and I haven't reported anything
    // yet, meaning I'm still playing with no natural time limit - exactly
    // the "opponent DNFs and the other player can keep playing forever" bug
    // report. Give myself the same grace window the non-race branch below
    // already gives the still-playing side once the OTHER side finishes:
    // finish within it and I still win outright (the completed:true branch
    // above resolves that the instant I do); otherwise I'm force-DNF'd too
    // and the round ties via the branch just above, exactly like a genuine
    // simultaneous double DNF.
    if (duelState.oppResult && !duelState.oppResult.completed && !duelState.myResult) {
      startRaceDnfGraceTimer();
    }
    return;
  }

  // Non-race modes: once either side finishes, the OTHER side gets
  // OPPONENT_FINISH_GRACE_MS to also finish before auto-forfeiting the
  // round (see startOpponentFinishGraceTimer()) - per the user's spec,
  // this grace period is deliberately NOT applied to race modes above,
  // which resolve instantly instead.
  if (duelState.myResult && duelState.oppResult) {
    const winner = compareDuelRound(mode, duelState.myResult, duelState.oppResult);
    finalizeRound(mode, winner, duelState.myResult, duelState.oppResult);
    return;
  }
  if (!duelState.myResult && duelState.oppResult) {
    startOpponentFinishGraceTimer();
  }
  // (myResult already set, oppResult not yet: nothing more for THIS client
  // to do but wait - the opponent's own client is the one running its own
  // grace timer.)
}

// Non-race modes only: the opponent just finished and I haven't yet -
// temporarily repurposes the round timer display (see startRoundTimerDisplay())
// to show a "Forfeit in: M:SS" countdown instead of the normal elapsed/cap
// readout, and auto-forfeits the round in the opponent's favor if I don't
// finish before it runs out.
function startOpponentFinishGraceTimer() {
  if (opponentFinishGraceTimer) return; // already counting down
  setBanner(`Opponent finished! You have ${Math.round(OPPONENT_FINISH_GRACE_MS / 1000)}s to finish too, or you forfeit this round.`);
  const deadline = Date.now() + OPPONENT_FINISH_GRACE_MS;
  clearInterval(roundTimerInterval);
  const el = document.getElementById('duelRoundTimer');
  const tick = () => {
    const remainingMs = deadline - Date.now();
    el.textContent = `Forfeit in: ${formatClock(Math.max(0, remainingMs))}`;
  };
  tick();
  roundTimerInterval = setInterval(tick, 250);
  opponentFinishGraceTimer = setTimeout(() => {
    opponentFinishGraceTimer = null;
    if (duelState.roundResolved || duelState.myResult) return; // resolved some other way, or I finished just in time
    Net3.send({ type: 'duel-round-forfeit', roundIndex: duelState.currentRound.roundIndex });
    resolveRoundAsForfeit('opp');
  }, OPPONENT_FINISH_GRACE_MS);
}

// Race-mode counterpart to startOpponentFinishGraceTimer() above - only
// reached from tryResolveRound() once the opponent has genuinely DNF'd
// (Speedrun's failRun(), the only race-mode result that can be
// completed:false) and I haven't reported anything yet. Unlike the non-race
// grace timer (which ends in a straight forfeit-loss for whoever's still
// playing, since "finished" there always means a real score, never a DNF),
// running out this clock here means BOTH sides ended up DNFing, so the
// fair outcome is a tie, not handing the opponent a win purely because
// their own run happened to end first. I still get to win outright if I
// finish in time - tryResolveRound()'s completed:true branch (checked again
// the moment onMyRoundFinished() re-runs it) resolves that instantly,
// independent of this timer.
function startRaceDnfGraceTimer() {
  if (opponentFinishGraceTimer) return; // already counting down
  setBanner(`Opponent DNF'd this round! You have ${Math.round(OPPONENT_FINISH_GRACE_MS / 1000)}s to finish, or you DNF too.`);
  const deadline = Date.now() + OPPONENT_FINISH_GRACE_MS;
  clearInterval(roundTimerInterval);
  const el = document.getElementById('duelRoundTimer');
  const tick = () => {
    const remainingMs = deadline - Date.now();
    el.textContent = `DNF in: ${formatClock(Math.max(0, remainingMs))}`;
  };
  tick();
  roundTimerInterval = setInterval(tick, 250);
  opponentFinishGraceTimer = setTimeout(() => {
    opponentFinishGraceTimer = null;
    if (duelState.roundResolved || duelState.myResult) return; // resolved some other way, or I finished just in time
    duelState.myResult = DNF_PLACEHOLDER;
    Net3.send({ type: 'duel-round-result', roundIndex: duelState.currentRound.roundIndex, result: DNF_PLACEHOLDER });
    tryResolveRound();
  }, OPPONENT_FINISH_GRACE_MS);
}

// Shared by the manual "Forfeit Round" button and the 60s post-opponent-
// finish grace timeout - winnerSide is whoever DIDN'T forfeit.
function resolveRoundAsForfeit(winnerSide) {
  if (duelState.roundResolved || !duelState.currentRound) return;
  const mode = duelState.currentRound.mode;
  const myResult = (duelState.myResult && duelState.myResult.completed) ? duelState.myResult : DNF_PLACEHOLDER;
  const oppResult = (duelState.oppResult && duelState.oppResult.completed) ? duelState.oppResult : DNF_PLACEHOLDER;
  finalizeRound(mode, winnerSide, myResult, oppResult);
}

document.getElementById('duelForfeitRoundBtn').addEventListener('click', () => {
  if (!duelState.currentRound || duelState.roundResolved || !Engine.state.running) return;
  Net3.send({ type: 'duel-round-forfeit', roundIndex: duelState.currentRound.roundIndex });
  resolveRoundAsForfeit('opp');
});

function recordRoundOutcome(mode, winner, suddenDeath) {
  if (winner === 'me') duelState.myWins++;
  else if (winner === 'opp') duelState.oppWins++;
  else duelState.ties++;
  duelState.history.push({
    roundIndex: duelState.currentRound.roundIndex,
    mode, winner, suddenDeath: !!suddenDeath,
    myResult: duelState.myResult,
    oppResult: duelState.oppResult,
  });
  renderHistoryUI();
  updateMatchHeaderUI();
  // Third-party spectate feed - same absolute player1/player2 framing
  // submitDuelResult() uses (isHost = player1), so a spectator's score
  // header stays stable and correct regardless of which side "me"/"opp"
  // refers to on either playing client.
  const player1Wins = duelState.isHost ? duelState.myWins : duelState.oppWins;
  const player2Wins = duelState.isHost ? duelState.oppWins : duelState.myWins;
  Net3.sendToServer({ type: 'duel-live-score', player1Wins, player2Wins });
}

// First to 2 round-wins ends the series outright. Otherwise, once 3 regular
// rounds are done, whoever has more wins takes it (a tie round doesn't cost
// either side a win, so e.g. 1-0 with one tied round still resolves here).
// Only a genuine tie after all 3 regular rounds (including 0-0 with 3 ties)
// goes to sudden death - and a sudden-death round that itself ties just
// gets replayed with a fresh mode, per the user's own decision.
// How long the round-result banner (set in tryResolveRound(), just before
// this runs) stays on screen before either the next round's own countdown
// banner or a "waiting" message replaces it - matched on both host and
// non-host so both players get the same window to read it.
const ROUND_RESULT_DISPLAY_MS = 2500;

function advanceSeriesOrFinish() {
  if (duelState.myWins >= 2 || duelState.oppWins >= 2) {
    finishMatch(duelState.myWins > duelState.oppWins ? 'me' : 'opp');
    return;
  }
  const last = duelState.history[duelState.history.length - 1];
  if (last.suddenDeath) {
    if (last.winner === 'tie') {
      if (duelState.isHost) setTimeout(() => startNextRound(true), ROUND_RESULT_DISPLAY_MS);
      else setTimeout(() => setBanner('Still tied - one more sudden-death round coming up...'), ROUND_RESULT_DISPLAY_MS);
    } else {
      finishMatch(last.winner);
    }
    return;
  }
  const regularRoundsPlayed = duelState.history.filter((h) => !h.suddenDeath).length;
  if (regularRoundsPlayed >= 3) {
    if (duelState.myWins !== duelState.oppWins) {
      finishMatch(duelState.myWins > duelState.oppWins ? 'me' : 'opp');
    } else if (duelState.isHost) {
      setTimeout(() => startNextRound(true), ROUND_RESULT_DISPLAY_MS);
    } else {
      setTimeout(() => setBanner('Series tied after 3 rounds - sudden death incoming...'), ROUND_RESULT_DISPLAY_MS);
    }
    return;
  }
  if (duelState.isHost) setTimeout(() => startNextRound(false), ROUND_RESULT_DISPLAY_MS);
  else setTimeout(() => setBanner('Round over - waiting for the next round...'), ROUND_RESULT_DISPLAY_MS);
}

function finishMatch(winnerSide) {
  duelState.matchWinner = winnerSide;
  clearTimeout(countdownTimer);
  clearTimeout(roundTimeLimitTimer);
  clearTimeout(opponentFinishGraceTimer);
  document.getElementById('duelForfeitRoundBtn').style.display = 'none';
  // Keep the score header (and the round-by-round history below it)
  // visible rather than hiding it - the whole point of the final banner is
  // to let both players actually see the final score, not just a
  // win/loss label.
  updateMatchHeaderUI();
  setBanner(`${winnerSide === 'me' ? 'You won' : 'You lost'} the duel! Final score: ${duelState.myWins}-${duelState.oppWins}`);
  document.getElementById('duelBackToLobbyBtn').style.display = '';
  submitDuelResult();
}

// The user decides when to leave the result screen (rather than this
// auto-closing the moment the match ends) so they actually get to read the
// final banner/history - tells the parent to tear this iframe down and
// restore the normal lobby/game view, see game.js's hideDuelView().
document.getElementById('duelBackToLobbyBtn').addEventListener('click', () => {
  window.parent.postMessage({ type: 'duel-match-ended' }, PARENT_ORIGIN);
});

// ---------- Result submission ----------
async function submitDuelResult() {
  if (duelState.matchOutcomeSubmitted) return;
  duelState.matchOutcomeSubmitted = true;
  const user = Auth.getUser();
  if (!user || !duelState.opponent.userId || !Net3.matchId) return;

  // player1/player2 assignment must agree identically on both clients with
  // no extra negotiation - host = player1 is already server-assigned and
  // symmetric (both sides already know isHost), same convention
  // pairSockets() itself uses.
  const iAmPlayer1 = duelState.isHost;
  const player1Id = iAmPlayer1 ? user.id : duelState.opponent.userId;
  const player2Id = iAmPlayer1 ? duelState.opponent.userId : user.id;
  const myWinnerNum = duelState.matchWinner === 'me' ? 1 : 2;
  const winner = iAmPlayer1 ? myWinnerNum : (myWinnerNum === 1 ? 2 : 1);
  // player{1,2}_result carry the actual per-round score/time (the same
  // {completed, metric, timeMs} shape normalizeResult() produces), not just
  // who won - lets the recent-games/profile UI show each player's real
  // score per minigame, and lets submit_duel_result() maintain a running
  // average score/time per mode (see schema.sql Phase 63).
  const rounds = duelState.history.map((h) => ({
    mode: h.mode,
    round_winner: h.winner === 'tie' ? null : (iAmPlayer1 ? (h.winner === 'me' ? 1 : 2) : (h.winner === 'me' ? 2 : 1)),
    player1_result: iAmPlayer1 ? h.myResult : h.oppResult,
    player2_result: iAmPlayer1 ? h.oppResult : h.myResult,
  }));

  // client_match_id dedupe - same idiom as submit_ffa_result()/games'
  // client_match_id unique index: both clients call this with the same id
  // (the signaling server's own room code), whichever lands first wins and
  // the other is a harmless no-op.
  const { error } = await supabaseClient.rpc('submit_duel_result', {
    p_client_match_id: Net3.matchId,
    p_player1_id: player1Id,
    p_player2_id: player2Id,
    p_winner: winner,
    p_rounds: rounds,
  });
  if (error) {
    setBanner((duelState.matchWinner === 'me' ? 'You won the duel! ' : 'You lost the duel. ') + '(Could not save: ' + error.message + ')');
  }
  Net3.leaveRoom();
}

// ---------- Disconnect / forfeit-round handling ----------
// Per the user's decision: a disconnect forfeits only the CURRENT round
// (auto-loss for the disconnector), not the whole match - the match
// continues to the next round. Only the signaling-server-driven grace
// period actually expiring (onOpponentTimeout, a real ~60s wait with no
// reconnect) is trusted to mean "opponent is genuinely gone" - see
// handlePeerLeft() below for why the WebRTC-layer onPeerLeft signal must
// NOT trigger this.
function forfeitCurrentRoundForOpponent() {
  if (!duelState.active || duelState.matchOutcomeSubmitted) return;
  if (duelState.currentRound && !duelState.roundResolved) {
    duelState.isHost = true;
    // Routed through finalizeRound() (rather than recording the outcome
    // directly, as this used to) so it also stops MY OWN still-running
    // engine and clears every per-round timer/broadcast - without that, a
    // genuine opponent disconnect while I was still mid-round would award
    // me the round but leave Engine.state.running stuck true, permanently
    // blocking the next round's beginRound() via its own defense-in-depth
    // guard.
    const mode = duelState.currentRound.mode;
    const myResult = (duelState.myResult && duelState.myResult.completed) ? duelState.myResult : DNF_PLACEHOLDER;
    finalizeRound(mode, 'me', myResult, DNF_PLACEHOLDER);
  }
}

function handleOpponentDisconnected(graceMs) {
  if (!duelState.active) return;
  setBanner(`Opponent disconnected - waiting up to ${Math.round(graceMs / 1000)}s for them to reconnect...`);
}

function handleOpponentTimeout() {
  forfeitCurrentRoundForOpponent();
}

// pc.onconnectionstatechange firing 'disconnected'/'failed' (what drives
// onPeerLeft, see net.js) is NOT a reliable "opponent is really gone"
// signal - it commonly fires transiently during ICE renegotiation blips
// that self-recover moments later. game.js's own handleNetPeerLeft() treats
// this identically for casual/ranked, explicitly for this exact reason
// (only the signaling-server-driven grace period is authoritative there).
// Treating it as equivalent to a genuine timeout was a real bug here: it
// force-set duelState.isHost = true on whichever side merely SAW a blip,
// so a transient hiccup on either connection could make BOTH sides
// simultaneously believe they were host - each independently broadcasting
// its own (differently-picked) next round, which is exactly what produced
// two players' rounds diverging into different sequences with different
// round counts in practice. Mid-match, this is now a no-op; if the
// connection is genuinely dead, onOpponentTimeout() will fire once the
// real ~60s grace period actually expires.
function handlePeerLeft() {
  if (!duelState.active) {
    if (queueing) {
      queueing = false;
      setQueueStatus('Connection lost. Try again.');
    }
  }
}

// ---------- UI ----------
function updateMatchHeaderUI() {
  document.getElementById('duelMyScore').textContent = duelState.myWins;
  document.getElementById('duelOppScore').textContent = duelState.oppWins;
  const r = duelState.currentRound;
  document.getElementById('duelRoundInfo').textContent = r
    ? `${r.suddenDeath ? 'Sudden Death' : `Round ${r.roundIndex} of 3`} - ${MODE_LABEL[r.mode]}`
    : '';
}

// The "scoreboard on the side" - every round played so far, with both
// players' actual final score/time clearly displayed, not just a
// win/loss/tie label.
function renderHistoryUI() {
  const container = document.getElementById('duelHistory');
  container.innerHTML = duelState.history.map((h) => {
    const cls = h.winner === 'me' ? 'duel-round-win' : h.winner === 'opp' ? 'duel-round-loss' : '';
    const label = h.winner === 'me' ? 'Won' : h.winner === 'opp' ? 'Lost' : 'Tied';
    const myVal = formatResultValue(h.mode, h.myResult);
    const oppVal = formatResultValue(h.mode, h.oppResult);
    return `
      <div class="duel-history-round ${cls}">
        <span class="duel-history-mode">${MODE_LABEL[h.mode]}${h.suddenDeath ? ' (SD)' : ''}</span>
        <span class="duel-history-score">You ${myVal} &ndash; Opp ${oppVal}</span>
        <span class="duel-history-result">${label}</span>
      </div>
    `;
  }).join('');
}
