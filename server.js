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

const ROLE_IDS = [
  'werewolf', 'wolf_king', 'white_wolf_king', 'wolf_beauty', 'hidden_wolf', 'evil_knight', 'gargoyle',
  'seer', 'witch', 'hunter', 'guard', 'idiot', 'knight', 'psychic', 'dreamer', 'gravekeeper', 'crow', 'magician',
  'fortune_teller', 'bear_tamer', 'elder_silence', 'demon_hunter',
  'villager', 'elder',
  'cupid', 'thief', 'wild_child', 'piper'
];

const WOLF_ROLES = new Set([
  'werewolf', 'wolf_king', 'white_wolf_king', 'wolf_beauty', 'hidden_wolf', 'evil_knight', 'gargoyle'
]);

const VILLAGER_ROLES = new Set(['villager', 'elder']);
const THIRD_ROLES = new Set(['cupid', 'thief', 'wild_child', 'piper']);

const ROLE_NAMES = {
  werewolf: '狼人', wolf_king: '狼王', white_wolf_king: '白狼王', wolf_beauty: '狼美人',
  hidden_wolf: '隱狼', evil_knight: '惡靈騎士', gargoyle: '石像鬼',
  seer: '預言家', witch: '女巫', hunter: '獵人', guard: '守衛', idiot: '白癡',
  knight: '騎士', psychic: '通靈師', dreamer: '攝夢人', gravekeeper: '守墓人',
  crow: '烏鴉', magician: '魔術師', fortune_teller: '占卜師', bear_tamer: '訓熊師',
  elder_silence: '禁言長老', demon_hunter: '獵魔人',
  villager: '平民', elder: '老人',
  cupid: '丘比特', thief: '盜賊', wild_child: '野孩子', piper: '吹笛者'
};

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
  return crypto.randomBytes(3).toString('hex').toUpperCase();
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

