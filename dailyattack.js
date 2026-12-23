// Daily Minigame Attack - one seeded run per UTC day, the same for everyone.
// Every floor is one minigame with a target score that tightens the deeper
// you go; miss it and the run is over. You pick a powerup before floor 1
// and another after every 3rd floor. Ranked by floors cleared, ties broken
// by total time across the floors played.
//
// Like duel.js, this drives singleplayer.js's engine programmatically and
// never reimplements a mode's rules. Each floor is seeded from the day and
// floor number (with state.duelMode on, so curses and GodBot's decisions
// come from the shared seed too) - every player sees the same floors, modes
// and pieces. Powerups are passive, and each one only touches certain
// modes: a floor none of your powerups touch is a normal run of that
// minigame and counts toward its regular leaderboard; a powered-up floor
// doesn't (Engine.setSuppressSaves()).
const Engine = window.SingleplayerEngine;

const DA_MODES = ['speedrun', 'eogonim', 'blight', 'godbot', 'curse', 'shrink', 'mutation', 'puzzle', 'gravity', 'chain', 'doublevision', 'blitz', 'tricolor'];
const DA_LABEL = {
  speedrun: 'Speedrun', eogonim: 'Eogonim', blight: 'Blight', godbot: 'GodBot',
  curse: 'Curse', shrink: 'Shrink', mutation: 'Mutation', puzzle: 'Puzzle',
  gravity: 'Gravity', chain: 'Chain', doublevision: 'Double Vision', blitz: 'Blitz', tricolor: '3-Color',
};

// Floor targets. pts are the target at floor 1, floor 15 and floor 30 (held
// from there on), interpolated linearly in between. Calibrated against the
// site's personal bests (Dec 2026): floor 1 is far looser than a typical
// best, floor 15 is about the median best, floor 30 is near the top.
// 'lower' = score at most the target, 'higher' = at least, 'time' = finish
// within the target (seconds).
const DA_TARGETS = {
  speedrun: { dir: 'time', pts: [150, 60, 35] },
  puzzle: { dir: 'time', pts: [400, 150, 90] },
  eogonim: { dir: 'lower', unit: 'captured', pts: [30, 8, 2] },
  gravity: { dir: 'lower', unit: 'captured', pts: [35, 14, 6] },
  chain: { dir: 'lower', unit: 'captured', pts: [40, 15, 8] },
  blitz: { dir: 'lower', unit: 'captured', pts: [40, 15, 6] },
  curse: { dir: 'lower', unit: 'open', pts: [40, 26, 16] },
  mutation: { dir: 'lower', unit: 'open', pts: [50, 20, 8] },
  doublevision: { dir: 'lower', unit: 'open', pts: [52, 34, 24] },
  tricolor: { dir: 'lower', unit: 'open', pts: [40, 18, 10] },
  shrink: { dir: 'lower', unit: 'lost', pts: [62, 42, 32] },
  blight: { dir: 'higher', unit: 'captured', pts: [8, 22, 34] },
  godbot: { dir: 'higher', unit: 'differential', pts: [-40, -15, -2] },
};

