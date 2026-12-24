'use strict';
/*
 * HypesCast — servidor de sinalização + arquivos estáticos.
 *
 * O vídeo NÃO passa por este servidor. Sem Cloudflare configurada, ele vai
 * direto de navegador para navegador via WebRTC (mesh). Com a Cloudflare
 * Realtime configurada (variáveis abaixo), quem transmite manda UMA cópia
 * pro SFU da Cloudflare e cada espectador assina de lá (padrão Discord);
 * este servidor só faz a sinalização e o proxy seguro das chamadas à API
 * da Cloudflare — o App Secret nunca vai pro cliente.
 *
 * Sem banco de dados: as salas vivem na memória. Sala que esvazia fica
 * guardada por um período de graça (60 min) pra todo mundo conseguir
 * atualizar o app e voltar; e entrar com um código válido de sala que
 * não existe mais recria a sala com o mesmo código. Assim o código/link
 * antigo sempre funciona.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_PARTICIPANTS_PER_ROOM = 50;
const MAX_BROADCASTERS_PER_ROOM = 4;
const MAX_CHAT_LENGTH = 500;
const MAX_NAME_LENGTH = 30;
// Sala vazia sobrevive esse tempo antes de ser apagada (update do app,
// todo mundo recarrega ao mesmo tempo e precisa voltar pra mesma sala).
const EMPTY_ROOM_GRACE_MS =
  Number(process.env.HYPESCAST_EMPTY_ROOM_MS) || 60 * 60 * 1000;

// ---------------------------------------------------------- Cloudflare
// Realtime SFU + TURN (opcional). Sem estas variáveis, o app funciona no
// mesh atual, sem quebrar nada. Com elas, usa o SFU da Cloudflare.
//   CLOUDFLARE_REALTIME_APP_ID / CLOUDFLARE_REALTIME_APP_SECRET
//     App do "Serverless SFU" (Realtime > Serverless SFU no painel).
//   CLOUDFLARE_TURN_KEY_ID / CLOUDFLARE_TURN_KEY_SECRET
//     Chave do "TURN Server" (Realtime > TURN Server). Também aceita os
//     nomes da documentação oficial: TURN_KEY_ID / TURN_KEY_API_TOKEN.
// Preço: primeiros 1.000 GB/mês de egress grátis (SFU+TURN somados),
// depois US$ 0,05/GB — e NÃO há teto automático: passou, cobra. Por isso
// existe a trava abaixo: contador estimado de egress + limite mensal
// configurável; ao atingir, transmissões/assinaturas novas voltam pro
// mesh (grátis) em vez de continuar gastando.
const CF_APP_ID = process.env.CLOUDFLARE_REALTIME_APP_ID || '';
const CF_APP_SECRET = process.env.CLOUDFLARE_REALTIME_APP_SECRET || '';
const CF_TURN_KEY_ID =
  process.env.CLOUDFLARE_TURN_KEY_ID || process.env.TURN_KEY_ID || '';
const CF_TURN_KEY_SECRET =
  process.env.CLOUDFLARE_TURN_KEY_SECRET || process.env.TURN_KEY_API_TOKEN || '';
const CF_API_BASE = (process.env.CLOUDFLARE_REALTIME_API_BASE ||
  'https://rtc.live.cloudflare.com/v1').replace(/\/+$/, '');
const CF_DISABLED = process.env.HYPESCAST_CLOUDFLARE_DISABLED === '1';
// Limite mensal estimado (GB). Padrão 900 = margem de segurança abaixo
// dos 1.000 GB grátis. 0 ou negativo desliga a trava (não recomendado).
const CF_MONTHLY_LIMIT_GB =
  process.env.HYPESCAST_CLOUDFLARE_MONTHLY_LIMIT_GB === undefined
    ? 900
    : Number(process.env.HYPESCAST_CLOUDFLARE_MONTHLY_LIMIT_GB);
// Bitrates usados SÓ pra estimar o egress (o real varia com a cena):
// vídeo 720p60 a 7 Mbps + áudio 128 kbps por espectador assinando.
const CF_EST_VIDEO_BPS = 7_000_000;
const CF_EST_AUDIO_BPS = 128_000;
const CF_USAGE_FILE = process.env.HYPESCAST_CLOUDFLARE_USAGE_FILE ||
  path.join(__dirname, '.cloudflare-usage.json');

function cfSfuConfigured() { return !!(CF_APP_ID && CF_APP_SECRET); }
function cfTurnConfigured() { return !!(CF_TURN_KEY_ID && CF_TURN_KEY_SECRET); }

// Contador estimado de egress do mês (UTC). Persiste em arquivo local;
// no Render gratuito o disco é temporário, então reinício do servidor
// pode zerar a estimativa — o painel da Cloudflare é a fonte oficial.
// A trava é uma proteção, não uma garantia absoluta (ver README).
let cfUsage = { month: '', bytes: 0 };
try {
  const salvo = JSON.parse(fs.readFileSync(CF_USAGE_FILE, 'utf8'));
  if (salvo && typeof salvo.bytes === 'number') cfUsage = salvo;
} catch { /* sem arquivo ainda: começa do zero */ }
function cfMonthKey() { return new Date().toISOString().slice(0, 7); }
function cfUsageBytes() {
  if (cfUsage.month !== cfMonthKey()) cfUsage = { month: cfMonthKey(), bytes: 0 };
  return cfUsage.bytes;
}
let cfUsageSaveTimer = null;
function cfUsageAdd(bytes) {
  if (!(bytes > 0)) return;
  cfUsageBytes(); // garante o mês certo antes de somar
  cfUsage.bytes += bytes;
  if (!cfUsageSaveTimer) {
    cfUsageSaveTimer = setTimeout(() => {
      cfUsageSaveTimer = null;
      fs.writeFile(CF_USAGE_FILE, JSON.stringify(cfUsage), () => { /* ok */ });
    }, 5000);
    if (cfUsageSaveTimer.unref) cfUsageSaveTimer.unref();
  }
}
function cfLimitReached() {
  return CF_MONTHLY_LIMIT_GB > 0 &&
    cfUsageBytes() >= CF_MONTHLY_LIMIT_GB * 1e9;
}
function cfSfuEnabled() {
  return cfSfuConfigured() && !CF_DISABLED && !cfLimitReached();
}
function mediaMode() { return cfSfuEnabled() ? 'sfu' : 'mesh'; }