function defaultCounts(n) {
  const counts = Object.fromEntries(ROLE_IDS.map(k => [k, 0]));
  const total = Math.max(4, Math.min(24, Math.round(Number(n) || 6)));
  const wolves = total <= 6 ? (total <= 5 ? 1 : 2) : Math.max(2, Math.floor(total / 3));
  if (total >= 12) {
    counts.wolf_king = 1;
    counts.werewolf = Math.max(1, wolves - 1);
  } else {
    counts.werewolf = wolves;
  }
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
  const s = String(raw || '').trim().slice(0, 14);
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

function clearPhaseTimer(room) {
  if (room.phaseTimerId) {
    clearTimeout(room.phaseTimerId);
    room.phaseTimerId = null;
  }
  room.phaseEndsAt = null;
}

function resetNightData(room) {
  room.night = {
    wolfVotes: {},
    wolfTargetId: null,
    fortuneIds: null,     // array of 3 allowed playerIds if fortune_teller acted
    guardTargetId: null,
    witchSaved: false,
    witchPoisonId: null,
    silencedId: null,
    submitted: {}
  };
  room.votes = {};
  room.pkCandidates = null;
  room.speakerQueue = [];
  room.speakerIdx = 0;
  room.currentSpeakerId = null;
}

function addRoomLog(room, text) {
  room.logs.push({ text, ts: Date.now() });
  if (room.logs.length > 80) room.logs.shift();
}

function getAliveByRole(room, roleFn) {
  return room.players.filter(p => p.alive && roleFn(p));
}

// Side-kill (屠邊) win check
function checkSideKillWin(room) {
  const aliveWolves = getAliveByRole(room, p => WOLF_ROLES.has(p.role));
  const aliveGods = getAliveByRole(room, p => isGodRole(p.role));
  const aliveVillagers = getAliveByRole(room, p => VILLAGER_ROLES.has(p.role));

  if (aliveWolves.length === 0) {
    finishGame(room, '🎉 所有狼人陣營角色已出局，好人陣營獲勝！', '好人陣營獲勝！全員揭曉');
    return true;
  }
  if (aliveGods.length === 0) {
    finishGame(room, '🐺 所有神職角色已出局（屠神），狼人陣營獲勝！', '狼人陣營獲勝！全員揭曉');
    return true;
  }
  if (aliveVillagers.length === 0) {
    finishGame(room, '🐺 所有平民角色已出局（屠民），狼人陣營獲勝！', '狼人陣營獲勝！全員揭曉');
    return true;
  }
  return false;
}

function finishGame(room, logText, label) {
  clearPhaseTimer(room);
  room.status = 'ended';
  room.autoPhase = 'ended';
  room.currentSpeakerId = null;
  room.phaseLabel = label;
  addRoomLog(room, logText);
}

function getNightActorsNeeded(room) {
  const ft = getAliveByRole(room, p => p.role === 'fortune_teller');
  const guards = getAliveByRole(room, p => p.role === 'guard');
  const activeWolfMates = getAliveByRole(room, p => WOLF_ROLES.has(p.role) && p.role !== 'hidden_wolf' && p.role !== 'gargoyle');
  const wolves = activeWolfMates.length ? activeWolfMates : getAliveByRole(room, p => WOLF_ROLES.has(p.role));
  const witches = getAliveByRole(room, p => p.role === 'witch');
  const seers = getAliveByRole(room, p => p.role === 'seer' || p.role === 'psychic');
  const silencers = getAliveByRole(room, p => p.role === 'elder_silence');
  return { ft, guards, wolves, witches, seers, silencers };
}

function getNextNightPhase(room, afterPhase) {
  const { ft, guards, wolves, witches, seers, silencers } = getNightActorsNeeded(room);
  const order = [
    { key: 'night_fortune', ready: ft.length > 0, label: `第 ${room.round} 夜・占卜師行動中` },
    { key: 'night_guard', ready: guards.length > 0, label: `第 ${room.round} 夜・守衛守護中` },
    { key: 'night_wolf', ready: wolves.length > 0, label: `第 ${room.round} 夜・狼人襲擊中` },
    { key: 'night_witch', ready: witches.length > 0, label: `第 ${room.round} 夜・女巫用藥中` },
    { key: 'night_seer', ready: seers.length > 0, label: `第 ${room.round} 夜・預言家查驗中` },
    { key: 'night_silence', ready: silencers.length > 0, label: `第 ${room.round} 夜・禁言長老行動中` }
  ];
  const startIdx = afterPhase ? order.findIndex(o => o.key === afterPhase) + 1 : 0;
  for (let i = Math.max(0, startIdx); i < order.length; i++) {
    if (order[i].ready) return order[i];
  }
  return null;
}

function enterAutoNight(room) {
  clearPhaseTimer(room);
  resetNightData(room);
  const next = getNextNightPhase(room, null);
  if (next) {
    room.autoPhase = next.key;
    room.phaseLabel = next.label;
    addRoomLog(room, `🌙 進入第 ${room.round} 夜，天黑請閉眼。`);
  } else {
    resolveAutoDawn(room);
  }
}

function advanceAutoNightIfReady(room) {
  if (room.withHost || room.status !== 'playing') return;
  const { ft, guards, wolves, witches, seers, silencers } = getNightActorsNeeded(room);

  const isDone = () => {
    if (room.autoPhase === 'night_fortune') return ft.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_guard') return guards.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_wolf') {
      const done = wolves.every(w => Boolean(room.night.wolfVotes[w.id]));
      if (done) {
        const tally = {};
        Object.values(room.night.wolfVotes).forEach(tid => {
          if (tid && tid !== 'skip') tally[tid] = (tally[tid] || 0) + 1;
        });
        let best = null, maxC = 0;
        for (const [tid, c] of Object.entries(tally)) {
          if (c > maxC) { maxC = c; best = tid; }
        }
        room.night.wolfTargetId = best;
      }
      return done;
    }
    if (room.autoPhase === 'night_witch') return witches.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_seer') return seers.every(p => room.night.submitted[p.id]);
    if (room.autoPhase === 'night_silence') return silencers.every(p => room.night.submitted[p.id]);
    return true;
  };

  if (!isDone()) return;
  const next = getNextNightPhase(room, room.autoPhase);
  if (next) {
    room.autoPhase = next.key;
    room.phaseLabel = next.label;
  } else {
    resolveAutoDawn(room);
  }
}

