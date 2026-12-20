'use strict';

const crypto = require('crypto');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const ROOM_TTL_MS = 1000 * 60 * 60 * 6;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEBUG_PASSWORD = process.env.DEBUG_PASSWORD || null;

const TIMING = {
  heartbeatMs: 25 * 1000,
  hunterShotMs: 30 * 1000,
  wolfSec: 180,
  speechSec: 60,
  voteSec: 120,
  transitionSec: 6,
  nightActionSec: 60,
  nightOpenCloseSec: 6,
  nightStepGapSec: 4,
  dawnGapSec: 4,
  botDelayMs: 1800,
  rateLimitMax: 20,
  rateLimitWindowMs: 2000
};

const ROLE_NAMES = {
  werewolf: '狼人', wolf_king: '狼王', white_wolf_king: '白狼王', wolf_beauty: '狼美人',
  hidden_wolf: '隱狼', evil_knight: '惡靈騎士', gargoyle: '石像鬼',
  seer: '預言家', witch: '女巫', hunter: '獵人', guard: '守衛', idiot: '白癡',
  knight: '騎士', psychic: '通靈師', dreamer: '攝夢人', gravekeeper: '守墓人',
  crow: '烏鴉', magician: '魔術師', fortune_teller: '占卜師', bear_tamer: '訓熊師',
  elder_silence: '禁言長老', demon_hunter: '獵魔人',
  villager: '平民', elder: '老人（2條命）',
  cupid: '丘比特', thief: '盜賊', wild_child: '野孩子', piper: '吹笛者'
};
const ROLE_IDS = Object.keys(ROLE_NAMES);

const WOLF_ROLES = new Set([
  'werewolf', 'wolf_king', 'white_wolf_king', 'wolf_beauty', 'hidden_wolf', 'evil_knight', 'gargoyle'
]);
const ACTIVE_WOLF_ROLES = new Set([...WOLF_ROLES].filter(r => r !== 'hidden_wolf' && r !== 'gargoyle'));
const VILLAGER_ROLES = new Set(['villager', 'elder']);
const THIRD_ROLES = new Set(['cupid', 'thief', 'wild_child', 'piper']);

function isEffectiveWolf(room, p) {
  if (!p) return false;
  if (WOLF_ROLES.has(p.role)) return true;
  if (p.role === 'wild_child' && room.wildChildTurned) return true;
  return false;
}

function isActiveWolfMember(room, p) {
  if (!isEffectiveWolf(room, p)) return false;
  return ACTIVE_WOLF_ROLES.has(p.role) || (p.role === 'wild_child' && Boolean(room.wildChildTurned));
}

function canPlayerWolfChat(room, p, nightActors) {
  if (room.status !== 'playing' || !p) return false;
  const actors = nightActors || getNightActorsNeeded(room);
  return isActiveWolfMember(room, p) || actors.wolves.some(w => w.id === p.id);
}

function isGodRole(role) {
  return role && !WOLF_ROLES.has(role) && !VILLAGER_ROLES.has(role) && !THIRD_ROLES.has(role);
}

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => {
  res.json({ ok: true, activeRooms: rooms.size });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const rooms = new Map();

function generateRoomCode() {
  for (let i = 0; i < 100; i++) {
    let code = '';
    for (let j = 0; j < 6; j++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(code)) return code;
  }
  let fallback = '';
  for (let j = 0; j < 6; j++) fallback += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  return fallback;
}

function generateToken() {
  return crypto.randomBytes(16).toString('hex');
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function defaultCounts(n) {
  const counts = Object.fromEntries(ROLE_IDS.map(k => [k, 0]));
  const total = Math.max(4, Math.min(24, Math.round(Number(n) || 6)));
  const wolves = total <= 6 ? (total <= 5 ? 1 : 2) : Math.max(2, Math.floor(total / 3));
  if (total >= 12) { counts.wolf_king = 1; counts.werewolf = Math.max(1, wolves - 1); }
  else { counts.werewolf = wolves; }
  if (total >= 4) counts.seer = 1;
  if (total >= 5) counts.witch = 1;
  if (total >= 7) counts.hunter = 1;
  if (total >= 10) counts.guard = 1;
  if (total >= 12) counts.idiot = 1;
  if (total >= 14) counts.knight = 1;
  if (total >= 16) counts.gravekeeper = 1;
  if (total >= 18) counts.crow = 1;
  counts.villager = Math.max(0, total - Object.values(counts).reduce((a, b) => a + b, 0));
  return counts;
}

function safeSend(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function sanitizeName(raw, fallback) {
  const s = String(raw || '')
    .replace(/[\u0000-\u001F\u007F<>"'`]/g, '')
    .trim()
    .slice(0, 14);
  return s || fallback;
}

function sanitizeSeconds(raw, fallback, min = 10, max = 600) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeCounts(raw) {
  const out = Object.fromEntries(ROLE_IDS.map(k => [k, 0]));
  if (raw && typeof raw === 'object') {
    for (const k of ROLE_IDS) {
      out[k] = Math.max(0, Math.min(20, Math.floor(Number(raw[k]) || 0)));
    }
  }
  return out;
}

function enterTransitionPause(room, phaseLabel, message, delaySec, onDone, nextBtnLabel) {
  clearPhaseTimer(room);
  const sec = Math.max(2, Number(delaySec) || TIMING.transitionSec);
  room.autoPhase = 'transition_pause';
  room.phaseLabel = phaseLabel;
  room.transitionText = message;
  room.hostNextLabel = nextBtnLabel || `▶️ 繼續：${phaseLabel}`;
  room._pendingTransitionFn = () => {
    room._pendingTransitionFn = null;
    room.hostNextLabel = '';
    room.transitionText = '';
    if (room.status === 'playing') onDone();
  };
  if (room.withHost) {
    room.phaseEndsAt = null;
    return;
  }
  room.phaseEndsAt = Date.now() + sec * 1000;
  room.phaseTimerId = setTimeout(() => {
    room.phaseTimerId = null;
    const fn = room._pendingTransitionFn;
    if (fn) {
      fn();
      broadcastRoom(room);
    }
  }, sec * 1000);
}

function clearPhaseTimer(room) {
  room._pendingTransitionFn = null;
  if (room.phaseTimerId) {
    clearTimeout(room.phaseTimerId);
    room.phaseTimerId = null;
  }
  if (room.botTimerId) {
    clearTimeout(room.botTimerId);
    room.botTimerId = null;
  }
  room.phaseEndsAt = null;
}

function resetNightData(room) {
  room.poisonedThisNight = [];
  room.night = {
    wolfVotes: {},
    wolfTargetId: null,
    wolfTie: false,
    fortuneIds: null,
    magicianSwap: null,
    dreamerTargetId: null,
    demonHuntTargetId: null,
    crowTargetId: null,
    beautyCharmId: null,
    piperTargetIds: null,
    guardTargetId: null,
    witchSaved: false,
    witchPoisonId: null,
    silencedId: null,
    evilKnightSeerVictimId: null,
    seerResultById: {},
    submitted: {}
  };
  room.votes = {};
  room.pkCandidates = null;
  room.speakerQueue = [];
  room.speakerIdx = 0;
  room.currentSpeakerId = null;
  room.shotQueue = [];
  room.activeShooter = null;
  room.afterShotAction = null;
}

function addRoomLog(room, text) {
  room.logs.push({ text, ts: Date.now() });
  if (room.logs.length > 80) room.logs.shift();
}

function getAliveByRole(room, roleFn) {
  return room.players.filter(p => p.alive && roleFn(p));
}

function finishGame(room, logText, label) {
  clearPhaseTimer(room);
  room.status = 'ended';
  room.autoPhase = 'ended';
  room.currentSpeakerId = null;
  room.activeShooter = null;
  room.shotQueue = [];
  room.pendingLastWordIds = [];
  room.lastWordsQueue = [];
  room.lastWordsIdx = 0;
  room.lastWordsAfter = null;
  room.lastWordsLabelPrefix = '遺言';
  room.phaseLabel = label;
  addRoomLog(room, logText);
}

function applyDeathEffects(room, deadPlayer, deathsArr, cause = 'unknown') {
  if (!deadPlayer) return;
  const checkLover = (p) => {
    if (room.lovers && room.lovers.length === 2 && room.lovers.includes(p.id)) {
      const otherId = room.lovers.find(id => id !== p.id);
      const other = room.players.find(x => x.id === otherId && x.alive);
      if (other) {
        other.alive = false;
        other.loverDiedNoSkill = true;
        if (deathsArr) deathsArr.push(other);
        addRoomLog(room, `💔 情侶殉情！${room.players.indexOf(other) + 1}號 ${other.name} 隨著愛人出局！`);
        checkWolfBeauty(other);
        checkDreamerLink(other);
        checkWildChildIdol(other);
      }
    }
  };
  const checkWolfBeauty = (p) => {
    if (p.role === 'wolf_beauty' && (cause === 'exile' || cause === 'shot') && room.night && room.night.beautyCharmId) {
      const ch = room.players.find(x => x.id === room.night.beautyCharmId && x.alive);
      if (ch) {
        ch.alive = false;
        if (deathsArr) deathsArr.push(ch);
        addRoomLog(room, `💋 狼美人出局，被魅惑的 ${room.players.indexOf(ch) + 1}號 ${ch.name} 隨之殉情！`);
        checkLover(ch);
        checkWildChildIdol(ch);
      }
    }
  };
  const checkDreamerLink = (p) => {
    if (p.role === 'dreamer' && room.night && room.night.dreamerTargetId) {
      const sl = room.players.find(x => x.id === room.night.dreamerTargetId && x.alive);
      if (sl) {
        sl.alive = false;
        if (deathsArr) deathsArr.push(sl);
        addRoomLog(room, `💤 攝夢人倒牌！夢遊者 ${room.players.indexOf(sl) + 1}號 ${sl.name} 連帶出局！`);
        checkLover(sl);
        checkWildChildIdol(sl);
      }
    }
  };
  const checkWildChildIdol = (p) => {
    if (room.wildChildIdolId === p.id && !room.wildChildTurned) {
      room.wildChildTurned = true;
      const wc = room.players.find(x => x.role === 'wild_child' && x.alive);
      if (wc && wc.ws) safeSend(wc.ws, { type: 'notice', message: '🐺 你的榜樣已出局，你正式轉化為狼人陣營！' });
    }
  };
  checkWildChildIdol(deadPlayer);
  checkWolfBeauty(deadPlayer);
  checkDreamerLink(deadPlayer);
  checkLover(deadPlayer);
}

// Side-kill (屠邊) win check + 人狼情侶 win
function checkSideKillWin(room) {
  if (room.status !== 'playing') return true;
  const alive = room.players.filter(p => p.alive);
  const alivePiper = alive.find(p => p.role === 'piper');
  if (alivePiper && room.charmedIds && room.charmedIds.length > 0) {
    const others = alive.filter(p => p.id !== alivePiper.id);
    if (others.length > 0 && others.every(p => room.charmedIds.includes(p.id))) {
      finishGame(room, '🪈 所有存活玩家皆已被吹笛者魅惑，吹笛者陣營獲勝！', '吹笛者獲勝！全員揭曉');
      return true;
    }
  }
  if (room.lovers && room.lovers.length === 2) {
    const l1 = room.players.find(x => x.id === room.lovers[0]);
    const l2 = room.players.find(x => x.id === room.lovers[1]);
    if (l1 && l2 && l1.alive && l2.alive) {
      const mixed = isEffectiveWolf(room, l1) !== isEffectiveWolf(room, l2);
      if (mixed) {
        const cupid = room.players.find(x => x.role === 'cupid' && x.alive);
        const thirdPartyIds = new Set([l1.id, l2.id, ...(cupid ? [cupid.id] : [])]);
        const others = alive.filter(x => !thirdPartyIds.has(x.id));
        if (others.length === 0) {
          finishGame(room, '💘 人狼情侶（含存活丘比特）存活至最後，第三方情侶陣營獲勝！', '人狼情侶獲勝！全員揭曉');
          return true;
        }
      }
    }
  }

  const aliveWolves = getAliveByRole(room, p => isEffectiveWolf(room, p));
  const aliveGods = getAliveByRole(room, p => isGodRole(p.role));
  const aliveVillagers = getAliveByRole(room, p => VILLAGER_ROLES.has(p.role));

  const aliveGoods = alive.filter(p => !isEffectiveWolf(room, p) && !THIRD_ROLES.has(p.role));
  const aliveThird = alive.filter(p => THIRD_ROLES.has(p.role));
  if (aliveWolves.length === 0 && aliveThird.length === 0) {
    finishGame(room, '🎉 所有狼人與第三方陣營已出局，好人陣營獲勝！', '好人陣營獲勝！全員揭曉');
    return true;
  }
  if (aliveWolves.length >= aliveGoods.length && aliveGoods.length > 0 && aliveThird.length === 0) {
    finishGame(room, '🐺 狼人數量已不低於好人（投票優勢），狼人陣營獲勝！', '狼人陣營獲勝！全員揭曉');
    return true;
  }
  if (room.winMode === 'city') {
    if (aliveGoods.length === 0 && aliveThird.length === 0) {
      finishGame(room, '🐺 狼人已殺光所有好人與第三方（屠城），狼人陣營獲勝！', '狼人陣營獲勝！全員揭曉');
      return true;
    }
    return false;
  }
  if (aliveGods.length === 0 && aliveThird.length === 0) {
    finishGame(room, '🐺 所有神職角色已出局（屠神），狼人陣營獲勝！', '狼人陣營獲勝！全員揭曉');
    return true;
  }
  if (aliveVillagers.length === 0 && aliveThird.length === 0) {
    finishGame(room, '🐺 所有平民角色已出局（屠民），狼人陣營獲勝！', '狼人陣營獲勝！全員揭曉');
    return true;
  }
  return false;
}

function resolveMagicianSwap(room, tid) {
  if (!tid || !room.night || !room.night.magicianSwap || room.night.magicianSwap.length !== 2) return tid;
  const [a, b] = room.night.magicianSwap;
  if (tid === a) return b;
  if (tid === b) return a;
  return tid;
}

function getNightActorsNeeded(room) {
  const godsOn = !room.godsDisabled;
  const thieves = (room.round === 1 && room.thiefSpareCards && room.thiefSpareCards.length === 2)
    ? getAliveByRole(room, p => p.role === 'thief') : [];
  const ft = (godsOn && !room.fortuneUsed) ? getAliveByRole(room, p => p.role === 'fortune_teller') : [];
  const cupids = room.round === 1 ? getAliveByRole(room, p => p.role === 'cupid') : [];
  const wilds = room.round === 1 ? getAliveByRole(room, p => p.role === 'wild_child') : [];
  const magicians = godsOn ? getAliveByRole(room, p => p.role === 'magician') : [];
  const guards = godsOn ? getAliveByRole(room, p => p.role === 'guard') : [];
  const dreamers = godsOn ? getAliveByRole(room, p => p.role === 'dreamer') : [];
  const activeWolfMates = getAliveByRole(room, p => isActiveWolfMember(room, p));
  const wolves = activeWolfMates.length ? activeWolfMates : getAliveByRole(room, p => isEffectiveWolf(room, p));
  const beauties = getAliveByRole(room, p => p.role === 'wolf_beauty');
  const witches = godsOn ? getAliveByRole(room, p => p.role === 'witch') : [];
  const seers = godsOn ? getAliveByRole(room, p => p.role === 'seer' || p.role === 'psychic') : [];
  const demons = (godsOn && room.round >= 2) ? getAliveByRole(room, p => p.role === 'demon_hunter') : [];
  const silencers = godsOn ? getAliveByRole(room, p => p.role === 'elder_silence') : [];
  const crows = godsOn ? getAliveByRole(room, p => p.role === 'crow') : [];
  const pipers = getAliveByRole(room, p => p.role === 'piper');
  return { thieves, ft, cupids, wilds, magicians, guards, dreamers, wolves, beauties, witches, seers, demons, silencers, crows, pipers };
}

function getNextNightPhase(room, afterPhase) {
  const { thieves, ft, cupids, wilds, magicians, guards, dreamers, wolves, beauties, witches, seers, demons, silencers, crows, pipers } = getNightActorsNeeded(room);
  const order = [
    { key: 'night_thief', ready: thieves.length > 0, label: `第 ${room.round} 夜・盜賊換牌中` },
    { key: 'night_fortune', ready: ft.length > 0, label: `第 ${room.round} 夜・占卜師行動中` },
    { key: 'night_cupid', ready: cupids.length > 0, label: `第 ${room.round} 夜・丘比特指定情侶` },
    { key: 'night_wild', ready: wilds.length > 0, label: `第 ${room.round} 夜・野孩子選擇榜樣` },
    { key: 'night_magician', ready: magicians.length > 0, label: `第 ${room.round} 夜・魔術師交換號碼` },
    { key: 'night_guard', ready: guards.length > 0, label: `第 ${room.round} 夜・守衛守護中` },
    { key: 'night_dreamer', ready: dreamers.length > 0, label: `第 ${room.round} 夜・攝夢人行動中` },
    { key: 'night_wolf', ready: wolves.length > 0, label: `第 ${room.round} 夜・狼人襲擊中` },
    { key: 'night_beauty', ready: beauties.length > 0, label: `第 ${room.round} 夜・狼美人魅惑中` },
    { key: 'night_witch', ready: witches.length > 0, label: `第 ${room.round} 夜・女巫用藥中` },
    { key: 'night_seer', ready: seers.length > 0, label: `第 ${room.round} 夜・預言家查驗中` },
    { key: 'night_demon', ready: demons.length > 0, label: `第 ${room.round} 夜・獵魔人狩獵中` },
    { key: 'night_silence', ready: silencers.length > 0, label: `第 ${room.round} 夜・禁言長老行動中` },
    { key: 'night_crow', ready: crows.length > 0, label: `第 ${room.round} 夜・烏鴉詛咒中` },
    { key: 'night_piper', ready: pipers.length > 0, label: `第 ${room.round} 夜・吹笛者魅惑中` }
  ];
  let startIdx = 0;
  if (afterPhase) {
    const idx = order.findIndex(o => o.key === afterPhase);
    startIdx = idx >= 0 ? idx + 1 : 0;
  }
  for (let i = Math.max(0, startIdx); i < order.length; i++) {
    if (order[i].ready) return order[i];
  }
  return null;
}

function notifyGravekeepers(room) {
  if (!room.lastExiledPlayer || room.round < 2) return;
  const { seat, name, isWolf } = room.lastExiledPlayer;
  const gks = getAliveByRole(room, p => p.role === 'gravekeeper');
  for (const gk of gks) {
    const msg = `守墓人資訊：昨日被放逐的 ${seat}號 ${name} 是【${isWolf ? '狼人' : '好人'}】`;
    gk.seerResults = gk.seerResults || [];
    if (!gk.seerResults.includes(msg)) gk.seerResults.push(msg);
    if (gk.ws) safeSend(gk.ws, { type: 'notice', message: msg });
  }
}

function startNightActionTimer(room) {
  if (!room.autoPhase || !String(room.autoPhase).startsWith('night_') || room.autoPhase === 'night_wolf' || room.autoPhase === 'night_gap') return;
  const sec = TIMING.nightActionSec || 60;
  room.phaseEndsAt = Date.now() + sec * 1000;
  const phaseSnapshot = room.autoPhase;
  room.phaseTimerId = setTimeout(() => {
    room.phaseTimerId = null;
    if (room.status !== 'playing' || room.autoPhase !== phaseSnapshot) return;
    const { thieves, ft, cupids, wilds, magicians, guards, dreamers, beauties, witches, seers, demons, silencers, crows, pipers } = getNightActorsNeeded(room);
    if (phaseSnapshot === 'night_thief') thieves.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_beauty') beauties.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_piper') pipers.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_cupid') cupids.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_wild') wilds.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_magician') magicians.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_dreamer') dreamers.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_demon') demons.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_crow') crows.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_fortune') ft.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_guard') guards.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_witch') witches.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_seer') seers.forEach(x => room.night.submitted[x.id] = true);
    if (phaseSnapshot === 'night_silence') silencers.forEach(x => room.night.submitted[x.id] = true);
    addRoomLog(room, `⏰ 夜間階段超時未操作，已自動推進下一階段。`);
    advanceAutoNightIfReady(room);
    broadcastRoom(room);
  }, sec * 1000);
}

