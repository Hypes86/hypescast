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
  video: $('video'), palco: $('palco'), palcoVazio: $('palco-vazio'),
  palcoMsg: $('palco-msg'), aoVivo: $('ao-vivo'), aoVivoQuem: $('ao-vivo-quem'),
  btnTransmitir: $('btn-transmitir'), btnParar: $('btn-parar'),
  participantes: $('participantes'), qtd: $('qtd'),
  chat: $('chat'), chatInput: $('chat-input'),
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
let peers = new Map();        // participantId -> RTCPeerConnection
let pendingIce = new Map();   // participantId -> [candidate,...] antes do remoteDescription

els.nome.value = localStorage.getItem('hypescast-nome') || '';
const roomFromUrl = new URLSearchParams(location.search).get('room');
if (roomFromUrl) els.codigo.value = roomFromUrl.toUpperCase().slice(0, 6);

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
function broadcaster() {
  return [...participants.values()].find((p) => p.broadcasting) || null;
}
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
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
      const wasReconnect = roomCode === msg.code && selfId !== null;
      selfId = msg.selfId;
      roomCode = msg.code;
      participants = new Map(msg.participants.map((p) => [p.id, p]));
      showRoom();
      renderParticipants();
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
      participants.delete(msg.id);
      closePeer(msg.id);
      renderParticipants();
      if (p) systemMsg(`${p.name} saiu.`);
      updateStage();
      break;
    }
    case 'broadcasting': {
      const p = participants.get(msg.id);
      if (p) p.broadcasting = msg.broadcasting;
      renderParticipants();
      updateStage();
      if (!msg.broadcasting && msg.id !== selfId) clearRemoteVideo();
      break;
    }
    case 'signal':
      handleSignal(msg.from, msg.data).catch((e) => console.warn('signal', e));
      break;
    case 'chat':
      addChat(msg.name, msg.text, msg.fromId === selfId);
      break;
    case 'error':
      showError(roomCode ? els.salaErro : els.lobbyErro, msg.message);
      // Se o servidor recusou meu palco (outra pessoa transmitindo), paro local.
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
      ${p.broadcasting ? '<span class="tag">📺 TRANSMITINDO</span>' : ''}</li>`).join('');
}
function updateStage() {
  const b = broadcaster();
  const iAmBroadcasting = !!localStream;
  els.btnTransmitir.hidden = iAmBroadcasting;
  els.btnParar.hidden = !iAmBroadcasting;
  els.btnTransmitir.disabled = !!b && b.id !== selfId;
  els.btnTransmitir.textContent = els.btnTransmitir.disabled
    ? `📺 ${b.name} está transmitindo`
    : '📺 Transmitir tela';
  if (b) {
    els.aoVivo.hidden = false;
    els.aoVivoQuem.textContent = '· ' + b.name;
    if (!iAmBroadcasting && els.video.hidden) {
      els.palcoMsg.innerHTML = `Conectando na transmissão de <strong>${escapeHtml(b.name)}</strong>…`;
    }
  } else {
    els.aoVivo.hidden = true;
    if (!iAmBroadcasting) {
      els.palcoMsg.innerHTML = 'Palco livre. Alguém precisa apertar <strong>Transmitir tela</strong>.';
    }
  }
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
function newPeer(remoteId) {
  closePeer(remoteId);
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  peers.set(remoteId, pc);
  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      send({ type: 'signal', to: remoteId, data: { kind: 'ice', candidate: ev.candidate } });
    }
  };
  pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(pc.connectionState)) closePeer(remoteId);
  };
  return pc;
}
function closePeer(remoteId) {
  const pc = peers.get(remoteId);
  if (pc) { try { pc.close(); } catch { /* ok */ } peers.delete(remoteId); }
  pendingIce.delete(remoteId);
}
async function flushIce(remoteId, pc) {
  const fila = pendingIce.get(remoteId) || [];
  pendingIce.delete(remoteId);
  for (const c of fila) {
    try { await pc.addIceCandidate(c); } catch { /* candidato velho */ }
  }
}

// Lado de quem transmite: uma conexão para cada espectador.
async function createPeerForViewer(viewerId) {
  if (!localStream) return;
  const pc = newPeer(viewerId);
  for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
  // Prioriza fluidez: mantém a resolução, deixa o bitrate respirar.
  const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
  if (sender) {
    const params = sender.getParameters();
    params.encodings = [{ maxBitrate: 6_000_000, maxFramerate: 60 }];
    params.degradationPreference = 'maintain-framerate';
    sender.setParameters(params).catch(() => { /* navegador não aceitou */ });
  }
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  send({ type: 'signal', to: viewerId, data: { kind: 'offer', sdp: pc.localDescription } });
}

async function handleSignal(fromId, data) {
  if (!data) return;
  if (data.kind === 'offer') {
    // Sou espectador: recebo a tela de quem transmite.
    const pc = newPeer(fromId);
    pc.ontrack = (ev) => {
      els.video.srcObject = ev.streams[0];
      els.video.hidden = false;
      els.palcoVazio.hidden = true;
      els.video.play().catch(() => { /* autoplay com som pode pedir clique */ });
    };
    await pc.setRemoteDescription(data.sdp);
    await flushIce(fromId, pc);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    send({ type: 'signal', to: fromId, data: { kind: 'answer', sdp: pc.localDescription } });
  } else if (data.kind === 'answer') {
    const pc = peers.get(fromId);
    if (pc) { await pc.setRemoteDescription(data.sdp); await flushIce(fromId, pc); }
  } else if (data.kind === 'ice') {
    const pc = peers.get(fromId);
    if (pc && pc.remoteDescription) {
      try { await pc.addIceCandidate(data.candidate); } catch { /* ok */ }
    } else {
      if (!pendingIce.has(fromId)) pendingIce.set(fromId, []);
      pendingIce.get(fromId).push(data.candidate);
    }
  }
}

function clearRemoteVideo() {
  els.video.srcObject = null;
  els.video.hidden = true;
  els.palcoVazio.hidden = false;
  updateStage();
}

// ------------------------------------------------------------- transmitir
async function startBroadcast() {
  showError(els.salaErro, '');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    showError(els.salaErro, 'Este navegador não captura tela. Transmita pelo Chrome ou Edge no PC.');
    return;
  }
  try {
    localStream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 60, max: 60 } },
      audio: true, // som do jogo/aba, se a pessoa marcar "Compartilhar áudio"
    });
  } catch {
    return; // pessoa cancelou a janela de escolha
  }
  // Se a pessoa parar pelo botão do próprio navegador, encerra aqui também.
  localStream.getVideoTracks()[0].addEventListener('ended', () => stopBroadcast(true));

  const me = participants.get(selfId);
  if (me) me.broadcasting = true;
  send({ type: 'set-broadcasting', broadcasting: true });

  els.video.srcObject = localStream;
  els.video.muted = true; // não ouvir o próprio som
  els.video.hidden = false;
  els.palcoVazio.hidden = true;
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
  for (const id of [...peers.keys()]) closePeer(id);
  const me = participants.get(selfId);
  if (me) me.broadcasting = false;
  if (notifyServer) send({ type: 'set-broadcasting', broadcasting: false });
  els.video.muted = false;
  clearRemoteVideo();
  renderParticipants();
  updateStage();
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
  if (code.length !== 6) return showError(els.lobbyErro, 'O código tem 6 caracteres.');
  if (!wsReady) return showError(els.lobbyErro, 'Ainda conectando ao servidor… tenta de novo em 1 segundo.');
  send({ type: 'join-room', code, name: myName() });
});
els.codigo.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') $('btn-entrar').click();
});
els.btnTransmitir.addEventListener('click', startBroadcast);
els.btnParar.addEventListener('click', () => stopBroadcast(true));
$('btn-tela-cheia').addEventListener('click', () => {
  const alvo = els.video.hidden ? els.palco : els.video;
  if (alvo.requestFullscreen) alvo.requestFullscreen().catch(() => { /* ok */ });
});
$('btn-reconectar').addEventListener('click', () => {
  systemMsg('Reconectando…');
  // Espectador: fecha a conexão de vídeo; ao voltar pra sala, o transmissor
  // me vê como novo participante e me manda uma oferta nova.
  if (!localStream) { for (const id of [...peers.keys()]) closePeer(id); clearRemoteVideo(); }
  reconnectNow();
});
$('btn-copiar-codigo').addEventListener('click', (ev) => copyText(roomCode, ev.target));
$('btn-copiar-link').addEventListener('click', (ev) =>
  copyText(`${location.origin}${location.pathname}?room=${roomCode}`, ev.target));
$('btn-sair').addEventListener('click', () => {
  stopBroadcast(true);
  send({ type: 'leave' });
  roomCode = null;
  selfId = null;
  participants.clear();
  els.chat.innerHTML = '';
  els.sala.hidden = true;
  els.lobby.hidden = false;
  history.replaceState(null, '', location.pathname);
});
$('chat-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const texto = els.chatInput.value.trim();
  if (!texto) return;
  send({ type: 'chat', text: texto });
  els.chatInput.value = '';
});

// Mantém a conexão viva em proxies que derrubam WebSocket ocioso.
setInterval(() => send({ type: 'ping' }), 25000);

connect();