function resolveAutoDawn(room) {
  clearPhaseTimer(room);
  const deaths = [];
  const wolfVictim = room.night.wolfTargetId ? room.players.find(p => p.id === room.night.wolfTargetId) : null;

  // 1) Resolve WOLF KILL first (狼刀在先！)
  if (wolfVictim && wolfVictim.alive) {
    const guarded = room.night.guardTargetId === wolfVictim.id;
    const saved = room.night.witchSaved;
    if (!guarded && !saved) {
      wolfVictim.alive = false;
      deaths.push(wolfVictim);
      // 狼刀在先: check if wolf already wiped out all gods or all villagers BEFORE witch poison kills the wolf
      const aliveGodsAfterWolf = getAliveByRole(room, p => isGodRole(p.role));
      const aliveVillagersAfterWolf = getAliveByRole(room, p => VILLAGER_ROLES.has(p.role));
      if (aliveGodsAfterWolf.length === 0 || aliveVillagersAfterWolf.length === 0) {
        const reason = aliveGodsAfterWolf.length === 0 ? '屠神' : '屠民';
        addRoomLog(room, `☀️ 第 ${room.round} 天天亮：昨夜 ${room.players.indexOf(wolfVictim) + 1}號 ${wolfVictim.name} 出局。`);
        finishGame(room, `🐺 狼刀在先！狼人已達成${reason}條件，狼人陣營獲勝！`, '狼人陣營獲勝！全員揭曉');
        return;
      }
    }
  }

  // 2) Resolve WITCH POISON
  if (room.night.witchPoisonId) {
    const pp = room.players.find(p => p.id === room.night.witchPoisonId);
    if (pp && pp.alive) {
      pp.alive = false;
      deaths.push(pp);
    }
  }

  if (deaths.length === 0) {
    addRoomLog(room, `☀️ 第 ${room.round} 天天亮：昨夜是【平安夜】，無人死亡。`);
  } else {
    const labels = deaths.map(p => `${room.players.indexOf(p) + 1}號 ${p.name}`).join('、');
    const lastWordNote = room.round === 1 ? '（第一夜出局者可留遺言）' : '（第二夜起出局無遺言）';
    addRoomLog(room, `☀️ 第 ${room.round} 天天亮：昨夜出局玩家為【${labels}】${lastWordNote}。`);
  }

  if (room.night.silencedId) {
    const sp = room.players.find(p => p.id === room.night.silencedId);
    if (sp && sp.alive) {
      addRoomLog(room, `🤫 禁言長老宣告：${room.players.indexOf(sp) + 1}號 ${sp.name} 本日被禁言。`);
    }
  }

  if (checkSideKillWin(room)) return;

  // Start individual sequential speech (NO free discussion phase!)
  startSequentialSpeech(room);
}

function startSequentialSpeech(room) {
  clearPhaseTimer(room);
  const aliveQueue = room.players.filter(p => p.alive).map(p => p.id);
  if (!aliveQueue.length) {
    enterAutoVote(room, null);
    return;
  }
  room.speakerQueue = aliveQueue;
  room.speakerIdx = 0;
  advanceToCurrentSpeaker(room);
}

