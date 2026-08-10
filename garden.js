// MINO_COLOR_HEX / capitalize / minoVisualHtml / minoLabel live in
// auth-ui.js - shared with game.js/profile.js so a player's companion can be
// rendered on the scoreboard and profile page without loading this whole
// garden page's logic.

function showGardenError(message) {
  const el = document.getElementById('gardenError');
  if (el) el.textContent = message;
}

// ---------- Combine mode (COMBINE_COUNT Minos -> 1 sealed seed pack) ----------
// Must match combine_minos()'s own hardcoded requirement in schema.sql.
const COMBINE_COUNT = 10;
// Module-level rather than threaded through render()'s call chain - only
// ever meaningfully read/written from garden.js's own top-level handlers
// (toggle/select/confirm/cancel), all of which just call renderGardenPage()
// again afterward, same pattern gardenSortMode below uses.
let combineMode = false;
let combineSelection = new Set();
let gardenSortMode = 'default'; // 'default' (plant order) | 'coinRate' (highest coin_drop_rate first)

// Shared by potSlotHtml()/seedCardHtml() while combine mode is active - a
// stripped-down, non-interactive card (no rename/plant/dig-up/companion
// buttons, which would otherwise be ambiguous with "click to select" here)
// with just enough info to tell Minos apart while picking, plus a
// select/selected indicator. cardClass lets this render inside either a
// planted pot slot or a seed inventory card without needing its own new
// CSS shape.
function minoCombineCardHtml(mino, cardClass) {
  const selected = combineSelection.has(mino.id);
  return `
    <div class="${cardClass} combine-selectable${selected ? ' combine-selected' : ''}" data-combine-id="${escapeHtml(mino.id)}" style="border-top: 3px solid ${minoRarityColor(mino.rarity)};">
      ${minoVisualHtml(mino, cardClass === 'garden-pot' ? 56 : 40)}
      <div class="garden-mino-name" style="color:${minoRarityColor(mino.rarity)}">${mino.name ? escapeHtml(mino.name) : 'Unnamed Mino'}</div>
      <div class="garden-mino-sub">${escapeHtml(minoLabel(mino))}</div>
      <div class="garden-mino-coin-rate">&#129689; ${mino.coin_drop_rate}%/game</div>
      <div class="garden-combine-check">${selected ? '&#10003; Selected' : 'Select'}</div>
    </div>
  `;
}

function potSlotHtml(mino, companionId) {
  if (!mino) {
    return `
      <div class="garden-pot empty">
        <div class="pot-icon"></div>
        <div class="garden-pot-label">Empty pot</div>
      </div>
    `;
  }
  if (combineMode) return minoCombineCardHtml(mino, 'garden-pot');
  const progressText = mino.stage === 'adult' ? 'Fully grown' : `${mino.growth_progress}/10 games to grow`;
  const isCompanion = mino.id === companionId;
  // The companion picker only makes sense once a Mino is fully grown - a
  // seedling would look odd trailing a player around mid-game.
  const companionBtn = mino.stage === 'adult'
    ? `<button class="garden-companion-btn${isCompanion ? ' active' : ''}" data-id="${escapeHtml(mino.id)}" data-current="${isCompanion ? 'true' : 'false'}">${isCompanion ? '★ Companion' : 'Make Companion'}</button>`
    : '';
  // The companion pot already gets its own gold border treatment below -
  // an inline rarity-color top border here would fight with it, so only
  // non-companion pots get the rarity accent stripe.
  const rarityAccent = isCompanion ? '' : `style="border-top: 3px solid ${minoRarityColor(mino.rarity)};"`;
  return `
    <div class="garden-pot planted${isCompanion ? ' is-companion' : ''}" ${rarityAccent}>
      ${minoVisualHtml(mino, 56)}
      <div class="garden-mino-name" style="color:${minoRarityColor(mino.rarity)}" data-id="${escapeHtml(mino.id)}" data-current="${escapeHtml(mino.name || '')}" title="Click to rename">
        ${mino.name ? escapeHtml(mino.name) : 'Unnamed Mino'} &#9998;
      </div>
      <div class="garden-mino-sub">${escapeHtml(minoLabel(mino))}</div>
      <div class="garden-mino-stage">${capitalize(mino.stage)} &middot; ${progressText}</div>
      <div class="garden-mino-coin-rate" title="Chance this Mino drops coins after a casual/ranked game, once it's fully grown">&#129689; ${mino.coin_drop_rate}%/game</div>
      ${companionBtn}
      <button class="garden-digup-btn" data-id="${escapeHtml(mino.id)}">Dig Up</button>
    </div>
  `;
}

