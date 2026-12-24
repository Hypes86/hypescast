'use strict';
/* Teste da integração Cloudflare Realtime com MOCK da API (sem credencial
 * real): proxy de publish/subscribe/renegotiate/close, segredo nunca vai
 * pro cliente, TURN temporário só pra quem está na sala, fallback mesh
 * sem variáveis e trava de limite mensal. */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

let failures = 0;
function check(nome, ok) {
  console.log(`${ok ? '✓' : '✗ FALHOU'} ${nome}`);
  if (!ok) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ mock CF
const cfCalls = [];
let sessionSeq = 0;
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const parsed = body ? JSON.parse(body) : null;
    cfCalls.push({
      method: req.method, url: req.url, body: parsed,
      auth: req.headers.authorization || '',
    });
    const json = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (/\/sessions\/new$/.test(req.url)) {
      return json(201, { sessionId: `sess-${++sessionSeq}` });
    }
    if (/\/tracks\/new$/.test(req.url)) {
      const tracks = (parsed.tracks || []).map((t, i) => ({
        trackName: t.trackName, mid: String(i), sessionId: t.sessionId,
      }));
      const type = parsed.sessionDescription ? 'answer' : 'offer';
      return json(201, {
        sessionDescription: { type, sdp: 'SDP-MOCK' },
        tracks,
        requiresImmediateRenegotiation: type === 'offer',
      });
    }
    if (/\/renegotiate$/.test(req.url)) return json(200, {});
    if (/\/tracks\/close$/.test(req.url)) {
      return json(200, { tracks: (parsed.tracks || []).map((t) => ({ mid: t.mid })) });
    }
    if (/credentials\/generate-ice-servers$/.test(req.url)) {
      return json(201, {
        iceServers: [{
          urls: ['turn:turn.cloudflare.com:3478?transport=udp'],
          username: 'user-temp', credential: 'cred-temp',
        }],
      });
    }
    return json(404, { errorDescription: 'mock: rota desconhecida' });
  });
});

function client(port) {
  const ws = new WebSocket(`ws://localhost:${port}`);
  const queue = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    const i = waiters.findIndex((w) => w.type === msg.type && w.pred(msg));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else queue.push(msg);
  });
  let seq = 0;
  return {
    ws,
    opened: new Promise((r) => ws.on('open', r)),
    send: (m) => ws.send(JSON.stringify(m)),
    next(type, pred = () => true, timeout = 4000) {
      const i = queue.findIndex((m) => m.type === type && pred(m));
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        waiters.push({ type, pred, resolve });
        setTimeout(() => reject(new Error(`timeout esperando "${type}"`)), timeout);
      });
    },
    async sfu(action, payload = {}) {
      const requestId = ++seq;
      this.send({ type: 'sfu-request', requestId, action, ...payload });
      return this.next('sfu-response', (m) => m.requestId === requestId);
    },
  };
}

