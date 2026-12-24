'use strict';
/*
 * HypesCast — cliente.
 *
 * Como funciona: o servidor só apresenta as pessoas (sala + chat) e repassa
 * a sinalização do WebRTC. O vídeo vai direto do navegador de quem transmite
 * para o navegador de cada espectador (uma conexão por espectador).
 *
 * Para adicionar um servidor TURN depois (redes fechadas/4G), basta incluir
 * as credenciais em ICE_SERVERS abaixo — ver README.
 */
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  // Exemplo de TURN (descomente e preencha com o seu provedor):
  // { urls: 'turn:SEU-TURN:3478', username: 'USUARIO', credential: 'SENHA' },
];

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
      participants = new Map(msg.participants.map((p) => [p.id, p]));
      showRoom();
      renderParticipants();
      for (const p of participants.values()) {
        if (p.broadcasting && p.id !== selfId && !naoAssistindo.has(p.id)) {
          ensureTile(p.id, p.name);
        }
      }
      updateStage();
      if (!wasReconnect) systemMsg(`Você entrou na sala ${msg.code}.`);
      // Se eu estava transmitindo e a conexão caiu, retomo o palco.
      if (localStream) {
        send({ type: 'set-broadcasting', broadcasting: true });
        for (const p of participants.values()) {
          if (p.id !== selfId) createPeerForViewer(p.id);
        }
      }
      break;
    }
    case 'participant-joined': {
      participants.set(msg.participant.id, msg.participant);
      renderParticipants();
      systemMsg(`${msg.participant.name} entrou.`);
      // Novo espectador enquanto eu transmito: abro uma conexão para ele.
      if (localStream && msg.participant.id !== selfId) {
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
      }
      if (!msg.broadcasting && msg.id !== selfId) {
        // Parou de transmitir: limpa o "não assistir" pra próxima
        // transmissão dele aparecer normal de novo.
        naoAssistindo.delete(msg.id);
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
    tile.append(video, aoVivo, rotulo, cheia);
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
    t = { tile, video, rotulo };
    tiles.set(id, t);
  }
  t.rotulo.textContent = nome + (id === selfId ? ' (você)' : '');
  els.videos.dataset.count = String(tiles.size);
  els.palcoVazio.hidden = tiles.size > 0;
  return t;
}
function removeTile(id) {
  const t = tiles.get(id);
  if (!t) return;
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
  const t = tiles.get(id);
  if (t && t.video.srcObject) {
    for (const track of t.video.srcObject.getTracks()) {
      try { track.stop(); } catch { /* ok */ }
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
  send({ type: 'signal', to: id, data: { kind: 'quero-assistir' } });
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
  closePeer(chave);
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
  pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(pc.connectionState)) closePeer(chave);
  };
  return pc;
}
function closePeer(chave) {
  const pc = peers.get(chave);
  if (pc) { try { pc.close(); } catch { /* ok */ } peers.delete(chave); }
  pendingIce.delete(chave);
}
async function flushIce(chave, pc) {
  const fila = pendingIce.get(chave) || [];
  pendingIce.delete(chave);
  for (const c of fila) {
    try { await pc.addIceCandidate(c); } catch { /* candidato velho */ }
  }
}

// Lado de quem transmite: uma conexão para cada espectador.
async function createPeerForViewer(viewerId) {
  if (!localStream) return;
  const pc = newPeer('out:' + viewerId);
  for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
  // Perfil inteligente pra jogo rápido (CS travava e ficava ruim): o teto
  // antigo de 20 Mbps por espectador estourava o upload de quem transmite,
  // congestionava a conexão e o WebRTC derrubava a qualidade. 10 Mbps por
  // espectador ainda é alto pra 1080p e cabe em muito mais conexões.
  // Fluidez em primeiro lugar (fps liso entre ~30 e 100, conforme o
  // monitor/captura de quem transmite): maxFramerate 100 e
  // 'maintain-framerate' — se a rede apertar, baixa a resolução antes de
  // derrubar o fps, pra imagem continuar lisa em vez de travar.
  const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
  if (sender) {
    const params = sender.getParameters();
    params.encodings = [{ maxBitrate: 10_000_000, maxFramerate: 100 }];
    params.degradationPreference = 'maintain-framerate';
    sender.setParameters(params).catch(() => { /* navegador não aceitou */ });
  }
  // Prefere H.264: na maioria dos PCs ele codifica por hardware (placa de
  // vídeo), gastando bem menos CPU que VP8/VP9 enquanto o jogo roda — menos
  // travamento pra quem transmite e pra quem assiste. Sem suporte, segue
  // com o codec padrão do navegador, sem erro.
  try {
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
    if (localStream) createPeerForViewer(fromId);
    return;
  }
  if (data.kind === 'offer') {
    // Fechei esta tela no X: ignoro ofertas novas até eu voltar pelo ▶.
    if (naoAssistindo.has(fromId)) return;
    // Recebo a tela de quem transmite (mesmo que eu também esteja transmitindo).
    const chave = 'in:' + fromId;
    const pc = newPeer(chave);
    pc.ontrack = (ev) => {
      const p = participants.get(fromId);
      const t = ensureTile(fromId, p ? p.name : 'Convidado');
      t.video.srcObject = ev.streams[0];
      t.video.play().catch(() => { /* autoplay com som pode pedir clique */ });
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
  // Teto de captura 1920x1080: monitor 2K/4K sem teto gera imagem gigante
  // que não cabe no upload e vira travamento/qualidade ruim. 1080p nítido
  // é o ponto certo pra jogo. FPS liso: ideal 60, teto 100 — quem tem
  // monitor de 100Hz+ transmite mais fluido; o navegador pode limitar a
  // captura a 60 em alguns casos. (A gravação de tela não tem esse teto.)
  const videoBase = {
    width: { ideal: 1920, max: 1920 },
    height: { ideal: 1080, max: 1080 },
    frameRate: { ideal: 60, max: 100 },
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

  for (const p of participants.values()) {
    if (p.id !== selfId) createPeerForViewer(p.id);
  }
}

function stopBroadcast(notifyServer) {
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