function seedCardHtml(seed, canPlant) {
  if (combineMode) return minoCombineCardHtml(seed, 'garden-seed-card');
  return `
    <div class="garden-seed-card" style="border-top: 3px solid ${minoRarityColor(seed.rarity)};">
      ${minoVisualHtml(seed, 40)}
      <div class="garden-mino-name" style="color:${minoRarityColor(seed.rarity)}" data-id="${escapeHtml(seed.id)}" data-current="${escapeHtml(seed.name || '')}" title="Click to rename">
        ${seed.name ? escapeHtml(seed.name) : 'Unnamed Mino'} &#9998;
      </div>
      <div class="garden-seed-label" style="color:${minoRarityColor(seed.rarity)}">${escapeHtml(minoLabel(seed))}</div>
      <div class="garden-mino-coin-rate" title="Chance this Mino drops coins after a casual/ranked game, once it's fully grown">&#129689; ${seed.coin_drop_rate}%/game</div>
      <button class="garden-plant-btn" data-id="${escapeHtml(seed.id)}" ${canPlant ? '' : 'disabled'}>Plant</button>
    </div>
  `;
}

function seedPackCardHtml() {
  return `
    <div class="garden-seed-card seed-pack-card">
      <div class="seed-pack-icon">&#127793;</div>
      <div class="garden-seed-label">Sealed Seed Pack</div>
      <button class="garden-open-pack-btn">Open</button>
    </div>
  `;
}

function gardenStatsHtml(plantedCount, potCount, waitingSeedCount, companionMino, lifetimeMinoCoins) {
  return `
    <div class="garden-stats">
      <div class="garden-stat-box stat-pots">
        <div class="stat-value">${plantedCount}/${potCount}</div>
        <div class="stat-label">Pots Planted</div>
      </div>
      <div class="garden-stat-box stat-seeds">
        <div class="stat-value">${waitingSeedCount}</div>
        <div class="stat-label">Seeds Waiting</div>
      </div>
      <div class="garden-stat-box stat-mino-coins">
        <div class="stat-value">${coinIconHtml(16)} ${lifetimeMinoCoins}</div>
        <div class="stat-label">Lifetime Coins from Minos</div>
      </div>
      <div class="garden-stat-box stat-companion">
        ${companionMino ? minoVisualHtml(companionMino, 32) : '<div class="stat-value">-</div>'}
        <div class="stat-label">${companionMino ? escapeHtml(minoLabel(companionMino)) : 'No Companion'}</div>
      </div>
    </div>
  `;
}

// Illustrates the seed -> sapling -> adolescent -> adult progression using
// the same procedural SVG minoVisualHtml() draws real Minos with, just with
// a fixed sample color/rarity - so the shapes shown here always exactly
// match what a real growing Mino looks like at each stage.
const LIFE_STAGES = [
  { stage: 'seed', name: 'Seed', desc: 'Freshly planted, waiting to sprout.' },
  { stage: 'sapling', name: 'Sapling', desc: 'Leaves unfurl as it takes root.' },
  { stage: 'adolescent', name: 'Adolescent', desc: 'Eyes open - starting to look alive.' },
  { stage: 'adult', name: 'Adult', desc: 'Fully grown - can become your companion.' },
];

function lifeCycleSidebarHtml() {
  const sample = { color: 'Verdant', rarity: 'common', modifier: null };
  const steps = LIFE_STAGES.map((s, i) => `
    ${i > 0 ? '<div class="garden-lifecycle-arrow">&darr;</div>' : ''}
    <div class="garden-lifecycle-stage stage-${s.stage}">
      ${minoVisualHtml({ ...sample, stage: s.stage }, 44)}
      <div class="garden-lifecycle-stage-name">${s.name}</div>
      <div class="garden-lifecycle-stage-desc">${escapeHtml(s.desc)}</div>
    </div>
  `).join('');
  return `
    <div class="garden-lifecycle">
      <h3>Life Cycle</h3>
      <div class="garden-lifecycle-steps">${steps}</div>
    </div>
  `;
}

