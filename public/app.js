'use strict';
/*
 * HypesCast — cliente.
 *
 * Como funciona: o servidor apresenta as pessoas (sala + chat) e repassa
 * a sinalização. O vídeo tem dois caminhos:
 *  - SFU (Cloudflare Realtime configurada no servidor): quem transmite
 *    manda UMA cópia 720p60 pro servidor da Cloudflare e cada espectador
 *    assina de lá — padrão Discord, qualidade igual mesmo com sala cheia
 *    e rede fechada resolvida pelo TURN da Cloudflare.
 *  - Mesh (fallback, sem Cloudflare ou limite do mês atingido): direto
 *    do navegador de quem transmite pra cada espectador, com o orçamento
 *    de upload dividido entre eles.
 * O modo vem na mensagem 'joined' (mediaMode). Se o SFU falhar no meio,
 * cai pro mesh automaticamente, sem derrubar a sala.
 */
// STUN ajuda os dois lados a se acharem; em rede fechada/CGNAT (comum no
// Brasil) só STUN não basta e a tela fica carregando pra sempre — aí quem
// salva é um servidor TURN, que retransmite o vídeo. O TURN entra por
// variável de ambiente no servidor (HYPESCAST_TURN_*), sem mexer no código:
// o cliente busca a lista em /ice-servers e cai nestes STUN se falhar.
let ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
fetch('/ice-servers', { cache: 'no-store' })
  .then((r) => (r.ok ? r.json() : null))
  .then((d) => { if (d && Array.isArray(d.iceServers) && d.iceServers.length) ICE_SERVERS = d.iceServers; })
  .catch(() => { /* fica com os STUN padrão */ });

const $ = (id) => document.getElementById(id);
const els = {
  status: $('status-conexao'), lobby: $('lobby'), sala: $('sala'),
  nome: $('nome'), codigo: $('codigo'), lobbyErro: $('lobby-erro'),
  salaCodigo: $('sala-codigo'), salaErro: $('sala-erro'),
  videos: $('videos'), palco: $('palco'), palcoVazio: $('palco-vazio'),
  palcoMsg: $('palco-msg'),
  btnTransmitir: $('btn-transmitir'), btnTransmitirInteira: $('btn-transmitir-inteira'),
  btnParar: $('btn-parar'),
  btnGravar: $('btn-gravar'),
  participantes: $('participantes'), qtd: $('qtd'),
  chat: $('chat'), chatInput: $('chat-input'),
  btnAtualizar: $('btn-atualizar'),
  loading: $('loading'), loadingVideo: $('loading-video'),
  esperandoVideo: $('esperando-video'), chamaFallback: $('chama-fallback'),
};

let ws = null;
let wsReady = false;
let reconnectTimer = null;
let reconnectDelay = 1000;
let manualClose = false;

let selfId = null;
let roomCode = null;
let participants = new Map(); // id -> {id,name,broadcasting}
let localStream = null;       // minha tela, quando eu transmito
let recordingStream = null;   // captura separada da gravação (não mexe na transmissão)
let recorder = null;
let recordingChunks = [];
let recordingMime = '';
let recordingStartedAt = 0;
let recordingTimer = null;
let maxBroadcasters = 4;      // limite de transmissores simultâneos (vem do servidor)
// Uma conexão por direção: "out:<id>" = eu envio minha tela para a pessoa;
// "in:<id>" = recebo a tela dela. Assim, quem transmite também assiste os
// outros transmissores sem as ofertas se chocarem.
let peers = new Map();        // "out:<id>" | "in:<id>" -> RTCPeerConnection
let pendingIce = new Map();   // mesma chave -> [candidate,...] antes do remoteDescription
let tiles = new Map();        // broadcasterId -> { tile, video, nome }
let naoAssistindo = new Set(); // transmissores que fechei no X (parar de assistir)
let tentativas = new Map();    // broadcasterId -> retries automáticos seguidos
let mediaMode = 'mesh';        // 'sfu' (Cloudflare) | 'mesh' (direto)
let sfuPublishPc = null;       // minha conexão de publicação no SFU
let sfuSubscribePc = null;     // minha conexão de assinatura no SFU
let sfuSubscribeSessionId = null;
let sfuMidToPublisher = new Map(); // mid recebido -> broadcasterId
let sfuSubscriptions = new Set();  // broadcasterIds que assino no SFU
let sfuQueue = Promise.resolve();  // serializa operações da mesma sessão
let sfuPending = new Map();    // requestId -> {resolve, timer}
let sfuSeq = 0;
const MAX_TENTATIVAS = 3;
const TILE_TIMEOUT_MS = 12000; // sem vídeo nesse tempo = mostra erro + tentar de novo

// ------------------------------------------------------------- loading
// Tela de abertura com o vídeo aprovado. Sai com fade quando o app conecta,
// respeitando um tempo mínimo pra animação aparecer e um teto máximo pra
// nunca travar ninguém (mesmo se a conexão demorar ou falhar). Clique/toque
// pula; se o vídeo falhar, o app abre normal.
const LOADING_MIN_MS = 2000;
const LOADING_MAX_MS = 4000;
const loadingStartedAt = Date.now();
let loadingDismissed = false;
let loadingReady = false;

function dismissLoading() {
  if (loadingDismissed || !els.loading) return;
  loadingDismissed = true;
  els.loading.classList.add('saindo');
  setTimeout(() => {
    if (els.loadingVideo) {
      try { els.loadingVideo.pause(); } catch { /* ok */ }
      els.loadingVideo.removeAttribute('src');
      els.loadingVideo.load();
    }
    els.loading.remove();
  }, 650);
}
function loadingAppReady() {
  if (loadingReady) return;
  loadingReady = true;
  const restante = LOADING_MIN_MS - (Date.now() - loadingStartedAt);
  setTimeout(dismissLoading, Math.max(0, restante));
}
if (els.loading) {
  els.loading.addEventListener('click', dismissLoading);
  setTimeout(dismissLoading, LOADING_MAX_MS);
  if (els.loadingVideo) {
    els.loadingVideo.addEventListener('error', dismissLoading);
    const tocando = els.loadingVideo.play();
    if (tocando && tocando.catch) tocando.catch(dismissLoading);
  } else {
    dismissLoading();
  }
}

// Gota viva do palco livre: se o vídeo falhar, volta pro foguinho/gotinha.
function esperandoFallback() {
  if (els.esperandoVideo) els.esperandoVideo.hidden = true;
  if (els.chamaFallback) els.chamaFallback.hidden = false;
}
if (els.esperandoVideo) {
  els.esperandoVideo.addEventListener('error', esperandoFallback);
  const tocando = els.esperandoVideo.play();
  if (tocando && tocando.catch) tocando.catch(esperandoFallback);
} else {
  esperandoFallback();
}

els.nome.value = localStorage.getItem('hypescast-nome') || '';
const roomFromUrl = new URLSearchParams(location.search).get('room');
if (roomFromUrl) els.codigo.value = roomFromUrl.trim().toUpperCase().slice(0, 10);
else {
  // Última sala em que ele esteve: campo já preenchido, é só clicar Entrar.
  try {
    const ultimo = localStorage.getItem('hypescast-ultimo-codigo');
    if (ultimo) els.codigo.value = ultimo.trim().toUpperCase().slice(0, 10);
  } catch { /* localStorage indisponível: segue normal */ }
}

// Voltou de um clique em "Atualizar": reentra sozinho na mesma sala, com o
// mesmo nome. Transmissão NÃO volta sozinha — apertar Transmitir de novo.
let reentrarPendente = false;
try {
  const salvo = JSON.parse(sessionStorage.getItem('hypescast-reentrar') || 'null');
  sessionStorage.removeItem('hypescast-reentrar');
  if (salvo && salvo.codigo) {
    if (salvo.nome) els.nome.value = salvo.nome;
    roomCode = String(salvo.codigo).trim().toUpperCase().slice(0, 10);
    els.codigo.value = roomCode;
    reentrarPendente = true;
  }
} catch { /* sessionStorage indisponível: segue normal */ }