function advanceToCurrentSpeaker(room) {
  clearPhaseTimer(room);
  // Skip dead players if any
  while (room.speakerIdx < room.speakerQueue.length) {
    const sp = room.players.find(p => p.id === room.speakerQueue[room.speakerIdx]);
    if (sp && sp.alive) {
      const seat = room.players.indexOf(sp) + 1;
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
      return;
    }
    room.speakerIdx += 1;
  }
  // All speakers done -> go straight to Vote!
  enterAutoVote(room, null);
}

function nextSpeakerOrVote(room) {
  clearPhaseTimer(room);
  room.speakerIdx += 1;
  if (room.speakerIdx < room.speakerQueue.length) {
    advanceToCurrentSpeaker(room);
  } else {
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
    ? `第 ${room.round} 天・PK 重新投票（${room.voteDurationSec}秒）`
    : `第 ${room.round} 天・放逐投票（${room.voteDurationSec}秒）`;
  room.phaseEndsAt = Date.now() + room.voteDurationSec * 1000;

  if (room.pkCandidates) {
    const names = room.pkCandidates.map(id => {
      const p = room.players.find(x => x.id === id);
      return p ? `${room.players.indexOf(p) + 1}號 ${p.name}` : '';
    }).filter(Boolean).join(' vs ');
    addRoomLog(room, `⚖️ 平票 PK！由 ${names} 進行重新投票（平票者不可投票），限時 ${room.voteDurationSec} 秒。`);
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
}

function getEligibleVoters(room) {
  return room.players.filter(p => {
    if (!p.alive) return false;
    if (room.pkCandidates && room.pkCandidates.includes(p.id)) return false;
    return true;
  });
}

function resolveAutoVotes(room) {
  clearPhaseTimer(room);
  const voters = getEligibleVoters(room);
  const tally = {};
  const details = [];

  for (const p of voters) {
    const seat = room.players.indexOf(p) + 1;
    const tid = room.votes[p.id];
    if (tid && tid !== 'abstain') {
      const target = room.players.find(x => x.id === tid);
      if (target) {
        tally[tid] = (tally[tid] || 0) + 1;
        details.push(`${seat}號→${room.players.indexOf(target) + 1}號`);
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

  // Tie handling: 1st tie -> PK vote; 2nd tie -> 平安日
  if (leaders.length > 1 && maxVotes > 0 && !room.pkCandidates) {
    enterAutoVote(room, leaders);
    return;
  }

  if (leaders.length !== 1 || maxVotes === 0) {
    addRoomLog(room, '⚖️ 平票或無人得票，本日無人被放逐，進入夜晚。');
  } else {
    const exiled = room.players.find(p => p.id === leaders[0]);
    if (exiled) {
      exiled.alive = false;
      addRoomLog(room, `⚖️ 【${room.players.indexOf(exiled) + 1}號 ${exiled.name}】以 ${maxVotes} 票被放逐出局（可留最後遺言）！`);
    }
  }

  if (checkSideKillWin(room)) return;
  room.round += 1;
  enterAutoNight(room);
}

function buildActionPromptForPlayer(room, p) {
  if (room.withHost || room.status !== 'playing' || !p.alive) return null;

  if (room.autoPhase === 'night_fortune' && p.role === 'fortune_teller') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '占卜師行動完成，等待下一階段...' };
    return {
      kind: 'night_fortune',
      title: '占卜師指定',
      desc: '指定一名玩家，將綁定其左右相鄰共三人（狼人今晚只能殺此三人）：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((_, idx) => room.players[idx].alive)
    };
  }
  if (room.autoPhase === 'night_guard' && p.role === 'guard') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已守護完畢，等待下一階段...' };
    return {
      kind: 'night_guard',
      title: '守衛守護',
      desc: '請選擇今晚要守護的玩家（免受狼殺）：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((_, idx) => room.players[idx].alive)
    };
  }
  if (room.autoPhase === 'night_wolf' && WOLF_ROLES.has(p.role) && p.role !== 'hidden_wolf' && p.role !== 'gargoyle') {
    if (room.night.wolfVotes[p.id]) return { kind: 'waiting', text: '已送出襲擊目標，等待其他同伴...' };
    const allies = room.players
      .map((x, i) => ({ x, seat: i + 1 }))
      .filter(({ x }) => x.id !== p.id && WOLF_ROLES.has(x.role) && x.role !== 'hidden_wolf' && x.role !== 'gargoyle')
      .map(({ x, seat }) => `${seat}號 ${x.name}`);
    const allowed = room.night.fortuneIds;
    const targets = room.players
      .map((x, i) => ({ id: x.id, seat: i + 1, name: x.name }))
      .filter((t, idx) => room.players[idx].alive && (!allowed || allowed.includes(t.id)));
    return {
      kind: 'night_wolf',
      title: '狼人襲擊',
      desc: (allowed ? '【占卜師影響】今晚只能選擇綁定的三人之一！' : '') + (allies.length ? ` 你的同伴：${allies.join('、')}` : ''),
      targets
    };
  }
  if (room.autoPhase === 'night_witch' && p.role === 'witch') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '女巫行動完成，等待下一階段...' };
    const victim = room.night.wolfTargetId ? room.players.find(x => x.id === room.night.wolfTargetId) : null;
    const victimInfo = victim && victim.id !== p.id ? { id: victim.id, seat: room.players.indexOf(victim) + 1, name: victim.name } : null;
    return {
      kind: 'night_witch',
      title: '女巫用藥',
      desc: !room.antidoteUsed && victimInfo ? `今晚倒牌的是 ${victimInfo.seat}號 ${victimInfo.name}。` : (room.antidoteUsed ? '解藥已用完。' : '今晚無人倒牌或無法自救。'),
      canSave: !room.antidoteUsed && Boolean(victimInfo),
      canPoison: !room.poisonUsed,
      victim: victimInfo,
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== p.id)
    };
  }
  if (room.autoPhase === 'night_seer' && (p.role === 'seer' || p.role === 'psychic')) {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已查驗完畢，等待下一階段...' };
    return {
      kind: 'night_seer',
      title: p.role === 'psychic' ? '通靈師查驗' : '預言家查驗',
      desc: '請選擇一名玩家查驗身分（查驗隱狼顯示為好人）：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== p.id)
    };
  }
  if (room.autoPhase === 'night_silence' && p.role === 'elder_silence') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已禁言完畢，即將天亮...' };
    return {
      kind: 'night_silence',
      title: '禁言長老',
      desc: '請選擇一名玩家明日禁止發言：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((_, idx) => room.players[idx].alive)
    };
  }
  if (room.autoPhase === 'day_speak') {
    if (room.currentSpeakerId === p.id) {
      return {
        kind: 'day_speak_self',
        title: '輪到你發言（個人 60 秒）',
        desc: '發完言後請按下方按鈕提前結束，系統將立即輪到下一位玩家（全員結束後直接投票）。'
      };
    }
    const cur = room.players.find(x => x.id === room.currentSpeakerId);
    const curSeat = cur ? room.players.indexOf(cur) + 1 : '-';
    return {
      kind: 'waiting',
      text: `目前輪到 ${curSeat}號 ${cur ? cur.name : ''} 發言中（${room.speakerIdx + 1}/${room.speakerQueue.length}），請安靜聆聽。`
    };
  }
  if (room.autoPhase === 'day_vote') {
    if (room.pkCandidates && room.pkCandidates.includes(p.id)) {
      return { kind: 'waiting', text: '你是本輪 PK 平票玩家，本輪不可參與投票，請等待其他玩家表決。' };
    }
    if (room.votes[p.id]) {
      return { kind: 'waiting', text: '已投票，等待其他人完成表決（全員投完立即結算）。' };
    }
    const candidates = room.players
      .map((x, i) => ({ id: x.id, seat: i + 1, name: x.name }))
      .filter((t, idx) => room.players[idx].alive && t.id !== p.id && (!room.pkCandidates || room.pkCandidates.includes(t.id)));
    return {
      kind: 'day_vote',
      title: room.pkCandidates ? 'PK 重新投票' : '放逐投票（限時 120 秒）',
      desc: '請選擇要投票放逐的玩家，或選擇棄票：',
      targets: candidates
    };
  }
  return null;
}