function startServer(port, extraEnv) {
  return spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

(async () => {
  await new Promise((r) => mock.listen(0, r));
  const mockBase = `http://localhost:${mock.address().port}/v1`;
  const usageFile = path.join(os.tmpdir(), `hypescast-usage-${Date.now()}.json`);
  const servers = [];
  try {
    // ------------------------------------------ com Cloudflare ligada
    servers.push(startServer(3461, {
      CLOUDFLARE_REALTIME_APP_ID: 'app-teste',
      CLOUDFLARE_REALTIME_APP_SECRET: 'segredo-sfu',
      CLOUDFLARE_TURN_KEY_ID: 'turn-key-teste',
      CLOUDFLARE_TURN_KEY_SECRET: 'segredo-turn',
      CLOUDFLARE_REALTIME_API_BASE: mockBase,
      HYPESCAST_CLOUDFLARE_USAGE_FILE: usageFile,
    }));
    await sleep(700);

    const status = await (await fetch('http://localhost:3461/cloudflare-status')).json();
    check('status: modo sfu com variáveis configuradas', status.mode === 'sfu');
    check('status: limite padrão 900 GB', status.monthlyLimitGB === 900);
    const publicIce = await (await fetch('http://localhost:3461/ice-servers')).json();
    check('/ice-servers público NÃO vaza credencial TURN',
      !JSON.stringify(publicIce).includes('cred-temp'));

    const a = client(3461); const b = client(3461);
    await Promise.all([a.opened, b.opened]);
    a.send({ type: 'join-room', code: 'IDM86', name: 'Matheus' });
    const joinedA = await a.next('joined');
    check('joined informa mediaMode sfu', joinedA.mediaMode === 'sfu');
    check('joined traz TURN temporário pra quem está na sala',
      JSON.stringify(joinedA.iceServers).includes('cred-temp'));
    check('segredos não vão pro cliente',
      !JSON.stringify(joinedA).includes('segredo'));
    b.send({ type: 'join-room', code: 'IDM86', name: 'Amigo' });
    const joinedB = await b.next('joined');

    // Publicar sem estar transmitindo: recusado.
    const recusado = await a.sfu('publish', {
      sessionDescription: { type: 'offer', sdp: 'OFERTA' },
      tracks: [{ mid: '0', trackName: 'screen-video' }],
    });
    check('publish sem transmitir é recusado', recusado.ok === false);

    a.send({ type: 'set-broadcasting', broadcasting: true });
    await b.next('broadcasting', (m) => m.id === joinedA.selfId && m.broadcasting);
    const pub = await a.sfu('publish', {
      sessionDescription: { type: 'offer', sdp: 'OFERTA' },
      tracks: [
        { mid: '0', trackName: 'screen-video' },
        { mid: '1', trackName: 'screen-audio' },
      ],
    });
    check('publish ok via proxy', pub.ok === true && !!pub.sessionId);
    check('publish devolve answer do SFU',
      pub.sessionDescription && pub.sessionDescription.type === 'answer');
    const publishCall = cfCalls.find((c) => /tracks\/new$/.test(c.url) &&
      c.body && c.body.tracks && c.body.tracks[0].location === 'local');
    check('proxy chamou a API com o App Secret no servidor',
      publishCall && publishCall.auth === 'Bearer segredo-sfu');
    check('proxy usou o App ID na URL',
      publishCall && publishCall.url.includes('/apps/app-teste/sessions/'));

    const sub = await b.sfu('subscribe', { publisherId: joinedA.selfId });
    check('subscribe ok via proxy', sub.ok === true && !!sub.sessionId);
    check('subscribe devolve offer pra responder',
      sub.sessionDescription && sub.sessionDescription.type === 'offer');
    check('subscribe mapeia mids das tracks',
      Array.isArray(sub.tracks) && sub.tracks.length === 2);
    const subCall = cfCalls.filter((c) => /tracks\/new$/.test(c.url))
      .find((c) => c.body.tracks[0].location === 'remote');
    check('subscribe pede as tracks do transmissor certo',
      subCall && subCall.body.tracks[0].sessionId === pub.sessionId);

    const ren = await b.sfu('renegotiate', {
      sessionId: sub.sessionId,
      sessionDescription: { type: 'answer', sdp: 'RESPOSTA' },
    });
    check('renegotiate ok', ren.ok === true);
    const renAlheia = await a.sfu('renegotiate', {
      sessionId: sub.sessionId,
      sessionDescription: { type: 'answer', sdp: 'RESPOSTA' },
    });
    check('renegotiate em sessão alheia é recusado', renAlheia.ok === false);

    const status2 = await (await fetch('http://localhost:3461/cloudflare-status')).json();
    check('assinatura ativa contada no status', status2.activeSubscriptions === 1);

    const fecha = await b.sfu('close-subscription', { publisherId: joinedA.selfId });
    check('close-subscription ok', fecha.ok === true);
    check('proxy fechou as tracks no SFU (force)',
      cfCalls.some((c) => /tracks\/close$/.test(c.url) && c.body.force === true));
    const status3 = await (await fetch('http://localhost:3461/cloudflare-status')).json();
    check('assinatura fechada sai da contagem', status3.activeSubscriptions === 0);

    // Assinar quem não transmite: fallback mesh.
    const semPub = await b.sfu('subscribe', { publisherId: joinedB.selfId });
    check('subscribe inválido cai pro mesh', semPub.ok === false && semPub.fallback === 'mesh');

    a.ws.close(); b.ws.close();

    // ------------------------------------------ sem variáveis: mesh
    servers.push(startServer(3462, {
      CLOUDFLARE_REALTIME_APP_ID: '', CLOUDFLARE_REALTIME_APP_SECRET: '',
      CLOUDFLARE_TURN_KEY_ID: '', CLOUDFLARE_TURN_KEY_SECRET: '',
      TURN_KEY_ID: '', TURN_KEY_API_TOKEN: '',
      HYPESCAST_CLOUDFLARE_USAGE_FILE: usageFile + '.mesh',
    }));
    await sleep(700);
    const c = client(3462); await c.opened;
    c.send({ type: 'join-room', code: 'IDM86', name: 'Matheus' });
    const joinedC = await c.next('joined');
    check('sem variáveis: mediaMode mesh (nada quebra)', joinedC.mediaMode === 'mesh');
    const sfuOff = await c.sfu('publish', {
      sessionDescription: { type: 'offer', sdp: 'OFERTA' },
      tracks: [{ mid: '0', trackName: 'screen-video' }],
    });
    check('sem variáveis: sfu-request responde fallback mesh',
      sfuOff.ok === false && sfuOff.fallback === 'mesh');
    c.ws.close();

    // ------------------------------------------ limite mensal atingido
    const usageCheio = usageFile + '.cheio';
    fs.writeFileSync(usageCheio, JSON.stringify({
      month: new Date().toISOString().slice(0, 7), bytes: 950e9,
    }));
    servers.push(startServer(3463, {
      CLOUDFLARE_REALTIME_APP_ID: 'app-teste',
      CLOUDFLARE_REALTIME_APP_SECRET: 'segredo-sfu',
      CLOUDFLARE_REALTIME_API_BASE: mockBase,
      HYPESCAST_CLOUDFLARE_USAGE_FILE: usageCheio,
    }));
    await sleep(700);
    const statusLimite = await (await fetch('http://localhost:3463/cloudflare-status')).json();
    check('limite atingido: volta pro mesh', statusLimite.mode === 'mesh' &&
      statusLimite.limitReached === true);
    const d = client(3463); await d.opened;
    d.send({ type: 'join-room', code: 'IDM86', name: 'Matheus' });
    const joinedD = await d.next('joined');
    check('limite atingido: joined vem mesh', joinedD.mediaMode === 'mesh');
    d.ws.close();
  } catch (e) {
    console.error('Erro no teste:', e.message);
    failures++;
  } finally {
    for (const s of servers) s.kill();
    mock.close();
    for (const f of [usageFile, usageFile + '.mesh', usageFile + '.cheio']) {
      try { fs.unlinkSync(f); } catch { /* ok */ }
    }
  }
  console.log(failures === 0 ? '\nTODOS OS TESTES CLOUDFLARE PASSARAM' : `\n${failures} FALHA(S)`);
  process.exit(failures === 0 ? 0 : 1);
})();