// ------------------------------------------------------------- utilidades
function setStatus(texto, classe) {
  els.status.textContent = '● ' + texto;
  els.status.className = 'status ' + (classe || '');
}
function showError(el, texto) {
  el.textContent = texto;
  el.hidden = !texto;
}
function myName() {
  const nome = els.nome.value.trim() || 'Convidado';
  localStorage.setItem('hypescast-nome', nome);
  return nome;
}
function broadcasters() {
  return [...participants.values()].filter((p) => p.broadcasting);
}
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ------------------------------------------------------------- sons
// Dois sons curtos sintetizados (sem arquivos externos), pedidos pelo
// Matheus: A) alguém da sala parou de transmitir — dois tons graves
// descendentes, tipo "desligou"; B) eu parei de assistir/saí da
// transmissão — dois toques suaves e agudos, bem diferentes do A.
// As prévias em artes/som-*.wav usam exatamente estas frequências,
// durações e envelope.
const SONS = {
  parouDeTransmitir: {
    tipo: 'triangle', volume: 0.45,
    notas: [
      { freq: 392.00, inicio: 0.00, dur: 0.18 },
      { freq: 261.63, inicio: 0.16, dur: 0.30 },
    ],
  },
  pareiDeAssistir: {
    tipo: 'sine', volume: 0.38,
    notas: [
      { freq: 659.25, inicio: 0.00, dur: 0.14 },
      { freq: 880.00, inicio: 0.15, dur: 0.18 },
    ],
  },
};
let audioCtx = null;
function desbloquearAudio() {
  // Autoplay policy: só cria/resume o AudioContext em gesto do usuário.
  try {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioCtx = new Ctx();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => { /* ok */ });
  } catch { /* sem áudio: segue em silêncio, sem quebrar nada */ }
}
window.addEventListener('pointerdown', desbloquearAudio, { capture: true });
window.addEventListener('keydown', desbloquearAudio, { capture: true });

function agendarSom(som) {
  const agora = audioCtx.currentTime;
  for (const nota of som.notas) {
    const osc = audioCtx.createOscillator();
    const ganho = audioCtx.createGain();
    osc.type = som.tipo;
    osc.frequency.value = nota.freq;
    const t0 = agora + nota.inicio;
    ganho.gain.setValueAtTime(0.0001, t0);
    ganho.gain.linearRampToValueAtTime(som.volume, t0 + 0.012);
    ganho.gain.exponentialRampToValueAtTime(0.0001, t0 + nota.dur);
    osc.connect(ganho).connect(audioCtx.destination);
    osc.start(t0);
    osc.stop(t0 + nota.dur + 0.02);
  }
}
function tocarSom(nome) {
  try {
    if (!audioCtx) return; // nenhum gesto ainda: silêncio, sem erro
    if (audioCtx.state === 'running') { agendarSom(SONS[nome]); return; }
    // Suspenso (ex.: clique em Sair acabou de acontecer): tenta resumir,
    // mas só toca se liberar na hora — nada de som atrasado minutos depois.
    const pedidoEm = Date.now();
    audioCtx.resume().then(() => {
      if (audioCtx.state === 'running' && Date.now() - pedidoEm < 800) {
        agendarSom(SONS[nome]);
      }
    }).catch(() => { /* bloqueado: silêncio */ });
  } catch { /* áudio indisponível: silêncio */ }
}
function estouAssistindoAlguem() {
  return [...tiles.keys()].some((id) => id !== selfId);
}

// ------------------------------------------------------------- websocket
function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);
  setStatus('conectando…');

  ws.onopen = () => {
    wsReady = true;
    reconnectDelay = 1000;
    setStatus('conectado', 'ok');
    loadingAppReady();
    // Reconexão automática: volta para a mesma sala sem o usuário fazer nada.
    if (roomCode) send({ type: 'join-room', code: roomCode, name: myName() });
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleMessage(msg);
  };
  ws.onclose = () => {
    wsReady = false;
    setStatus('desconectado', 'ruim');
    if (!manualClose) {
      setStatus(`reconectando em ${Math.round(reconnectDelay / 1000)}s…`, 'ruim');
      reconnectTimer = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 15000);
    }
  };
  ws.onerror = () => { try { ws.close(); } catch { /* já fechado */ } };
}
function send(msg) {
  if (ws && wsReady) ws.send(JSON.stringify(msg));
}
function reconnectNow() {
  clearTimeout(reconnectTimer);
  reconnectDelay = 1000;
  if (ws) { manualClose = true; try { ws.close(); } catch { /* ok */ } }
  manualClose = false;
  connect();
}

// ------------------------------------------------- Cloudflare SFU
// Pedidos ao servidor (que chama a API da Cloudflare com o segredo).
function sfuRequest(action, payload) {
  return new Promise((resolve) => {
    const requestId = ++sfuSeq;
    const timer = setTimeout(() => {
      sfuPending.delete(requestId);
      resolve({ ok: false, fallback: 'mesh', error: 'Tempo esgotado.' });
    }, 15000);
    sfuPending.set(requestId, { resolve, timer });
    send({ type: 'sfu-request', requestId, action, ...(payload || {}) });
  });
}
function enqueueSfu(fn) {
  const run = () => fn();
  sfuQueue = sfuQueue.then(run, run);
  return sfuQueue;
}
// A API da Cloudflare não usa trickle ICE: espera os candidatos
// juntarem (com teto) antes de mandar a oferta/resposta.
function waitIceGathering(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, 2500);
    function done() {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    }
    function check() {
      if (pc.iceGatheringState === 'complete') done();
    }
    pc.addEventListener('icegatheringstatechange', check);
  });
}
function tocarVideoTile(id, t) {
  t.video.play().catch(() => {
    // Autoplay com som bloqueado: toca mudo (imagem aparece) e o som
    // volta num clique no próprio vídeo.
    t.video.muted = true;
    t.video.play().catch(() => { /* segue pro timeout do tile */ });
    mostrarStatusTile(id, '🔇 Toque no vídeo pra ouvir o som');
    t.video.addEventListener('click', function desmutar() {
      t.video.muted = false;
      mostrarStatusTile(id, '');
      t.video.removeEventListener('click', desmutar);
    });
  });
}