function buildPublicRoomState(room, viewer) {
  const isHostViewer = viewer && viewer.isHost;
  const revealAll = (isHostViewer && room.withHost && room.showAllToHost) || room.status === 'ended';
  const eligible = room.autoPhase === 'day_vote' ? getEligibleVoters(room).length : 0;
  return {
    code: room.code,
    withHost: room.withHost,
    status: room.status,
    autoPhase: room.autoPhase,
    round: room.round,
    phaseLabel: room.phaseLabel,
    phaseEndsAt: room.phaseEndsAt,
    currentSpeakerId: room.currentSpeakerId,
    speechDurationSec: room.speechDurationSec,
    voteDurationSec: room.voteDurationSec,
    targetCount: room.targetCount,
    counts: room.counts,
    showAllToHost: room.showAllToHost,
    antidoteUsed: room.antidoteUsed,
    poisonUsed: room.poisonUsed,
    logs: room.logs,
    readyProgress: room.autoPhase === 'day_speak'
      ? { done: Math.min(room.speakerIdx + 1, room.speakerQueue.length), total: room.speakerQueue.length }
      : (room.autoPhase === 'day_vote'
        ? { done: Object.keys(room.votes).length, total: eligible }
        : null),
    players: room.players.map((p, idx) => ({
      id: p.id,
      seat: idx + 1,
      name: p.name,
      alive: p.alive,
      isOwner: Boolean(p.isOwner),
      isSpeaking: room.autoPhase === 'day_speak' && room.currentSpeakerId === p.id,
      connected: Boolean(p.ws && p.ws.readyState === WebSocket.OPEN),
      role: revealAll ? p.role : null
    })),
    activeRoleSet: (room.status === 'playing' && isHostViewer && room.withHost)
      ? Array.from(new Set(room.players.map(p => p.role).filter(Boolean)))
      : []
  };
}