// Top 10 players by total coin_drop_rate summed across only their planted
// Minos (get_garden_coin_leaderboard() itself already excludes unplanted
// ones, life stage doesn't matter) - same small "at a glance" panel shape
// as ranked-period.js's own 48h leaderboard, reusing .games-table for the
// row styling.
function gardenLeaderboardHtml(rows) {
  const body = (rows || []).map((r, i) => `
    <tr>
      <td>${i + 1}</td>
      <td class="leaderboard-player-cell">${avatarHtml(r.avatar_id, 18)} <a href="profile.html?user=${encodeURIComponent(r.user_id)}">${escapeHtml(r.username)}</a> ${titleBadgeHtml(r.title_id)}</td>
      <td>${Number(r.total_coin_chance).toFixed(1)}%</td>
    </tr>
  `).join('');
  return `
    <div class="garden-lifecycle garden-coin-leaderboard">
      <h3>Top Coin Gardens</h3>
      ${rows && rows.length > 0
        ? `<table class="games-table"><thead><tr><th>#</th><th>Player</th><th>Total %</th></tr></thead><tbody>${body}</tbody></table>`
        : '<p class="ranked-period-empty">No one has any planted Minos yet.</p>'}
    </div>
  `;
}

// Purely a display reorder, applied to BOTH the planted array (before it's
// sliced into fixed pot slots - plant_seed()/dig_up_mino() never target a
// specific pot INDEX, a slot's position is cosmetic, not a stored identity)
// and the unplanted seed inventory list - one shared preference, not two
// separate controls, so picking "Highest Coin %" reorders everything at
// once. Dedicated classes rather than reusing the private-room settings
// panel's .mode-btn/.room-setting-toggle - those are sized for a fixed
// 160px-wide settings row and were overflowing/overlapping the Mino cards
// below when reused here for much longer button labels.
function sortToggleHtml() {
  return `
    <div class="garden-sort-toggle">
      <span class="garden-sort-label">Sort</span>
      <button type="button" class="garden-sort-btn${gardenSortMode === 'default' ? ' active' : ''}" id="gardenSortDefaultBtn">Plant Order</button>
      <button type="button" class="garden-sort-btn${gardenSortMode === 'coinRate' ? ' active' : ''}" id="gardenSortCoinBtn">Highest Coin %</button>
    </div>
  `;
}

// Toggles between the normal action buttons (rename/plant/dig-up/companion)
// and the click-to-select combine flow (see minoCombineCardHtml()) - shown
// once above BOTH the pots and seed inventory sections, since either
// planted or unplanted Minos can be picked for a combine.
function combineBarHtml() {
  if (!combineMode) {
    return `<button type="button" class="garden-combine-toggle-btn" id="combineModeBtn">Combine ${COMBINE_COUNT} Minos &rarr; 1 Seed Pack</button>`;
  }
  const count = combineSelection.size;
  return `
    <div class="garden-combine-bar">
      <span>${count}/${COMBINE_COUNT} Minos selected</span>
      <button type="button" class="garden-combine-confirm-btn" id="combineConfirmBtn" ${count === COMBINE_COUNT ? '' : 'disabled'}>Combine</button>
      <button type="button" class="garden-combine-cancel-btn" id="combineCancelBtn">Cancel</button>
    </div>
  `;
}

async function renderGardenPage() {
  const container = document.getElementById('gardenContent');
  // Auth resolves asynchronously - without this check, the very first
  // render (right after page load, before the first onAuthStateChange
  // event fires) would see getUser()/getProfile() both still null and
  // briefly flash "sign in" or "could not load your profile" even for an
  // already-logged-in user, before the real state arrives a moment later.
  if (!Auth.isInitialized) {
    container.innerHTML = '<p>Loading...</p>';
    return;
  }
  const user = Auth.getUser();
  if (!user) {
    container.innerHTML = '<p>Sign in (top right) to visit your garden.</p>';
    return;
  }

  const profile = Auth.getProfile();
  if (!profile) {
    container.innerHTML = '<p>Could not load your profile.</p>';
    return;
  }

  const [{ data: minos, error }, { data: lifetimeMinoCoins }, { data: leaderboardRows }] = await Promise.all([
    supabaseClient
      .from('minos')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: true }),
    supabaseClient.rpc('get_my_mino_coin_total'),
    supabaseClient.rpc('get_garden_coin_leaderboard'),
  ]);

  if (error) {
    container.innerHTML = `<p>Could not load your garden: ${escapeHtml(error.message)}</p>`;
    return;
  }

  const all = minos || [];
  let planted = all.filter((m) => m.planted);
  let seeds = all.filter((m) => !m.planted);
  const potCount = profile.garden_pot_count;
  const canPlant = planted.length < potCount;
  const companionId = profile.companion_mino_id || null;
  const companionMino = companionId ? all.find((m) => m.id === companionId) || null : null;
  const packCount = profile.unopened_seed_packs || 0;

  // One shared preference applies to both lists - see sortToggleHtml()'s
  // own comment for why this isn't two separate controls.
  if (gardenSortMode === 'coinRate') {
    planted = [...planted].sort((a, b) => b.coin_drop_rate - a.coin_drop_rate);
    seeds = [...seeds].sort((a, b) => b.coin_drop_rate - a.coin_drop_rate);
  }

  const pots = [];
  for (let i = 0; i < potCount; i++) pots.push(potSlotHtml(planted[i] || null, companionId));

  const packCards = Array.from({ length: packCount }, () => seedPackCardHtml()).join('');
  const seedCards = seeds.map((s) => seedCardHtml(s, canPlant)).join('');
  const inventoryEmpty = !packCards && !seedCards
    ? '<p>No seeds yet - play casual/ranked games or buy a seed pack in the shop.</p>'
    : '';

  container.innerHTML = `
    <div class="garden-layout">
      <div class="garden-main">
        <div class="shop-balance">${coinIconHtml(18)} You have <strong>${profile.coins}</strong> coin${profile.coins === 1 ? '' : 's'}. Visit the <a href="shop.html">shop</a> for extra pots and seed packs.</div>
        <div id="gardenError" class="shop-error"></div>

        ${gardenStatsHtml(planted.length, potCount, seeds.length + packCount, companionMino, lifetimeMinoCoins || 0)}

        ${combineBarHtml()}
        ${sortToggleHtml()}

        <h3>Your Garden</h3>
        <div class="garden-pots">${pots.join('')}</div>

        <h3>Seed Inventory</h3>
        <div class="garden-seed-inventory">${packCards}${seedCards}${inventoryEmpty}</div>
      </div>
      <div class="garden-sidebar">
        ${lifeCycleSidebarHtml()}
        ${gardenLeaderboardHtml(leaderboardRows)}
      </div>
    </div>
  `;

  wireGardenButtons();
}

async function promptRename(minoId, currentName) {
  const input = window.prompt('Name your Mino (leave blank to clear):', currentName || '');
  if (input === null) return;
  const { error } = await supabaseClient.rpc('rename_mino', { p_mino_id: minoId, p_name: input });
  if (error) {
    showGardenError(error.message);
    return;
  }
  renderGardenPage();
}

// Opens a seed pack in place: a brief shake animation, then the reveal - the
// full page (new seed in inventory, one fewer sealed pack) only re-renders
// after the reveal has had a moment to show, so the player actually sees
// what they got instead of the grid just reshuffling under them.
async function openPackWithAnimation(cardEl) {
  cardEl.classList.add('seed-pack-shaking');
  await new Promise((resolve) => setTimeout(resolve, 900));

  const { data: newMinoId, error } = await supabaseClient.rpc('open_seed_pack');
  if (error) {
    showGardenError(error.message);
    renderGardenPage();
    return;
  }

  const { data: mino } = await supabaseClient.from('minos').select('*').eq('id', newMinoId).single();
  cardEl.classList.remove('seed-pack-shaking');
  if (mino) {
    cardEl.classList.add('seed-pack-revealed');
    cardEl.innerHTML = `${minoVisualHtml(mino, 44)}<div class="garden-seed-label" style="color:${minoRarityColor(mino.rarity)}">New: ${escapeHtml(minoLabel(mino))}!</div>`;
  }

  await Auth.refreshProfile();
  setTimeout(renderGardenPage, 1600);
}

function wireGardenButtons() {
  for (const el of document.querySelectorAll('.garden-mino-name')) {
    el.addEventListener('click', () => promptRename(el.dataset.id, el.dataset.current));
  }

  for (const btn of document.querySelectorAll('.garden-digup-btn')) {
    btn.addEventListener('click', async () => {
      showGardenError('');
      btn.disabled = true;
      const { error } = await supabaseClient.rpc('dig_up_mino', { p_mino_id: btn.dataset.id });
      if (error) {
        showGardenError(error.message);
        btn.disabled = false;
        return;
      }
      await Auth.refreshProfile();
      renderGardenPage();
    });
  }

  for (const btn of document.querySelectorAll('.garden-plant-btn')) {
    btn.addEventListener('click', async () => {
      showGardenError('');
      btn.disabled = true;
      const { error } = await supabaseClient.rpc('plant_seed', { p_mino_id: btn.dataset.id });
      if (error) {
        showGardenError(error.message);
        btn.disabled = false;
        return;
      }
      renderGardenPage();
    });
  }

  for (const btn of document.querySelectorAll('.garden-companion-btn')) {
    btn.addEventListener('click', async () => {
      showGardenError('');
      btn.disabled = true;
      const isCurrent = btn.dataset.current === 'true';
      const { error } = await supabaseClient.rpc('set_companion', { p_mino_id: isCurrent ? null : btn.dataset.id });
      if (error) {
        showGardenError(error.message);
        btn.disabled = false;
        return;
      }
      await Auth.refreshProfile();
      if (typeof renderAuthWidget === 'function') renderAuthWidget();
      renderGardenPage();
    });
  }

  for (const btn of document.querySelectorAll('.garden-open-pack-btn')) {
    btn.addEventListener('click', () => {
      showGardenError('');
      btn.disabled = true;
      openPackWithAnimation(btn.closest('.seed-pack-card'));
    });
  }

  document.getElementById('gardenSortDefaultBtn')?.addEventListener('click', () => {
    gardenSortMode = 'default';
    renderGardenPage();
  });
  document.getElementById('gardenSortCoinBtn')?.addEventListener('click', () => {
    gardenSortMode = 'coinRate';
    renderGardenPage();
  });

  document.getElementById('combineModeBtn')?.addEventListener('click', () => {
    combineMode = true;
    combineSelection = new Set();
    showGardenError('');
    renderGardenPage();
  });

  document.getElementById('combineCancelBtn')?.addEventListener('click', () => {
    combineMode = false;
    combineSelection = new Set();
    showGardenError('');
    renderGardenPage();
  });

  for (const card of document.querySelectorAll('.combine-selectable')) {
    card.addEventListener('click', () => {
      const id = card.dataset.combineId;
      if (combineSelection.has(id)) {
        combineSelection.delete(id);
      } else {
        if (combineSelection.size >= COMBINE_COUNT) {
          showGardenError(`You can only select ${COMBINE_COUNT} Minos to combine.`);
          return;
        }
        combineSelection.add(id);
      }
      showGardenError('');
      renderGardenPage();
    });
  }

  document.getElementById('combineConfirmBtn')?.addEventListener('click', async (e) => {
    if (combineSelection.size !== COMBINE_COUNT) return;
    const ids = [...combineSelection];
    const companionId = Auth.getProfile()?.companion_mino_id || null;
    const includesCompanion = companionId && combineSelection.has(companionId);
    const warning = includesCompanion ? 'This includes your current companion Mino, who will be lost. ' : '';
    if (!window.confirm(`${warning}Combine these ${COMBINE_COUNT} Minos into 1 sealed seed pack? This cannot be undone.`)) return;
    showGardenError('');
    e.target.disabled = true;
    const { error } = await supabaseClient.rpc('combine_minos', { p_mino_ids: ids });
    if (error) {
      showGardenError(error.message);
      e.target.disabled = false;
      return;
    }
    combineMode = false;
    combineSelection = new Set();
    await Auth.refreshProfile();
    renderGardenPage();
  });
}

Auth.onAuthChange(renderGardenPage);
renderGardenPage();