// Publica minha tela no SFU: UMA cópia 720p60 a 7 Mbps (padrão Discord),
// não importa quantos assistam. Lança erro se o SFU recusar — quem
// chama cai pro mesh.
async function publishSfu(semH264) {
  stopSfuPublish(false);
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  sfuPublishPc = pc;
  const tracks = [];
  for (const track of localStream.getTracks()) {
    const transceiver = pc.addTransceiver(track, {
      direction: 'sendonly', streams: [localStream],
    });
    tracks.push({
      mid: null, // preenchido depois da oferta (mid só existe aí)
      trackName: track.kind === 'audio' ? 'screen-audio' : 'screen-video',
      transceiver,
    });
    const sender = transceiver.sender;
    try {
      const params = sender.getParameters();
      params.encodings = [{
        ...(params.encodings && params.encodings[0]),
        ...(track.kind === 'video'
          ? { maxBitrate: 7_000_000, maxFramerate: 60, scaleResolutionDownBy: 1.5 }
          : { maxBitrate: 128_000 }),
      }];
      if (track.kind === 'video') params.degradationPreference = 'balanced';
      await sender.setParameters(params).catch(() => { /* ok */ });
    } catch { /* segue com o padrão */ }
    if (track.kind === 'video' && !semH264) {
      try {
        const codecs = (RTCRtpSender.getCapabilities('video') || {}).codecs || [];
        const h264 = codecs.filter((c) => /h264/i.test(c.mimeType));
        if (h264.length && transceiver.setCodecPreferences) {
          transceiver.setCodecPreferences(
            [...h264, ...codecs.filter((c) => !/h264/i.test(c.mimeType))]);
        }
      } catch { /* padrão do navegador */ }
    }
  }
  pc.onconnectionstatechange = () => {
    if (sfuPublishPc !== pc) return;
    if (pc.connectionState === 'failed' && localStream) {
      // Publicação caiu: tenta de novo uma vez, depois mesh.
      publishSfu(true).catch(() => {
        if (!localStream) return;
        systemMsg('Conexão com o servidor de vídeo caiu. Usando conexão direta.');
        for (const p of participants.values()) {
          if (p.id !== selfId) createPeerForViewer(p.id);
        }
      });
    }
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitIceGathering(pc);
  for (const t of tracks) t.mid = t.transceiver.mid;
  const res = await sfuRequest('publish', {
    sessionDescription: pc.localDescription,
    tracks: tracks.map(({ mid, trackName }) => ({ mid, trackName })),
  });
  if (!res.ok) {
    if (sfuPublishPc === pc) sfuPublishPc = null;
    try { pc.close(); } catch { /* ok */ }
    throw new Error(res.error || 'SFU recusou a publicação.');
  }
  await pc.setRemoteDescription(res.sessionDescription);
  console.info('[HypesCast] Transmitindo via Cloudflare SFU (720p60, 7 Mbps, 1 cópia).');
}
function stopSfuPublish(notifyServer = true) {
  if (sfuPublishPc) {
    try { sfuPublishPc.close(); } catch { /* ok */ }
    sfuPublishPc = null;
  }
  if (notifyServer) sfuRequest('unpublish').catch(() => { /* ok */ });
}

function ensureSfuSubscribePc() {
  if (sfuSubscribePc &&
      !['closed', 'failed'].includes(sfuSubscribePc.connectionState)) {
    return sfuSubscribePc;
  }
  if (sfuSubscribePc) { try { sfuSubscribePc.close(); } catch { /* ok */ } }
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  sfuSubscribePc = pc;
  sfuSubscribeSessionId = null; // sessão nova no servidor também
  sfuMidToPublisher.clear();
  sfuSubscriptions.clear();
  pc.ontrack = (ev) => {
    if (sfuSubscribePc !== pc) return;
    const publisherId = sfuMidToPublisher.get(ev.transceiver.mid);
    if (!publisherId || naoAssistindo.has(publisherId)) return;
    const p = participants.get(publisherId);
    const t = ensureTile(publisherId, p ? p.name : 'Convidado');
    if (!t.video.srcObject) t.video.srcObject = new MediaStream();
    if (!t.video.srcObject.getTracks().includes(ev.track)) {
      t.video.srcObject.addTrack(ev.track);
    }
    tocarVideoTile(publisherId, t);
    updateStage();
  };
  pc.onconnectionstatechange = () => {
    if (sfuSubscribePc !== pc) return;
    if (pc.connectionState === 'failed') {
      const ids = [...sfuSubscriptions];
      sfuSubscribePc = null;
      sfuSubscribeSessionId = null;
      sfuSubscriptions.clear();
      sfuMidToPublisher.clear();
      for (const id of ids) agendarRetry(id);
    }
  };
  return pc;
}

// Assina a tela de um transmissor pelo SFU. Serializado: a API exige
// terminar cada renegociação antes da próxima na mesma sessão.
function subscribeSfu(publisherId) {
  return enqueueSfu(async () => {
    if (mediaMode !== 'sfu' || naoAssistindo.has(publisherId)) return;
    const pc = ensureSfuSubscribePc();
    const forceNewSession = !sfuSubscribeSessionId;
    const res = await sfuRequest('subscribe', { publisherId, forceNewSession });
    if (!res.ok) throw new Error(res.error || 'SFU recusou a assinatura.');
    sfuSubscribeSessionId = res.sessionId;
    for (const t of res.tracks || []) {
      if (t && !t.errorCode && t.mid != null) {
        sfuMidToPublisher.set(String(t.mid), publisherId);
      }
    }
    sfuSubscriptions.add(publisherId);
    await pc.setRemoteDescription(res.sessionDescription);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitIceGathering(pc);
    const ren = await sfuRequest('renegotiate', {
      sessionId: sfuSubscribeSessionId,
      sessionDescription: pc.localDescription,
    });
    if (!ren.ok) throw new Error(ren.error || 'Renegociação recusada.');
  });
}
function closeSfuSubscription(publisherId, notifyServer = true) {
  sfuSubscriptions.delete(publisherId);
  for (const [mid, id] of sfuMidToPublisher) {
    if (id === publisherId) sfuMidToPublisher.delete(mid);
  }
  if (notifyServer) {
    sfuRequest('close-subscription', { publisherId }).catch(() => { /* ok */ });
  }
}
function closeSfuSubscribe() {
  if (sfuSubscribePc) {
    try { sfuSubscribePc.close(); } catch { /* ok */ }
    sfuSubscribePc = null;
  }
  sfuSubscribeSessionId = null;
  sfuSubscriptions.clear();
  sfuMidToPublisher.clear();
}
// Assina com fallback: se o SFU falhar, pede a tela direto (mesh).
function assistirTransmissor(publisherId, tentativa = 0) {
  if (mediaMode !== 'sfu' || sfuSubscriptions.has(publisherId)) return;
  subscribeSfu(publisherId).catch((e) => {
    // Publicação pode ainda não ter registrado no SFU: espera um pouco
    // e tenta de novo antes de cair pro mesh.
    if (tentativa < 3 && !naoAssistindo.has(publisherId)) {
      setTimeout(() => assistirTransmissor(publisherId, tentativa + 1), 800);
      return;
    }
    console.warn('[HypesCast] SFU falhou, pedindo direto:', e.message);
    if (!naoAssistindo.has(publisherId)) {
      send({ type: 'signal', to: publisherId, data: { kind: 'quero-assistir', tentativa: 0 } });
    }
  });
}

// ------------------------------------------------------------- mensagens
function handleMessage(msg) {
  switch (msg.type) {
    case 'joined': {
      reentrarPendente = false;
      const wasReconnect = roomCode === msg.code && selfId !== null;
      selfId = msg.selfId;
      roomCode = msg.code;
      try { localStorage.setItem('hypescast-ultimo-codigo', msg.code); } catch { /* ok */ }
      if (msg.maxBroadcasters) maxBroadcasters = msg.maxBroadcasters;
      mediaMode = msg.mediaMode === 'sfu' ? 'sfu' : 'mesh';
      if (Array.isArray(msg.iceServers) && msg.iceServers.length) {
        ICE_SERVERS = msg.iceServers; // inclui TURN temporário, se houver
      }
      participants = new Map(msg.participants.map((p) => [p.id, p]));
      showRoom();
      renderParticipants();
      for (const p of participants.values()) {
        if (p.broadcasting && p.id !== selfId && !naoAssistindo.has(p.id)) {
          ensureTile(p.id, p.name);
          mostrarStatusTile(p.id, 'Conectando…');
          armarTimeoutTile(p.id);
          assistirTransmissor(p.id); // no mesh, quem transmite me chama
        }
      }
      updateStage();
      if (!wasReconnect) systemMsg(`Você entrou na sala ${msg.code}.`);
      // Se eu estava transmitindo e a conexão caiu, retomo o palco.
      if (localStream) {
        send({ type: 'set-broadcasting', broadcasting: true });
        retomarTransmissao();
      }
      break;
    }
    case 'participant-joined': {
      participants.set(msg.participant.id, msg.participant);
      renderParticipants();
      systemMsg(`${msg.participant.name} entrou.`);
      // Novo espectador enquanto eu transmito: no mesh abro uma conexão
      // para ele; no SFU ele assina sozinho da Cloudflare.
      if (localStream && mediaMode !== 'sfu' && msg.participant.id !== selfId) {
        createPeerForViewer(msg.participant.id);
      }
      break;
    }
    case 'participant-left': {
      const p = participants.get(msg.id);
      // Saiu da sala transmitindo = parou de transmitir pros outros: som A.
      if (p && p.broadcasting && msg.id !== selfId) tocarSom('parouDeTransmitir');
      participants.delete(msg.id);
      naoAssistindo.delete(msg.id);
      closeSfuSubscription(msg.id, false); // servidor já limpou
      closePeer('out:' + msg.id);
      closePeer('in:' + msg.id);
      removeTile(msg.id);
      renderParticipants();
      if (p) systemMsg(`${p.name} saiu.`);
      updateStage();
      break;
    }
    case 'broadcasting': {
      const p = participants.get(msg.id);
      const estavaTransmitindo = !!(p && p.broadcasting);
      if (p) p.broadcasting = msg.broadcasting;
      // Outra pessoa parou de transmitir: som A pra quem está na sala.
      // Quem parou a própria transmissão não ouve (já sabe que parou).
      if (!msg.broadcasting && msg.id !== selfId && estavaTransmitindo) {
        tocarSom('parouDeTransmitir');
      }
      if (msg.broadcasting && msg.id !== selfId && !naoAssistindo.has(msg.id)) {
        ensureTile(msg.id, p ? p.name : 'Convidado');
        mostrarStatusTile(msg.id, 'Conectando…');
        armarTimeoutTile(msg.id);
        assistirTransmissor(msg.id);
      }
      if (!msg.broadcasting && msg.id !== selfId) {
        // Parou de transmitir: limpa o "não assistir" pra próxima
        // transmissão dele aparecer normal de novo.
        naoAssistindo.delete(msg.id);
        closeSfuSubscription(msg.id, false);
        closePeer('in:' + msg.id);
        removeTile(msg.id);
      }
      renderParticipants();
      updateStage();
      break;
    }
    case 'signal':
      handleSignal(msg.from, msg.data).catch((e) => console.warn('signal', e));
      break;
    case 'sfu-publication':
      // Publicação pronta no SFU: assina se ainda não estiver assistindo.
      if (msg.id !== selfId && !naoAssistindo.has(msg.id) && tiles.has(msg.id)) {
        assistirTransmissor(msg.id);
      }
      break;
    case 'sfu-response': {
      const pending = sfuPending.get(msg.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        sfuPending.delete(msg.requestId);
        pending.resolve(msg);
      }
      break;
    }
    case 'chat':
      addChat(msg.name, msg.text, msg.fromId === selfId);
      break;
    case 'error':
      if (reentrarPendente && !selfId) {
        // Sala sumiu enquanto atualizava: volta pro lobby com o aviso.
        reentrarPendente = false;
        if (roomCode) els.codigo.value = roomCode;
        roomCode = null;
        showError(els.lobbyErro, 'Não consegui voltar pra sala. Clica em Entrar pra tentar de novo.');
        break;
      }
      showError(roomCode ? els.salaErro : els.lobbyErro, msg.message);
      // Se o servidor recusou meu palco (4 já transmitindo), paro local.
      if (localStream && /transmitindo/.test(msg.message)) stopBroadcast(false);
      break;
  }
}

// ------------------------------------------------------------- interface
function showRoom() {
  els.lobby.hidden = true;
  els.sala.hidden = false;
  els.salaCodigo.textContent = roomCode;
  showError(els.lobbyErro, '');
  history.replaceState(null, '', `?room=${roomCode}`);
}
function renderParticipants() {
  els.qtd.textContent = participants.size;
  els.participantes.innerHTML = [...participants.values()].map((p) => `
    <li>${escapeHtml(p.name)}${p.id === selfId ? ' (você)' : ''}
      ${p.broadcasting && naoAssistindo.has(p.id)
        ? `<button type="button" class="voltar-assistir" data-voltar="${escapeHtml(p.id)}"
             title="Voltar a assistir" aria-label="Voltar a assistir ${escapeHtml(p.name)}">▶</button>`
        : ''}
      ${p.broadcasting ? '<span class="tag">📺 TRANSMITINDO</span>' : ''}</li>`).join('');
}
function updateStage() {
  const lista = broadcasters();
  const iAmBroadcasting = !!localStream;
  const cheio = !iAmBroadcasting && lista.length >= maxBroadcasters;
  els.btnTransmitir.hidden = iAmBroadcasting;
  els.btnTransmitirInteira.hidden = iAmBroadcasting;
  els.btnParar.hidden = !iAmBroadcasting;
  els.btnTransmitir.disabled = cheio;
  els.btnTransmitirInteira.disabled = cheio;
  els.btnTransmitir.textContent = cheio
    ? `📺 Palco cheio (${lista.length}/${maxBroadcasters} transmitindo)`
    : '📺 Transmitir tela';
  els.btnTransmitirInteira.textContent = 'Transmitir tela inteira';
  els.palcoVazio.hidden = tiles.size > 0;
  if (els.esperandoVideo && !els.esperandoVideo.hidden) {
    if (tiles.size === 0) {
      const tocando = els.esperandoVideo.play();
      if (tocando && tocando.catch) tocando.catch(() => {});
    } else {
      els.esperandoVideo.pause();
    }
  }
  if (tiles.size === 0) {
    els.palcoMsg.innerHTML = lista.some((p) => p.id !== selfId)
      ? 'Você parou de assistir. Pra voltar, aperta o ▶ do lado do nome na lista.'
      : 'Palco livre. Alguém precisa apertar <strong>Transmitir tela</strong>.';
  }
}
function ensureTile(id, nome) {
  let t = tiles.get(id);
  if (!t) {
    const tile = document.createElement('div');
    tile.className = 'tile';
    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    video.controls = true;
    const aoVivo = document.createElement('div');
    aoVivo.className = 'tile-ao-vivo';
    aoVivo.textContent = '● AO VIVO';
    const rotulo = document.createElement('div');
    rotulo.className = 'tile-nome';
    const cheia = document.createElement('button');
    cheia.className = 'tile-cheia';
    cheia.type = 'button';
    cheia.title = 'Tela cheia';
    cheia.textContent = '⛶';
    cheia.addEventListener('click', () => {
      if (tile.requestFullscreen) tile.requestFullscreen().catch(() => { /* ok */ });
    });
    const status = document.createElement('div');
    status.className = 'tile-status';
    status.hidden = true;
    tile.append(video, aoVivo, rotulo, cheia, status);
    if (id !== selfId) {
      // X bem discreto pra parar de assistir só esta tela (sem sair da
      // sala). Sem texto na tela; o nome fica só no title/aria-label.
      tile.classList.add('tile-assistindo');
      const fechar = document.createElement('button');
      fechar.className = 'tile-fechar';
      fechar.type = 'button';
      fechar.title = 'Parar de assistir';
      fechar.setAttribute('aria-label', 'Parar de assistir');
      fechar.textContent = '×';
      fechar.addEventListener('click', () => pararDeAssistir(id));
      tile.appendChild(fechar);
    }
    els.videos.appendChild(tile);
    t = { tile, video, rotulo, status, timer: null };
    if (id !== selfId) {
      // Vídeo chegou e tocou: some o aviso e zera os retries.
      video.addEventListener('playing', () => {
        tentativas.delete(id);
        mostrarStatusTile(id, '');
      });
    }
    tiles.set(id, t);
  }
  t.rotulo.textContent = nome + (id === selfId ? ' (você)' : '');
  els.videos.dataset.count = String(tiles.size);
  els.palcoVazio.hidden = tiles.size > 0;
  return t;
}
// Aviso no meio do tile (conectando / falhou). Antes, quando a conexão
// não fechava (rede fechada sem TURN, autoplay bloqueado...), o tile
// ficava preto em loading infinito, sem explicação e sem saída.
function mostrarStatusTile(id, texto, comBotao) {
  const t = tiles.get(id);
  if (!t || !t.status) return;
  clearTimeout(t.timer); t.timer = null;
  if (!texto) { t.status.hidden = true; t.status.innerHTML = ''; return; }
  t.status.hidden = false;
  t.status.innerHTML = '';
  const span = document.createElement('span');
  span.textContent = texto;
  t.status.appendChild(span);
  if (comBotao) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Tentar de novo';
    btn.addEventListener('click', () => { tentativas.delete(id); pedirTelaDeNovo(id); });
    t.status.appendChild(btn);
  }
}
function armarTimeoutTile(id) {
  const t = tiles.get(id);
  if (!t) return;
  clearTimeout(t.timer);
  t.timer = setTimeout(() => {
    if (t.video.readyState >= 2 && !t.video.paused) return; // já tá tocando
    mostrarStatusTile(id,
      'Não consegui conectar com essa tela. Pode ser a rede de um dos lados. Tenta de novo:',
      true);
  }, TILE_TIMEOUT_MS);
}
// Pede uma oferta nova pro transmissor (mesmo sinal do ▶). A partir da
// 2ª tentativa pede sem preferência de H.264, caso o codec seja o problema.
function pedirTelaDeNovo(id) {
  const p = participants.get(id);
  if (!p || !p.broadcasting || naoAssistindo.has(id)) return;
  const n = tentativas.get(id) || 0;
  mostrarStatusTile(id, n ? `Reconectando… (tentativa ${n + 1})` : 'Conectando…');
  armarTimeoutTile(id);
  if (mediaMode === 'sfu') {
    // Fecha a assinatura velha e assina de novo pelo SFU; se falhar,
    // pede direto pro transmissor (mesh).
    closeSfuSubscription(id);
    subscribeSfu(id).catch(() => {
      if (!naoAssistindo.has(id)) {
        send({ type: 'signal', to: id, data: { kind: 'quero-assistir', tentativa: n } });
      }
    });
    return;
  }
  send({ type: 'signal', to: id, data: { kind: 'quero-assistir', tentativa: n } });
}
function agendarRetry(id) {
  if (naoAssistindo.has(id)) return;
  const n = (tentativas.get(id) || 0) + 1;
  if (n > MAX_TENTATIVAS) {
    mostrarStatusTile(id,
      'Não consegui conectar com essa tela. Pode ser a rede de um dos lados. Tenta de novo:',
      true);
    return;
  }
  tentativas.set(id, n);
  setTimeout(() => pedirTelaDeNovo(id), 1000 * n);
}
function removeTile(id) {
  const t = tiles.get(id);
  if (!t) return;
  clearTimeout(t.timer);
  tentativas.delete(id);
  t.video.srcObject = null;
  t.tile.remove();
  tiles.delete(id);
  els.videos.dataset.count = String(tiles.size);
  els.palcoVazio.hidden = tiles.size > 0;
}
// Fecha só a tela de um transmissor: encerra minha conexão de recebimento
// ("in:<id>") e some com o tile, sem sair da sala, sem mexer nas outras
// telas nem na minha transmissão. Pra voltar, o ▶ na lista de
// participantes pede uma oferta nova pra ele (sinal "quero-assistir").
function pararDeAssistir(id) {
  if (id === selfId || !tiles.has(id)) return;
  naoAssistindo.add(id);
  if (mediaMode === 'sfu') {
    // Fecha a assinatura no SFU: para de baixar (e de contar egress).
    closeSfuSubscription(id);
  } else {
    const t = tiles.get(id);
    if (t && t.video.srcObject) {
      for (const track of t.video.srcObject.getTracks()) {
        try { track.stop(); } catch { /* ok */ }
      }
    }
  }
  closePeer('in:' + id);
  removeTile(id);
  tocarSom('pareiDeAssistir');
  renderParticipants();
  updateStage();
}
function voltarAAssistir(id) {
  const p = participants.get(id);
  if (!p || !p.broadcasting) return;
  naoAssistindo.delete(id);
  ensureTile(id, p.name); // tile aparece na hora; o vídeo chega na oferta
  tentativas.delete(id);
  pedirTelaDeNovo(id);
  renderParticipants();
  updateStage();
}
function systemMsg(texto) {
  const div = document.createElement('div');
  div.className = 'sistema';
  div.textContent = texto;
  els.chat.appendChild(div);
  els.chat.scrollTop = els.chat.scrollHeight;
}
function addChat(nome, texto, eu) {
  const div = document.createElement('div');
  div.className = 'msg' + (eu ? ' eu' : '');
  div.innerHTML = `<b>${escapeHtml(nome)}:</b> ${escapeHtml(texto)}`;
  els.chat.appendChild(div);
  els.chat.scrollTop = els.chat.scrollHeight;
}
async function copyText(texto, btn) {
  try {
    await navigator.clipboard.writeText(texto);
    const original = btn.textContent;
    btn.textContent = 'Copiado ✓';
    setTimeout(() => { btn.textContent = original; }, 1600);
  } catch {
    prompt('Copie aqui:', texto);
  }
}