function startWolfPhaseTimer(room) {
  clearPhaseTimer(room);
  const sec = room.wolfDurationSec || 180;
  room.phaseEndsAt = Date.now() + sec * 1000;
  room.phaseTimerId = setTimeout(() => {
    if (room.status === 'playing' && room.autoPhase === 'night_wolf') {
      addRoomLog(room, '⏰ 狼人襲擊討論時間結束，立即結算狼刀！');
      advanceAutoNightIfReady(room, true);
      broadcastRoom(room);
    }
  }, sec * 1000);
}

function startRoleReveal(room) {
  clearPhaseTimer(room);
  room.autoPhase = 'role_reveal';
  room.phaseLabel = '查看身分中・準備入夜';
  room.roleReadyIds = room.players.filter(p => p.isBot).map(p => p.id);
  addRoomLog(room, '🃏 發牌完成！請大家翻牌查看自己的身分，確認完畢後按下「我已看完，準備入夜」。');
  if (room.players.length > 0 && room.roleReadyIds.length >= room.players.length) {
    room.roleReadyIds = [];
    enterAutoNight(room);
  }
}

function enterNightGap(room, delaySec, onDone, nextBtnLabel) {
  clearPhaseTimer(room);
  const sec = Math.max(2, Number(delaySec) || TIMING.nightStepGapSec);
  room.autoPhase = 'night_gap';
  room.phaseLabel = `第 ${room.round} 夜・天黑請閉眼`;
  room.transitionText = '';
  room.hostNextLabel = nextBtnLabel || '☀️ 天亮・公布昨夜結果';
  room._pendingTransitionFn = () => {
    room._pendingTransitionFn = null;
    room.hostNextLabel = '';
    if (room.status === 'playing') onDone();
  };
  if (room.withHost) {
    room.phaseEndsAt = null;
    return;
  }
  room.phaseEndsAt = Date.now() + sec * 1000;
  room.phaseTimerId = setTimeout(() => {
    room.phaseTimerId = null;
    const fn = room._pendingTransitionFn;
    if (fn) {
      fn();
      broadcastRoom(room);
    }
  }, sec * 1000);
}

function enterAutoNight(room) {
  clearPhaseTimer(room);
  room.lastAnnouncement = null;
  resetNightData(room);
  notifyGravekeepers(room);
  const next = getNextNightPhase(room, null);
  if (next) {
    addRoomLog(room, `🌙 進入第 ${room.round} 夜，天黑請閉眼。`);
    enterNightGap(room, TIMING.nightOpenCloseSec, () => {
      room.autoPhase = next.key;
      room.phaseLabel = next.label;
      if (next.key === 'night_wolf') startWolfPhaseTimer(room);
      else startNightActionTimer(room);
      scheduleBotActions(room);
    }, `👁️ 喚醒：${next.label}`);
  } else {
    enterNightGap(room, TIMING.dawnGapSec, () => resolveAutoDawn(room), '☀️ 天亮・公布昨夜結果');
  }
}

function advanceAutoNightIfReady(room, forceWolfTimeout = false) {
  if (room.status !== 'playing') return;
  const { thieves, ft, cupids, wilds, magicians, guards, dreamers, wolves, beauties, witches, seers, demons, silencers, crows, pipers } = getNightActorsNeeded(room);

  const isDone = () => {
    if (room.autoPhase === 'night_thief') return thieves.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_fortune') return ft.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_cupid') return cupids.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_wild') return wilds.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_magician') return magicians.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_guard') return guards.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_dreamer') return dreamers.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_wolf') {
      const allVoted = wolves.every(w => Boolean(room.night.wolfVotes[w.id]));
      const tally = {};
      Object.values(room.night.wolfVotes).forEach(tid => {
        if (tid && tid !== 'skip') tally[tid] = (tally[tid] || 0) + 1;
      });
      let best = null, maxC = 0, leaders = [];
      for (const [tid, c] of Object.entries(tally)) {
        if (c > maxC) { maxC = c; best = tid; leaders = [tid]; }
        else if (c === maxC) leaders.push(tid);
      }
      room.night.wolfTie = leaders.length > 1 && maxC > 0;
      if (allVoted && room.night.wolfTie && !forceWolfTimeout) {
        // 兩隻以上狼人平票時不直接結束，先讓狼人於聊天室統一意見（或等 180 秒超時）
        return false;
      }
      if (allVoted || forceWolfTimeout) {
        if (room.night.wolfTie && leaders.length > 1) {
          best = pickRandom(leaders);
        }
        room.night.wolfTargetId = best;
        return true;
      }
      return false;
    }
    if (room.autoPhase === 'night_witch') return witches.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_seer') return seers.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_demon') return demons.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_silence') return silencers.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_beauty') return beauties.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_crow') return crows.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_piper') return pipers.every(p => room.night.submitted[p.id]);
    return true;
  };

  if (!isDone()) return;
  // Save lastGuardTargetId once guard step finishes
  if (room.autoPhase === 'night_guard') {
    room.lastGuardTargetId = room.night.guardTargetId || null;
  }
  if (room.autoPhase === 'night_silence') {
    room.lastSilencedId = room.night.silencedId || null;
  }
  if (room.autoPhase === 'night_dreamer') {
    room.prevDreamerTargetId = room.lastDreamerTargetId || null;
    room.lastDreamerTargetId = room.night.dreamerTargetId || null;
  }

  const next = getNextNightPhase(room, room.autoPhase);
  if (next) {
    enterNightGap(room, TIMING.nightStepGapSec, () => {
      room.autoPhase = next.key;
      room.phaseLabel = next.label;
      if (next.key === 'night_wolf') startWolfPhaseTimer(room);
      else startNightActionTimer(room);
      scheduleBotActions(room);
    }, `👁️ 喚醒：${next.label}`);
  } else {
    enterNightGap(room, TIMING.dawnGapSec, () => resolveAutoDawn(room), '☀️ 天亮・公布昨夜結果');
  }
}

function checkBearTamerRoar(room) {
  const tamers = getAliveByRole(room, p => p.role === 'bear_tamer');
  if (!tamers.length) return;
  const alive = room.players.filter(p => p.alive);
  if (alive.length < 2) return;
  for (const t of tamers) {
    const idx = alive.findIndex(x => x.id === t.id);
    if (idx < 0) continue;
    const left = alive[(idx - 1 + alive.length) % alive.length];
    const right = alive[(idx + 1) % alive.length];
    const ROAR_WOLF_ROLES = new Set(['werewolf', 'wolf_king', 'white_wolf_king', 'wolf_beauty', 'evil_knight']);
    const roar = ROAR_WOLF_ROLES.has(left.role) || ROAR_WOLF_ROLES.has(right.role);
    addRoomLog(room, roar ? '🐻 訓熊師宣告：昨晚熊咆哮了！（身邊有狼人）' : '🐻 訓熊師宣告：昨晚熊沒有咆哮。');
  }
}

function startLastWordsQueue(room, playerIds, afterAction, labelPrefix = '遺言') {
  clearPhaseTimer(room);
  const uniqueIds = Array.from(new Set((playerIds || []).filter(Boolean)));
  if (!uniqueIds.length) {
    if (afterAction === 'speech') startDaySpeechOrSheriff(room);
    else { room.round += 1; enterAutoNight(room); }
    return;
  }
  room.lastWordsQueue = uniqueIds;
  room.lastWordsIdx = 0;
  room.lastWordsAfter = afterAction;
  room.lastWordsLabelPrefix = labelPrefix;
  advanceToCurrentLastWords(room);
}

function advanceToCurrentLastWords(room) {
  clearPhaseTimer(room);
  while (room.lastWordsIdx < room.lastWordsQueue.length) {
    const sp = room.players.find(p => p.id === room.lastWordsQueue[room.lastWordsIdx]);
    if (sp) {
      const seat = room.players.indexOf(sp) + 1;
      room.currentSpeakerId = sp.id;
      room.autoPhase = 'last_words';
      room.phaseLabel = `第 ${room.round} 天・${seat}號 ${sp.name} ${room.lastWordsLabelPrefix || '遺言'}中`;
      room.phaseEndsAt = Date.now() + room.speechDurationSec * 1000;
      addRoomLog(room, `🕯️ 請出局的 ${seat}號 ${sp.name} 發表遺言（${room.speechDurationSec} 秒，可按「結束遺言」提前結束）。`);
      room.phaseTimerId = setTimeout(() => {
        if (room.status === 'playing' && room.autoPhase === 'last_words' && room.currentSpeakerId === sp.id) {
          addRoomLog(room, `⏰ ${seat}號 ${sp.name} 遺言時間到。`);
          nextLastWordsOrContinue(room);
          broadcastRoom(room);
        }
      }, room.speechDurationSec * 1000);
      scheduleBotActions(room);
      return;
    }
    room.lastWordsIdx += 1;
  }
  room.currentSpeakerId = null;
  if (room.lastWordsAfter === 'speech') startDaySpeechOrSheriff(room);
  else { room.round += 1; enterAutoNight(room); }
}

function nextLastWordsOrContinue(room) {
  clearPhaseTimer(room);
  room.lastWordsIdx += 1;
  if (room.lastWordsIdx < room.lastWordsQueue.length) advanceToCurrentLastWords(room);
  else {
    room.currentSpeakerId = null;
    if (room.lastWordsAfter === 'speech') {
      addRoomLog(room, '✅ 遺言結束，即將開始白天依序發言。');
      enterTransitionPause(room, '遺言結束・即將開始發言', '遺言結束，請稍候，即將開始白天依序發言...', 5, () => startDaySpeechOrSheriff(room));
    } else {
      addRoomLog(room, '✅ 遺言結束，即將進入夜晚。');
      enterTransitionPause(room, '遺言結束・即將入夜', '遺言結束，即將再次回到天黑...', 4, () => { room.round += 1; enterAutoNight(room); });
    }
  }
}

function startHunterShotQueue(room, shooterIds, afterAction, pendingLastWordIds = [], allowLastWordsForShot = false) {
  room.pendingLastWordIds = (pendingLastWordIds || []).slice();
  room.allowLastWordsForShot = Boolean(allowLastWordsForShot);
  if (!shooterIds.length) {
    if (room.pendingLastWordIds.length) {
      startLastWordsQueue(room, room.pendingLastWordIds, afterAction);
      return;
    }
    if (afterAction === 'speech') startDaySpeechOrSheriff(room);
    else { room.round += 1; enterAutoNight(room); }
    return;
  }
  room.shotQueue = shooterIds.slice();
  room.afterShotAction = afterAction;
  nextHunterShooter(room);
}

function nextHunterShooter(room) {
  clearPhaseTimer(room);
  if (!room.shotQueue.length) {
    room.activeShooter = null;
    if (checkSideKillWin(room)) return;
    const lwIds = room.pendingLastWordIds || [];
    room.pendingLastWordIds = [];
    const shotDeadIds = room.players.filter(x => !x.alive).map(x => x.id);
    if (lwIds.length) {
      maybeStartSheriffTransfer(room, shotDeadIds, () => startLastWordsQueue(room, lwIds, room.afterShotAction));
      return;
    }
    if (room.afterShotAction === 'speech') maybeStartSheriffTransfer(room, shotDeadIds, () => startDaySpeechOrSheriff(room));
    else maybeStartSheriffTransfer(room, shotDeadIds, () => { room.round += 1; enterAutoNight(room); });
    return;
  }
  const sid = room.shotQueue.shift();
  const shooter = room.players.find(p => p.id === sid);
  if (!shooter) return nextHunterShooter(room);

  const seat = room.players.indexOf(shooter) + 1;
  room.activeShooter = shooter.id;
  room.autoPhase = 'hunter_shot';
  room.phaseLabel = `${seat}號 ${shooter.name} 開槍中（30秒）`;
  room.phaseEndsAt = Date.now() + TIMING.hunterShotMs;
  addRoomLog(room, `🔫 ${seat}號 ${shooter.name}（${ROLE_NAMES[shooter.role]}）發動技能，可開槍帶走一名玩家！`);

  room.phaseTimerId = setTimeout(() => {
    if (room.status === 'playing' && room.autoPhase === 'hunter_shot' && room.activeShooter === shooter.id) {
      addRoomLog(room, `⏰ ${seat}號 超時未開槍，視同放棄。`);
      nextHunterShooter(room);
      broadcastRoom(room);
    }
  }, TIMING.hunterShotMs);
  scheduleBotActions(room);
}

function executeShot(room, shooter, targetId) {
  clearPhaseTimer(room);
  const sSeat = room.players.indexOf(shooter) + 1;
  if (!targetId || targetId === 'skip') {
    addRoomLog(room, `🔫 ${sSeat}號 ${shooter.name} 選擇放棄開槍。`);
  } else {
    const t = room.players.find(p => p.id === targetId && p.alive);
    if (t) {
      t.alive = false;
      if (t.role === 'elder') { room.godsDisabled = true; addRoomLog(room, '⚠️ 老人被開槍誤殺！所有神職角色從此失去技能！'); }
      applyDeathEffects(room, t, [], 'shot');
      const tSeat = room.players.indexOf(t) + 1;
      const lwNote = room.allowLastWordsForShot ? '（與開槍者同時間出局，可留遺言）' : '（第二夜後出局，無遺言）';
      addRoomLog(room, `🔫 槍聲響起！${sSeat}號 帶走了【${tSeat}號 ${t.name}】${lwNote}！`);
      if (room.allowLastWordsForShot) {
        if (!room.pendingLastWordIds) room.pendingLastWordIds = [];
        room.pendingLastWordIds.push(t.id);
      }
      if (checkSideKillWin(room)) return;
      // 連鎖開槍：若帶走的也是未中毒的獵人或狼王
      if ((t.role === 'hunter' || t.role === 'wolf_king') && !(room._shotFromNight && (room.poisonedThisNight || []).includes(t.id))) {
        room.shotQueue.push(t.id);
      }
    }
  }
  nextHunterShooter(room);
}