// Publicações e assinaturas ativas no SFU (pra validar quem pode assinar
// o quê e pra estimar o egress). participantId -> {code, sessionId, tracks}
const cfPublications = new Map();
// "assinante:transmissor" -> {code, subscriberId, publisherId, mids, bps}
const cfSubscriptions = new Map();

// Tick do contador: soma o egress estimado das assinaturas ativas.
let cfLastTick = Date.now();
const cfTickTimer = setInterval(() => {
  const agora = Date.now();
  const segundos = (agora - cfLastTick) / 1000;
  cfLastTick = agora;
  if (!cfSubscriptions.size || segundos <= 0) return;
  let bps = 0;
  for (const sub of cfSubscriptions.values()) bps += sub.bps;
  cfUsageAdd((bps / 8) * segundos);
}, 5000);
if (cfTickTimer.unref) cfTickTimer.unref();

async function cfApi(apiPath, method, body, secret) {
  const res = await fetch(CF_API_BASE + apiPath, {
    method,
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(
      (data && (data.errorDescription || data.error)) ||
      `Cloudflare respondeu ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// Credenciais TURN temporárias (24h), geradas no servidor com a chave
// secreta e entregues só pra quem já entrou numa sala. Cache de 12h.
let cfTurnCache = null; // { iceServers, expiresAt }
async function cfTurnIceServers() {
  if (!cfTurnConfigured() || CF_DISABLED || cfLimitReached()) return null;
  if (cfTurnCache && cfTurnCache.expiresAt > Date.now()) {
    return cfTurnCache.iceServers;
  }
  const data = await cfApi(
    `/turn/keys/${encodeURIComponent(CF_TURN_KEY_ID)}/credentials/generate-ice-servers`,
    'POST', { ttl: 86400, customIdentifier: 'hypescast' }, CF_TURN_KEY_SECRET);
  const iceServers = Array.isArray(data.iceServers) ? data.iceServers : null;
  if (iceServers) {
    cfTurnCache = { iceServers, expiresAt: Date.now() + 12 * 60 * 60 * 1000 };
  }
  return iceServers;
}

async function buildIceServers() {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];
  // TURN genérico por variável (legado, provedor qualquer).
  const turnUrls = String(process.env.HYPESCAST_TURN_URLS || '')
    .split(',').map((u) => u.trim()).filter(Boolean);
  if (turnUrls.length) {
    iceServers.push({
      urls: turnUrls,
      username: process.env.HYPESCAST_TURN_USERNAME || '',
      credential: process.env.HYPESCAST_TURN_CREDENTIAL || '',
    });
  }
  // TURN da Cloudflare: credencial temporária, só pra quem está na sala.
  try {
    const cf = await cfTurnIceServers();
    if (cf) iceServers.push(...cf);
  } catch { /* TURN indisponível agora: segue só com STUN */ }
  return iceServers;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

// Versão do app: hash dos arquivos principais. O cliente consulta /versao
// de tempos em tempos; se mudar, mostra o botão "Nova versão — atualizar".
function appVersion() {
  const hash = crypto.createHash('sha256');
  for (const nome of ['index.html', 'styles.css', 'app.js']) {
    try { hash.update(fs.readFileSync(path.join(PUBLIC_DIR, nome))); }
    catch { hash.update(nome + ':ausente'); }
  }
  return hash.digest('hex').slice(0, 16);
}

const httpServer = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  if (urlPath === '/ice-servers') {
    // Lista pública de ICE: só STUN (+ TURN genérico legado, se houver).
    // As credenciais temporárias do TURN da Cloudflare NÃO saem aqui —
    // vão só pra quem já entrou numa sala (mensagem 'joined'), pra
    // ninguém de fora gastar a cota gratuita.
    const iceServers = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ];
    const turnUrls = String(process.env.HYPESCAST_TURN_URLS || '')
      .split(',').map((u) => u.trim()).filter(Boolean);
    if (turnUrls.length) {
      iceServers.push({
        urls: turnUrls,
        username: process.env.HYPESCAST_TURN_USERNAME || '',
        credential: process.env.HYPESCAST_TURN_CREDENTIAL || '',
      });
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return res.end(JSON.stringify({ iceServers }));
  }
  if (urlPath === '/cloudflare-status') {
    // Resumo sem segredo nenhum: modo atual e egress estimado do mês.
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return res.end(JSON.stringify({
      mode: mediaMode(),
      sfuConfigured: cfSfuConfigured(),
      turnConfigured: cfTurnConfigured(),
      disabled: CF_DISABLED,
      month: cfMonthKey(),
      estimatedEgressGB: +(cfUsageBytes() / 1e9).toFixed(3),
      monthlyLimitGB: CF_MONTHLY_LIMIT_GB,
      limitReached: cfLimitReached(),
      activeSubscriptions: cfSubscriptions.size,
    }));
  }
  if (urlPath === '/versao') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    return res.end(JSON.stringify({ versao: appVersion() }));
  }
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  // Nunca servir nada fora de public/
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); return res.end('Proibido');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Não encontrado'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

// ---------------------------------------------------------------- salas
/** code -> Map<participantId, { ws, name, broadcasting }> */
const rooms = new Map();
/** code -> timer de apagamento da sala vazia (período de graça) */
const emptyRoomTimers = new Map();
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I/L

function newRoomCode() {
  let code;
  do {
    code = Array.from({ length: 6 }, () =>
      CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function participantsList(room) {
  return [...room.entries()].map(([id, p]) => ({
    id, name: p.name, broadcasting: p.broadcasting,
  }));
}

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(room, msg, exceptId) {
  for (const [id, p] of room) {
    if (id !== exceptId) send(p.ws, msg);
  }
}

// Limpa publicação/assinaturas SFU de um participante (saiu, parou de
// transmitir ou desconectou): para de contar egress e ninguém assina
// uma publicação que não existe mais.
function cfCleanupParticipant(participantId, { publication = true, subscriptions = true } = {}) {
  if (publication) {
    cfPublications.delete(participantId);
    for (const [key, sub] of cfSubscriptions) {
      if (sub.publisherId === participantId) cfSubscriptions.delete(key);
    }
  }
  if (subscriptions) {
    for (const [key, sub] of cfSubscriptions) {
      if (sub.subscriberId === participantId) cfSubscriptions.delete(key);
    }
  }
}

function leaveRoom(state) {
  cfCleanupParticipant(state.id);
  state.sfuPublishSessionId = null;
  state.sfuSubscribeSessionId = null;
  if (!state.code) return;
  const code = state.code;
  const room = rooms.get(code);
  if (room) {
    room.delete(state.id);
    broadcast(room, { type: 'participant-left', id: state.id });
    if (room.size === 0 && !emptyRoomTimers.has(code)) {
      // Não apaga na hora: guarda a sala vazia pelo período de graça pra
      // quem saiu (ex.: clicou em Atualizar) voltar pro mesmo código.
      const timer = setTimeout(() => {
        emptyRoomTimers.delete(code);
        const r = rooms.get(code);
        if (r && r.size === 0) rooms.delete(code);
      }, EMPTY_ROOM_GRACE_MS);
      if (timer.unref) timer.unref();
      emptyRoomTimers.set(code, timer);
    }
  }
  state.code = null;
}

async function joinRoom(ws, state, rawCode, rawName) {
  // Código personalizado: 4 a 10 letras/números (ex.: IDM86). Normaliza
  // pra maiúsculas e ignora espaços nas pontas. "Criar sala" segue
  // gerando código aleatório de 6.
  const code = String(rawCode || '').trim().toUpperCase();
  let room = rooms.get(code);
  if (!room) {
    // Código válido de sala que não existe mais (apagada após a graça ou
    // servidor reiniciou): recria a sala com o MESMO código, pra sempre
    // dar pra voltar pelo código/link antigo. Código malformado = erro.
    if (!/^[A-Z0-9]{4,10}$/.test(code)) {
      return send(ws, { type: 'error', message: 'Código inválido: use de 4 a 10 letras ou números.' });
    }
    room = new Map();
    rooms.set(code, room);
  }
  // Voltou alguém: cancela o apagamento da sala vazia.
  const timer = emptyRoomTimers.get(code);
  if (timer) { clearTimeout(timer); emptyRoomTimers.delete(code); }
  if (room.size >= MAX_PARTICIPANTS_PER_ROOM) {
    return send(ws, { type: 'error', message: 'Sala cheia.' });
  }
  leaveRoom(state);
  state.code = code;
  state.name = String(rawName || 'Convidado').trim().slice(0, MAX_NAME_LENGTH) || 'Convidado';
  room.set(state.id, { ws, name: state.name, broadcasting: false });
  send(ws, {
    type: 'joined',
    code,
    selfId: state.id,
    maxBroadcasters: MAX_BROADCASTERS_PER_ROOM,
    participants: participantsList(room),
    // 'sfu' = vídeo via Cloudflare; 'mesh' = direto entre navegadores
    // (sem Cloudflare configurada, desligada ou limite do mês atingido).
    mediaMode: mediaMode(),
    // ICE completo (com TURN temporário da Cloudflare, se houver): só
    // quem entrou na sala recebe.
    iceServers: await buildIceServers(),
  });
  broadcast(room, {
    type: 'participant-joined',
    participant: { id: state.id, name: state.name, broadcasting: false },
  }, state.id);
}

// ------------------------------------------------- proxy Cloudflare SFU
// O cliente pede por WebSocket (já autenticado pela sala) e este servidor
// chama a API da Cloudflare com o App Secret. O cliente nunca vê o
// segredo; só recebe sessionId, SDP e resultado das tracks.
// Ações: publish | subscribe | renegotiate | close-subscription | unpublish
const CF_TRACK_NAMES = new Set(['screen-video', 'screen-audio']);
const CF_MAX_SDP_LENGTH = 300_000;

function cfValidSdp(sdp, type) {
  return sdp && sdp.type === type && typeof sdp.sdp === 'string' &&
    sdp.sdp.length > 0 && sdp.sdp.length <= CF_MAX_SDP_LENGTH;
}

async function handleSfuRequest(ws, state, msg) {
  const reply = (data) => send(ws, {
    type: 'sfu-response', requestId: msg.requestId, ...data,
  });
  try {
    if (!state.code || !rooms.get(state.code)?.has(state.id)) {
      return reply({ ok: false, error: 'Entre numa sala primeiro.' });
    }
    const action = msg.action;

    if (action === 'unpublish') {
      cfCleanupParticipant(state.id, { subscriptions: false });
      state.sfuPublishSessionId = null;
      return reply({ ok: true });
    }
    if (action === 'close-subscription') {
      const publisherId = String(msg.publisherId || '');
      const key = `${state.id}:${publisherId}`;
      const sub = cfSubscriptions.get(key);
      cfSubscriptions.delete(key);
      // Fecha as tracks no SFU sem renegociar (force), se houver sessão.
      if (sub && sub.mids.length && state.sfuSubscribeSessionId && cfSfuConfigured()) {
        await cfApi(
          `/apps/${encodeURIComponent(CF_APP_ID)}/sessions/${encodeURIComponent(state.sfuSubscribeSessionId)}/tracks/close`,
          'PUT',
          { tracks: sub.mids.map((mid) => ({ mid })), force: true },
          CF_APP_SECRET).catch(() => { /* já fechou do outro lado */ });
      }
      return reply({ ok: true });
    }

    // Daqui pra baixo precisa do SFU ligado e dentro do limite do mês.
    // Fora disso, o cliente cai pro mesh (fallback), sem quebrar a sala.
    if (!cfSfuEnabled()) {
      return reply({
        ok: false, fallback: 'mesh',
        error: cfLimitReached()
          ? 'Limite mensal da Cloudflare atingido: usando conexão direta.'
          : 'Cloudflare não configurada: usando conexão direta.',
      });
    }

    if (action === 'publish') {
      const me = rooms.get(state.code).get(state.id);
      if (!me.broadcasting) {
        return reply({ ok: false, error: 'Você não está transmitindo.' });
      }
      if (!cfValidSdp(msg.sessionDescription, 'offer')) {
        return reply({ ok: false, error: 'Oferta inválida.' });
      }
      const tracks = Array.isArray(msg.tracks) ? msg.tracks : [];
      const valid = tracks.filter((t) =>
        t && CF_TRACK_NAMES.has(t.trackName) &&
        typeof t.mid === 'string' && t.mid.length <= 8);
      if (!valid.length || valid.length !== tracks.length) {
        return reply({ ok: false, error: 'Tracks inválidas.' });
      }
      const session = await cfApi(
        `/apps/${encodeURIComponent(CF_APP_ID)}/sessions/new`,
        'POST', undefined, CF_APP_SECRET);
      const sessionId = session.sessionId;
      const result = await cfApi(
        `/apps/${encodeURIComponent(CF_APP_ID)}/sessions/${encodeURIComponent(sessionId)}/tracks/new`,
        'POST',
        {
          sessionDescription: msg.sessionDescription,
          tracks: valid.map((t) => ({
            location: 'local', mid: t.mid, trackName: t.trackName,
          })),
        },
        CF_APP_SECRET);
      const published = (result.tracks || [])
        .filter((t) => t && !t.errorCode && CF_TRACK_NAMES.has(t.trackName))
        .map((t) => t.trackName);
      if (!published.length || !result.sessionDescription) {
        return reply({ ok: false, fallback: 'mesh', error: 'O SFU recusou a publicação.' });
      }
      cfCleanupParticipant(state.id, { subscriptions: false });
      state.sfuPublishSessionId = sessionId;
      cfPublications.set(state.id, {
        code: state.code, sessionId, tracks: published,
      });
      // Avisa a sala que a publicação está pronta pra assinar (o aviso
      // de "transmitindo" chega antes de o SFU registrar as tracks).
      broadcast(rooms.get(state.code),
        { type: 'sfu-publication', id: state.id }, state.id);
      return reply({
        ok: true, sessionId,
        sessionDescription: result.sessionDescription,
        tracks: result.tracks,
      });
    }

    if (action === 'subscribe') {
      const publisherId = String(msg.publisherId || '');
      const room = rooms.get(state.code);
      const publisher = room.get(publisherId);
      const publication = cfPublications.get(publisherId);
      if (!publisher || !publisher.broadcasting || !publication ||
          publication.code !== state.code || publisherId === state.id) {
        return reply({ ok: false, fallback: 'mesh', error: 'Transmissão não encontrada no SFU.' });
      }
      // Reaproveita a sessão de assinatura deste espectador (uma conexão
      // recebe todos os transmissores), ou cria uma nova.
      let sessionId = msg.forceNewSession ? null : state.sfuSubscribeSessionId;
      if (!sessionId) {
        const session = await cfApi(
          `/apps/${encodeURIComponent(CF_APP_ID)}/sessions/new`,
          'POST', undefined, CF_APP_SECRET);
        sessionId = session.sessionId;
        state.sfuSubscribeSessionId = sessionId;
      }
      const result = await cfApi(
        `/apps/${encodeURIComponent(CF_APP_ID)}/sessions/${encodeURIComponent(sessionId)}/tracks/new`,
        'POST',
        {
          tracks: publication.tracks.map((trackName) => ({
            location: 'remote', sessionId: publication.sessionId, trackName,
          })),
        },
        CF_APP_SECRET);
      const okTracks = (result.tracks || []).filter((t) => t && !t.errorCode);
      if (!okTracks.length || !result.sessionDescription) {
        return reply({ ok: false, fallback: 'mesh', error: 'O SFU recusou a assinatura.' });
      }
      const mids = okTracks.map((t) => String(t.mid)).filter(Boolean);
      const bps = okTracks.reduce((total, t) =>
        total + (t.trackName === 'screen-audio' ? CF_EST_AUDIO_BPS : CF_EST_VIDEO_BPS), 0);
      cfSubscriptions.set(`${state.id}:${publisherId}`, {
        code: state.code, subscriberId: state.id, publisherId, mids, bps,
      });
      return reply({
        ok: true, sessionId, publisherId,
        sessionDescription: result.sessionDescription,
        tracks: result.tracks,
        requiresImmediateRenegotiation: !!result.requiresImmediateRenegotiation,
      });
    }

    if (action === 'renegotiate') {
      const sessionId = String(msg.sessionId || '');
      if (!sessionId ||
          (sessionId !== state.sfuSubscribeSessionId &&
           sessionId !== state.sfuPublishSessionId)) {
        return reply({ ok: false, error: 'Sessão não é sua.' });
      }
      if (!cfValidSdp(msg.sessionDescription, 'answer')) {
        return reply({ ok: false, error: 'Resposta inválida.' });
      }
      const result = await cfApi(
        `/apps/${encodeURIComponent(CF_APP_ID)}/sessions/${encodeURIComponent(sessionId)}/renegotiate`,
        'PUT',
        { sessionDescription: msg.sessionDescription },
        CF_APP_SECRET);
      return reply({ ok: true, ...result });
    }

    return reply({ ok: false, error: 'Ação desconhecida.' });
  } catch (err) {
    // Erro da Cloudflare/rede: cliente cai pro mesh e a sala segue.
    return reply({
      ok: false, fallback: 'mesh',
      error: 'Falha ao falar com a Cloudflare. Usando conexão direta.',
    });
  }
}

// ---------------------------------------------------------------- websocket
const wss = new WebSocketServer({ server: httpServer });

wss.on('connection', (ws) => {
  const state = { id: crypto.randomUUID(), code: null, name: 'Convidado' };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'create-room': {
        const code = newRoomCode();
        rooms.set(code, new Map());
        joinRoom(ws, state, code, msg.name).catch(() => { /* ok */ });
        break;
      }
      case 'join-room': {
        const code = String(msg.code || '').trim().toUpperCase();
        joinRoom(ws, state, code, msg.name).catch(() => { /* ok */ });
        break;
      }
      case 'sfu-request':
        handleSfuRequest(ws, state, msg).catch(() => { /* ok */ });
        break;
      case 'leave':
        leaveRoom(state);
        break;
      case 'set-broadcasting': {
        const room = rooms.get(state.code);
        const me = room && room.get(state.id);
        if (!me) break;
        const want = !!msg.broadcasting;
        if (want && !me.broadcasting) {
          const transmitting = [...room.values()].filter((p) => p.broadcasting).length;
          if (transmitting >= MAX_BROADCASTERS_PER_ROOM) {
            send(ws, {
              type: 'error',
              message: `Já tem ${MAX_BROADCASTERS_PER_ROOM} pessoas transmitindo. Espera uma vaga liberar para transmitir.`,
            });
            break;
          }
        }
        me.broadcasting = want;
        if (!want) {
          // Parou de transmitir: publicação SFU sai do ar e as
          // assinaturas dela param de contar egress.
          cfCleanupParticipant(state.id, { subscriptions: false });
          state.sfuPublishSessionId = null;
        }
        broadcast(room, { type: 'broadcasting', id: state.id, broadcasting: want });
        break;
      }
      case 'signal': {
        // Repassa offer/answer/ICE só para o destinatário, dentro da mesma sala.
        const room = rooms.get(state.code);
        const target = room && room.get(String(msg.to || ''));
        if (target) send(target.ws, { type: 'signal', from: state.id, data: msg.data });
        break;
      }
      case 'chat': {
        const room = rooms.get(state.code);
        if (!room) break;
        const text = String(msg.text || '').trim().slice(0, MAX_CHAT_LENGTH);
        if (!text) break;
        broadcast(room, {
          type: 'chat', fromId: state.id, name: state.name, text, ts: Date.now(),
        });
        break;
      }
      case 'ping':
        send(ws, { type: 'pong' });
        break;
    }
  });

  ws.on('close', () => leaveRoom(state));
  ws.on('error', () => leaveRoom(state));
});

// Derruba conexões mortas (celular que saiu da rede, aba congelada etc.)
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

httpServer.listen(PORT, () => {
  console.log(`HypesCast no ar: http://localhost:${PORT}`);
});
