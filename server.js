'use strict';
/*
 * HypesCast — servidor de sinalização + arquivos estáticos.
 *
 * O vídeo NÃO passa por este servidor: ele vai direto de navegador para
 * navegador via WebRTC. Aqui só trafegam mensagens pequenas (entrar na sala,
 * chat e a sinalização offer/answer/ICE do WebRTC).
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
    // Lista de servidores ICE pro WebRTC. TURN (pra rede fechada/CGNAT,
    // onde só STUN não conecta e a tela fica em loading infinito) entra
    // por variável de ambiente, sem mexer no código:
    //   HYPESCAST_TURN_URLS=turn:host:3478,turns:host:5349
    //   HYPESCAST_TURN_USERNAME=...  HYPESCAST_TURN_CREDENTIAL=...
    // Credencial TURN aparece pro cliente (é assim que TURN funciona);
    // prefira provedor com credencial temporária ou limite de uso.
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

function leaveRoom(state) {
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

function joinRoom(ws, state, rawCode, rawName) {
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
  });
  broadcast(room, {
    type: 'participant-joined',
    participant: { id: state.id, name: state.name, broadcasting: false },
  }, state.id);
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
        joinRoom(ws, state, code, msg.name);
        break;
      }
      case 'join-room': {
        const code = String(msg.code || '').trim().toUpperCase();
        joinRoom(ws, state, code, msg.name);
        break;
      }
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