function resolveAutoDawn(room) {
  clearPhaseTimer(room);
  const deaths = [];
  const poisonedIds = new Set();
  const effWolfId = resolveMagicianSwap(room, room.night.wolfTargetId);
  const effGuardId = resolveMagicianSwap(room, room.night.guardTargetId);
  const effPoisonId = resolveMagicianSwap(room, room.night.witchPoisonId);
  const dreamerAlive = room.players.some(p => p.role === 'dreamer' && p.alive);
  const dreamId = (dreamerAlive && room.night.dreamerTargetId) || null;
  const wolfVictim = effWolfId ? room.players.find(p => p.id === effWolfId) : null;

  const WOLF_FIRST_RULE = true; // 刻意保留「狼刀在先」規則：狼刀殺死最後神/民時優先於女巫毒藥結算
  // 1) 狼刀在先
  if (wolfVictim && wolfVictim.alive) {
    const guarded = effGuardId === wolfVictim.id;
    const saved = room.night.witchSaved;
    const dreamed = dreamId === wolfVictim.id;
    if (!guarded && !saved && !dreamed) {
      if (wolfVictim.role === 'evil_knight') {
        addRoomLog(room, `🛡️ 惡靈騎士免疫了夜間狼刀襲擊！`);
      } else if (wolfVictim.role === 'elder' && (wolfVictim.elderLives || 2) > 1) {
        wolfVictim.elderLives = 1;
        addRoomLog(room, `🛡️ 老人抵擋了第一次狼刀襲擊，仍存活！`);
      } else {
        wolfVictim.alive = false;
        deaths.push(wolfVictim);
        applyDeathEffects(room, wolfVictim, deaths, 'wolf');
        if (WOLF_FIRST_RULE) {
          if (checkSideKillWin(room)) return; // 吹笛者/情侶/狼全滅優先
          const aliveAfter = room.players.filter(p => p.alive);
          const aliveWolvesAfter = aliveAfter.filter(p => isEffectiveWolf(room, p));
          const aliveGodsAfter = aliveAfter.filter(p => isGodRole(p.role));
          const aliveVillagersAfter = aliveAfter.filter(p => VILLAGER_ROLES.has(p.role));
          if (aliveWolvesAfter.length === 0) {
            addRoomLog(room, `☀️ 第 ${room.round} 天天亮：昨夜 ${room.players.indexOf(wolfVictim) + 1}號 ${wolfVictim.name} 出局。`);
            finishGame(room, '🎉 所有狼人陣營角色已出局，好人陣營獲勝！', '好人陣營獲勝！全員揭曉');
            return;
          }
          const aliveGoodsAfter = aliveAfter.filter(p => !isEffectiveWolf(room, p) && !THIRD_ROLES.has(p.role));
          const aliveThirdAfter = aliveAfter.filter(p => THIRD_ROLES.has(p.role));
          if (room.winMode === 'city') {
            if (aliveGoodsAfter.length === 0 && aliveThirdAfter.length === 0) {
              addRoomLog(room, `☀️ 第 ${room.round} 天天亮：昨夜 ${room.players.indexOf(wolfVictim) + 1}號 ${wolfVictim.name} 出局。`);
              finishGame(room, '🐺 狼刀在先！狼人已殺光所有好人與第三方（屠城），狼人陣營獲勝！', '狼人陣營獲勝！全員揭曉');
              return;
            }
          } else if (aliveThirdAfter.length === 0 && (aliveGodsAfter.length === 0 || aliveVillagersAfter.length === 0)) {
            const reason = aliveGodsAfter.length === 0 ? '屠神' : '屠民';
            addRoomLog(room, `☀️ 第 ${room.round} 天天亮：昨夜 ${room.players.indexOf(wolfVictim) + 1}號 ${wolfVictim.name} 出局。`);
            finishGame(room, `🐺 狼刀在先！狼人已達成${reason}條件，狼人陣營獲勝！`, '狼人陣營獲勝！全員揭曉');
            return;
          }
        }
      }
    }
  }

  // 1.5) 攝夢人連續兩晚夢同一人 → 死亡
  if (dreamId && room.prevDreamerTargetId === dreamId) {
    const dp = room.players.find(p => p.id === dreamId && p.alive);
    if (dp) {
      dp.alive = false;
      deaths.push(dp);
      applyDeathEffects(room, dp, deaths, 'dream');
    }
  }

  // 2) 女巫毒藥
  if (effPoisonId) {
    const pp = room.players.find(p => p.id === effPoisonId);
    if (pp && pp.role === 'evil_knight' && !room.evilKnightCounterUsed) {
      const witchP = room.players.find(x => x.role === 'witch' && x.alive);
      if (witchP) {
        room.evilKnightCounterUsed = true;
        witchP.alive = false;
        deaths.push(witchP);
        applyDeathEffects(room, witchP, deaths, 'poison');
        addRoomLog(room, `⚔️ 惡靈騎士觸發一次性反擊！女巫次日倒牌。`);
      }
    } else if (pp && pp.alive && dreamId !== pp.id && pp.role !== 'demon_hunter' && pp.role !== 'evil_knight') {
      pp.alive = false;
      poisonedIds.add(pp.id);
      room.poisonedThisNight = Array.from(poisonedIds);
      deaths.push(pp);
      if (pp.role === 'elder') { room.godsDisabled = true; addRoomLog(room, '⚠️ 老人被女巫毒殺！所有神職角色從此失去技能！'); }
      applyDeathEffects(room, pp, deaths, 'poison');
    }
  }

  // 2.5) 惡靈騎士反擊預言家
  if (room.night.evilKnightSeerVictimId) {
    const sv = room.players.find(p => p.id === room.night.evilKnightSeerVictimId && p.alive);
    if (sv) {
      sv.alive = false;
      deaths.push(sv);
      applyDeathEffects(room, sv, deaths, 'evil_knight');
      addRoomLog(room, `⚔️ 惡靈騎士觸發一次性反擊！預言家次日倒牌。`);
    }
  }

  // 3) 獵魔人狩獵
  if (room.night.demonHuntTargetId) {
    const dh = room.players.find(p => p.role === 'demon_hunter' && p.alive);
    const target = room.players.find(p => p.id === room.night.demonHuntTargetId && p.alive);
    if (dh && target) {
      if (isEffectiveWolf(room, target)) {
        target.alive = false;
        deaths.push(target);
        applyDeathEffects(room, target, deaths, 'demon');
      } else {
        dh.alive = false;
        deaths.push(dh);
        applyDeathEffects(room, dh, deaths, 'demon');
      }
    }
  }

  // 4) 烏鴉詛咒宣告
  room.crowCursedId = room.night.crowTargetId || null;
  if (room.crowCursedId) {
    const cp = room.players.find(p => p.id === room.crowCursedId && p.alive);
    if (cp) {
      addRoomLog(room, `🐦‍⬛ 烏鴉宣告：${room.players.indexOf(cp) + 1}號 ${cp.name} 今日被詛咒（放逐投票額外 +1 票）！`);
    }
  }

  if (deaths.length === 0) {
    addRoomLog(room, `☀️ 第 ${room.round} 天天亮：昨夜是【平安夜】，無人死亡。`);
    room.lastAnnouncement = { icon: '☀️', title: '昨夜是平安夜！', detail: '無人死亡，全員存活。', tone: 'peace' };
  } else {
    const labels = deaths.map(p => `${room.players.indexOf(p) + 1}號 ${p.name}`).join('、');
    const lastWordNote = room.round === 1 ? '第一夜出局者可留遺言' : '第二夜起出局無遺言';
    addRoomLog(room, `☀️ 第 ${room.round} 天天亮：昨夜出局玩家為【${labels}】（${lastWordNote}）。`);
    room.lastAnnouncement = { icon: '💀', title: `昨夜出局：${labels}`, detail: lastWordNote, tone: 'death' };
  }

  checkBearTamerRoar(room);

  if (room.night.silencedId) {
    const sp = room.players.find(p => p.id === room.night.silencedId);
    if (sp && sp.alive) {
      addRoomLog(room, `🤫 禁言長老宣告：${room.players.indexOf(sp) + 1}號 ${sp.name} 本日被禁言（輪到時自動跳過）。`);
    }
  }

  if (checkSideKillWin(room)) return;

  // 遺言規則：夜晚死亡僅「首夜（第 1 夜）」有遺言（不論死因；若首夜平安夜，第 2 夜起死亡仍無遺言）
  const nightLastWords = room.round === 1 ? deaths.map(p => p.id) : [];

  // Check hunter / wolf_king shot (cannot shoot if poisoned!)
  const shooters = deaths
    .filter(p => (p.role === 'hunter' || p.role === 'wolf_king') && !poisonedIds.has(p.id) && !p.loverDiedNoSkill)
    .map(p => p.id);
  if (shooters.length) {
    enterTransitionPause(room, '天亮了・查看昨夜結果', '請先閱讀昨夜公告，稍後進入開槍階段...', TIMING.transitionSec,
      () => { room._shotFromNight = true; startHunterShotQueue(room, shooters, 'speech', nightLastWords, room.round === 1); });
    return;
  }

  const deadIds = deaths.map(p => p.id);
  if (nightLastWords.length) {
    enterTransitionPause(room, '天亮了・查看昨夜結果', '請先閱讀昨夜公告，稍後進入遺言階段...', TIMING.transitionSec,
      () => maybeStartSheriffTransfer(room, deadIds, () => startLastWordsQueue(room, nightLastWords, 'speech')));
    return;
  }

  enterTransitionPause(room, '天亮了・查看昨夜結果', '天亮了！等白光散去後，開始個人依序發言...', TIMING.transitionSec,
    () => maybeStartSheriffTransfer(room, deadIds, () => startDaySpeechOrSheriff(room)));
}

function startDaySpeechOrSheriff(room) {
  if (room.enableSheriff && !room.sheriffDone && room.round === 1) {
    startSheriffSignup(room);
    return;
  }
  startSequentialSpeech(room);
}

function startSheriffSignup(room) {
  clearPhaseTimer(room);
  room.autoPhase = 'sheriff_signup';
  room.phaseLabel = '警長競選・報名上警中';
  room.sheriffCandidates = [];
  room.sheriffSignupDone = [];
  room.sheriffVotes = {};
  room.sheriffPkCandidates = null;
  room.sheriffSpeakerIdx = 0;
  room.phaseEndsAt = Date.now() + 30 * 1000;
  addRoomLog(room, '🎖️ 警長競選開始！請所有存活玩家選擇「我要上警」或「不上警」（30 秒）。');
  room.phaseTimerId = setTimeout(() => {
    room.phaseTimerId = null;
    if (room.status === 'playing' && room.autoPhase === 'sheriff_signup') {
      finishSheriffSignup(room);
      broadcastRoom(room);
    }
  }, 30 * 1000);
  scheduleBotActions(room);
}

function finishSheriffSignup(room) {
  clearPhaseTimer(room);
  const alive = room.players.filter(p => p.alive);
  const cands = (room.sheriffCandidates || []).filter(id => alive.some(p => p.id === id));
  room.sheriffCandidates = cands;
  if (cands.length === 0) {
    room.sheriffDone = true;
    room.sheriffLost = true;
    addRoomLog(room, '🎖️ 無人上警，警徽流失！');
    enterTransitionPause(room, '警徽流失・即將發言', '無人上警，警徽流失，稍後開始白天發言...', 3, () => startDaySpeechOrSheriff(room));
    return;
  }
  if (cands.length >= alive.length) {
    room.sheriffDone = true;
    room.sheriffLost = true;
    addRoomLog(room, '🎖️ 全員上警（無警下投票者），警徽流失！');
    enterTransitionPause(room, '警徽流失・即將發言', '全員上警無警下票，警徽流失，稍後開始白天發言...', 3, () => startDaySpeechOrSheriff(room));
    return;
  }
  if (cands.length === 1) {
    room.sheriffDone = true;
    room.sheriffId = cands[0];
    const p = room.players.find(x => x.id === cands[0]);
    const seat = p ? room.players.indexOf(p) + 1 : '?';
    addRoomLog(room, `🎖️ 僅 ${seat}號 ${p ? p.name : ''} 上警，自動當選警長（白天投票 1.5 票）！`);
    enterTransitionPause(room, '警長誕生・即將選序', `${seat}號自動當選警長！稍後由警長決定發言順序...`, 3, () => startSheriffOrder(room));
    return;
  }
  room.sheriffSpeakerIdx = 0;
  advanceSheriffSpeaker(room);
}

function advanceSheriffSpeaker(room) {
  clearPhaseTimer(room);
  const alive = room.players.filter(p => p.alive);
  room.sheriffCandidates = (room.sheriffCandidates || []).filter(id => alive.some(p => p.id === id));
  if (room.sheriffCandidates.length === 1) {
    room.sheriffDone = true;
    room.sheriffId = room.sheriffCandidates[0];
    const p = room.players.find(x => x.id === room.sheriffId);
    const seat = p ? room.players.indexOf(p) + 1 : '?';
    addRoomLog(room, `🎖️ 其他候選人皆已退水，${seat}號 ${p ? p.name : ''} 自動當選警長（白天投票 1.5 票）！`);
    enterTransitionPause(room, '警長誕生・即將選序', `${seat}號自動當選警長！稍後由警長決定發言順序...`, 3, () => startSheriffOrder(room));
    return;
  }
  if (room.sheriffCandidates.length === 0) {
    room.sheriffDone = true;
    room.sheriffLost = true;
    addRoomLog(room, '🎖️ 所有候選人皆已退水，警徽流失！');
    enterTransitionPause(room, '警徽流失・即將發言', '警徽流失，稍後開始白天發言...', 3, () => startDaySpeechOrSheriff(room));
    return;
  }
  if (room.sheriffSpeakerIdx >= room.sheriffCandidates.length) {
    startSheriffVote(room, null);
    return;
  }
  const sid = room.sheriffCandidates[room.sheriffSpeakerIdx];
  const sp = room.players.find(p => p.id === sid);
  const seat = sp ? room.players.indexOf(sp) + 1 : '?';
  room.autoPhase = 'sheriff_speech';
  room.currentSpeakerId = sid;
  room.phaseLabel = `警長競選・${seat}號發言中`;
  room.phaseEndsAt = Date.now() + room.speechDurationSec * 1000;
  room.phaseTimerId = setTimeout(() => {
    room.phaseTimerId = null;
    if (room.status === 'playing' && room.autoPhase === 'sheriff_speech') {
      room.sheriffSpeakerIdx += 1;
      advanceSheriffSpeaker(room);
      broadcastRoom(room);
    }
  }, room.speechDurationSec * 1000);
  scheduleBotActions(room);
}

function getEligibleSheriffVoters(room) {
  return room.players.filter(p => p.alive && !(room.sheriffCandidates || []).includes(p.id));
}

function startSheriffVote(room, pkCandidates = null) {
  clearPhaseTimer(room);
  room.autoPhase = 'sheriff_vote';
  room.currentSpeakerId = null;
  room.sheriffVotes = {};
  room.sheriffPkCandidates = pkCandidates ? pkCandidates.filter(id => room.players.some(p => p.id === id && p.alive)) : null;
  const voters = getEligibleSheriffVoters(room);
  if (!voters.length) {
    room.sheriffDone = true;
    room.sheriffLost = true;
    addRoomLog(room, '🎖️ 無警下投票者，警徽流失！');
    enterTransitionPause(room, '警徽流失・即將發言', '無警下投票者，警徽流失，稍後開始白天發言...', 3, () => startDaySpeechOrSheriff(room));
    return;
  }
  room.phaseLabel = pkCandidates ? '警長競選・PK 投票' : '警長競選・警下投票';
  room.phaseEndsAt = Date.now() + room.voteDurationSec * 1000;
  addRoomLog(room, pkCandidates ? '🎖️ 警長票數平票，進入 PK 重新投票！' : '🎖️ 上警發言結束，請警下玩家投票選出警長！');
  room.phaseTimerId = setTimeout(() => {
    room.phaseTimerId = null;
    if (room.status === 'playing' && room.autoPhase === 'sheriff_vote') {
      resolveSheriffVote(room);
      broadcastRoom(room);
    }
  }, room.voteDurationSec * 1000);
  scheduleBotActions(room);
}

function resolveSheriffVote(room) {
  clearPhaseTimer(room);
  const voters = getEligibleSheriffVoters(room);
  const tally = {};
  const details = [];
  for (const p of voters) {
    const seat = room.players.indexOf(p) + 1;
    const tid = room.sheriffVotes[p.id];
    if (tid && tid !== 'abstain') {
      const t = room.players.find(x => x.id === tid);
      if (t) {
        tally[tid] = (tally[tid] || 0) + 1;
        details.push(`${seat}號→${room.players.indexOf(t) + 1}號`);
      }
    } else {
      details.push(`${seat}號→棄票`);
    }
  }
  addRoomLog(room, `🎖️ 警長票型：${details.join('、') || '無人投票'}`);
  let max = 0, leaders = [];
  for (const [tid, c] of Object.entries(tally)) {
    if (c > max) { max = c; leaders = [tid]; }
    else if (c === max) leaders.push(tid);
  }
  leaders = leaders.filter(id => room.players.some(p => p.id === id && p.alive));
  if (leaders.length > 1 && max > 0 && !room.sheriffPkCandidates) {
    startSheriffVote(room, leaders);
    return;
  }
  room.sheriffDone = true;
  if (leaders.length !== 1 || max === 0) {
    room.sheriffLost = true;
    addRoomLog(room, '🎖️ 平票或無人得票，警徽流失！');
    enterTransitionPause(room, '警徽流失・即將發言', '警徽流失，稍後開始白天依序發言...', 3, () => startDaySpeechOrSheriff(room));
    return;
  }
  room.sheriffId = leaders[0];
  const winP = room.players.find(x => x.id === leaders[0]);
  const seat = winP ? room.players.indexOf(winP) + 1 : '?';
  addRoomLog(room, `🎖️ 【${seat}號 ${winP ? winP.name : ''}】以 ${max} 票當選警長（白天投票 1.5 票）！`);
  enterTransitionPause(room, '警長誕生・即將選序', `${seat}號當選警長！稍後由警長決定發言順序...`, 3, () => startSheriffOrder(room));
}

function maybeStartSheriffTransfer(room, deadIds, onDone) {
  if (!room.sheriffId || !deadIds.includes(room.sheriffId)) {
    onDone();
    return;
  }
  const exSheriff = room.players.find(p => p.id === room.sheriffId);
  const alive = room.players.filter(p => p.alive);
  room.sheriffId = null;
  if (!exSheriff || alive.length === 0) {
    room.sheriffLost = true;
    onDone();
    return;
  }
  clearPhaseTimer(room);
  room.autoPhase = 'sheriff_transfer';
  room.currentSpeakerId = exSheriff.id;
  room.phaseLabel = '警長移交警徽中';
  room.phaseEndsAt = Date.now() + 30 * 1000;
  room._afterSheriffTransfer = onDone;
  const seat = room.players.indexOf(exSheriff) + 1;
  addRoomLog(room, `🎖️ 警長 ${seat}號 出局，請選擇移交警徽給一位存活玩家，或撕毀警徽！`);
  room.phaseTimerId = setTimeout(() => {
    room.phaseTimerId = null;
    if (room.status === 'playing' && room.autoPhase === 'sheriff_transfer') {
      finishSheriffTransfer(room, null);
      broadcastRoom(room);
    }
  }, 30 * 1000);
  scheduleBotActions(room);
}

function startSheriffOrder(room) {
  const sh = room.players.find(p => p.id === room.sheriffId && p.alive);
  if (!sh) {
    startSequentialSpeech(room);
    return;
  }
  clearPhaseTimer(room);
  room.autoPhase = 'sheriff_order';
  room.currentSpeakerId = sh.id;
  room.phaseLabel = '警長決定發言順序（15秒）';
  room.phaseEndsAt = Date.now() + 15 * 1000;
  room.phaseTimerId = setTimeout(() => {
    room.phaseTimerId = null;
    if (room.status === 'playing' && room.autoPhase === 'sheriff_order') {
      room.sheriffSpeakOrder = 'normal';
      room.currentSpeakerId = null;
      addRoomLog(room, '🎖️ 警長超時未選擇，預設由【順時針（1號開始）】發言。');
      startSequentialSpeech(room);
      broadcastRoom(room);
    }
  }, 15 * 1000);
  scheduleBotActions(room);
}