// Every powerup is passive and lists the modes it touches. `mods` are
// handed to Engine.setModifiers() on those modes' floors; `target` loosens
// that mode's target (in its own units - seconds for the timed modes).
// Extra Life touches no mode at all, so it never costs a floor its
// leaderboard credit.
const POWERUPS = {
  steady_hands: { name: 'Steady Hands', desc: 'Blitz gives you 4.5 seconds per piece instead of 3.', modes: ['blitz'], mods: { blitzPieceMs: 4500 } },
  thin_blight: { name: 'Thin Blight', desc: 'Blight starts with 2 dead squares instead of 5.', modes: ['blight'], mods: { blightStartDead: 2 } },
  slow_walls: { name: 'Slow Walls', desc: 'In Shrink, the walls close in every 5th piece instead of every 4th.', modes: ['shrink'], mods: { shrinkEvery: 5 } },
  clear_sight: { name: 'Clear Sight', desc: 'Double Vision blocks 4 squares per board instead of 6.', modes: ['doublevision'], mods: { dvBlocked: 4 } },
  trimmed: { name: 'Trimmed', desc: 'Mutation never deals 7-square pieces.', modes: ['mutation'], mods: { mutationNoHeptomino: true } },
  warded: { name: 'Warded', desc: "Curse never deals the can't-rotate curse.", modes: ['curse'], mods: { curseNoRotate: true } },
  loose_links: { name: 'Loose Links', desc: 'In Chain, a piece may touch either of the last two pieces.', modes: ['chain'], mods: { chainLastTwo: true } },
  prism: { name: 'Prism', desc: 'In 3-Color, any 4 pieces in a row include all three colors.', modes: ['tricolor'], mods: { tricolorWindow: 4 } },
  generous: { name: 'Generous Borders', desc: 'Eogonim targets allow 6 more captured squares.', modes: ['eogonim'], target: 6 },
  soft_landing: { name: 'Soft Landing', desc: 'Gravity targets allow 6 more captured squares.', modes: ['gravity'], target: 6 },
  head_start: { name: 'Head Start', desc: 'Speedrun targets give you 30 more seconds.', modes: ['speedrun'], target: 30 },
  puzzle_box: { name: 'Puzzle Box', desc: 'Puzzle targets give you 60 more seconds.', modes: ['puzzle'], target: 60 },
  underdog: { name: 'Underdog', desc: 'GodBot targets are 8 points easier.', modes: ['godbot'], target: 8 },
  extra_life: { name: 'Extra Life', desc: "The first floor you miss doesn't end your run.", modes: [], life: true },
};
const POWERUP_EVERY = 3;
const PICK_CHOICES = 3;
const UPCOMING_SHOWN = 3;
const ANNOUNCE_MS = 3000;

// ---------- Seeding ----------
// FNV-1a: turns "2026-12-23:floor:4:a" into a 32-bit seed for mulberry32.
function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// The day's whole floor sequence, generated lazily from one seed - never
// the same mode twice within 3 floors.
const modeCache = { day: null, list: [], rng: null };
function modeForFloor(day, floor) {
  if (modeCache.day !== day) {
    modeCache.day = day;
    modeCache.list = [];
    modeCache.rng = Engine.mulberry32(hashString(`${day}:modes`));
  }
  while (modeCache.list.length < floor) {
    const recent = modeCache.list.slice(-2);
    const pool = DA_MODES.filter((m) => !recent.includes(m));
    modeCache.list.push(pool[Math.floor(modeCache.rng() * pool.length)]);
  }
  return modeCache.list[floor - 1];
}

// Each pick's options come from one fixed shuffle per pick, so everyone who
// holds the same powerups is offered the same three.
function powerupOptions(day, pickIndex, owned) {
  const rand = Engine.mulberry32(hashString(`${day}:pick:${pickIndex}`));
  const ids = Object.keys(POWERUPS);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  return ids.filter((id) => !owned.includes(id)).slice(0, PICK_CHOICES);
}

// ---------- Targets ----------
function baseTarget(mode, floor) {
  const [a, b, c] = DA_TARGETS[mode].pts;
  const v = floor <= 15 ? a + (b - a) * (floor - 1) / 14 : b + (c - b) * Math.min(1, (floor - 15) / 15);
  return Math.round(v);
}

function targetFor(mode, floor, powerups) {
  const t = DA_TARGETS[mode];
  let value = baseTarget(mode, floor);
  for (const id of powerups) {
    const p = POWERUPS[id];
    if (!p.target || !p.modes.includes(mode)) continue;
    value += t.dir === 'higher' ? -p.target : p.target;
  }
  return value;
}

function formatTarget(mode, target) {
  const t = DA_TARGETS[mode];
  if (t.dir === 'time') return `finish in ${Engine.formatTime(target * 1000).replace(/\.\d+$/, '')}`;
  if (mode === 'godbot') return `at least ${target > 0 ? '+' : ''}${target}`;
  return `${t.dir === 'lower' ? 'at most' : 'at least'} ${target} ${t.unit}`;
}

