'use strict';

const crypto = require('crypto');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const ROOM_TTL_MS = 1000 * 60 * 60 * 6; // 6 hours inactivity cleanup
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const ROLE_IDS = [
  'werewolf', 'wolf_king', 'white_wolf_king', 'wolf_beauty', 'hidden_wolf', 'evil_knight', 'gargoyle',
  'seer', 'witch', 'hunter', 'guard', 'idiot', 'knight', 'psychic', 'dreamer', 'gravekeeper', 'crow', 'magician',
  'villager', 'elder',
  'cupid', 'thief', 'wild_child', 'piper'
];

const WOLF_ROLES = new Set([
  'werewolf', 'wolf_king', 'white_wolf_king', 'wolf_beauty', 'hidden_wolf', 'evil_knight', 'gargoyle'
]);

const ROLE_NAMES = {
  werewolf: '狼人', wolf_king: '狼王', white_wolf_king: '白狼王', wolf_beauty: '狼美人',
  hidden_wolf: '隱狼', evil_knight: '惡靈騎士', gargoyle: '石像鬼',
  seer: '預言家', witch: '女巫', hunter: '獵人', guard: '守衛', idiot: '白癡',
  knight: '騎士', psychic: '通靈師', dreamer: '攝夢人', gravekeeper: '守墓人',
  crow: '烏鴉', magician: '魔術師', villager: '平民', elder: '老人',
  cupid: '丘比特', thief: '盜賊', wild_child: '野孩子', piper: '吹笛者'
};

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => {
  res.json({ ok: true, activeRooms: rooms.size });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Map<roomCode, Room>
const rooms = new Map();

function generateRoomCode() {
  for (let i = 0; i < 100; i++) {
    let code = '';
    for (let j = 0; j < 6; j++) {
      code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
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
  const used = Object.values(counts).reduce((a, b) => a + b, 0);
  counts.villager = Math.max(0, total - used);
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

function sanitizeCounts(raw) {
  const out = Object.fromEntries(ROLE_IDS.map(k => [k, 0]));
  if (raw && typeof raw === 'object') {
    for (const k of ROLE_IDS) {
      out[k] = Math.max(0, Math.min(20, Math.floor(Number(raw[k]) || 0)));
    }
  }
  return out;
}

function resetNightData(room) {
  room.night = {
    wolfVotes: {},      // playerId -> targetId
    wolfTargetId: null, // resolved wolf kill target for witch/dawn
    guardTargetId: null,
    seerDone: false,
    witchDone: false,
    witchSaved: false,
    witchPoisonId: null,
    submitted: {}       // playerId -> true
  };
  room.votes = {};      // voterId -> targetId | 'abstain'
}

function addRoomLog(room, text) {
  room.logs.push({ text, ts: Date.now() });
  if (room.logs.length > 60) room.logs.shift();
}

function getAliveByRole(room, roleFn) {
  return room.players.filter(p => p.alive && roleFn(p));
}

function checkAutoWin(room) {
  const aliveWolves = getAliveByRole(room, p => WOLF_ROLES.has(p.role));
  const aliveGood = getAliveByRole(room, p => !WOLF_ROLES.has(p.role));
  if (aliveWolves.length === 0) {
    room.status = 'ended';
    room.autoPhase = 'ended';
    room.phaseLabel = '好人陣營獲勝！全員揭曉';
    addRoomLog(room, '🎉 所有狼人已被放逐，好人陣營獲勝！');
    return true;
  }
  if (aliveWolves.length >= aliveGood.length) {
    room.status = 'ended';
    room.autoPhase = 'ended';
    room.phaseLabel = '狼人陣營獲勝！全員揭曉';
    addRoomLog(room, '🐺 狼人數量已壓制好人，狼人陣營獲勝！');
    return true;
  }
  return false;
}

function getNightActorsNeeded(room) {
  const wolfMates = getAliveByRole(room, p => WOLF_ROLES.has(p.role) && p.role !== 'hidden_wolf' && p.role !== 'gargoyle');
  const wolves = wolfMates.length ? wolfMates : getAliveByRole(room, p => WOLF_ROLES.has(p.role));
  const guards = getAliveByRole(room, p => p.role === 'guard');
  const seers = getAliveByRole(room, p => p.role === 'seer' || p.role === 'psychic');
  const witches = getAliveByRole(room, p => p.role === 'witch');
  return { wolves, guards, seers, witches };
}

function advanceAutoNightIfReady(room) {
  if (room.withHost || room.status !== 'playing') return;
  const { wolves, guards, seers, witches } = getNightActorsNeeded(room);

  if (room.autoPhase === 'night_wolf') {
    const allVoted = wolves.every(w => Boolean(room.night.wolfVotes[w.id]));
    if (allVoted || wolves.length === 0) {
      // Pick majority wolf target
      const tally = {};
      Object.values(room.night.wolfVotes).forEach(tid => {
        if (tid && tid !== 'skip') tally[tid] = (tally[tid] || 0) + 1;
      });
      let best = null, maxC = 0;
      for (const [tid, c] of Object.entries(tally)) {
        if (c > maxC) { maxC = c; best = tid; }
      }
      room.night.wolfTargetId = best;
      if (guards.length > 0) {
        room.autoPhase = 'night_guard';
        room.phaseLabel = `第 ${room.round} 夜・守衛守護中`;
      } else if (seers.length > 0) {
        room.autoPhase = 'night_seer';
        room.phaseLabel = `第 ${room.round} 夜・預言家查驗中`;
      } else if (witches.length > 0) {
        room.autoPhase = 'night_witch';
        room.phaseLabel = `第 ${room.round} 夜・女巫用藥中`;
      } else {
        resolveAutoDawn(room);
      }
    }
    return;
  }

  if (room.autoPhase === 'night_guard') {
    const done = guards.every(g => room.night.submitted[g.id]);
    if (done || guards.length === 0) {
      if (seers.length > 0) {
        room.autoPhase = 'night_seer';
        room.phaseLabel = `第 ${room.round} 夜・預言家查驗中`;
      } else if (witches.length > 0) {
        room.autoPhase = 'night_witch';
        room.phaseLabel = `第 ${room.round} 夜・女巫用藥中`;
      } else {
        resolveAutoDawn(room);
      }
    }
    return;
  }

  if (room.autoPhase === 'night_seer') {
    const done = seers.every(s => room.night.submitted[s.id]);
    if (done || seers.length === 0) {
      if (witches.length > 0) {
        room.autoPhase = 'night_witch';
        room.phaseLabel = `第 ${room.round} 夜・女巫用藥中`;
      } else {
        resolveAutoDawn(room);
      }
    }
    return;
  }

  if (room.autoPhase === 'night_witch') {
    const done = witches.every(w => room.night.submitted[w.id]);
    if (done || witches.length === 0) {
      resolveAutoDawn(room);
    }
  }
}

function resolveAutoDawn(room) {
  const deaths = [];
  const target = room.night.wolfTargetId ? room.players.find(p => p.id === room.night.wolfTargetId) : null;
  if (target && target.alive) {
    const guarded = room.night.guardTargetId === target.id;
    const saved = room.night.witchSaved;
    const shieldedByBoth = guarded && saved; // 同守同救死亡規則 (classic optional; keep simple: if guarded or saved, survives unless poison)
    if (!guarded && !saved) {
      target.alive = false;
      deaths.push(target);
    } else if (shieldedByBoth) {
      // Standard rule: keep alive for friendlier casual play
    }
  }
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
    const labels = deaths.map((p) => `${room.players.indexOf(p) + 1}號 ${p.name}`).join('、');
    addRoomLog(room, `☀️ 第 ${room.round} 天天亮：昨夜出局玩家為【${labels}】。`);
  }

  if (checkAutoWin(room)) return;
  room.autoPhase = 'day_discuss';
  room.phaseLabel = `第 ${room.round} 天・白天自由討論`;
}

function resolveAutoVotes(room) {
  const alivePlayers = room.players.filter(p => p.alive);
  const tally = {};
  const details = [];
  for (const p of alivePlayers) {
    const seat = room.players.indexOf(p) + 1;
    const tid = room.votes[p.id];
    if (tid && tid !== 'abstain') {
      const target = room.players.find(x => x.id === tid);
      if (target) {
        const tSeat = room.players.indexOf(target) + 1;
        tally[tid] = (tally[tid] || 0) + 1;
        details.push(`${seat}號→${tSeat}號`);
      }
    } else {
      details.push(`${seat}號→棄票`);
    }
  }
  addRoomLog(room, `🗳️ 投票結果：${details.join('、')}`);

  let maxVotes = 0;
  let leaders = [];
  for (const [tid, c] of Object.entries(tally)) {
    if (c > maxVotes) { maxVotes = c; leaders = [tid]; }
    else if (c === maxVotes) leaders.push(tid);
  }

  if (leaders.length !== 1 || maxVotes === 0) {
    addRoomLog(room, '⚖️ 本輪平票或無人得票，平安日無人出局。');
  } else {
    const exiled = room.players.find(p => p.id === leaders[0]);
    if (exiled) {
      exiled.alive = false;
      const eSeat = room.players.indexOf(exiled) + 1;
      addRoomLog(room, `⚖️ 【${eSeat}號 ${exiled.name}】以 ${maxVotes} 票被放逐出局！`);
    }
  }

  if (checkAutoWin(room)) return;
  room.round += 1;
  resetNightData(room);
  room.autoPhase = 'night_wolf';
  room.phaseLabel = `第 ${room.round} 夜・狼人行動中`;
  addRoomLog(room, `🌙 進入第 ${room.round} 夜，天黑請閉眼。`);
}

function buildActionPromptForPlayer(room, p) {
  if (room.withHost || room.status !== 'playing' || !p.alive) return null;
  if (room.autoPhase === 'night_wolf' && WOLF_ROLES.has(p.role) && p.role !== 'hidden_wolf' && p.role !== 'gargoyle') {
    if (room.night.wolfVotes[p.id]) return { kind: 'waiting', text: '已送出襲擊目標，等待其他同伴...' };
    const allies = room.players
      .map((x, i) => ({ x, seat: i + 1 }))
      .filter(({ x }) => x.id !== p.id && WOLF_ROLES.has(x.role) && x.role !== 'hidden_wolf' && x.role !== 'gargoyle')
      .map(({ x, seat }) => `${seat}號 ${x.name}`);
    return {
      kind: 'night_wolf',
      title: '狼人襲擊',
      desc: allies.length ? `你的狼同伴：${allies.join('、')}。請選擇今晚要襲擊的對象：` : '請選擇今晚要襲擊的對象：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive)
    };
  }
  if (room.autoPhase === 'night_guard' && p.role === 'guard') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已守護完畢，等待天亮...' };
    return {
      kind: 'night_guard',
      title: '守衛守護',
      desc: '請選擇今晚要守護的玩家（免受狼殺）：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((_, idx) => room.players[idx].alive)
    };
  }
  if (room.autoPhase === 'night_seer' && (p.role === 'seer' || p.role === 'psychic')) {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '已查驗完畢，等待其他角色...' };
    return {
      kind: 'night_seer',
      title: p.role === 'psychic' ? '通靈師查驗' : '預言家查驗',
      desc: '請選擇一名玩家查驗身分：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== p.id)
    };
  }
  if (room.autoPhase === 'night_witch' && p.role === 'witch') {
    if (room.night.submitted[p.id]) return { kind: 'waiting', text: '女巫行動完成，即將天亮...' };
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
  if (room.autoPhase === 'day_vote') {
    if (room.votes[p.id]) return { kind: 'waiting', text: '已投票，等待其他存活玩家完成表決...' };
    return {
      kind: 'day_vote',
      title: '放逐投票',
      desc: '請選擇你要放逐的玩家，或選擇棄票：',
      targets: room.players.map((x, i) => ({ id: x.id, seat: i + 1, name: x.name })).filter((t, idx) => room.players[idx].alive && t.id !== p.id)
    };
  }
  return null;
}

function buildPublicRoomState(room, viewer) {
  const isHostViewer = viewer && viewer.isHost;
  const revealAll = (isHostViewer && room.withHost && room.showAllToHost) || room.status === 'ended';
  return {
    code: room.code,
    withHost: room.withHost,
    status: room.status, // 'lobby' | 'playing' | 'ended'
    autoPhase: room.autoPhase,
    round: room.round,
    phaseLabel: room.phaseLabel,
    targetCount: room.targetCount,
    counts: room.counts,
    showAllToHost: room.showAllToHost,
    antidoteUsed: room.antidoteUsed,
    poisonUsed: room.poisonUsed,
    logs: room.logs,
    voteProgress: room.autoPhase === 'day_vote' ? {
      voted: Object.keys(room.votes).length,
      total: room.players.filter(p => p.alive).length
    } : null,
    players: room.players.map((p, idx) => ({
      id: p.id,
      seat: idx + 1,
      name: p.name,
      alive: p.alive,
      isOwner: Boolean(p.isOwner),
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
  // Dedicated host (only when withHost=true)
  if (room.withHost && room.host && room.host.ws) {
    safeSend(room.host.ws, {
      type: 'room_state',
      isHost: true,
      isOwner: true,
      room: buildPublicRoomState(room, { isHost: true })
    });
  }
  // All players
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
        const withHost = msg.withHost !== false; // default true
        const targetCount = Math.max(4, Math.min(24, Math.floor(Number(msg.targetCount) || 6)));
        const ownerName = sanitizeName(msg.hostName, withHost ? '主持人' : '房主');
        const room = {
          code,
          withHost,
          status: 'lobby',
          autoPhase: 'lobby',
          round: 1,
          phaseLabel: '等待玩家加入',
          targetCount,
          counts: msg.counts ? sanitizeCounts(msg.counts) : defaultCounts(targetCount),
          showAllToHost: false,
          antidoteUsed: false,
          poisonUsed: false,
          logs: [],
          night: {},
          votes: {},
          host: { token: withHost ? token : null, name: ownerName, ws: withHost ? ws : null },
          players: [],
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        resetNightData(room);

        if (!withHost) {
          const ownerPlayer = {
            id: crypto.randomUUID(),
            token,
            name: ownerName,
            alive: true,
            role: null,
            isOwner: true,
            seerResults: [],
            ws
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
            boundRoom = room;
            boundIsHost = true;
            boundPlayerId = null;
            safeSend(ws, { type: 'session', role: 'host', isOwner: true, code, token: msg.token });
            return broadcastRoom(room);
          }
          const existing = room.players.find(p => p.token === msg.token);
          if (existing) {
            existing.ws = ws;
            boundRoom = room;
            boundIsHost = false;
            boundPlayerId = existing.id;
            safeSend(ws, { type: 'session', role: 'player', isOwner: Boolean(existing.isOwner), code, token: msg.token });
            return broadcastRoom(room);
          }
        }

        if (room.status !== 'lobby') {
          return safeSend(ws, { type: 'error', message: '此房間已經開始遊戲，無法新加入。' });
        }
        if (room.players.length >= 24) {
          return safeSend(ws, { type: 'error', message: '房間已達 24 人上限。' });
        }

        const playerToken = generateToken();
        const player = {
          id: crypto.randomUUID(),
          token: playerToken,
          name: sanitizeName(msg.name, `玩家 ${room.players.length + 1}`),
          alive: true,
          role: null,
          isOwner: false,
          seerResults: [],
          ws
        };
        room.players.push(player);
        boundRoom = room;
        boundIsHost = false;
        boundPlayerId = player.id;
        safeSend(ws, { type: 'session', role: 'player', isOwner: false, code, token: playerToken });
        broadcastRoom(room);
        break;
      }

      case 'update_config': {
        if (!boundRoom || boundRoom.status !== 'lobby') return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;
        if (msg.targetCount !== undefined) {
          boundRoom.targetCount = Math.max(4, Math.min(24, Math.floor(Number(msg.targetCount) || 6)));
        }
        if (msg.counts) {
          boundRoom.counts = sanitizeCounts(msg.counts);
        }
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
        if (boundRoom.players.length < 4) {
          return safeSend(ws, { type: 'error', message: `目前僅有 ${boundRoom.players.length} 位玩家加入，至少需要 4 人。` });
        }
        if (deck.length !== boundRoom.players.length) {
          return safeSend(ws, {
            type: 'error',
            message: `已選角色卡 (${deck.length} 張) 與實際人數 (${boundRoom.players.length} 人) 不符，請先調整角色數量。`
          });
        }
        if (wolfTotal < 1) {
          return safeSend(ws, { type: 'error', message: '至少需要 1 名狼人陣營角色。' });
        }
        const shuffled = shuffle(deck);
        boundRoom.players.forEach((p, idx) => {
          p.role = shuffled[idx];
          p.alive = true;
          p.seerResults = [];
        });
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
          boundRoom.autoPhase = 'night_wolf';
          boundRoom.phaseLabel = '第 1 夜・狼人行動中';
          addRoomLog(boundRoom, '🌙 遊戲開始！進入第 1 夜，天黑請閉眼。');
        }
        broadcastRoom(boundRoom);
        break;
      }

      case 'player_action': {
        if (!boundRoom || boundRoom.withHost || boundRoom.status !== 'playing') return;
        const p = boundRoom.players.find(x => x.id === boundPlayerId);
        if (!p || !p.alive) return;

        if (boundRoom.autoPhase === 'night_wolf' && WOLF_ROLES.has(p.role)) {
          boundRoom.night.wolfVotes[p.id] = msg.targetId || 'skip';
          advanceAutoNightIfReady(boundRoom);
          return broadcastRoom(boundRoom);
        }
        if (boundRoom.autoPhase === 'night_guard' && p.role === 'guard') {
          boundRoom.night.guardTargetId = msg.targetId || null;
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
        if (boundRoom.autoPhase === 'day_vote') {
          boundRoom.votes[p.id] = msg.targetId || 'abstain';
          const aliveCount = boundRoom.players.filter(x => x.alive).length;
          if (Object.keys(boundRoom.votes).length >= aliveCount) {
            resolveAutoVotes(boundRoom);
          }
          return broadcastRoom(boundRoom);
        }
        break;
      }

      case 'owner_start_vote': {
        if (!boundRoom || boundRoom.withHost || boundRoom.status !== 'playing') return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!me || !me.isOwner) return;
        if (boundRoom.autoPhase === 'day_discuss') {
          boundRoom.autoPhase = 'day_vote';
          boundRoom.votes = {};
          boundRoom.phaseLabel = `第 ${boundRoom.round} 天・放逐投票中`;
          addRoomLog(boundRoom, '🗳️ 房主開啟放逐投票，請所有存活玩家表決。');
          broadcastRoom(boundRoom);
        }
        break;
      }

      case 'owner_force_next': {
        if (!boundRoom || boundRoom.withHost || boundRoom.status !== 'playing') return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!me || !me.isOwner) return;
        if (boundRoom.autoPhase === 'day_vote') {
          resolveAutoVotes(boundRoom);
        } else if (boundRoom.autoPhase === 'day_discuss') {
          boundRoom.autoPhase = 'day_vote';
          boundRoom.votes = {};
          boundRoom.phaseLabel = `第 ${boundRoom.round} 天・放逐投票中`;
        } else {
          // Force resolve current night step
          const { wolves, guards, seers, witches } = getNightActorsNeeded(boundRoom);
          if (boundRoom.autoPhase === 'night_wolf') wolves.forEach(w => { if (!boundRoom.night.wolfVotes[w.id]) boundRoom.night.wolfVotes[w.id] = 'skip'; });
          if (boundRoom.autoPhase === 'night_guard') guards.forEach(g => boundRoom.night.submitted[g.id] = true);
          if (boundRoom.autoPhase === 'night_seer') seers.forEach(s => boundRoom.night.submitted[s.id] = true);
          if (boundRoom.autoPhase === 'night_witch') witches.forEach(w => boundRoom.night.submitted[w.id] = true);
          advanceAutoNightIfReady(boundRoom);
        }
        broadcastRoom(boundRoom);
        break;
      }

      case 'toggle_alive': {
        if (!boundRoom || !boundIsHost) return;
        const target = boundRoom.players.find(p => p.id === msg.playerId);
        if (target) {
          target.alive = !target.alive;
          broadcastRoom(boundRoom);
        }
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
        boundRoom.status = 'ended';
        boundRoom.autoPhase = 'ended';
        boundRoom.phaseLabel = '本局結束・全員揭曉';
        broadcastRoom(boundRoom);
        break;
      }

      case 'reset_lobby': {
        if (!boundRoom) return;
        const me = boundPlayerId ? boundRoom.players.find(p => p.id === boundPlayerId) : null;
        if (!boundIsHost && !(me && me.isOwner)) return;
        boundRoom.status = 'lobby';
        boundRoom.autoPhase = 'lobby';
        boundRoom.round = 1;
        boundRoom.phaseLabel = '等待玩家加入';
        boundRoom.showAllToHost = false;
        boundRoom.antidoteUsed = false;
        boundRoom.poisonUsed = false;
        boundRoom.logs = [];
        resetNightData(boundRoom);
        boundRoom.players.forEach(p => {
          p.role = null;
          p.alive = true;
          p.seerResults = [];
        });
        broadcastRoom(boundRoom);
        break;
      }
    }
  });

  ws.on('close', () => {
    if (!boundRoom) return;
    if (boundIsHost && boundRoom.host.ws === ws) {
      boundRoom.host.ws = null;
    } else if (boundPlayerId) {
      const p = boundRoom.players.find(item => item.id === boundPlayerId);
      if (p && p.ws === ws) p.ws = null;
    }
    broadcastRoom(boundRoom);
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.updatedAt > ROOM_TTL_MS) rooms.delete(code);
  }
}, 1000 * 60 * 15);

function getLanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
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