function finishSheriffTransfer(room, targetId) {
  clearPhaseTimer(room);
  const nextFn = room._afterSheriffTransfer;
  room._afterSheriffTransfer = null;
  room.currentSpeakerId = null;
  const t = targetId ? room.players.find(p => p.id === targetId && p.alive) : null;
  if (t) {
    room.sheriffId = t.id;
    addRoomLog(room, `🎖️ 警徽移交給【${room.players.indexOf(t) + 1}號 ${t.name}】！`);
  } else {
    room.sheriffLost = true;
    addRoomLog(room, '💔 警長選擇撕毀警徽，警徽流失！');
  }
  if (typeof nextFn === 'function') nextFn();
}

function startSequentialSpeech(room) {
  clearPhaseTimer(room);
  const aliveObjs = room.players.filter(p => p.alive);
  const shObj = room.sheriffId ? aliveObjs.find(p => p.id === room.sheriffId) : null;
  let aliveQueue;
  if (shObj) {
    const shIdx = aliveObjs.indexOf(shObj);
    const ordered = aliveObjs.slice(shIdx + 1).concat(aliveObjs.slice(0, shIdx));
    if (room.sheriffSpeakOrder === 'reverse') ordered.reverse();
    aliveQueue = ordered.concat([shObj]).map(p => p.id); // 警長最後發言
  } else {
    aliveQueue = aliveObjs.map(p => p.id);
    if (room.sheriffSpeakOrder === 'reverse') aliveQueue.reverse();
  }
  if (!aliveQueue.length) return enterAutoVote(room, null);
  room.speakerQueue = aliveQueue;
  room.speakerIdx = 0;
  advanceToCurrentSpeaker(room);
}

function advanceToCurrentSpeaker(room) {
  clearPhaseTimer(room);
  while (room.speakerIdx < room.speakerQueue.length) {
    const sp = room.players.find(p => p.id === room.speakerQueue[room.speakerIdx]);
    if (sp && sp.alive) {
      const seat = room.players.indexOf(sp) + 1;
      // Actually enforce 禁言長老!
      if (room.night.silencedId === sp.id) {
        addRoomLog(room, `🤫 ${seat}號 ${sp.name} 被禁言，自動跳過發言！`);
        room.speakerIdx += 1;
        continue;
      }
      room.currentSpeakerId = sp.id;
      room.autoPhase = 'day_speak';
      room.phaseLabel = `第 ${room.round} 天・${seat}號 ${sp.name} 發言中`;
      room.phaseEndsAt = Date.now() + room.speechDurationSec * 1000;
      addRoomLog(room, `🗣️ 輪到 ${seat}號 ${sp.name} 發言（${room.speechDurationSec} 秒，可按「結束發言」提前交棒）。`);
      room.phaseTimerId = setTimeout(() => {
        if (room.status === 'playing' && room.autoPhase === 'day_speak' && room.currentSpeakerId === sp.id) {
          addRoomLog(room, `⏰ ${seat}號 ${sp.name} 發言時間到。`);
          nextSpeakerOrVote(room);
          broadcastRoom(room);
        }
      }, room.speechDurationSec * 1000);
      scheduleBotActions(room);
      return;
    }
    room.speakerIdx += 1;
  }
  enterAutoVote(room, null);
}

function nextSpeakerOrVote(room) {
  clearPhaseTimer(room);
  room.speakerIdx += 1;
  if (room.speakerIdx < room.speakerQueue.length) advanceToCurrentSpeaker(room);
  else {
    room.currentSpeakerId = null;
    addRoomLog(room, '✅ 所有存活玩家已發言結束，直接開始投票！');
    enterAutoVote(room, null);
  }
}

function enterAutoVote(room, pkCandidates) {
  clearPhaseTimer(room);
  room.currentSpeakerId = null;
  room.votes = {};
  room.pkCandidates = pkCandidates && pkCandidates.length ? pkCandidates : null;
  room.autoPhase = 'day_vote';
  room.phaseLabel = room.pkCandidates
    ? `第 ${room.round} 天・PK 重新投票`
    : `第 ${room.round} 天・放逐投票`;
  room.phaseEndsAt = Date.now() + room.voteDurationSec * 1000;

  if (room.pkCandidates) {
    const names = room.pkCandidates.map(id => {
      const p = room.players.find(x => x.id === id);
      return p ? `${room.players.indexOf(p) + 1}號 ${p.name}` : '';
    }).filter(Boolean).join(' vs ');
    addRoomLog(room, `⚖️ 平票 PK！${names}（平票者不可投票），限時 ${room.voteDurationSec} 秒。`);
  } else {
    addRoomLog(room, `🗳️ 投票開始（限時 ${room.voteDurationSec} 秒），全員投票完成可提前結束！`);
  }

  room.phaseTimerId = setTimeout(() => {
    if (room.status === 'playing' && room.autoPhase === 'day_vote') {
      addRoomLog(room, '⏰ 投票時間結束，立即結算！');
      resolveAutoVotes(room);
      broadcastRoom(room);
    }
  }, room.voteDurationSec * 1000);
  scheduleBotActions(room);
}

function getEligibleVoters(room) {
  return room.players.filter(p => {
    if (!p.alive) return false;
    if (p.role === 'idiot' && p.idiotRevealed) return false; // 已翻牌白癡無投票權
    if (room.pkCandidates && room.pkCandidates.includes(p.id)) return false;
    return true;
  });
}

function resolveAutoVotes(room) {
  clearPhaseTimer(room);
  const voters = getEligibleVoters(room);
  const tally = {};
  const details = [];

  if (room.crowCursedId) {
    const cp = room.players.find(x => x.id === room.crowCursedId && x.alive);
    if (cp && (!room.pkCandidates || room.pkCandidates.includes(cp.id))) {
      tally[cp.id] = (tally[cp.id] || 0) + 1;
      details.push(`烏鴉詛咒→${room.players.indexOf(cp) + 1}號(+1)`);
    } else if (cp && room.pkCandidates) {
      addRoomLog(room, `🐦‍⬛ PK 投票中，烏鴉詛咒目標 ${room.players.indexOf(cp) + 1}號 不在名單內，本輪詛咒票不計。`);
    }
  }
  for (const p of voters) {
    const seat = room.players.indexOf(p) + 1;
    const tid = room.votes[p.id];
    if (tid && tid !== 'abstain') {
      const target = room.players.find(x => x.id === tid);
      if (target) {
        const w = p.id === room.sheriffId ? 1.5 : 1;
        tally[tid] = (tally[tid] || 0) + w;
        details.push(`${seat}號${w === 1.5 ? '(警長1.5票)' : ''}→${room.players.indexOf(target) + 1}號`);
      }
    } else {
      details.push(`${seat}號→棄票`);
    }
  }
  addRoomLog(room, `🗳️ 投票結果：${details.join('、') || '無人投票'}`);

  let maxVotes = 0;
  let leaders = [];
  for (const [tid, c] of Object.entries(tally)) {
    if (c > maxVotes) { maxVotes = c; leaders = [tid]; }
    else if (c === maxVotes) leaders.push(tid);
  }

  if (leaders.length > 1 && maxVotes > 0 && !room.pkCandidates) {
    enterAutoVote(room, leaders);
    return;
  }

  const voteDetailStr = details.join('、') || '無人投票';
  if (leaders.length !== 1 || maxVotes === 0) {
    room.lastExiledPlayer = null;
    addRoomLog(room, '⚖️ 平票或無人得票，本日無人被放逐，進入夜晚。');
    room.lastAnnouncement = { icon: '⚖️', title: '平票或無人得票，無人出局！', detail: voteDetailStr, tone: 'tie' };
  } else {
    const exiled = room.players.find(p => p.id === leaders[0]);
    if (exiled) {
      const eSeat = room.players.indexOf(exiled) + 1;
      // 白癡翻牌免死！
      if (exiled.role === 'idiot' && !exiled.idiotRevealed) {
        exiled.idiotRevealed = true;
        delete room.votes[exiled.id];
        room.lastExiledPlayer = null;
        addRoomLog(room, `🃏 【${eSeat}號 ${exiled.name}】翻牌為【白癡】，免於出局！（此後失去投票權，但保留發言權）`);
        room.lastAnnouncement = { icon: '🃏', title: `${eSeat}號 ${exiled.name} 翻牌為白癡，免於出局！`, detail: `此後失去投票權，保留發言權｜${voteDetailStr}`, tone: 'idiot' };
      } else {
        exiled.alive = false;
        if (exiled.role === 'elder') { room.godsDisabled = true; addRoomLog(room, '⚠️ 老人被好人投票放逐！所有神職角色從此失去技能！'); }
        const exileDeaths = [exiled];
        applyDeathEffects(room, exiled, exileDeaths, 'exile');
        room.lastExiledPlayer = { seat: eSeat, name: exiled.name, isWolf: isEffectiveWolf(room, exiled) };
        const fmtVotes = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
        addRoomLog(room, `⚖️ 【${eSeat}號 ${exiled.name}】以 ${fmtVotes(maxVotes)} 票被放逐出局（可留最後遺言）！`);
        room.lastAnnouncement = { icon: '⚖️', title: `${eSeat}號 ${exiled.name} 被放逐出局！`, detail: `得 ${fmtVotes(maxVotes)} 票｜${voteDetailStr}`, tone: 'exile' };
        if (checkSideKillWin(room)) return;
        if (exiled.role === 'hunter' || exiled.role === 'wolf_king') {
          enterTransitionPause(room, '投票結果揭曉・準備開槍', `投票結果已出爐（${eSeat}號出局），稍後進入開槍階段...`, 8,
            () => { room._shotFromNight = false; startHunterShotQueue(room, [exiled.id], 'night', [exiled.id], true); });
          return;
        }
        enterTransitionPause(room, '投票結果揭曉・準備遺言', `投票結果已出爐（${eSeat}號出局），稍後進入遺言階段...`, 8,
          () => maybeStartSheriffTransfer(room, [exiled.id], () => startLastWordsQueue(room, [exiled.id], 'night')));
        return;
      }
    }
  }

  room.crowCursedId = null;
  if (checkSideKillWin(room)) return;
  enterTransitionPause(room, '投票結果揭曉・即將入夜', '請查看上方投票結果，稍後將進入夜晚...', 8,
    () => { room.round += 1; enterAutoNight(room); });
}