// ------------------------------------------------------------- webrtc
function newPeer(chave) {
  // Não apaga o pendingIce aqui: candidato que chegou antes da oferta
  // precisa sobreviver pra ser aplicado nesta conexão nova.
  const filaIce = pendingIce.get(chave);
  closePeer(chave);
  if (filaIce && filaIce.length) pendingIce.set(chave, filaIce);
  const [dir, remoteId] = [chave.slice(0, chave.indexOf(':')), chave.slice(chave.indexOf(':') + 1)];
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  peers.set(chave, pc);
  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      // dir diz ao outro lado em qual conexão aplicar: quem recebe um ICE
      // "out" aplica na conexão "in" dele, e vice-versa.
      send({ type: 'signal', to: remoteId, data: { kind: 'ice', dir, candidate: ev.candidate } });
    }
  };
  let desconectadoTimer = null;
  pc.onconnectionstatechange = () => {
    if (peers.get(chave) !== pc) return; // conexão velha, já substituída
    if (pc.connectionState === 'connected') {
      clearTimeout(desconectadoTimer);
      if (dir === 'in') tentativas.delete(remoteId);
    } else if (pc.connectionState === 'disconnected') {
      // Pode ser só um soluço de rede: espera 5s antes de desistir.
      clearTimeout(desconectadoTimer);
      desconectadoTimer = setTimeout(() => {
        if (peers.get(chave) === pc && pc.connectionState === 'disconnected') {
          closePeer(chave);
          if (dir === 'in') agendarRetry(remoteId);
        }
      }, 5000);
    } else if (pc.connectionState === 'failed') {
      // ICE não achou caminho (ex.: NAT fechado/CGNAT sem TURN). Antes
      // fechava em silêncio e o tile ficava em loading infinito; agora
      // quem assiste pede uma oferta nova, com limite de tentativas.
      clearTimeout(desconectadoTimer);
      closePeer(chave);
      if (dir === 'in') agendarRetry(remoteId);
    } else if (pc.connectionState === 'closed') {
      clearTimeout(desconectadoTimer);
      closePeer(chave);
    }
  };
  pc.oniceconnectionstatechange = () => {
    if (peers.get(chave) !== pc) return;
    if (pc.iceConnectionState === 'failed') {
      try { pc.restartIce(); } catch { /* segue pro retry da oferta */ }
    }
  };
  return pc;
}
function closePeer(chave) {
  const pc = peers.get(chave);
  if (pc) { try { pc.close(); } catch { /* ok */ } peers.delete(chave); }
  pendingIce.delete(chave);
  // Saiu um espectador: sobra upload pros que ficaram.
  if (chave.startsWith('out:')) aplicarOrcamentoUpload();
}

