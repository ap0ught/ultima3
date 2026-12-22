#!/usr/bin/env python3
"""Sidecar: receives live game-state POSTs from the web game (?debug=1), keeps a
rolling telemetry history, and serves a live debugging dashboard (AIBeats-style:
objective, live state, frame-by-frame log) at http://127.0.0.1:8765/.

Run alongside the game:
  python3 tools/sidecar.py
  # game URL: http://localhost:5173/?seed=31&new&autoplay=1&debug=1
  # dashboard: http://127.0.0.1:8765/
"""
import http.server
import json
import os
import subprocess
import threading
import time
from collections import deque

STATE_FILE = os.path.join(os.path.dirname(__file__), "..", "state.json")
PORT = 8765
HISTORY = deque(maxlen=40)
THOUGHTS = deque(maxlen=5)
LATEST = {"thought": "—", "goal": "—", "battleDoing": None}
SEED_RUN = {"status": "idle", "output": "", "proc": None, "params": {}}

LAUNCHER_HTML = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Ultima III — Launcher</title>
<style>
  body { margin: 0; background: #0b0e14; color: #d7dde8; font-family: 'DejaVu Sans Mono', 'Consolas', monospace; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
  .box { background: #131823; border: 1px solid #232a3a; border-radius: 10px; padding: 28px 36px; max-width: 560px; }
  h1 { margin: 0 0 8px; color: #7fb3ff; font-size: 18px; }
  p { color: #a5b4fc; line-height: 1.5; }
  button { background: #7fb3ff; color: #0b0e14; border: none; padding: 10px 18px; border-radius: 6px; font-size: 14px; font-weight: bold; cursor: pointer; margin: 6px 4px; }
  button.secondary { background: #1d2330; color: #d7dde8; }
  .note { font-size: 12px; color: #6b7280; margin-top: 12px; }
  .status { margin-top: 14px; font-size: 12px; color: #4ade80; }
</style>
</head>
<body>
<div class="box">
  <h1>Ultima III — Live Debug Launcher</h1>
  <p>Opens the game (with <code>?debug=1</code> so state is posted) and the live dashboard side by side, prepped and ready to run.</p>
  <button onclick="launch()">Launch game + dashboard</button>
  <button class="secondary" onclick="window.open('http://127.0.0.1:8765/dashboard','_blank')">Dashboard only</button>
  <div class="note">Game URL: <code id="gurl"></code></div>
  <div class="status" id="st"></div>
</div>
<script>
  const seed = new URLSearchParams(location.search).get('seed') || '31';
  const gurl = `http://127.0.0.1:5173/?seed=${seed}&new&debug=1`;
  document.getElementById('gurl').textContent = gurl;
  function launch() {
    const w = window.screen.availWidth, h = window.screen.availHeight;
    const gw = Math.floor(w * 0.55), gh = h - 60;
    window.open(gurl, 'game', `width=${gw},height=${gh},left=0,top=0`);
    window.open('http://127.0.0.1:8765/dashboard', 'dash', `width=${w-gw},height=${gh},left=${gw},top=0`);
    document.getElementById('st').textContent = 'Launched. If pop-ups were blocked, allow them and retry.';
  }
</script>
</body>
</html>
"""
DASHBOARD_HTML = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Ultima III — Live Debug Dashboard</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #0b0e14; color: #d7dde8; font-family: 'DejaVu Sans Mono', 'Consolas', monospace; font-size: 13px; }
  header { padding: 10px 16px; background: #131823; border-bottom: 1px solid #232a3a; display: flex; align-items: center; gap: 12px; }
  header h1 { margin: 0; font-size: 15px; color: #7fb3ff; }
  header .dot { width: 10px; height: 10px; border-radius: 50%; background: #3a3f4b; }
  header .dot.live { background: #4ade80; box-shadow: 0 0 8px #4ade80; }
  .grid { display: grid; grid-template-columns: 1fr 320px; gap: 12px; padding: 12px; }
  .card { background: #131823; border: 1px solid #232a3a; border-radius: 8px; padding: 12px; }
  .card h2 { margin: 0 0 8px; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #7fb3ff; }
  .thought { font-size: 16px; color: #fbbf24; line-height: 1.3; min-height: 40px; }
  .goal { font-size: 13px; color: #a5b4fc; margin-top: 4px; }
  .stat { display: flex; justify-content: space-between; padding: 4px 0; border-bottom: 1px solid #1d2330; }
  .stat .k { color: #7fb3ff; }
  .stat .v { color: #e7ecf5; }
  .marks { display: flex; gap: 6px; margin-top: 6px; }
  .mark { padding: 2px 8px; border-radius: 4px; background: #1d2330; color: #6b7280; font-size: 11px; }
  .mark.on { background: #1e3a2a; color: #4ade80; }
  .log { height: 360px; overflow-y: auto; font-size: 11px; line-height: 1.4; }
  .log .row { padding: 2px 0; border-bottom: 1px solid #1a1f2b; display: flex; gap: 8px; }
  .log .t { color: #6b7280; min-width: 70px; }
  .log .m { color: #d7dde8; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .log .row.new .m { color: #fbbf24; }
  .controller { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; margin-top: 8px; }
  .btn { text-align: center; padding: 6px 4px; border-radius: 4px; background: #1d2330; color: #6b7280; font-size: 11px; }
  .btn.on { background: #fbbf24; color: #0b0e14; font-weight: bold; }
</style>
</head>
<body>
<header>
  <div class="dot" id="dot"></div>
  <h1>Ultima III — Live Debug Dashboard</h1>
  <span id="status" style="color:#6b7280">waiting for game…</span>
</header>
<div class="grid">
  <div>
    <div class="card">
      <h2>🧠 Current thought</h2>
      <div class="thought" id="thought">—</div>
      <div class="goal" id="goal">—</div>
      <div class="doing" id="doing" style="font-size:12px;color:#a5b4fc;margin-top:6px;">—</div>
    </div>
    <div class="card" style="margin-top:12px">
      <h2>💭 Recent thoughts</h2>
      <div id="recentThoughts" style="font-size:12px;line-height:1.5;color:#d7dde8;">—</div>
    </div>
    <div class="card" style="margin-top:12px">
      <h2>📜 Telemetry (frame log)</h2>
      <div class="log" id="log"></div>
    </div>
    <div class="card" style="margin-top:12px">
      <h2>⚔️ Battle</h2>
      <div id="battleStatus" style="color:#a5b4fc;font-size:11px;margin-bottom:6px;">—</div>
      <div id="battleDoing" style="font-size:12px;color:#fbbf24;margin-bottom:6px;min-height:16px;">—</div>
      <div id="battleMembers" style="font-size:11px;margin-bottom:4px;white-space:pre-line;"></div>
      <div id="battleEnemies" style="font-size:11px;margin-bottom:4px;white-space:pre-line;"></div>
      <div id="battleTargets" style="font-size:11px;margin-bottom:4px;color:#a5b4fc;white-space:pre-line;"></div>
      <div id="battleLastAction" style="font-size:12px;color:#fbbf24;margin-top:6px;min-height:16px;white-space:pre-line;"></div>
      <div style="font-size:11px;color:#7fb3ff;margin-top:8px;margin-bottom:4px;">Recent actions</div>
      <div id="battleRecentActions" style="font-size:11px;color:#d7dde8;margin-top:4px;max-height:120px;overflow-y:auto;white-space:pre-line;"></div>
    </div>
  </div>
  <div>
    <div class="card">
      <h2>💾 Live state</h2>
      <div class="stat"><span class="k">Seed</span><span class="v" id="seed">—</span></div>
      <div class="stat"><span class="k">Cheats</span><span class="v" id="cheats">none</span></div>
      <div class="stat"><span class="k">Gold</span><span class="v" id="gold">—</span></div>
      <div class="stat"><span class="k">Food</span><span class="v" id="food">—</span></div>
      <div class="stat"><span class="k">Location</span><span class="v" id="loc">—</span></div>
      <div class="stat"><span class="k">Map</span><span class="v" id="map">—</span></div>
      <div class="stat"><span class="k">Moves</span><span class="v" id="moves">—</span></div>
      <div class="stat"><span class="k">Auto</span><span class="v" id="auto">—</span></div>
      <div class="stat"><span class="k">Last shop</span><span class="v" id="shop">—</span></div>
      <div class="stat"><span class="k">Combat</span><span class="v" id="combat">—</span></div>
      <div class="stat"><span class="k">Members</span><span class="v" id="combatMembers">—</span></div>
      <div class="stat"><span class="k">Enemies</span><span class="v" id="combatMonsters">—</span></div>
      <div class="stat"><span class="k">Last action</span><span class="v" id="lastAction">—</span></div>
      <div class="stat"><span class="k">Doing</span><span class="v" id="doingState">—</span></div>
      <div class="marks" id="marks"></div>
    </div>
    <div class="card" style="margin-top:12px">
      <h2>🕹️ Activity</h2>
      <div id="activity" style="color:#a5b4fc">—</div>
      <div class="controller">
        <div class="btn" id="bN">N</div><div class="btn" id="bS">S</div>
        <div class="btn" id="bE">E</div><div class="btn" id="bW">W</div>
      </div>
    </div>
    <div class="card" style="margin-top:12px">
      <h2>🌱 Seed runs</h2>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px;">
        <label style="font-size:11px;color:#7fb3ff;">Seeds <input id="optSeeds" type="number" value="10" min="1" max="50" style="width:60px;background:#1d2330;color:#d7dde8;border:1px solid #232a3a;border-radius:4px;padding:2px;"></label>
        <label style="font-size:11px;color:#7fb3ff;">Max ms <input id="optMaxMs" type="number" value="240000" style="width:80px;background:#1d2330;color:#d7dde8;border:1px solid #232a3a;border-radius:4px;padding:2px;"></label>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px;">
        <label style="font-size:11px;color:#7fb3ff;">Max moves <input id="optMaxMoves" type="number" value="1000000" style="width:80px;background:#1d2330;color:#d7dde8;border:1px solid #232a3a;border-radius:4px;padding:2px;"></label>
        <label style="font-size:11px;color:#7fb3ff;">Rules <select id="optRules" style="background:#1d2330;color:#d7dde8;border:1px solid #232a3a;border-radius:4px;padding:2px;">
          <option value="modern">modern</option><option value="classic">classic</option><option value="story">story</option>
        </select></label>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px;">
        <label style="font-size:11px;color:#7fb3ff;">Party <select id="optParty" style="background:#1d2330;color:#d7dde8;border:1px solid #232a3a;border-radius:4px;padding:2px;">
          <option value="standard">standard</option><option value="allhealer">allhealer</option>
          <option value="melee">melee</option><option value="caster">caster</option>
          <option value="mixed">mixed</option><option value="tank">tank</option>
        </select></label>
        <label style="font-size:11px;color:#7fb3ff;">Reserve <select id="optReserve" style="background:#1d2330;color:#d7dde8;border:1px solid #232a3a;border-radius:4px;padding:2px;">
          <option value="off">off</option><option value="auto">auto</option>
        </select></label>
      </div>
      <div style="margin-bottom:8px;">
        <label style="font-size:11px;color:#7fb3ff;"><input id="optXpBonus" type="checkbox" checked> XP bonus</label>
        <label style="font-size:11px;color:#7fb3ff;margin-left:10px;"><input id="optFaithful" type="checkbox"> Faithful</label>
        <label style="font-size:11px;color:#7fb3ff;margin-left:10px;"><input id="optHorses" type="checkbox"> Horses</label>
      </div>
      <div style="margin-bottom:8px;">
        <div style="font-size:11px;color:#7fb3ff;margin-bottom:4px;">Cheats:</div>
        <label style="font-size:10px;color:#d7dde8;margin-right:8px;"><input type="checkbox" class="cheatCb" value="oneHit"> oneHit</label>
        <label style="font-size:10px;color:#d7dde8;margin-right:8px;"><input type="checkbox" class="cheatCb" value="infiniteGold"> infiniteGold</label>
        <label style="font-size:10px;color:#d7dde8;margin-right:8px;"><input type="checkbox" class="cheatCb" value="noHurt"> noHurt</label>
        <label style="font-size:10px;color:#d7dde8;margin-right:8px;"><input type="checkbox" class="cheatCb" value="fullMp"> fullMp</label>
        <label style="font-size:10px;color:#d7dde8;margin-right:8px;"><input type="checkbox" class="cheatCb" value="supplies"> supplies</label>
        <label style="font-size:10px;color:#d7dde8;margin-right:8px;"><input type="checkbox" class="cheatCb" value="noFight"> noFight</label>
      </div>
      <button onclick="runSeeds()" id="runBtn" style="background:#7fb3ff;color:#0b0e14;border:none;padding:6px 12px;border-radius:4px;cursor:pointer;font-weight:bold;">Run seeds</button>
      <div id="seedStatus" style="margin-top:8px;color:#a5b4fc;font-size:11px;">idle</div>
      <div id="seedSummary" style="margin-top:6px;font-size:11px;color:#fbbf24;"></div>
      <pre id="seedResult" style="margin-top:8px;font-size:10px;color:#d7dde8;white-space:pre-wrap;max-height:240px;overflow-y:auto;"></pre>
    </div>
  </div>
</div>
<script>
let lastThought = null, lastLoc = null, lastLogTime = 0;
let lastDir = null, dirCount = 0, lastRowEl = null;
let lastMoveDir = null, lastMoveRowEl = null;
const logEl = document.getElementById('log');
function row(t, m, cls) {
  const r = document.createElement('div');
  r.className = 'row ' + (cls||'');
  r.innerHTML = `<span class="t">${t}</span><span class="m">${m}</span>`;
  return r;
}
async function poll() {
  try {
    const r = await fetch('/state');
    const s = await r.json();
    const tr = await fetch('/thoughts');
    const thoughts = await tr.json();
    document.getElementById('dot').classList.add('live');
    document.getElementById('status').textContent = 'live';
    const loc = (s.x ?? '?') + ',' + (s.y ?? '?');
    document.getElementById('thought').textContent = (s.thought || '—') + '  @ ' + loc;
    document.getElementById('goal').textContent = s.goal || '';
    document.getElementById('seed').textContent = s.seed ?? '—';
    document.getElementById('cheats').textContent = (s.cheats && s.cheats.length) ? s.cheats.join(', ') : 'none';
    document.getElementById('gold').textContent = s.gold ?? '—';
    document.getElementById('food').textContent = s.food ?? '—';
    document.getElementById('loc').textContent = (s.x ?? '?') + ',' + (s.y ?? '?');
    document.getElementById('map').textContent = s.map ?? '—';
    document.getElementById('moves').textContent = s.moves ?? '—';
    document.getElementById('auto').textContent = s.autoJourney ? 'ON' : 'off';
    document.getElementById('shop').textContent = s.lastShop || '—';
    document.getElementById('combat').textContent = s.combat || '—';
    document.getElementById('combatMembers').textContent = s.combatMembers || '—';
    document.getElementById('combatMonsters').textContent = s.combatMonsters || '—';
    document.getElementById('lastAction').textContent = s.lastCombatAction || '—';
    document.getElementById('battleDoing').textContent = s.battleDoing || '—';
    document.getElementById('doing').textContent = s.doing || '—';
    document.getElementById('doingState').textContent = s.doing || '—';
    // Battle section under telemetry
    if (s.combat) {
      document.getElementById('battleStatus').textContent = s.combat;
      const members = s.combatMembers ? s.combatMembers.split(',') : [];
      const enemies = s.combatMonsters ? s.combatMonsters.split(',') : [];
      const mt = s.combatMemberTargets ? s.combatMemberTargets.split(',') : [];
      const et = s.combatMonsterTargets ? s.combatMonsterTargets.split(',') : [];
      // Members: one per line, "M1:Class:Weapon  -> E#"
      let mHtml = '<span style="color:#7fb3ff">Members:</span>\\n';
      members.forEach((m, i) => {
        const t = (mt[i] && !mt[i].includes('E-1')) ? mt[i] : '';
        mHtml += m + (t ? '  -> ' + t : '') + '\\n';
      });
      document.getElementById('battleMembers').innerHTML = mHtml.trim();
      // Enemies: one per line, "E0:Name hpN  -> M#"
      let eHtml = '<span style="color:#f87171">Enemies:</span>\\n';
      enemies.forEach((e, i) => {
        const t = (et[i] && !et[i].includes('M-1')) ? et[i] : '';
        eHtml += e + (t ? '  -> ' + t : '') + '\\n';
      });
      document.getElementById('battleEnemies').innerHTML = eHtml.trim();
      document.getElementById('battleTargets').innerHTML = '';
      document.getElementById('battleLastAction').textContent = s.lastCombatAction || '—';
      document.getElementById('battleDoing').textContent = s.battleDoing || '—';
      const recent = s.lastCombatActions ? s.lastCombatActions.slice().reverse() : [];
      const raEl = document.getElementById('battleRecentActions');
      raEl.innerHTML = '';
      recent.forEach((a, i) => {
        const d = document.createElement('div');
        d.style.color = i === 0 ? '#fbbf24' : '#d7dde8';
        d.textContent = (i + 1) + '. ' + a;
        raEl.appendChild(d);
      });
      if (!recent.length) raEl.textContent = '—';
    } else {
      document.getElementById('battleStatus').textContent = 'Not in combat';
      document.getElementById('battleDoing').textContent = '—';
      document.getElementById('battleMembers').textContent = '';
      document.getElementById('battleEnemies').textContent = '';
      document.getElementById('battleLastAction').textContent = '';
      document.getElementById('battleRecentActions').textContent = '';
    }
    const marks = s.marks || [];
    const marksEl = document.getElementById('marks');
    marksEl.innerHTML = marks.map((m,i) => `<span class="mark ${m?'on':''}">M${i+1}:${m}</span>`).join('');
    const rtEl = document.getElementById('recentThoughts');
    rtEl.innerHTML = '';
    (thoughts || []).forEach((t, i) => {
      const d = document.createElement('div');
      d.style.color = i === 0 ? '#fbbf24' : '#d7dde8';
      d.textContent = (i + 1) + '. ' + t;
      rtEl.appendChild(d);
    });
    if (!thoughts || !thoughts.length) rtEl.textContent = '—';

    // telemetry: log on thought change OR location change, throttled ~1s
    const now = Date.now();
    const locChanged = loc !== lastLoc;
    const thoughtChanged = s.thought && s.thought !== lastThought;
    const activity = s.activity || '';
    const doing = s.doing || '';
    const doingSuffix = (doing && doing !== activity) ? '  doing:' + doing : '';
    const isMove = /^(North|South|East|West)$/.test(activity);
    if ((thoughtChanged || locChanged) && (now - lastLogTime > 1000)) {
      const t = new Date().toLocaleTimeString();
      let entry;
      if (isMove && activity === lastMoveDir && lastMoveRowEl) {
        if (dirCount < 1) dirCount = 1;
        dirCount++;
        // update the last MOVE row in place instead of adding a new one
        const mEl = lastMoveRowEl.querySelector('.m');
        if (mEl) mEl.textContent = (s.thought || '—') + '  @' + loc + '  [' + activity + ' x' + dirCount + ']' + doingSuffix;
        lastThought = s.thought;
        lastLoc = loc;
        lastLogTime = now;
        return;
      }
      // new direction or non-move
      if (isMove) { lastMoveDir = activity; dirCount = 1; }
      else { dirCount = 0; }
      entry = (s.thought || '—') + '  @' + loc + (activity ? '  [' + activity + (dirCount > 1 ? ' x' + dirCount : '') + ']' : '') + doingSuffix;
      const r = row(t, entry);
      r.classList.add('new');
      logEl.prepend(r);
      lastRowEl = r;
      if (isMove) lastMoveRowEl = r;
      while (logEl.children.length > 60) logEl.removeChild(logEl.lastChild);
      lastThought = s.thought;
      lastLoc = loc;
      lastLogTime = now;
    }
    // activity: movement direction / combat / idle
    document.getElementById('activity').textContent = (s.activity || (s.location === 3 ? 'Dungeon' : (s.location === 4 ? 'Combat' : 'Surface'))) + (s.doing && s.doing !== s.activity ? '  —  ' + s.doing : '');
  } catch (e) {
    document.getElementById('dot').classList.remove('live');
    document.getElementById('status').textContent = 'no data';
  }
}
setInterval(poll, 250);
poll();

async function runSeeds() {
  const btn = document.getElementById('runBtn');
  btn.disabled = true;
  btn.textContent = 'Running...';
  document.getElementById('seedStatus').textContent = 'running...';
  document.getElementById('seedSummary').textContent = '';
  document.getElementById('seedResult').textContent = '';
  const cheats = Array.from(document.querySelectorAll('.cheatCb:checked')).map(c => c.value).join(',');
  const params = {
    seeds: parseInt(document.getElementById('optSeeds').value) || 10,
    xp_bonus: document.getElementById('optXpBonus').checked,
    max_ms: parseInt(document.getElementById('optMaxMs').value) || 240000,
    max_moves: parseInt(document.getElementById('optMaxMoves').value) || 1000000,
    cheats: cheats,
    rules: document.getElementById('optRules').value,
    party: document.getElementById('optParty').value,
    reserve: document.getElementById('optReserve').value,
    faithful: document.getElementById('optFaithful').checked,
    horses: document.getElementById('optHorses').checked,
  };
  try {
    await fetch('/run-seeds', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(params) });
    const interval = setInterval(async () => {
      const r = await fetch('/seed-status');
      const s = await r.json();
      document.getElementById('seedStatus').textContent = s.status + (s.params ? '  (seeds=' + s.params.seeds + ', xp=' + s.params.xp_bonus + ')' : '');
      const summary = [s.dead !== undefined ? 'dead=' + s.dead : '', s.failed !== undefined ? 'failed=' + s.failed : '', s.wins !== undefined ? 'wins=' + s.wins : '', s.deepest, s.tombstones].filter(Boolean).join('  |  ');
      document.getElementById('seedSummary').textContent = summary;
      if (s.tail) document.getElementById('seedResult').textContent = s.tail;
      if (s.status !== 'running') {
        clearInterval(interval);
        btn.disabled = false;
        btn.textContent = 'Run seeds';
      }
    }, 2000);
  } catch (e) {
    document.getElementById('seedStatus').textContent = 'error: ' + e;
    btn.disabled = false;
    btn.textContent = 'Run seeds';
  }
}
</script>
</body>
</html>
"""


def run_seeds(seeds=10, xp_bonus=True, max_ms=240000, max_moves=1000000,
              cheats="", rules="modern", party="standard", reserve="off",
              faithful=False, horses=False, exotics_avg_hp=None,
              retry_escalation=None, retry_arming=None):
    global SEED_RUN
    if SEED_RUN["status"] == "running":
        return
    SEED_RUN["status"] = "running"
    SEED_RUN["output"] = ""
    SEED_RUN["params"] = {"seeds": seeds, "xp_bonus": xp_bonus,
                          "max_ms": max_ms, "max_moves": max_moves,
                          "cheats": cheats, "rules": rules, "party": party,
                          "reserve": reserve, "faithful": faithful,
                          "horses": horses}
    root = os.path.join(os.path.dirname(__file__), "..", "web")
    cmd = ["node", "--import", "./tools/node-ts.mjs", "tools/sim/autoplay-batch.ts",
           f"seeds={seeds}", "seed=1", "--no-tombstones-file",
           f"maxMs={max_ms}", f"maxMoves={max_moves}"]
    if xp_bonus:
        cmd.append("--xp-bonus")
    if cheats:
        cmd += ["--cheats", cheats]
    if rules and rules != "modern":
        cmd += ["--rules", rules]
    if party and party != "standard":
        cmd += ["--party", party]
    if reserve and reserve != "off":
        cmd += ["--reserve", reserve]
    if faithful:
        cmd.append("--faithful")
    if horses:
        cmd.append("--horses")
    if exotics_avg_hp is not None:
        cmd += ["--exotics-avg-hp", str(exotics_avg_hp)]
    if retry_escalation:
        cmd += ["--retry-escalation", retry_escalation]
    if retry_arming:
        cmd += ["--retry-arming", retry_arming]
    try:
        proc = subprocess.Popen(cmd, cwd=root, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True)
        SEED_RUN["proc"] = proc
        out, _ = proc.communicate(timeout=590)
        SEED_RUN["output"] = out
        SEED_RUN["status"] = "done"
    except subprocess.TimeoutExpired:
        if SEED_RUN["proc"]:
            SEED_RUN["proc"].kill()
        SEED_RUN["status"] = "timeout"
    except Exception as e:
        SEED_RUN["output"] = str(e)
        SEED_RUN["status"] = "error"


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path == "/run-seeds":
            if SEED_RUN["status"] == "running":
                self.send_response(409)
                self.send_header("Content-Type", "application/json")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(json.dumps({"status": "running"}).encode())
                return
            n = int(self.headers.get("Content-Length", 0))
            body = self.rfile.read(n) if n else b"{}"
            try:
                opts = json.loads(body)
            except Exception:
                opts = {}
            seeds = int(opts.get("seeds", 10))
            xp_bonus = bool(opts.get("xp_bonus", True))
            max_ms = int(opts.get("max_ms", 240000))
            max_moves = int(opts.get("max_moves", 1000000))
            cheats = str(opts.get("cheats", "")).strip()
            rules = str(opts.get("rules", "modern")).strip()
            party = str(opts.get("party", "standard")).strip()
            reserve = str(opts.get("reserve", "off")).strip()
            faithful = bool(opts.get("faithful", False))
            horses = bool(opts.get("horses", False))
            exotics_avg_hp = opts.get("exotics_avg_hp", None)
            retry_escalation = opts.get("retry_escalation", None)
            retry_arming = opts.get("retry_arming", None)
            threading.Thread(target=run_seeds, kwargs={
                "seeds": seeds, "xp_bonus": xp_bonus, "max_ms": max_ms,
                "max_moves": max_moves, "cheats": cheats, "rules": rules,
                "party": party, "reserve": reserve, "faithful": faithful,
                "horses": horses, "exotics_avg_hp": exotics_avg_hp,
                "retry_escalation": retry_escalation, "retry_arming": retry_arming,
            }, daemon=True).start()
            self.send_response(202)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(json.dumps({"status": "started"}).encode())
            return
        n = int(self.headers.get("Content-Length", 0))
        data = self.rfile.read(n)
        try:
            obj = json.loads(data)
            with open(STATE_FILE, "w") as f:
                json.dump(obj, f)
            HISTORY.appendleft({"t": time.time(), **obj})
            LATEST.update(obj)
            th = obj.get("thought")
            if th and (not THOUGHTS or THOUGHTS[0] != th):
                THOUGHTS.appendleft(th)
        except Exception:
            pass
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()

    def do_GET(self):
        if self.path == "/state":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(json.dumps(LATEST).encode())
        elif self.path == "/thoughts":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(json.dumps(list(THOUGHTS)).encode())
        elif self.path == "/history":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(json.dumps(list(HISTORY)).encode())
        elif self.path == "/seed-status":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            out = SEED_RUN["output"]
            dead = out.count(": dead ")
            failed = out.count(": failed ")
            wins = out.count(": win ")
            deepest = ""
            tombstones = ""
            for line in out.splitlines():
                if "deepest goal reached" in line:
                    deepest = line.strip()
                if "tombstones:" in line:
                    tombstones = line.strip()
            self.wfile.write(json.dumps({
                "status": SEED_RUN["status"],
                "params": SEED_RUN.get("params", {}),
                "dead": dead, "failed": failed, "wins": wins,
                "deepest": deepest, "tombstones": tombstones,
                "tail": "\\n".join(out.splitlines()[-15:]),
            }).encode())
        elif self.path == "/dashboard":
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(DASHBOARD_HTML.encode())
        else:
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(LAUNCHER_HTML.encode())

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def log_message(self, *a):
        pass


def main():
    http.server.ThreadingHTTPServer.allow_reuse_address = True
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"sidecar listening on 127.0.0.1:{PORT}")
    print(f"  state file: {STATE_FILE}")
    print(f"  dashboard:  http://127.0.0.1:{PORT}/")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