// Automated Bot driver for fast debugging & single-user testing!
function scheduleBotActions(room) {
  if (room.botTimerId) { clearTimeout(room.botTimerId); room.botTimerId = null; }
  if (room.status !== 'playing') return;

  const hasBots = room.players.some(p => p.isBot);
  if (!hasBots) return;

  room.botTimerId = setTimeout(() => {
    room.botTimerId = null;
    if (room.status !== 'playing') return;
    let acted = false;
    const alive = room.players.filter(p => p.alive);

    if (room.autoPhase === 'night_thief') {
      for (const b of alive.filter(p => p.isBot && p.role === 'thief' && !room.night.submitted[p.id])) {
        if (room.thiefSpareCards && room.thiefSpareCards.length === 2) b.role = room.thiefSpareCards[0];
        room.night.submitted[b.id] = true; acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_beauty') {
      for (const b of alive.filter(p => p.isBot && p.role === 'wolf_beauty' && !room.night.submitted[p.id])) {
        const pool = alive.filter(x => x.id !== b.id);
        room.night.beautyCharmId = pool.length ? pickRandom(pool).id : null;
        room.night.submitted[b.id] = true; acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_piper') {
      for (const b of alive.filter(p => p.isBot && p.role === 'piper' && !room.night.submitted[p.id])) {
        const picked = shuffle(alive.filter(x => x.id !== b.id)).slice(0, 2).map(x => x.id);
        room.charmedIds = Array.from(new Set([...(room.charmedIds || []), ...picked]));
        room.night.submitted[b.id] = true; acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_cupid') {
      for (const b of alive.filter(p => p.isBot && p.role === 'cupid' && !room.night.submitted[p.id])) {
        if (alive.length >= 2) {
          const picked = shuffle(alive).slice(0, 2);
          room.lovers = [picked[0].id, picked[1].id];
        }
        room.night.submitted[b.id] = true; acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_wild') {
      for (const b of alive.filter(p => p.isBot && p.role === 'wild_child' && !room.night.submitted[p.id])) {
        const pool = alive.filter(x => x.id !== b.id);
        room.wildChildIdolId = pool.length ? pickRandom(pool).id : null;
        room.night.submitted[b.id] = true; acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_magician') {
      for (const b of alive.filter(p => p.isBot && p.role === 'magician' && !room.night.submitted[p.id])) {
        room.night.magicianSwap = null;
        room.night.submitted[b.id] = true; acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_dreamer') {
      for (const b of alive.filter(p => p.isBot && p.role === 'dreamer' && !room.night.submitted[p.id])) {
        const pool = alive.filter(x => x.id !== b.id && x.id !== room.lastDreamerTargetId);
        room.night.dreamerTargetId = pool.length ? pickRandom(pool).id : null;
        room.night.submitted[b.id] = true; acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_demon') {
      for (const b of alive.filter(p => p.isBot && p.role === 'demon_hunter' && !room.night.submitted[p.id])) {
        room.night.demonHuntTargetId = null;
        room.night.submitted[b.id] = true; acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_crow') {
      for (const b of alive.filter(p => p.isBot && p.role === 'crow' && !room.night.submitted[p.id])) {
        room.night.crowTargetId = pickRandom(alive).id;
        room.night.submitted[b.id] = true; acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_fortune') {
      for (const b of alive.filter(p => p.isBot && p.role === 'fortune_teller' && !room.night.submitted[p.id])) {
        const pick = pickRandom(alive);
        const idx = alive.indexOf(pick);
        room.night.fortuneIds = Array.from(new Set([
          alive[(idx - 1 + alive.length) % alive.length].id,
          pick.id,
          alive[(idx + 1) % alive.length].id
        ]));
        room.night.submitted[b.id] = true;
        acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_guard') {
      for (const b of alive.filter(p => p.isBot && p.role === 'guard' && !room.night.submitted[p.id])) {
        const valid = alive.filter(x => x.id !== room.lastGuardTargetId);
        room.night.guardTargetId = valid.length ? pickRandom(valid).id : null;
        room.night.submitted[b.id] = true;
        acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_wolf') {
      const { wolves } = getNightActorsNeeded(room);
      const wolfIdSet = new Set(wolves.map(w => w.id));
      const targets = alive.filter(x => !isEffectiveWolf(room, x) && (!room.night.fortuneIds || room.night.fortuneIds.includes(x.id)));
      const fallback = alive.filter(x => !wolfIdSet.has(x.id) && (!room.night.fortuneIds || room.night.fortuneIds.includes(x.id)));
      for (const w of wolves.filter(p => p.isBot && !room.night.wolfVotes[p.id])) {
        const pool = targets.length ? targets : alive.filter(x => x.id !== w.id);
        room.night.wolfVotes[w.id] = pool.length ? pickRandom(pool).id : 'skip';
        acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_witch') {
      for (const w of alive.filter(p => p.isBot && p.role === 'witch' && !room.night.submitted[p.id])) {
        if (!room.antidoteUsed && room.night.wolfTargetId && room.night.wolfTargetId !== w.id && room.round === 1) {
          room.antidoteUsed = true;
          room.night.witchSaved = true;
        }
        room.night.submitted[w.id] = true;
        acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_seer') {
      for (const s of alive.filter(p => p.isBot && (p.role === 'seer' || p.role === 'psychic') && !room.night.submitted[p.id])) {
        room.night.submitted[s.id] = true;
        acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'night_silence') {
      for (const s of alive.filter(p => p.isBot && p.role === 'elder_silence' && !room.night.submitted[p.id])) {
        room.night.silencedId = pickRandom(alive).id;
        room.night.submitted[s.id] = true;
        acted = true;
      }
      if (acted) advanceAutoNightIfReady(room);
    } else if (room.autoPhase === 'last_words') {
      const cur = room.players.find(p => p.id === room.currentSpeakerId);
      if (cur && cur.isBot) {
        addRoomLog(room, `🤖 ${room.players.indexOf(cur) + 1}號 ${cur.name}（機器人）已快速結束遺言。`);
        nextLastWordsOrContinue(room);
        acted = true;
      }
    } else if (room.autoPhase === 'day_speak') {
      const cur = room.players.find(p => p.id === room.currentSpeakerId);
      if (cur && cur.isBot) {
        addRoomLog(room, `🤖 ${room.players.indexOf(cur) + 1}號 ${cur.name}（機器人）已快速結束發言。`);
        nextSpeakerOrVote(room);
        acted = true;
      }
    } else if (room.autoPhase === 'day_vote') {
      const voters = getEligibleVoters(room).filter(p => p.isBot && !room.votes[p.id]);
      if (voters.length) {
        for (const v of voters) {
          const cands = alive.filter(x => x.id !== v.id && (!room.pkCandidates || room.pkCandidates.includes(x.id)));
          room.votes[v.id] = cands.length ? pickRandom(cands).id : 'abstain';
        }
        acted = true;
        const eligibleCount = getEligibleVoters(room).length;
        if (Object.keys(room.votes).length >= eligibleCount) {
          addRoomLog(room, '✅ 所有玩家投票完成，提前結束並結算！');
          resolveAutoVotes(room);
        }
      }
    } else if (room.autoPhase === 'sheriff_signup') {
      const bots = alive.filter(p => p.isBot && !(room.sheriffSignupDone || []).includes(p.id));
      if (bots.length) {
        let candCount = (room.sheriffCandidates || []).length;
        for (const b of bots) {
          room.sheriffSignupDone.push(b.id);
          if (candCount < 2 && Math.random() < 0.35) {
            room.sheriffCandidates.push(b.id);
            candCount += 1;
          }
        }
        acted = true;
        if (room.sheriffSignupDone.length >= alive.length) finishSheriffSignup(room);
      }
    } else if (room.autoPhase === 'sheriff_speech') {
      const sp = room.players.find(p => p.id === room.currentSpeakerId);
      if (sp && sp.isBot) {
        room.sheriffSpeakerIdx += 1;
        advanceSheriffSpeaker(room);
        acted = true;
      }
    } else if (room.autoPhase === 'sheriff_vote') {
      const voters = getEligibleSheriffVoters(room).filter(p => p.isBot && !room.sheriffVotes[p.id]);
      if (voters.length) {
        const pool = (room.sheriffPkCandidates || room.sheriffCandidates || []).filter(id => alive.some(x => x.id === id));
        for (const v of voters) room.sheriffVotes[v.id] = pool.length ? pickRandom(pool) : 'abstain';
        acted = true;
        if (Object.keys(room.sheriffVotes).length >= getEligibleSheriffVoters(room).length) resolveSheriffVote(room);
      }
    } else if (room.autoPhase === 'sheriff_order') {
      const sh = room.players.find(p => p.id === room.currentSpeakerId);
      if (sh && sh.isBot) {
        room.sheriffSpeakOrder = 'normal';
        room.currentSpeakerId = null;
        addRoomLog(room, '🎖️ 警長決定今日發言順序：【順時針（從 1 號開始）】');
        startSequentialSpeech(room);
        acted = true;
      }
    } else if (room.autoPhase === 'sheriff_transfer') {
      const ex = room.players.find(p => p.id === room.currentSpeakerId);
      if (ex && ex.isBot) {
        finishSheriffTransfer(room, alive.length ? pickRandom(alive).id : null);
        acted = true;
      }
    } else if (room.autoPhase === 'hunter_shot') {
      const shooter = room.players.find(p => p.id === room.activeShooter);
      if (shooter && shooter.isBot) {
        const cands = alive.filter(x => x.id !== shooter.id);
        executeShot(room, shooter, cands.length ? pickRandom(cands).id : 'skip');
        acted = true;
      }
    }

    if (acted) broadcastRoom(room);
  }, TIMING.botDelayMs);
}

function buildActionPromptForPlayer(room, p) {
  if (room.status !== 'playing') return null;

  if (room.autoPhase === 'night_gap') {
    return { kind: 'waiting', text: '🌙 天黑請閉眼，請保持安靜...' };
  }
  if (room.autoPhase === 'transition_pause') {
    return {
      kind: 'waiting',
      text: room.transitionText || '請稍候，正在切換至下一階段...'
    };
  }

  if (room.autoPhase === 'sheriff_signup') {
    if (!p.alive) return { kind: 'waiting', text: '警長競選報名中...' };
    if ((room.sheriffSignupDone || []).includes(p.id)) {
      return { kind: 'waiting', text: '已選擇是否上警，等待其他玩家確認...' };
    }
    return {
      kind: 'sheriff_signup',
      title: '🎖️ 警長競選報名',
      desc: '警長白天放逐投票擁有 1.5 票，是否要「上警」競選？'
    };
  }
  if (room.autoPhase === 'sheriff_speech') {
    if (room.currentSpeakerId === p.id) {
      return {
        kind: 'sheriff_speech',
        title: '🎖️ 輪到你上警發言',
        desc: '請發表你的警長競選演說，說完點「結束發言」或「退水退出競選」。'
      };
    }
    const sp = room.players.find(x => x.id === room.currentSpeakerId);
    return { kind: 'waiting', text: `上警發言中：${sp ? `${room.players.indexOf(sp) + 1}號 ${sp.name}` : '...'}` };
  }
  if (room.autoPhase === 'sheriff_vote') {
    const voters = getEligibleSheriffVoters(room);
    if (!voters.some(v => v.id === p.id)) {
      return { kind: 'waiting', text: '你是上警候選人（警上），請等待警下玩家投票...' };
    }
    if (room.sheriffVotes[p.id]) return { kind: 'waiting', text: '已完成警長投票，等待結果...' };
    const cands = (room.sheriffPkCandidates || room.sheriffCandidates || [])
      .map(id => room.players.find(x => x.id === id)).filter(x => x && x.alive)
      .map(x => ({ id: x.id, seat: room.players.indexOf(x) + 1, name: x.name }));
    return {
      kind: 'sheriff_vote',
      title: room.sheriffPkCandidates ? '🎖️ 警長 PK 投票' : '🎖️ 警下投選警長',
      desc: '請選擇一位上警候選人成為警長，或棄票：',
      targets: cands
    };
  }
  if (room.autoPhase === 'sheriff_order') {
    if (room.currentSpeakerId === p.id) {
      return {
        kind: 'sheriff_order',
        title: '🎖️ 警長決定發言順序',
        desc: '請選擇白天依序發言的方向（15 秒內未選預設順時針）：'
      };
    }
    return { kind: 'waiting', text: '等待警長決定今日發言順序...' };
  }
  if (room.autoPhase === 'sheriff_transfer') {
    if (room.currentSpeakerId === p.id) {
      return {
        kind: 'sheriff_transfer',
        title: '🎖️ 移交警徽',
        desc: '你已出局，請選擇一位存活玩家接任警長，或選擇撕毀警徽：',
        targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((_, idx) => room.players[idx].alive)
      };
    }
    return { kind: 'waiting', text: '警長正在決定移交或撕毀警徽...' };
  }

  if (room.autoPhase === 'role_reveal') {
    const readyList = Array.isArray(room.roleReadyIds) ? room.roleReadyIds : [];
    const total = room.players.length;
    if (readyList.includes(p.id)) {
      return {
        kind: 'waiting',
        text: `已確認身分（${readyList.length} / ${total} 人），等待其他玩家看完後進入第 1 夜...`
      };
    }
    return {
      kind: 'role_reveal',
      title: '🃏 查看你的身分',
      desc: '請先輕觸下方卡牌翻面查看你的身分，看完記得蓋回卡牌防止偷看，再按下方按鈕準備入夜。',
      readyCount: readyList.length,
      totalCount: total
    };
  }

  if (room.autoPhase === 'hunter_shot') {
    if (room.activeShooter === p.id) {
      return {
        kind: 'hunter_shot',
        title: `${ROLE_NAMES[p.role]}開槍！`,
        desc: '請選擇一位存活玩家帶走，或選擇放棄開槍：',
        targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((_, idx) => room.players[idx].alive && room.players[idx].id !== p.id)
      };
    }
    return { kind: 'waiting', text: '正在等待出局的獵人／狼王決定開槍目標...' };
  }

  if (room.autoPhase === 'last_words') {
    if (room.currentSpeakerId === p.id) {
      return {
        kind: 'last_words_self',
        title: '輪到你發表遺言！',
        desc: '發完遺言後按下方「結束遺言」立即繼續流程。'
      };
    }
    const cur = room.players.find(x => x.id === room.currentSpeakerId);
    const curSeat = cur ? room.players.indexOf(cur) + 1 : '-';
    return { kind: 'waiting', text: `目前輪到 ${curSeat}號 ${cur ? cur.name : ''} 發表遺言中，請安靜聆聽。` };
  }

  if (!p.alive) return null;

  if (room.autoPhase === 'night_thief' && p.role === 'thief' && room.thiefSpareCards && room.thiefSpareCards.length === 2) {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '盜賊已換牌，等待下一階段...' };
    const bothWolves = room.thiefSpareCards.every(r => WOLF_ROLES.has(r));
    return {
      kind: 'night_thief', title: '盜賊換牌（第1夜）',
      desc: bothWolves ? '底牌兩張皆為狼人，必須選擇其中一張狼人牌！' : '請從 2 張底牌中選擇 1 張成為你的新身分：',
      thiefCards: room.thiefSpareCards.map((r, i) => ({ idx: i, role: r, name: ROLE_NAMES[r] || r }))
    };
  }
  if (room.autoPhase === 'night_beauty' && p.role === 'wolf_beauty') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已完成魅惑，等待下一階段...' };
    return {
      kind: 'night_beauty', title: '狼美人魅惑',
      desc: '選擇 1 名玩家魅惑（若你出局，該玩家會隨你殉情）：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== p.id)
    };
  }
  if (room.autoPhase === 'night_piper' && p.role === 'piper') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已完成魅惑，即將天亮...' };
    return {
      kind: 'night_piper', title: '吹笛者魅惑',
      desc: '請選擇 2 位玩家魅惑（全場其他存活者皆被魅惑時獲勝）：',
      multiCount: 2,
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== p.id)
    };
  }
  if (room.autoPhase === 'night_cupid' && p.role === 'cupid') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '丘比特已指定情侶，等待下一階段...' };
    return {
      kind: 'night_cupid', title: '丘比特指定情侶（第1夜）',
      desc: '請選擇 2 位玩家綁定為情侶（若其中一人死亡，另一人會殉情）：',
      multiCount: 2,
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((_, idx) => room.players[idx].alive)
    };
  }
  if (room.autoPhase === 'night_wild' && p.role === 'wild_child') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已選擇榜樣，等待下一階段...' };
    return {
      kind: 'night_wild', title: '野孩子選擇榜樣（第1夜）',
      desc: '請選擇 1 位榜樣（若榜樣死亡，你將轉化為狼人）：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== p.id)
    };
  }
  if (room.autoPhase === 'night_magician' && p.role === 'magician') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已交換號碼，等待下一階段...' };
    return {
      kind: 'night_magician', title: '魔術師交換號碼',
      desc: '請選擇 2 位玩家交換今晚的技能目標（狼刀／守護／查驗／毒藥互換）：',
      multiCount: 2,
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((_, idx) => room.players[idx].alive)
    };
  }
  if (room.autoPhase === 'night_dreamer' && p.role === 'dreamer') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已指定夢遊者，等待下一階段...' };
    return {
      kind: 'night_dreamer', title: '攝夢人指定夢遊者',
      desc: '夢遊者今晚免疫狼刀與毒藥（連續兩晚夢同一人會使其死亡；你死亡時夢遊者連帶出局）：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== p.id)
    };
  }
  if (room.autoPhase === 'night_demon' && p.role === 'demon_hunter') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已狩獵完成，等待下一階段...' };
    return {
      kind: 'night_demon', title: '獵魔人狩獵',
      desc: '選擇 1 名玩家狩獵（狼人目標會出局；好人目標則你會自己出局）：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== p.id)
    };
  }
  if (room.autoPhase === 'night_crow' && p.role === 'crow') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已完成詛咒，即將天亮...' };
    return {
      kind: 'night_crow', title: '烏鴉詛咒',
      desc: '選擇 1 名玩家，明日白天放逐投票時該玩家額外 +1 票：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((_, idx) => room.players[idx].alive)
    };
  }
  if (room.autoPhase === 'night_fortune' && p.role === 'fortune_teller') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '占卜師行動完成，等待下一階段...' };
    return {
      kind: 'night_fortune', title: '占卜師指定',
      desc: '指定一名玩家，將綁定其左右相鄰共三人（狼人今晚只能殺此三人）：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((_, idx) => room.players[idx].alive)
    };
  }
  if (room.autoPhase === 'night_guard' && p.role === 'guard') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已守護完畢，等待下一階段...' };
    const lastGuard = room.lastGuardTargetId ? room.players.find(x => x.id === room.lastGuardTargetId) : null;
    const note = lastGuard ? `（不可連續守護昨晚的 ${room.players.indexOf(lastGuard) + 1}號）` : '';
    return {
      kind: 'night_guard', title: '守衛守護',
      desc: `請選擇今晚要守護的玩家${note}：`,
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== room.lastGuardTargetId)
    };
  }
  if (room.autoPhase === 'night_wolf' && getNightActorsNeeded(room).wolves.some(w => w.id === p.id)) {
    const activeWolves = getNightActorsNeeded(room).wolves;
    const allies = activeWolves.filter(x => x.id !== p.id).map(x => `${room.players.indexOf(x) + 1}號 ${x.name}`);
    const voteSummary = activeWolves.map(w => {
      const ws = room.players.indexOf(w) + 1;
      const vid = room.night.wolfVotes[w.id];
      if (!vid) return `${ws}號 未選`;
      if (vid === 'skip') return `${ws}號 空刀`;
      const vt = room.players.find(x => x.id === vid);
      return `${ws}號→${vt ? (room.players.indexOf(vt) + 1) + '號' : '?'}`;
    }).join('、');
    const tieNotice = room.night.wolfTie ? ' ⚠️ 目前狼人意見平票，請在下方聊天室協調後重新點擊統一目標！' : '';
    const allowed = room.night.fortuneIds;
    return {
      kind: 'night_wolf',
      title: '狼人襲擊（180秒討論）',
      desc: (allowed ? '【占卜師限制】今晚只能選綁定的三人之一！' : '')
        + (allies.length ? ` 你的同伴：${allies.join('、')}。` : '')
        + ` 目前票況：${voteSummary}。`
        + (room.night.wolfVotes[p.id] ? '（你已投票，仍可改票）' : '')
        + tieNotice,
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && (!allowed || allowed.includes(t.id)))
    };
  }
  if (room.autoPhase === 'night_witch' && p.role === 'witch') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '女巫行動完成，等待下一階段...' };
    const victim = room.night.wolfTargetId ? room.players.find(x => x.id === room.night.wolfTargetId) : null;
    const canSelfSave = room.round === 1;
    const victimInfo = victim && (victim.id !== p.id || canSelfSave) ? { id: victim.id, seat: room.players.indexOf(victim) + 1, name: victim.name } : null;
    return {
      kind: 'night_witch', title: '女巫用藥',
      desc: !room.antidoteUsed && victimInfo ? `今晚倒牌的是 ${victimInfo.seat}號 ${victimInfo.name}。` : (room.antidoteUsed ? '解藥已用完。' : '今晚無人倒牌或無法自救。'),
      canSave: !room.antidoteUsed && Boolean(victimInfo),
      canPoison: !room.poisonUsed,
      victim: victimInfo,
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== p.id)
    };
  }
  if (room.autoPhase === 'night_seer' && (p.role === 'seer' || p.role === 'psychic')) {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已查驗完畢，等待下一階段...' };
    const seerRes = room.night.seerResultById && room.night.seerResultById[p.id];
    if (seerRes) {
      return {
        kind: 'night_seer_result',
        title: p.role === 'psychic' ? '通靈師查驗結果' : '預言家查驗結果',
        resultText: seerRes.text,
        isWolf: Boolean(seerRes.isWolf),
        isPsychic: p.role === 'psychic'
      };
    }
    return {
      kind: 'night_seer', title: p.role === 'psychic' ? '通靈師查驗' : '預言家查驗',
      desc: '請選擇一名玩家查驗身分（查驗隱狼顯示為好人）：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== p.id)
    };
  }
  if (room.autoPhase === 'night_silence' && p.role === 'elder_silence') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已禁言完畢，即將天亮...' };
    return {
      kind: 'night_silence', title: '禁言長老',
      desc: '請選擇一名玩家明日禁止發言：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((_, idx) => room.players[idx].alive)
    };
  }
  if (room.autoPhase === 'day_speak') {
    const canSelfDestruct = isEffectiveWolf(room, p) && p.alive;
    const canKnightDuel = p.role === 'knight' && p.alive && !room.knightUsed && !room.godsDisabled;
    const knightTargets = canKnightDuel ? room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== p.id) : [];
    if (room.currentSpeakerId === p.id) {
      return {
        kind: 'day_speak_self', title: '輪到你發言！',
        canSelfDestruct,
        canKnightDuel, knightTargets,
        desc: '發完言後按下方「結束發言」立即交棒給下一位玩家（全員結束後直接投票）。'
      };
    }
    const cur = room.players.find(x => x.id === room.currentSpeakerId);
    const curSeat = cur ? room.players.indexOf(cur) + 1 : '-';
    return {
      kind: canSelfDestruct ? 'wolf_wait_speak' : 'waiting',
      title: canSelfDestruct ? '等待其他人發言' : undefined,
      canSelfDestruct,
      canKnightDuel, knightTargets,
      text: `目前輪到 ${curSeat}號 ${cur ? cur.name : ''} 發言中（${room.speakerIdx + 1}/${room.speakerQueue.length}），請安靜聆聽。`
    };
  }
  if (room.autoPhase === 'day_vote') {
    if (p.role === 'idiot' && p.idiotRevealed) {
      return { kind: 'waiting', text: '你已翻牌白癡，沒有投票權，等待其他人完成表決。' };
    }
    if (room.pkCandidates && room.pkCandidates.includes(p.id)) {
      return { kind: 'waiting', text: '你是本輪 PK 平票玩家，本輪不可參與投票。' };
    }
    if (room.votes[p.id]) {
      const pending = getEligibleVoters(room).filter(x => !room.votes[x.id]).map(x => `${room.players.indexOf(x) + 1}號`);
      return { kind: 'waiting', text: `已投票！尚未投票：${pending.join('、') || '即將結算'}` };
    }
    const candidates = room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name }))
      .filter((t, idx) => room.players[idx].alive && t.id !== p.id
        && !(room.players[idx].role === 'idiot' && room.players[idx].idiotRevealed)
        && (!room.pkCandidates || room.pkCandidates.includes(t.id)));
    return {
      kind: 'day_vote',
      title: room.pkCandidates ? 'PK 重新投票' : '放逐投票',
      desc: '請選擇要投票放逐的玩家，或選擇棄票：',
      targets: candidates
    };
  }
  return null;
}