// ------------------------------------------------- qualidade adaptativa
// Arquitetura mesh: quem transmite manda uma CÓPIA separada do vídeo pra
// cada espectador. Com teto fixo de 10 Mbps por espectador, 3 amigos =
// 30 Mbps de upload — estoura qualquer internet residencial, o WebRTC
// entra em congestionamento e degrada tudo até virar borrão (era o
// "qualidade uma bosta": não faltava bitrate no papel, sobrava cópia).
// Agora existe um ORÇAMENTO TOTAL de upload dividido entre os
// espectadores ativos, reajustado ao vivo quando entra/sai gente.
// Meta: padrão da transmissão antiga do Discord — 720p60 nítido de
// base, 1080p60 só quando cabe (1 espectador), ~6-8 Mbps por fluxo:
//   1 espectador  -> 1080p60, 8 Mbps (padrão Discord Nitro)
//   2             -> 720p60, 7 Mbps cada (14 no total; iguala Discord)
//   3             -> 720p60, ~4,6 Mbps cada (bom, um degrau abaixo)
//   4             -> 720p60, 3,5 Mbps cada (aceitável)
//   5+            -> 540p60, piso 2,5 Mbps (mesh no limite; pra igualar
//                    o Discord com muita gente só com servidor SFU,
//                    que recebe 1 cópia e redistribui — o Discord faz
//                    exatamente isso, por isso não pesa no upload dele)
const ORCAMENTO_UPLOAD = 14_000_000; // teto total de vídeo, bps
const BITRATE_MAX_ESPECTADOR = 8_000_000;
const BITRATE_MIN_ESPECTADOR = 2_500_000;
function perfilPorEspectadores(n) {
  if (n <= 0) return null;
  const bitrate = Math.round(Math.min(
    BITRATE_MAX_ESPECTADOR,
    Math.max(BITRATE_MIN_ESPECTADOR, ORCAMENTO_UPLOAD / n)));
  // Captura é 1920x1080; o encoder reduz antes de comprimir conforme a
  // lotação: 720p com bitrate que cabe fica nítido, enquanto 1080p
  // faminto vira papa. scaleResolutionDownBy é barato (GPU/encoder) e
  // muda ao vivo, sem renegociar a conexão.
  const escala = n === 1 ? 1 : n <= 4 ? 1.5 : 2; // 1080p / 720p / 540p
  return { bitrate, escala };
}
function aplicarOrcamentoUpload() {
  const saidas = [...peers.entries()].filter(([chave]) => chave.startsWith('out:'));
  const perfil = perfilPorEspectadores(saidas.length);
  if (!perfil) return;
  for (const [, pc] of saidas) {
    const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (!sender) continue;
    try {
      const params = sender.getParameters();
      params.encodings = [{
        ...(params.encodings && params.encodings[0]),
        maxBitrate: perfil.bitrate,
        maxFramerate: 60,
        scaleResolutionDownBy: perfil.escala,
      }];
      // 'balanced': se a rede apertar, o encoder equilibra resolução e
      // fps. 'maintain-framerate' derrubava a resolução até virar papa;
      // 'maintain-resolution' segurava quadro e travava o jogo.
      params.degradationPreference = 'balanced';
      sender.setParameters(params).catch(() => { /* navegador não aceitou */ });
    } catch { /* segue com o perfil anterior */ }
  }
  console.info(`[HypesCast] ${saidas.length} espectador(es): ` +
    `${(perfil.bitrate / 1e6).toFixed(1)} Mbps cada, escala ${perfil.escala}`);
}

