// Recent minigame personal bests, in the two columns either side of the
// play card on index.html. Data comes from get_recent_personal_bests()
// (schema.sql Phase 73): each player's latest PB per mode over the last 30
// days, with board_rank = where that score stands against everyone else's
// current best in the mode.
//
//   Right, "Leaderboard Climbers": PBs that land in a mode's top 10.
//   Left,  "Fresh PBs": every other recent PB.
//
// A PB only ever shows in one column. Wrapped in an IIFE because this page
// also loads game.js, whose top-level names would collide with ours.
(() => {
  const PER_COLUMN = 6;
  const CLIMBER_RANK = 10;
  const POLL_MS = 60000;

  const MODE_INFO = {
    speedrun:     { label: 'Speedrun',      color: '#5b8fd9' },
    eogonim:      { label: 'Eogonim',       color: '#d1974a' },
    blindeogonim: { label: 'Blind Eogonim', color: '#9a8fb0' },
    ascension:    { label: 'Ascension',     color: '#7ec982' },
    blight:       { label: 'Blight',        color: '#8fb34a' },
    godbot:       { label: 'GodBot',        color: '#d95b5b' },
    curse:        { label: 'Curse',         color: '#b48ee0' },
    shrink:       { label: 'Shrink',        color: '#4fb8d9' },
    mutation:     { label: 'Mutation',      color: '#d96bb4' },
    puzzle:       { label: 'Puzzle',        color: '#e6c14a' },
    gauntlet:     { label: 'Gauntlet',      color: '#d97a52' },
    gravity:      { label: 'Gravity',       color: '#6c8ed9' },
    chain:        { label: 'Chain',         color: '#c9a36b' },
    minefield:    { label: 'Minefield',     color: '#e0675a' },
    doublevision: { label: 'Double Vision', color: '#5bc9b4' },
    blitz:        { label: 'Blitz',         color: '#f0a040' },
    tricolor:     { label: '3-Color',       color: '#e8c14a' },
  };

  function formatMs(ms) {
    const totalSeconds = ms / 1000;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = (totalSeconds % 60).toFixed(2).padStart(5, '0');
    return `${minutes}:${seconds}`;
  }

  // [big number, small unit] - split so the card can style them apart.
  function formatValue(mode, v) {
    if (mode === 'speedrun' || mode === 'puzzle') return [formatMs(v), ''];
    if (mode === 'ascension' || mode === 'gauntlet') return [String(v), v === 1 ? 'round' : 'rounds'];
    if (mode === 'godbot') return [`${v > 0 ? '+' : ''}${v}`, 'vs bot'];
    if (mode === 'shrink') return [String(v), 'lost'];
    if (mode === 'minefield') return [String(v), 'covered'];
    if (mode === 'blight') return [String(v), 'captured'];
    if (['curse', 'mutation', 'tricolor', 'doublevision'].includes(mode)) return [String(v), 'open'];
    return [String(v), 'captured'];
  }

  function ago(iso) {
    const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (s < 60) return 'just now';
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    const d = Math.floor(h / 24);
    return `${d}d ago`;
  }

  function rankBadge(rank) {
    if (rank > CLIMBER_RANK) return '';
    const tier = rank === 1 ? 'gold' : rank === 2 ? 'silver' : rank === 3 ? 'bronze' : 'top';
    const text = rank === 1 ? '&#9733; #1' : `#${rank}`;
    return `<span class="pb-rank pb-rank-${tier}" title="#${rank} on the leaderboard">${text}</span>`;
  }

  function cardHtml(e, i) {
    const info = MODE_INFO[e.mode] || { label: e.mode, color: '#a89db2' };
    const [big, unit] = formatValue(e.mode, Number(e.value));
    const rank = Number(e.board_rank);
    return `
      <a class="pb-card" href="singleplayer.html?mode=${encodeURIComponent(e.mode)}"
         style="--pb-color: ${info.color}; animation-delay: ${i * 60}ms"
         title="Play ${escapeHtml(info.label)}">
        <div class="pb-card-top">
          <span class="pb-mode">${escapeHtml(info.label)}</span>
          ${rankBadge(rank)}
        </div>
        <div class="pb-value"><span class="pb-value-big">${escapeHtml(big)}</span>${unit ? ` <span class="pb-value-unit">${escapeHtml(unit)}</span>` : ''}</div>
        <div class="pb-card-bottom">
          <span class="pb-player">${avatarHtml(e.avatar_id, 18)}<span class="pb-player-name">${escapeHtml(e.username)}</span></span>
          <span class="pb-when">${ago(e.achieved_at)}</span>
        </div>
      </a>`;
  }

  function renderColumn(el, rows, emptyText) {
    el.innerHTML = rows.length
      ? rows.map(cardHtml).join('')
      : `<div class="pb-empty">${emptyText}</div>`;
  }

  async function refresh() {
    const fresh = document.getElementById('pbFeedFresh');
    const climbers = document.getElementById('pbFeedClimbers');
    if (!fresh || !climbers) return;
    // Avatars come from the shop catalog - without waiting, the first load
    // would show the default avatar for everyone.
    if (typeof Catalog !== 'undefined' && Catalog.ready) await Catalog.ready();

    const { data, error } = await supabaseClient.rpc('get_recent_personal_bests', { p_limit: 40 });
    if (error) {
      const msg = '<div class="pb-empty">Could not load personal bests.</div>';
      fresh.innerHTML = msg;
      climbers.innerHTML = msg;
      return;
    }
    const rows = data || [];
    const top = rows.filter((e) => Number(e.board_rank) <= CLIMBER_RANK).slice(0, PER_COLUMN);
    const topSet = new Set(top);
    const rest = rows.filter((e) => !topSet.has(e)).slice(0, PER_COLUMN);
    renderColumn(climbers, top, 'No top-10 finishes lately. <a href="singleplayer.html">Be the first!</a>');
    renderColumn(fresh, rest, 'No new personal bests yet. <a href="singleplayer.html">Set one!</a>');
  }

  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
})();