function buildPublicRoomState(room, viewer) {
  const isHostViewer = viewer && viewer.isHost;
  const isOwnerViewer = viewer && (viewer.isHost || viewer.isOwner);
  const debugReveal = Boolean(isOwnerViewer && room.debugUnlocked && room.debugRevealAll);
  const canSpectate = Boolean(
    viewer && !viewer.isHost && room.status === 'playing' && !viewer.alive
    && !(room.autoPhase === 'hunter_shot' && room.activeShooter === viewer.playerId)
    && !(room.autoPhase === 'last_words' && room.currentSpeakerId === viewer.playerId)
  );
  const spectatorReveal = Boolean(canSpectate && viewer.spectatorOn);
  const revealAll = (isHostViewer && room.withHost && room.showAllToHost) || debugReveal || spectatorReveal || room.status === 'ended';
  const eligible = room.autoPhase === 'day_vote' ? getEligibleVoters(room) : [];
  const pendingNames = room.autoPhase === 'day_vote'
    ? eligible.filter(x => !room.votes[x.id]).map(x => `${room.players.indexOf(x) + 1}號`)
    : [];
  const curSp = room.currentSpeakerId ? room.players.find(x => x.id === room.currentSpeakerId) : null;
  return {
    code: room.code,
    withHost: room.withHost,
    status: room.status,
    autoPhase: room.autoPhase,
    round: room.round,
    phaseLabel: room.phaseLabel,
    phaseEndsAt: room.phaseEndsAt,
    hostNextLabel: (isHostViewer && room.withHost) ? (room.hostNextLabel || '') : '',
    lastAnnouncement: room.lastAnnouncement || null,
    currentSpeakerId: room.currentSpeakerId,
    currentSpeakerLabel: curSp ? `${room.players.indexOf(curSp) + 1}號 ${curSp.name}` : null,
    speechDurationSec: room.speechDurationSec,
    voteDurationSec: room.voteDurationSec,
    wolfDurationSec: room.wolfDurationSec || 180,
    enableSheriff: Boolean(room.enableSheriff),
    winMode: room.winMode === 'city' ? 'city' : 'side',
    sheriffId: room.sheriffId || null,
    sheriffLost: Boolean(room.sheriffLost),
    debugEnabled: Boolean(DEBUG_PASSWORD),
    debugUnlocked: Boolean(isOwnerViewer && room.debugUnlocked),
    debugRevealAll: Boolean(isOwnerViewer && room.debugRevealAll),
    debugOwnerRole: isOwnerViewer ? (room.debugOwnerRole || '') : '',
    spectatorInfo: spectatorReveal ? {
      wolfTarget: room.night.wolfTargetId ? ((room.players.findIndex(x => x.id === room.night.wolfTargetId) + 1) + '號') : '未選',
      guardTarget: room.night.guardTargetId ? ((room.players.findIndex(x => x.id === room.night.guardTargetId) + 1) + '號') : '無',
      witchSaved: Boolean(room.night.witchSaved),
      witchPoison: room.night.witchPoisonId ? ((room.players.findIndex(x => x.id === room.night.witchPoisonId) + 1) + '號') : '無',
      silenced: room.night.silencedId ? ((room.players.findIndex(x => x.id === room.night.silencedId) + 1) + '號') : '無',
      crow: room.night.crowTargetId ? ((room.players.findIndex(x => x.id === room.night.crowTargetId) + 1) + '號') : '無'
    } : null,
    hostNightInfo: (isHostViewer && room.withHost && room.status === 'playing') ? (() => {
      const seatName = (id) => {
        if (!id) return '無';
        const idx = room.players.findIndex(x => x.id === id);
        return idx >= 0 ? `${idx + 1}號 ${room.players[idx].name}` : '無';
      };
      const n = room.night || {};
      const seerChecks = Object.entries(n.seerResultById || {}).map(([pid, obj]) => `${seatName(pid)}：${obj && obj.text ? obj.text : ''}`);
      return {
        wolfTarget: seatName(n.wolfTargetId),
        guardTarget: seatName(n.guardTargetId),
        witchSaved: Boolean(n.witchSaved),
        witchPoison: seatName(n.witchPoisonId),
        seerChecks,
        silenced: seatName(n.silencedId),
        crow: seatName(n.crowTargetId),
        dreamer: seatName(n.dreamerTargetId),
        demonHunt: seatName(n.demonHuntTargetId),
        beautyCharm: seatName(n.beautyCharmId),
        magicianSwap: Array.isArray(n.magicianSwap) && n.magicianSwap.length === 2 ? `${seatName(n.magicianSwap[0])} ↔ ${seatName(n.magicianSwap[1])}` : '無',
        piperTargets: Array.isArray(n.piperTargetIds) && n.piperTargetIds.length ? n.piperTargetIds.map(seatName).join('、') : '無',
        fortune: Array.isArray(n.fortuneIds) && n.fortuneIds.length ? n.fortuneIds.map(seatName).join('、') : '無',
        lovers: Array.isArray(room.lovers) && room.lovers.length === 2 ? `${seatName(room.lovers[0])} ♥ ${seatName(room.lovers[1])}` : '無',
        wildIdol: seatName(room.wildChildIdolId),
        thiefSpare: Array.isArray(room.thiefSpareCards) && room.thiefSpareCards.length ? room.thiefSpareCards.map(r => ROLE_NAMES[r] || r).join('、') : '無',
        wolfChat: Array.isArray(room.wolfChat) ? room.wolfChat.slice(-15) : []
      };
    })() : null,
    debugInfo: (isOwnerViewer && room.debugUnlocked) ? {
      wolfTarget: room.night.wolfTargetId ? ((room.players.findIndex(x => x.id === room.night.wolfTargetId) + 1) + '號') : '無',
      guardTarget: room.night.guardTargetId ? ((room.players.findIndex(x => x.id === room.night.guardTargetId) + 1) + '號') : '無',
      witchSaved: Boolean(room.night.witchSaved),
      witchPoison: room.night.witchPoisonId ? ((room.players.findIndex(x => x.id === room.night.witchPoisonId) + 1) + '號') : '無',
      silenced: room.night.silencedId ? ((room.players.findIndex(x => x.id === room.night.silencedId) + 1) + '號') : '無'
    } : null,
    targetCount: room.targetCount,
    counts: room.counts,
    showAllToHost: room.showAllToHost,
    antidoteUsed: room.antidoteUsed,
    poisonUsed: room.poisonUsed,
    pendingVoters: pendingNames,
    logs: room.logs,
    readyProgress: room.autoPhase === 'day_speak'
      ? { done: Math.min(room.speakerIdx + 1, room.speakerQueue.length), total: room.speakerQueue.length }
      : (room.autoPhase === 'last_words'
        ? { done: Math.min((room.lastWordsIdx || 0) + 1, (room.lastWordsQueue || []).length), total: (room.lastWordsQueue || []).length }
        : (room.autoPhase === 'day_vote'
          ? { done: eligible.filter(x => room.votes[x.id]).length, total: eligible.length }
          : null)),
    players: room.players.map((p, idx) => ({
      id: p.id, seat: idx + 1, name: p.name, alive: p.alive,
      isOwner: Boolean(p.isOwner),
      isBot: Boolean(p.isBot),
      idiotRevealed: Boolean(p.idiotRevealed),
      isSheriff: room.sheriffId === p.id,
      isSpeaking: (room.autoPhase === 'day_speak' || room.autoPhase === 'last_words') && room.currentSpeakerId === p.id,
      connected: p.isBot || Boolean(p.ws && p.ws.readyState === WebSocket.OPEN),
      role: (revealAll || (p.role === 'idiot' && p.idiotRevealed)) ? p.role : null
    })),
    endSummary: room.status === 'ended' ? {
      lovers: (room.lovers && room.lovers.length === 2)
        ? room.lovers.map(id => { const x = room.players.find(pl => pl.id === id); return x ? `${room.players.indexOf(x) + 1}號 ${x.name}` : ''; }).filter(Boolean)
        : [],
      wildChildIdol: room.wildChildIdolId
        ? (() => { const x = room.players.find(pl => pl.id === room.wildChildIdolId); return x ? `${room.players.indexOf(x) + 1}號 ${x.name}${room.wildChildTurned ? '（已黑化轉狼）' : ''}` : ''; })()
        : '',
      charmed: (room.charmedIds && room.charmedIds.length)
        ? room.charmedIds.map(id => { const x = room.players.find(pl => pl.id === id); return x ? `${room.players.indexOf(x) + 1}號` : ''; }).filter(Boolean)
        : [],
      thiefInfo: (room.thiefPickedRole || room.thiefUnpickedRole)
        ? {
            picked: ROLE_NAMES[room.thiefPickedRole] || '',
            leftover: ROLE_NAMES[room.thiefUnpickedRole] || ''
          }
        : ((room.thiefSpareCards && room.thiefSpareCards.length === 2)
          ? { picked: '未換牌', leftover: room.thiefSpareCards.map(r => ROLE_NAMES[r] || r).join('、') }
          : null)
    } : null,
    activeRoleSet: (room.status === 'playing' && isHostViewer && room.withHost)
      ? Array.from(new Set(room.players.map(p => p.role).filter(Boolean)))
      : []
  };
}

function broadcastRoom(room) {
  room.updatedAt = Date.now();
  if (room.withHost && room.host && room.host.ws) {
    safeSend(room.host.ws, {
      type: 'room_state', isHost: true, isOwner: true,
      room: buildPublicRoomState(room, { isHost: true, isOwner: true })
    });
  }
  const nightActors = getNightActorsNeeded(room);
  for (const p of room.players) {
    if (p.ws) {
      const isWolfChatter = canPlayerWolfChat(room, p, nightActors);
      safeSend(p.ws, {
        type: 'room_state', isHost: false, isOwner: Boolean(p.isOwner),
        me: {
          id: p.id, name: p.name, seat: room.players.indexOf(p) + 1,
          alive: p.alive, role: p.role,
          canSpectate: Boolean(
            room.status === 'playing' && !p.alive
            && !(room.autoPhase === 'hunter_shot' && room.activeShooter === p.id)
            && !(room.autoPhase === 'last_words' && room.currentSpeakerId === p.id)
          ),
          spectatorOn: Boolean(p.spectatorOn),
          seerResults: p.seerResults || [],
          wolfAlliesLabel: isActiveWolfMember(room, p)
            ? room.players.map((x, idx) => ({ x, s: idx + 1 })).filter(({ x }) => x.id !== p.id && isActiveWolfMember(room, x)).map(({ s }) => `${s}號`).join('、')
            : '',
          canWolfChat: isWolfChatter,
          wolfChat: isWolfChatter ? (room.wolfChat || []) : [],
          actionPrompt: buildActionPromptForPlayer(room, p)
        },
        room: buildPublicRoomState(room, { isHost: false, isOwner: Boolean(p.isOwner), alive: p.alive, playerId: p.id, spectatorOn: Boolean(p.spectatorOn) })
      });
    }
  }
}