// Diagnóstico: no console do navegador, `await hypescastStats()` mostra
// bitrate real, fps, resolução enviada, perda e o motivo da limitação
// (bandwidth/cpu/none) de cada espectador. Nada disso aparece na tela.
const statsAnteriores = new Map();
window.hypescastStats = async function hypescastStats() {
  const resultado = [];
  const saidas = [...peers.entries()].filter(([chave]) => chave.startsWith('out:'));
  if (sfuPublishPc) saidas.push(['out:cloudflare-sfu', sfuPublishPc]);
  for (const [chave, pc] of saidas) {
    const relatorio = await pc.getStats();
    let saida = null; let codec = '';
    relatorio.forEach((r) => {
      if (r.type === 'outbound-rtp' && r.kind === 'video') saida = r;
      if (r.type === 'codec' && saida && r.id === saida.codecId) codec = r.mimeType;
    });
    if (!saida) continue;
    const anterior = statsAnteriores.get(chave);
    const agora = saida.timestamp;
    const bitrateReal = anterior && agora > anterior.timestamp
      ? Math.round(8 * (saida.bytesSent - anterior.bytesSent) /
          ((agora - anterior.timestamp) / 1000))
      : null;
    statsAnteriores.set(chave, { bytesSent: saida.bytesSent, timestamp: agora });
    resultado.push({
      espectador: chave.slice(4),
      codec,
      bitrateMbps: bitrateReal ? +(bitrateReal / 1e6).toFixed(2) : null,
      fps: saida.framesPerSecond ?? null,
      resolucao: saida.frameWidth ? `${saida.frameWidth}x${saida.frameHeight}` : null,
      pacotesPerdidos: saida.packetsLost ?? null,
      limitacao: saida.qualityLimitationReason || null,
    });
  }
  console.table(resultado);
  return resultado;
};
async function flushIce(chave, pc) {
  const fila = pendingIce.get(chave) || [];
  pendingIce.delete(chave);
  for (const c of fila) {
    try { await pc.addIceCandidate(c); } catch { /* candidato velho */ }
  }
}

// Lado de quem transmite: uma conexão para cada espectador.
async function createPeerForViewer(viewerId, opcoes) {
  if (!localStream) return;
  const pc = newPeer('out:' + viewerId);
  for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
  // Qualidade adaptativa: o bitrate desta conexão sai do orçamento total
  // de upload dividido pelos espectadores (ver aplicarOrcamentoUpload).
  // Entrou gente nova, todo mundo reajusta junto — ninguém estoura o
  // upload de quem transmite.
  aplicarOrcamentoUpload();
  // Áudio do jogo com teto generoso (Opus): som limpo custa pouco upload.
  const senderAudio = pc.getSenders().find((s) => s.track && s.track.kind === 'audio');
  if (senderAudio) {
    try {
      const params = senderAudio.getParameters();
      params.encodings = [{ ...(params.encodings && params.encodings[0]), maxBitrate: 128_000 }];
      senderAudio.setParameters(params).catch(() => { /* ok */ });
    } catch { /* ok */ }
  }
  // Prefere H.264: VP9/AV1 comprimem ~30% melhor, mas codificar 900p60
  // neles é quase sempre por software e rouba CPU do jogo — o CS trava
  // pra quem transmite. H.264 na maioria dos PCs codifica por hardware
  // (placa de vídeo), então a imagem sai lisa sem pesar. Sem suporte,
  // segue com o codec padrão do navegador, sem erro; no retry de
  // conexão a preferência cai fora (fallback já existente).
  try {
    if (opcoes && opcoes.semH264) throw new Error('retry sem H.264');
    const transceiver = pc.getTransceivers().find(
      (t) => t.sender && t.sender.track && t.sender.track.kind === 'video');
    if (transceiver && typeof transceiver.setCodecPreferences === 'function' &&
        window.RTCRtpSender && typeof RTCRtpSender.getCapabilities === 'function') {
      const codecs = (RTCRtpSender.getCapabilities('video') || {}).codecs || [];
      const h264 = codecs.filter((c) => /h264/i.test(c.mimeType));
      if (h264.length) {
        const resto = codecs.filter((c) => !/h264/i.test(c.mimeType));
        transceiver.setCodecPreferences([...h264, ...resto]);
      }
    }
  } catch { /* navegador não aceitou, segue com o padrão */ }
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  send({ type: 'signal', to: viewerId, data: { kind: 'offer', sdp: pc.localDescription } });
}