function formatValue(mode, result) {
  if (DA_TARGETS[mode].dir === 'time') return result.completed ? Engine.formatTime(result.timeMs) : 'did not finish';
  if (mode === 'godbot') return `${result.metric > 0 ? '+' : ''}${result.metric}`;
  return `${result.metric} ${DA_TARGETS[mode].unit}`;
}

function passes(mode, result, target) {
  const t = DA_TARGETS[mode];
  if (t.dir === 'time') return result.completed && result.timeMs <= target * 1000;
  return t.dir === 'lower' ? result.metric <= target : result.metric >= target;
}

// Each mode's final score, read the same way its own finish function saves
// it. Curse never keeps a running tally in totalCaptured (its score is read
// fresh off the board), so it's counted here directly.
function readResult(mode) {
  const s = Engine.state;
  if (mode === 'speedrun') return { completed: !s.failed, metric: null, timeMs: s.failed ? null : s.finalTimeMs };
  if (mode === 'puzzle') return { completed: true, metric: null, timeMs: s.finalTimeMs };
  if (mode === 'godbot') return { completed: true, metric: s.godbotScore1 - s.godbotScore2, timeMs: null };
  if (mode === 'doublevision') return { completed: true, metric: countDoubleVisionOpen(), timeMs: null };
  if (mode === 'curse') return { completed: true, metric: countCurseOpenSquares(s.board), timeMs: null };
  return { completed: true, metric: s.totalCaptured, timeMs: null };
}

function touchingPowerups(mode, powerups) {
  return powerups.filter((id) => POWERUPS[id].modes.includes(mode));
}

function utcToday() {
  return new Date().toISOString().slice(0, 10);
}

// ---------- Run state ----------
const da = {
  day: null,
  floor: 0,
  powerups: [],
  lifeUsed: false,
  floorsCleared: 0,
  totalMs: 0,
  phase: 'idle', // idle | picking | announcing | playing | result | over
  floorStartedAt: 0,
  history: [], // [{floor, mode, cleared, text}]
};
let announceTimer = null;
let announceInterval = null;

const $ = (id) => document.getElementById(id);

function setPanel(html) { $('daPanel').innerHTML = html; }
function setBanner(msg) { $('spBanner').textContent = msg; }

// The center column shows either the board (while a floor is announced,
// played, or showing its result) or the stage card: start screen, powerup
// picks, run summary. The left floor card only matters while the board is
// up, so it hides with it.
function setStage(html) {
  $('daStage').innerHTML = `<div class="da-stage-card">${html}</div>`;
  $('daBoardPanel').classList.add('da-staged');
  $('daFloorPanel').style.display = 'none';
}
function showBoard() {
  $('daBoardPanel').classList.remove('da-staged');
  $('daFloorPanel').style.display = '';
}

function runActive() {
  return da.phase !== 'idle' && da.phase !== 'over';
}

window.addEventListener('beforeunload', (e) => {
  if (!runActive()) return;
  e.preventDefault();
  e.returnValue = '';
});