function broadcastRoom(room) {
  room.updatedAt = Date.now();
  if (room.withHost && room.host && room.host.ws) {
    safeSend(room.host.ws, {
      type: 'room_state',
      isHost: true,
      isOwner: true,
      room: buildPublicRoomState(room, { isHost: true })
    });
  }
  for (const p of room.players) {
    if (p.ws) {
      safeSend(p.ws, {
        type: 'room_state',
        isHost: false,
        isOwner: Boolean(p.isOwner),
        me: {
          id: p.id,
          name: p.name,
          seat: room.players.indexOf(p) + 1,
          alive: p.alive,
          role: p.role,
          seerResults: p.seerResults || [],
          actionPrompt: buildActionPromptForPlayer(room, p)
        },
        room: buildPublicRoomState(room, { isHost: false })
      });
    }
  }
}

wss.on('connection', (ws) => {
  let boundRoom = null;
  let boundPlayerId = null;
  let boundIsHost = false;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); }
    catch { return safeSend(ws, { type: 'error', message: '無效的訊息格式' }); }

    switch (msg.type) {
      case 'create_room': {
        const code = generateRoomCode();
        const token = generateToken();
        const withHost = msg.withHost !== false;
        const targetCount = Math.max(4, Math.min(24, Math.floor(Number(msg.targetCount) || 6)));
        const ownerName = sanitizeName(msg.hostName, withHost ? '主持人' : '房主');
        const room = {
          code,
          withHost,
          status: 'lobby',
          autoPhase: 'lobby',
          round: 1,
          phaseLabel: '等待玩家加入',
          phaseEndsAt: null,
          phaseTimerId: null,
          currentSpeakerId: null,
          speakerQueue: [],
          speakerIdx: 0,
          speechDurationSec: sanitizeSeconds(msg.speechDurationSec, 60, 15, 300),
          voteDurationSec: sanitizeSeconds(msg.voteDurationSec, 120, 30, 300),
          targetCount,
          counts: msg.counts ? sanitizeCounts(msg.counts) : defaultCounts(targetCount),
          showAllToHost: false,
          antidoteUsed: false,
          poisonUsed: false,
          logs: [],
          night: {},
          votes: {},
          pkCandidates: null,
          host: { token: withHost ? token : null, name: ownerName, ws: withHost ? ws : null },
          players: [],
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        resetNightData(room);

        if (!withHost) {
          const ownerPlayer = {
            id: crypto.randomUUID(), token, name: ownerName, alive: true, role: null,
            isOwner: true, seerResults: [], ws
          };
          room.players.push(ownerPlayer);
          boundPlayerId = ownerPlayer.id;
          boundIsHost = false;
          safeSend(ws, { type: 'session', role: 'player', isOwner: true, code, token });
        } else {
          boundPlayerId = null;
          boundIsHost = true;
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
        if (!room) return safeSend(ws, { type: 'error', message: `找不到房間「${code}」，請確認房號是否正確。` });

        if (msg.token) {
          if (room.withHost && room.host.token === msg.token) {
            room.host.ws = ws;
            boundRoom = room; boundIsHost = true; boundPlayerId = null;
            safeSend(ws, { type: 'session', role: 'host', isOwner: true, code, token: msg.token });
            return broadcastRoom(room);
          }
          const existing = room.players.find(p => p.token === msg.token);
          if (existing) {
            existing.ws = ws;
            boundRoom = room; boundIsHost = false; boundPlayerId = existing.id;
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
          alive: true, role: null, isOwner: false, seerResults: [], ws
        };
        room.players.push(player);
        boundRoom = room; boundIsHost = false; boundPlayerId = player.id;
        safeSend(ws, { type: 'session', role: 'player', isOwner: false, code, token: playerToken });
        broadcastRoom(room);
        break;
      }

      case 'update_config': {
        if (!boundRoom || boundRoom.status !== 'lobby') return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;
        if (msg.targetCount !== undefined) boundRoom.targetCount = Math.max(4, Math.min(24, Math.floor(Number(msg.targetCount) || 6)));
        if (msg.speechDurationSec !== undefined) boundRoom.speechDurationSec = sanitizeSeconds(msg.speechDurationSec, 60, 15, 300);
        if (msg.voteDurationSec !== undefined) boundRoom.voteDurationSec = sanitizeSeconds(msg.voteDurationSec, 120, 30, 300);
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
        if (boundRoom.players.length < 4) return safeSend(ws, { type: 'error', message: `目前僅有 ${boundRoom.players.length} 位玩家加入，至少需要 4 人。` });
        if (deck.length !== boundRoom.players.length) {
          return safeSend(ws, { type: 'error', message: `已選角色卡 (${deck.length} 張) 與實際人數 (${boundRoom.players.length} 人) 不符，請先調整角色數量。` });
        }
        if (wolfTotal < 1) return safeSend(ws, { type: 'error', message: '至少需要 1 名狼人陣營角色。' });

        clearPhaseTimer(boundRoom);
        const shuffled = shuffle(deck);
        boundRoom.players.forEach((p, idx) => { p.role = shuffled[idx]; p.alive = true; p.seerResults = []; });
        boundRoom.status = 'playing';
        boundRoom.round = 1;
        boundRoom.showAllToHost = false;
        boundRoom.antidoteUsed = false;
        boundRoom.poisonUsed = false;
        boundRoom.logs = [];
        resetNightData(boundRoom);

        if (boundRoom.withHost) {
          boundRoom.phaseLabel = '已發牌・第 1 夜';
        } else {
          enterAutoNight(boundRoom);
        }
        broadcastRoom(boundRoom);
        break;
      }

      case 'player_action': {
        if (!boundRoom || boundRoom.withHost || boundRoom.status !== 'playing') return;
        const p = boundRoom.players.find(x => x.id === boundPlayerId);
        if (!p || !p.alive) return;

        if (boundRoom.autoPhase === 'night_fortune' && p.role === 'fortune_teller') {
          const aliveIds = boundRoom.players.filter(x => x.alive).map(x => x.id);
          const idx = aliveIds.indexOf(msg.targetId);
          if (idx >= 0) {
            const left = aliveIds[(idx - 1 + aliveIds.length) % aliveIds.length];
            const right = aliveIds[(idx + 1) % aliveIds.length];
            boundRoom.night.fortuneIds = Array.from(new Set([left, aliveIds[idx], right]));
          }
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_guard' && p.role === 'guard') {
          boundRoom.night.guardTargetId = msg.targetId || null;
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_wolf' && WOLF_ROLES.has(p.role)) {
          boundRoom.night.wolfVotes[p.id] = msg.targetId || 'skip';
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_witch' && p.role === 'witch') {
          if (msg.action === 'save' && !boundRoom.antidoteUsed) {
            boundRoom.antidoteUsed = true;
            boundRoom.night.witchSaved = true;
          } else if (msg.action === 'poison' && !boundRoom.poisonUsed && msg.targetId) {
            boundRoom.poisonUsed = true;
            boundRoom.night.witchPoisonId = msg.targetId;
          }
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_seer' && (p.role === 'seer' || p.role === 'psychic')) {
          const t = boundRoom.players.find(x => x.id === msg.targetId);
          if (t) {
            const seat = boundRoom.players.indexOf(t) + 1;
            const resText = p.role === 'psychic'
              ? `${seat}號 ${t.name} 的身分是【${ROLE_NAMES[t.role] || t.role}】`
              : `${seat}號 ${t.name} 是【${(WOLF_ROLES.has(t.role) && t.role !== 'hidden_wolf') ? '狼人' : '好人'}】`;
            p.seerResults.push(resText);
            safeSend(ws, { type: 'notice', message: `查驗結果：${resText}` });
          }
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_silence' && p.role === 'elder_silence') {
          boundRoom.night.silencedId = msg.targetId || null;
          boundRoom.night.submitted[p.id] = true;
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'day_speak' && msg.action === 'end_speech' && boundRoom.currentSpeakerId === p.id) {
          addRoomLog(boundRoom, `✅ ${boundRoom.players.indexOf(p) + 1}號 ${p.name} 結束發言。`);
          nextSpeakerOrVote(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'day_vote') {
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
        if (!boundRoom || boundRoom.withHost || boundRoom.status !== 'playing') return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!me || !me.isOwner) return;
        if (boundRoom.autoPhase === 'day_speak') {
          nextSpeakerOrVote(boundRoom);
        } else if (boundRoom.autoPhase === 'day_vote') {
          resolveAutoVotes(boundRoom);
        } else {
          const { ft, guards, wolves, witches, seers, silencers } = getNightActorsNeeded(boundRoom);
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
          safeSend(removed.ws, { type: 'error', message: '你已被移出房間。' });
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
        boundRoom.logs = [];
        resetNightData(boundRoom);
        boundRoom.players.forEach(p => { p.role = null; p.alive = true; p.seerResults = []; });
        broadcastRoom(boundRoom);
        break;
      }
    }
  });

  ws.on('close', () => {
    if (!boundRoom) return;
    if (boundIsHost && boundRoom.host.ws === ws) boundRoom.host.ws = null;
    else if (boundPlayerId) {
      const p = boundRoom.players.find(item => item.id === boundPlayerId);
      if (p && p.ws === ws) p.ws = null;
    }
    broadcastRoom(boundRoom);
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