async function handleSignal(fromId, data) {
  if (!data) return;
  if (data.kind === 'quero-assistir') {
    // Alguém fechou minha tela no X e quer voltar: mando uma oferta nova.
    if (localStream) {
      createPeerForViewer(fromId, { semH264: (data.tentativa || 0) >= 1 });
    }
    return;
  }
  if (data.kind === 'offer') {
    // Fechei esta tela no X: ignoro ofertas novas até eu voltar pelo ▶.
    if (naoAssistindo.has(fromId)) return;
    // Recebo a tela de quem transmite (mesmo que eu também esteja transmitindo).
    const chave = 'in:' + fromId;
    const pc = newPeer(chave);
    pc.ontrack = (ev) => {
      if (peers.get(chave) !== pc) return; // oferta velha, já substituída
      const p = participants.get(fromId);
      const t = ensureTile(fromId, p ? p.name : 'Convidado');
      t.video.srcObject = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);
      tocarVideoTile(fromId, t);
      updateStage();
    };
    await pc.setRemoteDescription(data.sdp);
    await flushIce(chave, pc);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    send({ type: 'signal', to: fromId, data: { kind: 'answer', sdp: pc.localDescription } });
  } else if (data.kind === 'answer') {
    const chave = 'out:' + fromId;
    const pc = peers.get(chave);
    if (pc) { await pc.setRemoteDescription(data.sdp); await flushIce(chave, pc); }
  } else if (data.kind === 'ice') {
    // ICE "out" do remetente cai na minha conexão "in"; "in" cai na "out".
    const chave = (data.dir === 'out' ? 'in:' : 'out:') + fromId;
    const pc = peers.get(chave);
    if (pc && pc.remoteDescription) {
      try { await pc.addIceCandidate(data.candidate); } catch { /* ok */ }
    } else {
      if (!pendingIce.has(chave)) pendingIce.set(chave, []);
      pendingIce.get(chave).push(data.candidate);
    }
  }
}

function clearRemoteVideos() {
  naoAssistindo.clear(); // sair/reconectar volta a assistir todo mundo
  closeSfuSubscribe();
  for (const chave of [...peers.keys()]) {
    if (chave.startsWith('in:')) closePeer(chave);
  }
  for (const id of [...tiles.keys()]) {
    if (id !== selfId) removeTile(id);
  }
  updateStage();
}

// ------------------------------------------------------------- transmitir
// telaInteira=true: pede a tela inteira (monitor), não aba/janela. A API
// não força 100% — o navegador ainda pode deixar a pessoa trocar no
// seletor —, mas essas opções empurram o máximo para o monitor e escondem
// aba/janela onde o navegador suporta. No app desktop, o Electron já
// entrega a tela principal direto.
async function captureBroadcastStream(telaInteira) {
  // Captura 1920x1080 a 60fps fixos (padrão Discord): nada de 100fps —
  // capturar/codificar acima de 60 só rouba CPU e upload sem ganho
  // visível pra quem assiste, e era parte do borrão. A resolução que
  // cada espectador recebe (1080p/720p/540p) é decidida no encoder
  // pelo orçamento de upload (perfilPorEspectadores), ao vivo.
  // (A gravação de tela continua sem esse teto.)
  const videoBase = {
    width: { ideal: 1920, max: 1920 },
    height: { ideal: 1080, max: 1080 },
    frameRate: { ideal: 60, max: 60 },
  };
  if (!telaInteira) {
    return navigator.mediaDevices.getDisplayMedia({
      video: videoBase,
      audio: true, // som do jogo/aba, se a pessoa marcar "Compartilhar áudio"
    });
  }
  try {
    return await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: 'monitor', ...videoBase },
      audio: true,
      monitorTypeSurfaces: 'include',
      surfaceSwitching: 'exclude',
      selfBrowserSurface: 'exclude',
    });
  } catch (err) {
    if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) throw err;
    // Navegador que rejeita as opções extras: tenta só com o monitor.
    return navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: 'monitor', ...videoBase },
      audio: true,
    });
  }
}

async function startBroadcast(telaInteira) {
  if (localStream) return;
  showError(els.salaErro, '');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    showError(els.salaErro, 'Este navegador não captura tela. Transmita pelo Chrome ou Edge no PC.');
    return;
  }
  els.btnTransmitir.disabled = true;
  els.btnTransmitirInteira.disabled = true;
  try {
    localStream = await captureBroadcastStream(!!telaInteira);
  } catch {
    updateStage(); // cancelou a janela de escolha: volta os botões
    return;
  }
  // Avisa o codificador que é conteúdo em movimento (jogo rápido): ele
  // prioriza fluidez em vez de tratar como texto parado ('detail'), que
  // segurava quadros e travava a transmissão do CS.
  try {
    const videoTrack = localStream.getVideoTracks()[0];
    if (videoTrack && 'contentHint' in videoTrack) videoTrack.contentHint = 'motion';
  } catch { /* navegador não aceitou, segue sem */ }
  // Se a pessoa parar pelo botão do próprio navegador, encerra aqui também.
  localStream.getVideoTracks()[0].addEventListener('ended', () => stopBroadcast(true));

  const me = participants.get(selfId);
  if (me) me.broadcasting = true;
  send({ type: 'set-broadcasting', broadcasting: true });

  const meuTile = ensureTile(selfId, myName());
  meuTile.video.srcObject = localStream;
  meuTile.video.muted = true; // não ouvir o próprio som
  meuTile.video.play().catch(() => { /* ok */ });
  renderParticipants();
  updateStage();

  retomarTransmissao();
}

// Manda minha tela pra sala: SFU se estiver ligado (1 cópia), senão
// mesh (1 cópia por espectador). Se o SFU falhar, cai pro mesh.
function retomarTransmissao() {
  if (!localStream) return;
  if (mediaMode === 'sfu') {
    publishSfu(false).catch((e) => {
      console.warn('[HypesCast] Publicar no SFU falhou, usando mesh:', e.message);
      if (!localStream) return;
      for (const p of participants.values()) {
        if (p.id !== selfId) createPeerForViewer(p.id);
      }
    });
    return;
  }
  for (const p of participants.values()) {
    if (p.id !== selfId) createPeerForViewer(p.id);
  }
}

function stopBroadcast(notifyServer) {
  stopSfuPublish(notifyServer);
  if (localStream) {
    for (const track of localStream.getTracks()) track.stop();
    localStream = null;
  }
  // Fecha só minhas conexões de envio; continuo assistindo os outros.
  for (const chave of [...peers.keys()]) {
    if (chave.startsWith('out:')) closePeer(chave);
  }
  const me = participants.get(selfId);
  if (me) me.broadcasting = false;
  if (notifyServer) send({ type: 'set-broadcasting', broadcasting: false });
  removeTile(selfId);
  renderParticipants();
  updateStage();
}