function dayLabel(day) {
  const d = new Date(`${day}T12:00:00Z`);
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

function floorChips(day, fromFloor, count, powerups) {
  const chips = [];
  for (let f = fromFloor; f < fromFloor + count; f++) {
    const mode = modeForFloor(day, f);
    chips.push(`
      <div class="da-chip">
        <span class="da-chip-floor">Floor ${f}</span>
        <span class="da-chip-mode">${escapeHtml(DA_LABEL[mode])}</span>
        <span class="da-chip-target">${escapeHtml(formatTarget(mode, targetFor(mode, f, powerups)))}</span>
      </div>`);
  }
  return `<div class="da-chips">${chips.join('')}</div>`;
}

// "Your Run" panel under the leaderboard: totals, powerups, what's coming,
// and every floor played so far.
function renderStatusBox() {
  const panel = $('daRunPanel');
  if (da.phase === 'idle') { panel.style.display = 'none'; return; }
  panel.style.display = '';
  const powerupHtml = da.powerups.length
    ? da.powerups.map((id) => `<li><strong>${escapeHtml(POWERUPS[id].name)}</strong>${id === 'extra_life' && da.lifeUsed ? ' (used)' : ''}<span>${escapeHtml(POWERUPS[id].desc)}</span></li>`).join('')
    : '<li class="da-none">None yet</li>';
  const upcoming = [];
  if (da.phase !== 'over') {
    for (let f = da.floor + 1; f < da.floor + 1 + UPCOMING_SHOWN; f++) {
      const mode = modeForFloor(da.day, f);
      upcoming.push(`<li><span class="da-run-floor">${f}</span>${escapeHtml(DA_LABEL[mode])}<span class="da-run-target">${escapeHtml(formatTarget(mode, targetFor(mode, f, da.powerups)))}</span></li>`);
    }
  }
  // Only the latest floors, so a deep run doesn't stretch the panel forever.
  const HISTORY_SHOWN = 6;
  const hidden = Math.max(0, da.history.length - HISTORY_SHOWN);
  const historyHtml = (hidden ? `<li class="da-none">${hidden} earlier floor${hidden === 1 ? '' : 's'}</li>` : '') + da.history.slice(hidden).map((h) =>
    `<li class="${h.cleared ? 'da-cleared' : 'da-missed'}"><span class="da-run-floor">${h.floor}</span>${escapeHtml(DA_LABEL[h.mode])}<span class="da-run-target">${escapeHtml(h.text)}</span></li>`).join('');
  $('daStatus').innerHTML = `
    <div class="da-stat-row"><span>Floors cleared</span><strong>${da.floorsCleared}</strong></div>
    <div class="da-stat-row"><span>Total time</span><strong>${Engine.formatTime(da.totalMs)}</strong></div>
    <h4>Powerups</h4>
    <ul class="da-run-list da-run-powerups">${powerupHtml}</ul>
    ${upcoming.length ? `<h4>Up next</h4><ul class="da-run-list">${upcoming.join('')}</ul>` : ''}
    ${historyHtml ? `<h4>Floors played</h4><ul class="da-run-list">${historyHtml}</ul>` : ''}
  `;
}

// ---------- Idle / intro ----------
function msUntilNextDay() {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return next - now.getTime();
}

function formatCountdown(ms) {
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function resetLine() {
  return `<p class="da-stage-reset">Next run unlocks in ${formatCountdown(msUntilNextDay())} (midnight UTC)</p>`;
}

const RULES_HTML = `
  <ul class="da-stage-rules">
    <li>Each floor is a minigame with a target score. Hit the target to move on. Miss it and your run is over.</li>
    <li>Targets get harder the deeper you go.</li>
    <li>Pick a powerup to start, and another after every ${POWERUP_EVERY} floors. Each one only helps certain minigames.</li>
    <li>Floors your powerups don't affect still count toward that minigame's normal leaderboard.</li>
    <li>Most floors cleared wins the day, with total time breaking ties. The winner gets 1 coin.</li>
  </ul>`;

function summaryHtml(floorsCleared, totalMs) {
  return `
    <div class="da-stage-stats">
      <div><span class="da-stage-stat">${floorsCleared}</span><span class="da-stage-stat-label">floor${floorsCleared === 1 ? '' : 's'} cleared</span></div>
      <div><span class="da-stage-stat">${Engine.formatTime(totalMs)}</span><span class="da-stage-stat-label">total time</span></div>
    </div>`;
}

async function renderIdle() {
  if (runActive() || da.phase === 'over') return;
  const user = Auth.getUser();
  const today = utcToday();
  const header = `
    <div class="da-stage-date">${escapeHtml(dayLabel(today))}</div>
    <h2 class="da-stage-title">Daily Minigame Attack</h2>`;
  if (!user) {
    setStage(`
      ${header}
      <p class="da-stage-lead">Clear as many minigames as you can, one floor at a time. Everyone plays the same floors today.</p>
      <div class="da-stage-label">Today starts with</div>
      ${floorChips(today, 1, 3, [])}
      ${RULES_HTML}
      <div class="da-stage-signin">Sign in (top right) to play today's run.</div>
      ${resetLine()}
    `);
    return;
  }
  const { data: row } = await supabaseClient
    .from('daily_attack_runs')
    .select('day, floors_cleared, total_ms, finished, floors')
    .eq('user_id', user.id)
    .eq('day', today)
    .maybeSingle();
  if (runActive() || da.phase === 'over') return;
  if (row && !row.finished) {
    // Started earlier and never finished (closed or refreshed mid-run) -
    // one attempt means that run is over; what was cleared still counts.
    await supabaseClient.rpc('end_daily_attack', { p_day: row.day });
    row.finished = true;
    row.interrupted = true;
  }
  if (row) {
    setStage(`
      <div class="da-stage-date">${escapeHtml(dayLabel(today))}</div>
      <h2 class="da-stage-title">You've played today</h2>
      ${row.interrupted ? '<p class="da-stage-lead">Your run was interrupted, so it ended there. The floors you cleared still count.</p>' : ''}
      ${summaryHtml(row.floors_cleared, row.total_ms)}
      ${adminReplayHtml()}
      ${resetLine()}
    `);
    wireAdminReplay();
    return;
  }
  setStage(`
    ${header}
    <p class="da-stage-lead">Clear as many minigames as you can, one floor at a time. Everyone plays the same floors today.</p>
    <div class="da-stage-label">Today starts with</div>
    ${floorChips(today, 1, 3, [])}
    ${RULES_HTML}
    <button type="button" id="daStartBtn" class="da-start-btn">Start Daily Run</button>
    <p class="da-stage-warning">You can only play once per day. If you leave or refresh during your run, it ends there.</p>
    ${resetLine()}
  `);
  $('daStartBtn').addEventListener('click', startDailyRun);
}

// Admin playtesting: start_daily_attack() lets AVNJ replay today (the
// server wipes the earlier run), so the button only appears for that
// account. Everyone else is still held to one run a day server-side.
function isAdmin() {
  const profile = Auth.getProfile && Auth.getProfile();
  return !!profile && profile.username === 'AVNJ';
}
function adminReplayHtml() {
  return isAdmin() ? '<button type="button" id="daReplayBtn" class="da-start-btn da-replay-btn">Play again (admin)</button>' : '';
}
function wireAdminReplay() {
  const btn = $('daReplayBtn');
  if (!btn) return;
  btn.id = 'daStartBtn';
  btn.addEventListener('click', startDailyRun);
}

async function startDailyRun() {
  const btn = $('daStartBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Starting...'; }
  const { data: day, error } = await supabaseClient.rpc('start_daily_attack');
  if (error) {
    if (btn) { btn.disabled = false; btn.textContent = 'Start Daily Run'; }
    const warn = document.querySelector('.da-stage-warning');
    if (warn) warn.textContent = `Could not start: ${error.message}`;
    return;
  }
  Object.assign(da, { day, floor: 0, powerups: [], lifeUsed: false, floorsCleared: 0, totalMs: 0, history: [], phase: 'picking' });
  refreshTodayBoard();
  showPick(0);
}

// ---------- Powerup picks ----------
function showPick(pickIndex) {
  da.phase = 'picking';
  renderStatusBox();
  const options = powerupOptions(da.day, pickIndex, da.powerups);
  if (options.length === 0) { nextFloor(); return; }
  const nextFloorNum = da.floor + 1;
  setStage(`
    <div class="da-stage-date">${pickIndex === 0 ? escapeHtml(dayLabel(da.day)) : `Floor ${da.floor} cleared`}</div>
    <h2 class="da-stage-title">${pickIndex === 0 ? 'Choose your starting powerup' : 'Choose a powerup'}</h2>
    <div class="da-stage-label">Coming up</div>
    ${floorChips(da.day, nextFloorNum, UPCOMING_SHOWN, da.powerups)}
    <div class="da-pick">
      ${options.map((id) => `
        <button type="button" class="da-pick-card" data-id="${id}">
          <span class="da-pick-name">${escapeHtml(POWERUPS[id].name)}</span>
          <span class="da-pick-desc">${escapeHtml(POWERUPS[id].desc)}</span>
          <span class="da-pick-modes">${POWERUPS[id].modes.length ? POWERUPS[id].modes.map((m) => DA_LABEL[m]).join(', ') : 'Any floor'}</span>
        </button>`).join('')}
    </div>
    <p class="da-stage-note">Floors your powerups affect won't count toward that minigame's normal leaderboard.</p>
  `);
  for (const card of document.querySelectorAll('.da-pick-card')) {
    card.addEventListener('click', () => {
      da.powerups.push(card.dataset.id);
      nextFloor();
    }, { once: true });
  }
}

// ---------- Floors ----------
function floorCardHtml(mode, target) {
  const touching = touchingPowerups(mode, da.powerups);
  return `
    <div class="da-floor-kicker">Floor ${da.floor}</div>
    <div class="da-floor-mode">${escapeHtml(DA_LABEL[mode])}</div>
    <div class="da-floor-target">Target: ${escapeHtml(formatTarget(mode, target))}</div>
    <p class="da-floor-note">${touching.length
      ? `${touching.map((id) => escapeHtml(POWERUPS[id].name)).join(', ')} active. Won't count toward the ${escapeHtml(DA_LABEL[mode])} leaderboard.`
      : `Counts toward the ${escapeHtml(DA_LABEL[mode])} leaderboard.`}</p>`;
}

function nextFloor() {
  da.floor++;
  da.phase = 'announcing';
  renderStatusBox();
  const mode = modeForFloor(da.day, da.floor);
  const target = targetFor(mode, da.floor, da.powerups);
  showBoard();
  setPanel(floorCardHtml(mode, target));
  setBanner(`Floor ${da.floor}: ${DA_LABEL[mode]}`);

  $('duelAnnouncementSub').textContent = `Floor ${da.floor}`;
  $('duelAnnouncementMode').textContent = DA_LABEL[mode];
  $('daAnnouncementTarget').textContent = `Target: ${formatTarget(mode, target)}`;
  const startAt = Date.now() + ANNOUNCE_MS;
  const tick = () => {
    const left = startAt - Date.now();
    $('duelAnnouncementCountdown').textContent = left > 150 ? `Starting in ${Math.ceil(left / 1000)}...` : 'Go!';
  };
  tick();
  clearInterval(announceInterval);
  announceInterval = setInterval(tick, 100);
  $('duelAnnouncement').style.display = '';
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => {
    clearInterval(announceInterval);
    $('duelAnnouncement').style.display = 'none';
    beginFloor(mode);
  }, ANNOUNCE_MS);
}

function beginFloor(mode) {
  const touching = touchingPowerups(mode, da.powerups);
  const mods = {};
  for (const id of touching) Object.assign(mods, POWERUPS[id].mods || {});
  Engine.setModifiers(mods);
  Engine.setSuppressSaves(touching.length > 0);
  Engine.setMode(mode);
  Engine.setRng(Engine.mulberry32(hashString(`${da.day}:floor:${da.floor}:a`)));
  Engine.setSecondaryRng(Engine.mulberry32(hashString(`${da.day}:floor:${da.floor}:b`)));
  Engine.state.duelMode = true;
  if (mode === 'puzzle') Engine.precomputeAllPuzzleRounds();
  da.phase = 'playing';
  da.floorStartedAt = Date.now();
  Engine.startRun();
}

async function onFloorFinished() {
  if (da.phase !== 'playing') return;
  da.phase = 'result';
  const mode = modeForFloor(da.day, da.floor);
  const target = targetFor(mode, da.floor, da.powerups);
  const result = readResult(mode);
  const timeMs = result.timeMs ?? (Date.now() - da.floorStartedAt);
  const cleared = passes(mode, result, target);
  const savedByLife = !cleared && da.powerups.includes('extra_life') && !da.lifeUsed;
  if (savedByLife) da.lifeUsed = true;
  const runOver = !cleared && !savedByLife;

  if (cleared) da.floorsCleared++;
  da.totalMs += timeMs;
  const valueText = `${formatValue(mode, result)} (target: ${formatTarget(mode, target)})`;
  da.history.push({ floor: da.floor, mode, cleared, text: valueText });

  const { error } = await supabaseClient.rpc('record_daily_attack_floor', {
    p_day: da.day,
    p_floor: da.floor,
    p_mode: mode,
    p_cleared: cleared,
    p_value: result.metric ?? result.timeMs ?? null,
    p_time_ms: Math.round(timeMs),
    p_powerups: da.powerups,
    p_run_over: runOver,
  });
  refreshTodayBoard();

  if (runOver) {
    finishDailyRun(error);
    return;
  }

  renderStatusBox();
  const pickDue = da.floor % POWERUP_EVERY === 0;
  setPieceInfo(cleared ? 'Floor cleared! Head to the next one on the left.' : 'Your Extra Life kept the run going.');
  setBanner(cleared ? `Floor ${da.floor} cleared!` : `Floor ${da.floor} missed. Extra Life used!`);
  setPanel(`
    ${floorCardHtml(mode, target)}
    <div class="da-floor-result ${cleared ? 'da-floor-result-ok' : 'da-floor-result-miss'}">
      <strong>${cleared ? 'Cleared' : 'Missed'}</strong> with ${escapeHtml(formatValue(mode, result))}
      ${savedByLife ? '<div>Your Extra Life kept the run going.</div>' : ''}
    </div>
    ${error ? `<p class="da-floor-note">Could not save this floor: ${escapeHtml(error.message)}</p>` : ''}
    <button type="button" id="daNextBtn" class="da-next-btn">${pickDue ? 'Choose a powerup' : `Go to floor ${da.floor + 1}`}</button>
  `);
  $('daNextBtn').addEventListener('click', () => {
    if (pickDue) showPick(da.floor / POWERUP_EVERY);
    else nextFloor();
  }, { once: true });
}

// The engine's end-of-run hint says "Click Restart", which doesn't apply here.
function setPieceInfo(text) {
  const el = document.getElementById('spPieceInfo');
  if (el) el.textContent = text;
}

// The run is over. The left card first shows how the last floor went, with
// the final board still up, then the summary button swaps to the stage.
function finishDailyRun(saveError) {
  da.phase = 'over';
  setPieceInfo('Your run for today is over.');
  Engine.setModifiers({});
  Engine.setSuppressSaves(false);
  renderStatusBox();
  const last = da.history[da.history.length - 1];
  const mode = last.mode;
  setBanner(`Run over: ${da.floorsCleared} floor${da.floorsCleared === 1 ? '' : 's'} cleared`);
  setPanel(`
    ${floorCardHtml(mode, targetFor(mode, da.floor, da.powerups))}
    <div class="da-floor-result da-floor-result-miss"><strong>Missed.</strong> ${escapeHtml(last.text)}</div>
    ${saveError ? `<p class="da-floor-note">Could not save the last floor: ${escapeHtml(saveError.message)}</p>` : ''}
    <button type="button" id="daSummaryBtn" class="da-next-btn">See run summary</button>
  `);
  $('daSummaryBtn').addEventListener('click', () => {
    setStage(`
      <div class="da-stage-date">${escapeHtml(dayLabel(da.day))}</div>
      <h2 class="da-stage-title">Run over</h2>
      <p class="da-stage-lead">You missed floor ${da.floor}, ${escapeHtml(DA_LABEL[mode])}.</p>
      ${summaryHtml(da.floorsCleared, da.totalMs)}
      ${adminReplayHtml()}
      ${resetLine()}
    `);
    wireAdminReplay();
  }, { once: true });
}

// ---------- Leaderboards ----------
let boardTab = 'today';

function playerCell(p) {
  return `<td class="leaderboard-player-cell">${avatarHtml(p.avatar_id, 20)} <a href="profile.html?user=${encodeURIComponent(p.id)}">${escapeHtml(p.username)}</a> ${titleBadgeHtml(p.title_id)}</td>`;
}

async function refreshTodayBoard() {
  if (boardTab !== 'today') return;
  const container = $('daLeaderboard');
  const { data, error } = await supabaseClient
    .from('daily_attack_runs')
    .select('floors_cleared, total_ms, finished, profiles(id, username, avatar_id, title_id)')
    .eq('day', utcToday())
    .order('floors_cleared', { ascending: false })
    .order('total_ms', { ascending: true })
    .limit(25);
  if (boardTab !== 'today') return;
  if (error) { container.innerHTML = `<p>Could not load leaderboard: ${escapeHtml(error.message)}</p>`; return; }
  await Catalog.ready();
  let last = null, rank = 0;
  const rows = (data || []).map((r, i) => {
    const key = `${r.floors_cleared}:${r.total_ms}`;
    if (key !== last) { rank = i + 1; last = key; }
    return `<tr><td>${rank}</td>${playerCell(r.profiles)}<td>${r.floors_cleared}${r.finished ? '' : ' <span class="da-live">playing</span>'}</td><td>${Engine.formatTime(r.total_ms)}</td></tr>`;
  }).join('');
  container.innerHTML = `
    <table class="games-table">
      <thead><tr><th>#</th><th>Player</th><th>Floors</th><th>Time</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="4">Nobody has played today yet. Be the first!</td></tr>'}</tbody>
    </table>`;
}

async function refreshChampionsBoard() {
  const container = $('daLeaderboard');
  const { data, error } = await supabaseClient.rpc('get_daily_attack_champions');
  if (boardTab !== 'champions') return;
  if (error) { container.innerHTML = `<p>Could not load leaderboard: ${escapeHtml(error.message)}</p>`; return; }
  await Catalog.ready();
  let last = null, rank = 0;
  const rows = (data || []).map((r, i) => {
    if (r.wins !== last) { rank = i + 1; last = r.wins; }
    return `<tr><td>${rank}</td>${playerCell({ id: r.user_id, username: r.username, avatar_id: r.avatar_id, title_id: r.title_id })}<td>${r.wins}</td></tr>`;
  }).join('');
  container.innerHTML = `
    <table class="games-table">
      <thead><tr><th>#</th><th>Player</th><th>Days won</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="3">No finished days yet.</td></tr>'}</tbody>
    </table>`;
}

function selectBoardTab(tab) {
  boardTab = tab;
  $('daTabToday').classList.toggle('active', tab === 'today');
  $('daTabChampions').classList.toggle('active', tab === 'champions');
  $('daLeaderboard').textContent = 'Loading...';
  if (tab === 'today') refreshTodayBoard();
  else refreshChampionsBoard();
}

// ---------- Init ----------
Engine.setOnRoundFinished(onFloorFinished);
$('daTabToday').addEventListener('click', () => selectBoardTab('today'));
$('daTabChampions').addEventListener('click', () => selectBoardTab('champions'));
selectBoardTab('today');
setInterval(() => { if (boardTab === 'today') refreshTodayBoard(); }, 30000);
Auth.onAuthChange(renderIdle);

// Past days' winners get 1 coin each, paid server-side the first time
// anyone opens this page after the day closes (schema.sql Phase 72). If
// that just paid the signed-in player, show mino-notify.js's coin toast.
(async () => {
  const { error } = await supabaseClient.rpc('award_daily_attack_winners');
  if (!error && typeof checkForCoinAwards === 'function') checkForCoinAwards();
})();