const heartbeatTimer = setInterval(() => {
  wss.clients.forEach((client) => {
    if (client.isAlive === false) return client.terminate();
    client.isAlive = false;
    client.ping();
  });
}, TIMING.heartbeatMs);
wss.on('close', () => clearInterval(heartbeatTimer));

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  let boundRoom = null;
  let boundPlayerId = null;
  let boundIsHost = false;

  const RATE_LIMITED_TYPES = new Set(['player_action', 'wolf_chat', 'update_config']);
  function checkRateLimit(sock) {
    const now = Date.now();
    if (!sock._rl || now - sock._rl.start > TIMING.rateLimitWindowMs) {
      sock._rl = { start: now, count: 0 };
    }
    sock._rl.count += 1;
    return sock._rl.count <= TIMING.rateLimitMax;
  }
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); }
    catch { return safeSend(ws, { type: 'error', message: '無效的訊息格式' }); }

    if (RATE_LIMITED_TYPES.has(msg.type) && !checkRateLimit(ws)) {
      return safeSend(ws, { type: 'error', message: '操作過於頻繁，請稍候再試。' });
    }
    switch (msg.type) {
      case 'create_room': {
        const code = generateRoomCode();
        const token = generateToken();
        const withHost = msg.withHost !== false;
        const targetCount = Math.max(4, Math.min(24, Math.floor(Number(msg.targetCount) || 6)));
        const ownerName = sanitizeName(msg.hostName, withHost ? '主持人' : '房主');
        const room = {
          code, withHost, status: 'lobby', autoPhase: 'lobby', round: 1,
          phaseLabel: '等待玩家加入', phaseEndsAt: null, phaseTimerId: null, botTimerId: null,
          currentSpeakerId: null, speakerQueue: [], speakerIdx: 0,
          speechDurationSec: sanitizeSeconds(msg.speechDurationSec, TIMING.speechSec, 15, 300),
          voteDurationSec: sanitizeSeconds(msg.voteDurationSec, TIMING.voteSec, 30, 300),
          wolfDurationSec: TIMING.wolfSec,
          enableSheriff: false,
          winMode: 'side',
          sheriffId: null,
          sheriffLost: false,
          sheriffDone: false,
          sheriffCandidates: [],
          sheriffSignupDone: [],
          sheriffVotes: {},
          sheriffPkCandidates: null,
          sheriffSpeakerIdx: 0,
          sheriffSpeakOrder: 'normal',
          debugUnlocked: false,
          debugRevealAll: false,
          debugOwnerRole: '',
          wolfChat: [],
          targetCount,
          counts: msg.counts ? sanitizeCounts(msg.counts) : defaultCounts(targetCount),
          showAllToHost: true, antidoteUsed: false, poisonUsed: false,
          lastGuardTargetId: null, lastExiledPlayer: null,
          logs: [], night: {}, votes: {}, pkCandidates: null,
          shotQueue: [], activeShooter: null, afterShotAction: null,
          lastWordsQueue: [], lastWordsIdx: 0, lastWordsAfter: null, lastWordsLabelPrefix: '遺言',
          pendingLastWordIds: [], allowLastWordsForShot: false,
          host: withHost ? { token, name: ownerName, ws } : null,
          players: [], createdAt: Date.now(), updatedAt: Date.now()
        };
        resetNightData(room);

        if (!withHost) {
          const ownerPlayer = {
            id: crypto.randomUUID(), token, name: ownerName, alive: true, role: null,
            isOwner: true, isBot: false, idiotRevealed: false, seerResults: [], ws
          };
          room.players.push(ownerPlayer);
          boundPlayerId = ownerPlayer.id; boundIsHost = false;
          safeSend(ws, { type: 'session', role: 'player', isOwner: true, code, token });
        } else {
          boundPlayerId = null; boundIsHost = true;
          safeSend(ws, { type: 'session', role: 'host', isOwner: true, code, token });
        }
        rooms.set(code, room);
        boundRoom = room;
        broadcastRoom(room);
        break;
      }

      case 'join_room': {
        const code = String(msg.code || '').trim().toUpperCase();
        const room = rooms.get(code);
        if (!room) {
          return safeSend(ws, { type: 'room_not_found', message: `找不到房間「${code}」（可能伺服器剛重啟），已為你返回大廳。` });
        }

        if (msg.token) {
          if (room.withHost && room.host.token === msg.token) {
            room.host.ws = ws; boundRoom = room; boundIsHost = true; boundPlayerId = null;
            safeSend(ws, { type: 'session', role: 'host', isOwner: true, code, token: msg.token });
            return broadcastRoom(room);
          }
          const existing = room.players.find(p => p.token === msg.token);
          if (existing) {
            existing.ws = ws; boundRoom = room; boundIsHost = false; boundPlayerId = existing.id;
            safeSend(ws, { type: 'session', role: 'player', isOwner: Boolean(existing.isOwner), code, token: msg.token });
            return broadcastRoom(room);
          }
        }

        if (room.status !== 'lobby') return safeSend(ws, { type: 'error', message: '此房間已經開始遊戲，無法新加入。' });
        if (room.players.length >= 24) return safeSend(ws, { type: 'error', message: '房間已達 24 人上限。' });

        const playerToken = generateToken();
        const player = {
          id: crypto.randomUUID(), token: playerToken,
          name: sanitizeName(msg.name, `玩家 ${room.players.length + 1}`),
          alive: true, role: null, isOwner: false, isBot: false, idiotRevealed: false, seerResults: [], ws
        };
        room.players.push(player);
        boundRoom = room; boundIsHost = false; boundPlayerId = player.id;
        safeSend(ws, { type: 'session', role: 'player', isOwner: false, code, token: playerToken });
        broadcastRoom(room);
        break;
      }

      case 'unlock_debug': {
        if (!boundRoom) return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return safeSend(ws, { type: 'error', message: '只有房主本人可以開啟測試模式。' });
        if (!DEBUG_PASSWORD) {
          return safeSend(ws, { type: 'error', message: '此伺服器未設定 DEBUG_PASSWORD 環境變數，已停用測試模式。' });
        }
        const safeEq = (a, b) => {
          const ba = Buffer.from(String(a));
          const bb = Buffer.from(String(b));
          return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
        };
        if (!safeEq(msg.password || '', DEBUG_PASSWORD)) {
          return safeSend(ws, { type: 'error', message: '測試密碼錯誤！' });
        }
        boundRoom.debugUnlocked = true;
        safeSend(ws, { type: 'notice', message: '✅ 已解鎖房主 Debug 測試模式！現在可以使用機器人、指定角色、看穿身分與快速秒數。' });
        broadcastRoom(boundRoom);
        break;
      }

      case 'debug_toggle_reveal': {
        if (!boundRoom || !boundRoom.debugUnlocked) return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;
        boundRoom.debugRevealAll = !boundRoom.debugRevealAll;
        broadcastRoom(boundRoom);
        break;
      }

      case 'debug_set_role': {
        if (!boundRoom || !boundRoom.debugUnlocked || boundRoom.status !== 'lobby') return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!me || !me.isOwner) return;
        const r = String(msg.role || '');
        boundRoom.debugOwnerRole = ROLE_IDS.includes(r) ? r : '';
        safeSend(ws, { type: 'notice', message: boundRoom.debugOwnerRole ? `已指定開局身分為【${ROLE_NAMES[boundRoom.debugOwnerRole]}】` : '已取消指定身分，恢復隨機發牌。' });
        broadcastRoom(boundRoom);
        break;
      }

      case 'debug_fast_timers': {
        if (!boundRoom || !boundRoom.debugUnlocked) return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;
        boundRoom.speechDurationSec = 10;
        boundRoom.voteDurationSec = 15;
        boundRoom.wolfDurationSec = 30;
        safeSend(ws, { type: 'notice', message: '⚡ 已套用極速測試秒數（發言10s／投票15s／狼人30s）！' });
        broadcastRoom(boundRoom);
        break;
      }

      case 'debug_restore_timers': {
        if (!boundRoom || !boundRoom.debugUnlocked) return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;
        boundRoom.speechDurationSec = TIMING.speechSec;
        boundRoom.voteDurationSec = TIMING.voteSec;
        boundRoom.wolfDurationSec = TIMING.wolfSec;
        safeSend(ws, { type: 'notice', message: `⏱ 已恢復預設秒數（發言${TIMING.speechSec}s／投票${TIMING.voteSec}s／狼人${TIMING.wolfSec}s）。` });
        broadcastRoom(boundRoom);
        break;
      }

      case 'wolf_chat': {
        if (!boundRoom || boundRoom.status !== 'playing') return;
        const p = boundRoom.players.find(x => x.id === boundPlayerId);
        if (!p) return;
        if (!canPlayerWolfChat(boundRoom, p)) return;
        const text = String(msg.text || '')
          .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 140);
        if (!text) return;
        boundRoom.wolfChat = boundRoom.wolfChat || [];
        boundRoom.wolfChat.push({
          seat: boundRoom.players.indexOf(p) + 1,
          name: p.name,
          alive: p.alive,
          text,
          ts: Date.now()
        });
        if (boundRoom.wolfChat.length > 60) boundRoom.wolfChat.shift();
        broadcastRoom(boundRoom);
        break;
      }

      case 'fill_bots': {
        if (!boundRoom || boundRoom.status !== 'lobby') return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;
        if (!boundRoom.debugUnlocked) {
          return safeSend(ws, { type: 'error', message: '請先輸入 Debug 密碼解鎖測試機器人！' });
        }
        const target = Math.max(4, Math.min(24, Object.values(boundRoom.counts).reduce((a, b) => a + b, 0) || boundRoom.targetCount));
        let added = 0;
        while (boundRoom.players.length < target && boundRoom.players.length < 24) {
          const num = boundRoom.players.filter(p => p.isBot).length + 1;
          boundRoom.players.push({
            id: crypto.randomUUID(), token: null, name: `測試Bot${num}`,
            alive: true, role: null, isOwner: false, isBot: true, idiotRevealed: false, seerResults: [], ws: null
          });
          added += 1;
        }
        if (added > 0) safeSend(ws, { type: 'notice', message: `已補入 ${added} 位測試機器人，直接按「開始發牌」即可快速測試！` });
        broadcastRoom(boundRoom);
        break;
      }

      case 'update_config': {
        if (!boundRoom || boundRoom.status !== 'lobby') return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;
        if (msg.targetCount !== undefined) boundRoom.targetCount = Math.max(4, Math.min(24, Math.floor(Number(msg.targetCount) || 6)));
        if (msg.speechDurationSec !== undefined) boundRoom.speechDurationSec = sanitizeSeconds(msg.speechDurationSec, TIMING.speechSec, 15, 300);
        if (msg.voteDurationSec !== undefined) boundRoom.voteDurationSec = sanitizeSeconds(msg.voteDurationSec, TIMING.voteSec, 30, 300);
        if (msg.enableSheriff !== undefined) boundRoom.enableSheriff = Boolean(msg.enableSheriff);
        if (msg.winMode === 'city' || msg.winMode === 'side') boundRoom.winMode = msg.winMode;
        if (msg.counts) boundRoom.counts = sanitizeCounts(msg.counts);
        broadcastRoom(boundRoom);
        break;
      }

      case 'start_game': {
        if (!boundRoom) return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;

        const deck = [];
        let wolfTotal = 0;
        for (const role of ROLE_IDS) {
          const cnt = boundRoom.counts[role] || 0;
          for (let i = 0; i < cnt; i++) {
            deck.push(role);
            if (WOLF_ROLES.has(role)) wolfTotal += 1;
          }
        }
        if (boundRoom.players.length < 4) return safeSend(ws, { type: 'error', message: `目前僅有 ${boundRoom.players.length} 位玩家，至少需要 4 人（可按「補滿測試機器人」）。` });
        const hasThief = deck.includes('thief');
        const expectedDeckLen = hasThief ? boundRoom.players.length + 2 : boundRoom.players.length;
        if (deck.length !== expectedDeckLen) {
          return safeSend(ws, { type: 'error', message: hasThief
            ? `包含盜賊時，角色卡必須比人數多 2 張（應選 ${expectedDeckLen} 張，目前 ${deck.length} 張）。`
            : `已選角色卡 (${deck.length} 張) 與實際人數 (${boundRoom.players.length} 人) 不符，請先調整。` });
        }
        if (wolfTotal < 1) return safeSend(ws, { type: 'error', message: '至少需要 1 名狼人陣營角色。' });

        clearPhaseTimer(boundRoom);
        let shuffled = shuffle(deck);
        if (boundRoom.debugUnlocked && boundRoom.debugOwnerRole && !boundRoom.withHost) {
          const ownerIdx = boundRoom.players.findIndex(p => p.isOwner);
          const roleIdx = shuffled.indexOf(boundRoom.debugOwnerRole);
          if (ownerIdx >= 0 && roleIdx >= 0) {
            const tmp = shuffled[ownerIdx];
            shuffled[ownerIdx] = shuffled[roleIdx];
            shuffled[roleIdx] = tmp;
          }
        }
        boundRoom.thiefSpareCards = []; boundRoom.thiefPickedRole = null; boundRoom.thiefUnpickedRole = null;
        if (hasThief && shuffled.length === boundRoom.players.length + 2) {
          // 確保盜賊本人一定發給玩家，剩餘 2 張放到底牌區
          const ti = shuffled.indexOf('thief');
          if (ti >= boundRoom.players.length) {
            [shuffled[0], shuffled[ti]] = [shuffled[ti], shuffled[0]];
          }
          boundRoom.thiefSpareCards = shuffled.slice(boundRoom.players.length, boundRoom.players.length + 2);
        }
        boundRoom.players.forEach((p, idx) => {
          p.role = shuffled[idx]; p.alive = true; p.idiotRevealed = false; p.loverDiedNoSkill = false; p.seerResults = [];
          p.elderLives = p.role === 'elder' ? 2 : 1; p.spectatorOn = false;
        });
        boundRoom.wolfChat = [];
        boundRoom.status = 'playing';
        boundRoom.round = 1;
        boundRoom.showAllToHost = boundRoom.withHost;
        boundRoom.antidoteUsed = false;
        boundRoom.poisonUsed = false;
        boundRoom.lastGuardTargetId = null;
        boundRoom.lastExiledPlayer = null;
        boundRoom.lovers = null; boundRoom.wildChildIdolId = null; boundRoom.wildChildTurned = false; boundRoom.prevDreamerTargetId = null; boundRoom.lastDreamerTargetId = null; boundRoom.crowCursedId = null; boundRoom.knightUsed = false; boundRoom.godsDisabled = false; boundRoom.charmedIds = [];
        boundRoom.sheriffId = null; boundRoom.sheriffLost = false; boundRoom.sheriffDone = false;
        boundRoom.sheriffCandidates = []; boundRoom.sheriffSignupDone = []; boundRoom.sheriffVotes = {};
        boundRoom.sheriffPkCandidates = null; boundRoom.sheriffSpeakerIdx = 0; boundRoom.sheriffSpeakOrder = 'normal'; boundRoom._afterSheriffTransfer = null; boundRoom._shotFromNight = false; boundRoom.lastSilencedId = null; boundRoom.magicianSwappedIds = []; boundRoom.fortuneUsed = false; boundRoom.evilKnightCounterUsed = false;
        boundRoom.lastWordsQueue = [];
        boundRoom.lastWordsIdx = 0;
        boundRoom.lastWordsAfter = null;
        boundRoom.pendingLastWordIds = [];
        boundRoom.allowLastWordsForShot = false;
        boundRoom.lastAnnouncement = null;
        boundRoom.logs = [];
        boundRoom.wolfChat = [];
        resetNightData(boundRoom);

        startRoleReveal(boundRoom);
        broadcastRoom(boundRoom);
        break;
      }

      case 'player_action': {
        if (!boundRoom || boundRoom.status !== 'playing') return;
        const p = boundRoom.players.find(x => x.id === boundPlayerId);
        if (!p) return;

        if (boundRoom.autoPhase === 'sheriff_signup' && p.alive) {
          if (!boundRoom.sheriffSignupDone.includes(p.id)) {
            boundRoom.sheriffSignupDone.push(p.id);
            if (msg.action === 'sheriff_join') boundRoom.sheriffCandidates.push(p.id);
          }
          const aliveCount = boundRoom.players.filter(x => x.alive).length;
          if (boundRoom.sheriffSignupDone.length >= aliveCount) finishSheriffSignup(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'sheriff_speech' && boundRoom.currentSpeakerId === p.id) {
          if (msg.action === 'sheriff_withdraw') {
            boundRoom.sheriffCandidates = (boundRoom.sheriffCandidates || []).filter(id => id !== p.id);
            addRoomLog(boundRoom, `🏳️ ${boundRoom.players.indexOf(p) + 1}號 ${p.name} 選擇退水，退出警長競選。`);
            advanceSheriffSpeaker(boundRoom);
          } else {
            boundRoom.sheriffSpeakerIdx += 1;
            advanceSheriffSpeaker(boundRoom);
          }
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'sheriff_vote') {
          if (getEligibleSheriffVoters(boundRoom).some(v => v.id === p.id)) {
            boundRoom.sheriffVotes[p.id] = msg.targetId || 'abstain';
            if (Object.keys(boundRoom.sheriffVotes).length >= getEligibleSheriffVoters(boundRoom).length) resolveSheriffVote(boundRoom);
          }
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'sheriff_order' && boundRoom.currentSpeakerId === p.id) {
          boundRoom.sheriffSpeakOrder = msg.order === 'reverse' ? 'reverse' : 'normal';
          boundRoom.currentSpeakerId = null;
          addRoomLog(boundRoom, `🎖️ 警長決定今日發言順序：【${boundRoom.sheriffSpeakOrder === 'reverse' ? '逆時針（從尾號開始）' : '順時針（從 1 號開始）'}】`);
          startSequentialSpeech(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'sheriff_transfer' && boundRoom.currentSpeakerId === p.id) {
          finishSheriffTransfer(boundRoom, msg.targetId === 'tear' ? null : msg.targetId);
          return broadcastRoom(boundRoom);
        }

        if (boundRoom.autoPhase === 'role_reveal' && msg.action === 'role_ready') {
          if (!Array.isArray(boundRoom.roleReadyIds)) boundRoom.roleReadyIds = [];
          if (!boundRoom.roleReadyIds.includes(p.id)) boundRoom.roleReadyIds.push(p.id);
          if (boundRoom.roleReadyIds.length >= boundRoom.players.length) {
            boundRoom.roleReadyIds = [];
            enterTransitionPause(boundRoom, '全員已確認・準備入夜', '所有人都已看完身分，即將慢慢天黑...', 3,
              () => enterAutoNight(boundRoom));
          }
          return broadcastRoom(boundRoom);
        }

        if (boundRoom.autoPhase === 'hunter_shot' && boundRoom.activeShooter === p.id) {
          executeShot(boundRoom, p, msg.targetId || 'skip');
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'last_words' && msg.action === 'end_last_words' && boundRoom.currentSpeakerId === p.id) {
          addRoomLog(boundRoom, `✅ ${boundRoom.players.indexOf(p) + 1}號 ${p.name} 結束遺言。`);
          nextLastWordsOrContinue(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (!p.alive) return;

        if (boundRoom.autoPhase === 'night_thief' && p.role === 'thief' && boundRoom.thiefSpareCards && boundRoom.thiefSpareCards.length === 2) {
          const idx = Number(msg.cardIdx);
          if (idx === 0 || idx === 1) {
            const pickedRole = boundRoom.thiefSpareCards[idx];
            boundRoom.thiefPickedRole = pickedRole;
            boundRoom.thiefUnpickedRole = boundRoom.thiefSpareCards[1 - idx];
            p.role = pickedRole;
            if (pickedRole === 'elder') p.elderLives = 2;
            safeSend(ws, { type: 'notice', message: `🎭 盜賊換牌成功！你的新身分是【${ROLE_NAMES[pickedRole] || pickedRole}】` });
          }
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_beauty' && p.role === 'wolf_beauty') {
          boundRoom.night.beautyCharmId = (msg.targetId && boundRoom.players.some(x => x.id === msg.targetId && x.alive)) ? msg.targetId : null;
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_piper' && p.role === 'piper') {
          const ids = Array.isArray(msg.targetIds) ? msg.targetIds.filter(Boolean).slice(0, 2) : [];
          boundRoom.charmedIds = Array.from(new Set([...(boundRoom.charmedIds || []), ...ids]));
          const names = boundRoom.charmedIds.map(id => {
            const pl = boundRoom.players.find(x => x.id === id);
            return pl ? `${boundRoom.players.indexOf(pl) + 1}號` : '';
          }).filter(Boolean).join('、');
          ids.forEach(id => {
            const pl = boundRoom.players.find(x => x.id === id);
            if (pl && pl.ws) safeSend(pl.ws, { type: 'notice', message: `🪈 你已被吹笛者魅惑！目前被魅惑名單：${names}` });
          });
          boundRoom.night.submitted[p.id] = true;
          if (checkSideKillWin(boundRoom)) return broadcastRoom(boundRoom);
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_cupid' && p.role === 'cupid') {
          const ids = Array.isArray(msg.targetIds) ? msg.targetIds.filter(Boolean).slice(0, 2) : [];
          if (ids.length === 2 && ids[0] !== ids[1]) {
            boundRoom.lovers = ids;
            const p1 = boundRoom.players.find(x => x.id === ids[0]);
            const p2 = boundRoom.players.find(x => x.id === ids[1]);
            if (p1 && p2) {
              const s1 = boundRoom.players.indexOf(p1) + 1;
              const s2 = boundRoom.players.indexOf(p2) + 1;
              if (p1.ws) safeSend(p1.ws, { type: 'notice', message: `💘 丘比特已將你與 ${s2}號 ${p2.name} 綁定為情侶！` });
              if (p2.ws) safeSend(p2.ws, { type: 'notice', message: `💘 丘比特已將你與 ${s1}號 ${p1.name} 綁定為情侶！` });
            }
          }
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_wild' && p.role === 'wild_child') {
          boundRoom.wildChildIdolId = (msg.targetId && boundRoom.players.some(x => x.id === msg.targetId && x.alive)) ? msg.targetId : null;
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_magician' && p.role === 'magician') {
          const ids = Array.isArray(msg.targetIds) ? msg.targetIds.filter(Boolean).slice(0, 2) : [];
          if (!Array.isArray(boundRoom.magicianSwappedIds)) boundRoom.magicianSwappedIds = [];
          if (ids.length === 2 && ids[0] !== ids[1]) {
            if (ids.some(id => boundRoom.magicianSwappedIds.includes(id))) {
              return safeSend(ws, { type: 'error', message: '魔術師不可重複交換已被交換過的玩家號碼！' });
            }
            boundRoom.night.magicianSwap = ids;
            boundRoom.magicianSwappedIds.push(...ids);
          } else {
            boundRoom.night.magicianSwap = null;
          }
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_dreamer' && p.role === 'dreamer') {
          boundRoom.night.dreamerTargetId = (msg.targetId && boundRoom.players.some(x => x.id === msg.targetId && x.alive)) ? msg.targetId : null;
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_demon' && p.role === 'demon_hunter') {
          const dt = (msg.targetId && msg.targetId !== 'skip') ? boundRoom.players.find(x => x.id === msg.targetId && x.alive) : null;
          boundRoom.night.demonHuntTargetId = dt ? dt.id : null;
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_crow' && p.role === 'crow') {
          boundRoom.night.crowTargetId = (msg.targetId && boundRoom.players.some(x => x.id === msg.targetId && x.alive)) ? msg.targetId : null;
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_fortune' && p.role === 'fortune_teller') {
          boundRoom.fortuneUsed = true;
          const aliveIds = boundRoom.players.filter(x => x.alive).map(x => x.id);
          const idx = aliveIds.indexOf(msg.targetId);
          if (idx >= 0) {
            boundRoom.night.fortuneIds = Array.from(new Set([
              aliveIds[(idx - 1 + aliveIds.length) % aliveIds.length],
              aliveIds[idx],
              aliveIds[(idx + 1) % aliveIds.length]
            ]));
          }
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_guard' && p.role === 'guard') {
          if (msg.targetId === boundRoom.lastGuardTargetId) {
            return safeSend(ws, { type: 'error', message: '守衛不可連續兩晚守護同一位玩家！' });
          }
          boundRoom.night.guardTargetId = (msg.targetId && boundRoom.players.some(x => x.id === msg.targetId && x.alive)) ? msg.targetId : null;
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_wolf' && getNightActorsNeeded(boundRoom).wolves.some(w => w.id === p.id)) {
          if (p.role === 'wolf_beauty' && msg.targetId === p.id) {
            safeSend(ws, { type: 'notice', message: '狼美人不可自刀，已視為空刀。' });
            boundRoom.night.wolfVotes[p.id] = 'skip';
            advanceAutoNightIfReady(boundRoom);
            return broadcastRoom(boundRoom);
          }
          const wt = msg.targetId && msg.targetId !== 'skip' ? boundRoom.players.find(x => x.id === msg.targetId && x.alive) : null;
          boundRoom.night.wolfVotes[p.id] = wt ? wt.id : 'skip';
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_witch' && p.role === 'witch') {
          if (msg.action === 'save' && !boundRoom.antidoteUsed) {
            boundRoom.antidoteUsed = true; boundRoom.night.witchSaved = true;
          } else if (msg.action === 'poison' && !boundRoom.poisonUsed && msg.targetId) {
            const wt = boundRoom.players.find(x => x.id === msg.targetId && x.alive);
            if (wt) { boundRoom.poisonUsed = true; boundRoom.night.witchPoisonId = wt.id; }
          }
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_seer' && (p.role === 'seer' || p.role === 'psychic')) {
          boundRoom.night.seerResultById = boundRoom.night.seerResultById || {};
          if (msg.action === 'seer_ack') {
            boundRoom.night.submitted[p.id] = true;
            advanceAutoNightIfReady(boundRoom);
            return broadcastRoom(boundRoom);
          }
          if (boundRoom.night.seerResultById[p.id]) {
            return broadcastRoom(boundRoom);
          }
          if (boundRoom.players.some(x => x.id === msg.targetId && x.role === 'evil_knight') && !boundRoom.evilKnightCounterUsed) { boundRoom.evilKnightCounterUsed = true; boundRoom.night.evilKnightSeerVictimId = p.id; }
          const t = boundRoom.players.find(x => x.id === msg.targetId);
          if (t) {
            const seat = boundRoom.players.indexOf(t) + 1;
            const isWolf = WOLF_ROLES.has(t.role) && t.role !== 'hidden_wolf';
            const resText = p.role === 'psychic'
              ? `${seat}號 ${t.name} 的身分是【${ROLE_NAMES[t.role] || t.role}】`
              : `${seat}號 ${t.name} 是【${isWolf ? '狼人' : '好人'}】`;
            p.seerResults.push(resText);
            boundRoom.night.seerResultById[p.id] = { text: resText, isWolf };
            clearPhaseTimer(boundRoom);
            const ackSec = 10;
            boundRoom.phaseEndsAt = Date.now() + ackSec * 1000;
            const seerId = p.id;
            boundRoom.phaseTimerId = setTimeout(() => {
              boundRoom.phaseTimerId = null;
              if (boundRoom.status !== 'playing' || boundRoom.autoPhase !== 'night_seer') return;
              boundRoom.night.submitted[seerId] = true;
              advanceAutoNightIfReady(boundRoom);
              broadcastRoom(boundRoom);
            }, ackSec * 1000);
            return broadcastRoom(boundRoom);
          }
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_silence' && p.role === 'elder_silence') {
          if (msg.targetId && msg.targetId === boundRoom.lastSilencedId) {
            return safeSend(ws, { type: 'error', message: '禁言長老不可連續兩晚禁言同一位玩家！' });
          }
          boundRoom.night.silencedId = (msg.targetId && boundRoom.players.some(x => x.id === msg.targetId && x.alive)) ? msg.targetId : null;
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'day_speak' && msg.action === 'end_speech' && boundRoom.currentSpeakerId === p.id) {
          addRoomLog(boundRoom, `✅ ${boundRoom.players.indexOf(p) + 1}號 ${p.name} 結束發言。`);
          nextSpeakerOrVote(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'day_speak' && msg.action === 'knight_duel' && p.role === 'knight' && !boundRoom.knightUsed && !boundRoom.godsDisabled) {
          const t = boundRoom.players.find(x => x.id === msg.targetId && x.alive && x.id !== p.id);
          if (!t) return;
          boundRoom.knightUsed = true;
          clearPhaseTimer(boundRoom);
          const kSeat = boundRoom.players.indexOf(p) + 1;
          const tSeat = boundRoom.players.indexOf(t) + 1;
          if (isEffectiveWolf(boundRoom, t)) {
            t.alive = false;
            addRoomLog(boundRoom, `⚔️ 騎士 ${kSeat}號 翻牌決鬥 ${tSeat}號 ${t.name}！對方是【狼人】，直接出局並進入夜晚！`);
            applyDeathEffects(boundRoom, t, [], 'duel');
            if (checkSideKillWin(boundRoom)) return broadcastRoom(boundRoom);
            maybeStartSheriffTransfer(boundRoom, [t.id], () => { boundRoom.round += 1; enterAutoNight(boundRoom); });
          } else {
            p.alive = false;
            addRoomLog(boundRoom, `⚔️ 騎士 ${kSeat}號 翻牌決鬥 ${tSeat}號 ${t.name}！對方是【好人】，騎士以死謝罪，白天繼續！`);
            applyDeathEffects(boundRoom, p, [], 'duel');
            if (checkSideKillWin(boundRoom)) return broadcastRoom(boundRoom);
            maybeStartSheriffTransfer(boundRoom, [p.id], () => {
              if (boundRoom.currentSpeakerId === p.id) nextSpeakerOrVote(boundRoom);
            });
          }
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'day_speak' && msg.action === 'wolf_self_destruct' && isEffectiveWolf(boundRoom, p) && !['wolf_beauty', 'hidden_wolf', 'evil_knight', 'gargoyle'].includes(p.role)) {
          clearPhaseTimer(boundRoom);
          p.alive = false;
          const seat = boundRoom.players.indexOf(p) + 1;
          let extraLog = '';
          if (p.role === 'white_wolf_king' && msg.targetId) {
            const wt = boundRoom.players.find(x => x.id === msg.targetId && x.alive && x.id !== p.id);
            if (wt) {
              wt.alive = false;
              applyDeathEffects(boundRoom, wt, [], 'white_wolf_king_shot');
              extraLog = ` 並帶走了 ${boundRoom.players.indexOf(wt) + 1}號 ${wt.name}！`;
            }
          }
          addRoomLog(boundRoom, `💥 ${seat}號 ${p.name} 選擇【${p.role === 'white_wolf_king' ? '白狼王自爆' : '狼人自爆'}】！${extraLog}直接跳過剩餘發言與投票，發表遺言後進入夜晚。`);
          applyDeathEffects(boundRoom, p, [], 'self_destruct');
          if (checkSideKillWin(boundRoom)) return broadcastRoom(boundRoom);
          maybeStartSheriffTransfer(boundRoom, [p.id], () => startLastWordsQueue(boundRoom, [p.id], 'night', '自爆遺言'));
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'day_vote') {
          if (p.role === 'idiot' && p.idiotRevealed) return;
          if (boundRoom.pkCandidates && boundRoom.pkCandidates.includes(p.id)) return;
          boundRoom.votes[p.id] = msg.targetId || 'abstain';
          const eligibleCount = getEligibleVoters(boundRoom).length;
          if (Object.keys(boundRoom.votes).length >= eligibleCount) {
            addRoomLog(boundRoom, '✅ 所有玩家投票完成，提前結束並結算！');
            resolveAutoVotes(boundRoom);
          }
          return broadcastRoom(boundRoom);
        }
        break;
      }

      case 'owner_force_next': {
        if (!boundRoom || boundRoom.status !== 'playing') return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && (!me || !me.isOwner)) return;
        if ((boundRoom.autoPhase === 'transition_pause' || boundRoom.autoPhase === 'night_gap') && typeof boundRoom._pendingTransitionFn === 'function') {
          const fn = boundRoom._pendingTransitionFn;
          clearPhaseTimer(boundRoom);
          fn();
        }
        else if (boundRoom.autoPhase === 'sheriff_signup') finishSheriffSignup(boundRoom);
        else if (boundRoom.autoPhase === 'sheriff_speech') { boundRoom.sheriffSpeakerIdx += 1; advanceSheriffSpeaker(boundRoom); }
        else if (boundRoom.autoPhase === 'sheriff_vote') resolveSheriffVote(boundRoom);
        else if (boundRoom.autoPhase === 'sheriff_order') { boundRoom.sheriffSpeakOrder = 'normal'; boundRoom.currentSpeakerId = null; startSequentialSpeech(boundRoom); }
        else if (boundRoom.autoPhase === 'sheriff_transfer') finishSheriffTransfer(boundRoom, null);
        else if (boundRoom.autoPhase === 'role_reveal') { boundRoom.roleReadyIds = []; enterAutoNight(boundRoom); }
        else if (boundRoom.autoPhase === 'last_words') nextLastWordsOrContinue(boundRoom);
        else if (boundRoom.autoPhase === 'day_speak') nextSpeakerOrVote(boundRoom);
        else if (boundRoom.autoPhase === 'day_vote') resolveAutoVotes(boundRoom);
        else if (boundRoom.autoPhase === 'hunter_shot') nextHunterShooter(boundRoom);
        else {
          const { thieves, ft, cupids, wilds, magicians, guards, dreamers, wolves, beauties, witches, seers, demons, silencers, crows, pipers } = getNightActorsNeeded(boundRoom);
          if (boundRoom.autoPhase === 'night_thief') thieves.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_beauty') beauties.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_piper') pipers.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_cupid') cupids.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_wild') wilds.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_magician') magicians.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_dreamer') dreamers.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_demon') demons.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_crow') crows.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_fortune') ft.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_guard') guards.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_wolf') wolves.forEach(x => { if (!boundRoom.night.wolfVotes[x.id]) boundRoom.night.wolfVotes[x.id] = 'skip'; });
          if (boundRoom.autoPhase === 'night_witch') witches.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_seer') seers.forEach(x => boundRoom.night.submitted[x.id] = true);
          if (boundRoom.autoPhase === 'night_silence') silencers.forEach(x => boundRoom.night.submitted[x.id] = true);
          advanceAutoNightIfReady(boundRoom);
        }
        broadcastRoom(boundRoom);
        break;
      }

      case 'toggle_alive': {
        if (!boundRoom || !boundIsHost) return;
        const target = boundRoom.players.find(p => p.id === msg.playerId);
        if (target) { target.alive = !target.alive; broadcastRoom(boundRoom); }
        break;
      }

      case 'kick_player': {
        if (!boundRoom || boundRoom.status !== 'lobby') return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;
        const idx = boundRoom.players.findIndex(p => p.id === msg.playerId && !p.isOwner);
        if (idx >= 0) {
          const [removed] = boundRoom.players.splice(idx, 1);
          if (removed.ws) {
            safeSend(removed.ws, { type: 'room_not_found', message: '你已被移出房間。' });
            removed.ws = null;
          }
          broadcastRoom(boundRoom);
        }
        break;
      }

      case 'host_toggle_reveal': {
        if (!boundRoom || !boundIsHost) return;
        boundRoom.showAllToHost = !boundRoom.showAllToHost;
        broadcastRoom(boundRoom);
        break;
      }

      case 'host_toggle_potion': {
        if (!boundRoom || !boundIsHost) return;
        if (msg.potion === 'antidote') boundRoom.antidoteUsed = !boundRoom.antidoteUsed;
        if (msg.potion === 'poison') boundRoom.poisonUsed = !boundRoom.poisonUsed;
        broadcastRoom(boundRoom);
        break;
      }

      case 'host_set_phase': {
        if (!boundRoom || !boundIsHost) return;
        boundRoom.phaseLabel = sanitizeName(msg.label, '進行中');
        broadcastRoom(boundRoom);
        break;
      }

      case 'end_reveal': {
        if (!boundRoom) return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;
        finishGame(boundRoom, '主持人／房主已結束本局並揭曉全員身分。', '本局結束・全員揭曉');
        broadcastRoom(boundRoom);
        break;
      }

      case 'quick_restart': {
        if (!boundRoom || boundRoom.status !== 'ended') return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;
        const deck = [];
        for (const role of ROLE_IDS) {
          const cnt = boundRoom.counts[role] || 0;
          for (let i = 0; i < cnt; i++) deck.push(role);
        }
        const hasThief = deck.includes('thief');
        const expectedDeckLen = hasThief ? boundRoom.players.length + 2 : boundRoom.players.length;
        if (boundRoom.players.length < 4 || deck.length !== expectedDeckLen) {
          return safeSend(ws, { type: 'error', message: '人數或角色卡已變動，請先返回大廳調整。' });
        }
        clearPhaseTimer(boundRoom);
        let shuffled = shuffle(deck);
        if (boundRoom.debugUnlocked && boundRoom.debugOwnerRole && !boundRoom.withHost) {
          const ownerIdx = boundRoom.players.findIndex(p => p.isOwner);
          const roleIdx = shuffled.indexOf(boundRoom.debugOwnerRole);
          if (ownerIdx >= 0 && roleIdx >= 0) {
            const tmp = shuffled[ownerIdx]; shuffled[ownerIdx] = shuffled[roleIdx]; shuffled[roleIdx] = tmp;
          }
        }
        boundRoom.thiefSpareCards = []; boundRoom.thiefPickedRole = null; boundRoom.thiefUnpickedRole = null;
        if (hasThief && shuffled.length === boundRoom.players.length + 2) {
          const ti = shuffled.indexOf('thief');
          if (ti >= boundRoom.players.length) {
            [shuffled[0], shuffled[ti]] = [shuffled[ti], shuffled[0]];
          }
          boundRoom.thiefSpareCards = shuffled.slice(boundRoom.players.length, boundRoom.players.length + 2);
        }
        boundRoom.players.forEach((p, idx) => {
          p.role = shuffled[idx]; p.alive = true; p.idiotRevealed = false; p.loverDiedNoSkill = false; p.seerResults = [];
          p.elderLives = p.role === 'elder' ? 2 : 1; p.spectatorOn = false;
        });
        boundRoom.status = 'playing';
        boundRoom.round = 1;
        boundRoom.showAllToHost = boundRoom.withHost;
        boundRoom.antidoteUsed = false;
        boundRoom.poisonUsed = false;
        boundRoom.lastGuardTargetId = null;
        boundRoom.lastExiledPlayer = null;
        boundRoom.lovers = null; boundRoom.wildChildIdolId = null; boundRoom.wildChildTurned = false;
        boundRoom.prevDreamerTargetId = null; boundRoom.lastDreamerTargetId = null;
        boundRoom.crowCursedId = null; boundRoom.knightUsed = false; boundRoom.godsDisabled = false;
        boundRoom.charmedIds = []; boundRoom.logs = []; boundRoom.wolfChat = [];
        boundRoom.sheriffId = null; boundRoom.sheriffLost = false; boundRoom.sheriffDone = false;
        boundRoom.sheriffCandidates = []; boundRoom.sheriffSignupDone = []; boundRoom.sheriffVotes = {};
        boundRoom.sheriffPkCandidates = null; boundRoom.sheriffSpeakerIdx = 0; boundRoom.sheriffSpeakOrder = 'normal'; boundRoom._afterSheriffTransfer = null; boundRoom._shotFromNight = false; boundRoom.lastSilencedId = null; boundRoom.magicianSwappedIds = []; boundRoom.fortuneUsed = false; boundRoom.evilKnightCounterUsed = false;
        boundRoom.lastWordsQueue = []; boundRoom.lastWordsIdx = 0; boundRoom.lastWordsAfter = null;
        boundRoom.lastAnnouncement = null;
        boundRoom.pendingLastWordIds = []; boundRoom.allowLastWordsForShot = false;
        resetNightData(boundRoom);
        startRoleReveal(boundRoom);
        broadcastRoom(boundRoom);
        break;
      }

      case 'toggle_spectator': {
        if (!boundRoom || boundRoom.status !== 'playing') return;
        const p = boundRoom.players.find(x => x.id === boundPlayerId);
        if (!p || p.alive) return;
        if (boundRoom.autoPhase === 'hunter_shot' && boundRoom.activeShooter === p.id) {
          return safeSend(ws, { type: 'error', message: '請先完成開槍後再開啟觀戰模式！' });
        }
        if (boundRoom.autoPhase === 'last_words' && boundRoom.currentSpeakerId === p.id) {
          return safeSend(ws, { type: 'error', message: '請先結束遺言後再開啟觀戰模式！' });
        }
        p.spectatorOn = !p.spectatorOn;
        broadcastRoom(boundRoom);
        break;
      }

      case 'reset_lobby': {
        if (!boundRoom) return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;
        clearPhaseTimer(boundRoom);
        boundRoom.status = 'lobby';
        boundRoom.autoPhase = 'lobby';
        boundRoom.round = 1;
        boundRoom.phaseLabel = '等待玩家加入';
        boundRoom.showAllToHost = false;
        boundRoom.antidoteUsed = false;
        boundRoom.poisonUsed = false;
        boundRoom.lastGuardTargetId = null;
        boundRoom.lastExiledPlayer = null;
        boundRoom.lovers = null; boundRoom.wildChildIdolId = null; boundRoom.wildChildTurned = false; boundRoom.prevDreamerTargetId = null; boundRoom.lastDreamerTargetId = null; boundRoom.crowCursedId = null; boundRoom.knightUsed = false; boundRoom.godsDisabled = false; boundRoom.charmedIds = []; boundRoom.thiefSpareCards = []; boundRoom.thiefPickedRole = null; boundRoom.thiefUnpickedRole = null;
        boundRoom.sheriffId = null; boundRoom.sheriffLost = false; boundRoom.sheriffDone = false;
        boundRoom.sheriffCandidates = []; boundRoom.sheriffSignupDone = []; boundRoom.sheriffVotes = {};
        boundRoom.sheriffPkCandidates = null; boundRoom.sheriffSpeakerIdx = 0; boundRoom.sheriffSpeakOrder = 'normal'; boundRoom._afterSheriffTransfer = null; boundRoom._shotFromNight = false; boundRoom.lastSilencedId = null; boundRoom.magicianSwappedIds = []; boundRoom.fortuneUsed = false; boundRoom.evilKnightCounterUsed = false;
        boundRoom.lastAnnouncement = null;
        boundRoom.logs = [];
        resetNightData(boundRoom);
        boundRoom.players.forEach(p => { p.role = null; p.alive = true; p.idiotRevealed = false; p.loverDiedNoSkill = false; p.spectatorOn = false; p.seerResults = []; });
        broadcastRoom(boundRoom);
        break;
      }
    }
  });

  ws.on('close', () => {
    if (!boundRoom) return;
    if (boundIsHost && boundRoom.host && boundRoom.host.ws === ws) boundRoom.host.ws = null;
    else if (boundPlayerId) {
      const p = boundRoom.players.find(item => item.id === boundPlayerId);
      if (p && p.ws === ws) p.ws = null;
    }
    boundRoom.updatedAt = Date.now();
    const anyConnected = (boundRoom.host && boundRoom.host.ws && boundRoom.host.ws.readyState === WebSocket.OPEN)
      || boundRoom.players.some(p => p.ws && p.ws.readyState === WebSocket.OPEN);
    if (anyConnected) broadcastRoom(boundRoom);
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.updatedAt > ROOM_TTL_MS) { clearPhaseTimer(room); rooms.delete(code); }
  }
}, 1000 * 60 * 15);

function getLanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🌙 暗月村・狼人殺多房間伺服器已啟動！`);
  console.log(`   本機網址：http://localhost:${PORT}`);
  const ips = getLanAddresses();
  if (ips.length) {
    console.log(`   區網手機連線網址（同一個 Wi-Fi 下打開）：`);
    ips.forEach(ip => console.log(`   → http://${ip}:${PORT}`));
  }
  console.log('');
});