// ------------------------------------------------------------- gravar tela inteira
function pickRecordingMime() {
  const candidatos = [
    'video/mp4;codecs="avc1.640028,mp4a.40.2"',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  for (const mime of candidatos) {
    try { if (MediaRecorder.isTypeSupported(mime)) return mime; } catch { /* tenta o próximo */ }
  }
  return '';
}
function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
function updateRecordingButton() {
  if (recorder && recorder.state === 'recording') {
    els.btnGravar.textContent =
      `● ${formatElapsed(Date.now() - recordingStartedAt)} — Parar e salvar`;
    els.btnGravar.classList.add('gravando');
  } else {
    els.btnGravar.textContent = '● Gravar tela inteira';
    els.btnGravar.classList.remove('gravando');
  }
}
function recordingFilename(ext) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `hypescast-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${ext}`;
}
function finishRecording() {
  clearInterval(recordingTimer);
  recordingTimer = null;
  const mime = recordingMime || 'video/webm';
  const chunks = recordingChunks;
  recordingChunks = [];
  recorder = null;
  if (recordingStream) {
    for (const track of recordingStream.getTracks()) track.stop();
    recordingStream = null;
  }
  updateRecordingButton();
  if (!chunks.length) return;
  const blob = new Blob(chunks, { type: mime });
  const ext = mime.includes('mp4') ? 'mp4' : 'webm';
  const nome = recordingFilename(ext);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nome;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  systemMsg(`Gravação salva: ${nome}`);
}
function stopRecording() {
  if (recorder && recorder.state !== 'inactive') {
    recorder.stop(); // onstop salva o arquivo
  }
}
async function startRecording() {
  showError(els.salaErro, '');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia ||
      typeof MediaRecorder === 'undefined') {
    showError(els.salaErro, 'Este navegador não grava tela. Use o Chrome ou Edge no PC.');
    return;
  }
  els.btnGravar.disabled = true;
  try {
    try {
      recordingStream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: 'monitor', frameRate: { ideal: 60, max: 60 } },
        audio: true, // áudio do sistema, quando o navegador oferece
      });
    } catch (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) throw err;
      // Navegador que não aceita displaySurface: tenta do jeito simples.
      recordingStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 60, max: 60 } },
        audio: true,
      });
    }
  } catch {
    els.btnGravar.disabled = false;
    showError(els.salaErro, 'Gravação cancelada.');
    return;
  }
  els.btnGravar.disabled = false;

  recordingMime = pickRecordingMime();
  recordingChunks = [];
  try {
    recorder = new MediaRecorder(recordingStream, {
      ...(recordingMime ? { mimeType: recordingMime } : {}),
      videoBitsPerSecond: 8_000_000,
      audioBitsPerSecond: 128_000,
    });
  } catch {
    try {
      recorder = new MediaRecorder(recordingStream);
      recordingMime = recorder.mimeType || '';
    } catch {
      for (const track of recordingStream.getTracks()) track.stop();
      recordingStream = null;
      showError(els.salaErro, 'Este navegador não grava tela. Use o Chrome ou Edge no PC.');
      return;
    }
  }
  if (!recordingMime) recordingMime = recorder.mimeType || 'video/webm';
  recorder.ondataavailable = (ev) => { if (ev.data && ev.data.size) recordingChunks.push(ev.data); };
  recorder.onstop = finishRecording;
  // Parou pelo botão do próprio navegador: salva do mesmo jeito.
  const videoTrack = recordingStream.getVideoTracks()[0];
  if (videoTrack) videoTrack.addEventListener('ended', stopRecording);

  recordingStartedAt = Date.now();
  recorder.start(1000);
  updateRecordingButton();
  recordingTimer = setInterval(updateRecordingButton, 500);
}

// ------------------------------------------------------------- eventos
$('btn-criar').addEventListener('click', () => {
  showError(els.lobbyErro, '');
  if (!wsReady) return showError(els.lobbyErro, 'Ainda conectando ao servidor… tenta de novo em 1 segundo.');
  send({ type: 'create-room', name: myName() });
});
$('btn-entrar').addEventListener('click', () => {
  showError(els.lobbyErro, '');
  const code = els.codigo.value.trim().toUpperCase();
  if (!/^[A-Z0-9]{4,10}$/.test(code)) return showError(els.lobbyErro, 'O código tem de 4 a 10 letras ou números.');
  if (!wsReady) return showError(els.lobbyErro, 'Ainda conectando ao servidor… tenta de novo em 1 segundo.');
  send({ type: 'join-room', code, name: myName() });
});
els.codigo.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') $('btn-entrar').click();
});
els.btnTransmitir.addEventListener('click', () => startBroadcast(false));
els.btnTransmitirInteira.addEventListener('click', () => startBroadcast(true));
els.btnParar.addEventListener('click', () => stopBroadcast(true));
els.btnGravar.addEventListener('click', () => {
  if (recorder && recorder.state === 'recording') stopRecording();
  else startRecording();
});
$('btn-tela-cheia').addEventListener('click', () => {
  if (els.palco.requestFullscreen) els.palco.requestFullscreen().catch(() => { /* ok */ });
});
$('btn-reconectar').addEventListener('click', () => {
  // Reconectar derruba as telas que eu assistia: som B (parei de assistir).
  if (estouAssistindoAlguem()) tocarSom('pareiDeAssistir');
  systemMsg('Reconectando…');
  // Fecha as conexões de vídeo que recebo; ao voltar pra sala, cada
  // transmissor me vê como novo participante e me manda uma oferta nova.
  clearRemoteVideos();
  reconnectNow();
});
$('btn-copiar-codigo').addEventListener('click', (ev) => copyText(roomCode, ev.target));
$('btn-copiar-link').addEventListener('click', (ev) =>
  copyText(`${location.origin}${location.pathname}?room=${roomCode}`, ev.target));
$('btn-sair').addEventListener('click', () => {
  // Não há botão "parar de assistir" separado: sair da sala assistindo
  // a tela de alguém é o ponto real de sair da transmissão — som B.
  if (estouAssistindoAlguem()) tocarSom('pareiDeAssistir');
  stopRecording(); // salva a gravação antes de voltar pro lobby
  stopBroadcast(true);
  clearRemoteVideos();
  send({ type: 'leave' });
  if (roomCode) els.codigo.value = roomCode; // volta fácil: só clicar Entrar
  roomCode = null;
  selfId = null;
  participants.clear();
  els.chat.innerHTML = '';
  els.sala.hidden = true;
  els.lobby.hidden = false;
  history.replaceState(null, '', location.pathname);
});
els.participantes.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-voltar]');
  if (btn) voltarAAssistir(btn.dataset.voltar);
});
$('chat-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const texto = els.chatInput.value.trim();
  if (!texto) return;
  send({ type: 'chat', text: texto });
  els.chatInput.value = '';
});

// ------------------------------------------------------------- atualizar
// Botão "Atualizar" pequeno com fogo pulsando: só aparece quando há atualização.
// Recarrega o app sem fechar, voltando pra mesma sala.
// A cada 60s confere /versao; se saiu versão nova, o botão aparece.
let versaoCarregada = null;
async function conferirVersao() {
  try {
    const r = await fetch('/versao', { cache: 'no-store' });
    if (!r.ok) return;
    const { versao } = await r.json();
    if (!versao) return;
    if (versaoCarregada === null) { versaoCarregada = versao; return; }
    if (versao !== versaoCarregada && els.btnAtualizar) {
      els.btnAtualizar.hidden = false;
    }
  } catch { /* sem rede agora: tenta de novo no próximo ciclo */ }
}
conferirVersao();
setInterval(conferirVersao, 60000);

if (els.btnAtualizar) {
  els.btnAtualizar.addEventListener('click', () => {
    try {
      if (roomCode) {
        sessionStorage.setItem('hypescast-reentrar',
          JSON.stringify({ nome: myName(), codigo: roomCode }));
      } else {
        sessionStorage.removeItem('hypescast-reentrar');
      }
    } catch { /* segue pro reload mesmo assim */ }
    location.reload();
  });
}

// Mantém a conexão viva em proxies que derrubam WebSocket ocioso.
setInterval(() => send({ type: 'ping' }), 25000);

connect();
