# HypesCast 🔥💧

Compartilhamento de tela da guilda **Black Dust** (Hypes Place), direto pelo
navegador, sem instalar nada e sem depender de nenhum outro serviço.

- Uma pessoa cria a sala e recebe um **código de 6 caracteres** (ou um link).
- Quem entra pelo código assiste à transmissão e usa o chat.
- **Até 4 transmissores simultâneos + vários espectadores.** O vídeo vai
  direto do navegador de quem transmite para o de cada espectador (WebRTC).
  O servidor só apresenta as pessoas e repassa mensagens pequenas — por isso
  ele é leve e cabe em hospedagem gratuita.

## Como usar

1. Abra o link do HypesCast, digite seu nome e clique **Criar sala**.
2. Copie o **código** ou o **link da sala** e mande para a guilda
   (WhatsApp, Discord, onde for).
3. Clique **Transmitir tela**, escolha a tela/janela e marque
   **“Compartilhar áudio”** se quiser o som do jogo.
4. Quem assistir abre o link, digita o código e pronto.
   No celular dá para assistir; transmitir funciona melhor no
   **Chrome/Edge do PC**.

## Rodar no seu computador (teste)

Requer [Node.js](https://nodejs.org) 18 ou mais novo.

```bash
cd hypescast-standalone
npm install
npm start
```

Abra <http://localhost:3000>. Para testar com outra pessoa na mesma rede,
use o IP do seu PC (ex.: `http://192.168.0.10:3000`) — mas atenção:
navegadores só liberam captura de tela em **HTTPS** ou `localhost`.
Para uso de verdade, publique (abaixo), que já vem com HTTPS.

Teste automático da sinalização (dois clientes simulados):

```bash
npm test
```

## Publicar de graça (link para a guilda)

O servidor é um Node.js comum com WebSocket. Opções reais:

### Opção 1 — Render (recomendada, tem plano gratuito)

1. Crie conta em <https://render.com> (pode entrar com o GitHub).
2. Suba esta pasta para um repositório no GitHub
   (ou use o botão de deploy manual enviando a pasta).
3. No Render: **New → Web Service**, escolha o repositório.
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** Free
4. Clique **Create Web Service**. Em ~1 minuto ele gera um endereço tipo
   `https://hypescast.onrender.com` — **esse é o link da guilda**.
   (Já incluí um `render.yaml` nesta pasta: se o Render detectar, ele
   preenche tudo sozinho.)

> ⚠️ No plano gratuito o Render “dorme” após ~15 min sem uso: a primeira
> pessoa a abrir espera uns 30–60 s o servidor acordar. Depois fica normal.
> As salas são apagadas quando ele dorme/reinicia — é só criar outra.

### Opção 2 — Railway

1. Conta em <https://railway.app>, **New Project → Deploy from GitHub repo**.
2. Ele detecta Node sozinho (`npm start`). Em **Settings → Networking**,
   clique **Generate Domain** para ganhar o link público com HTTPS.
3. O plano gratuito tem crédito mensal limitado; para uso de guilda
   (só sinalização, tráfego mínimo) costuma sobrar.

### Opção 3 — Fly.io

1. Instale o `flyctl`, rode `fly launch` nesta pasta e `fly deploy`.
2. Link sai como `https://seu-app.fly.dev`. Exige cartão cadastrado mesmo
   no uso pequeno.

### E Cloudflare?

Cloudflare Pages/Workers **não** roda este servidor do jeito simples:
WebSocket persistente lá exige Durable Objects (outra arquitetura).
Se um dia quiser, dá para migrar, mas Render/Railway resolvem hoje sem
reescrever nada.

## Limitação conhecida: sem servidor TURN

Hoje só usamos servidores **STUN** gratuitos (Google/Cloudflare), que
ajudam os navegadores a se encontrarem. Em redes muito fechadas
(alguns 4G, NAT simétrico, Wi-Fi de empresa/faculdade) a conexão direta
pode não fechar e o espectador fica sem imagem.

A solução é um servidor **TURN**, que retransmite o vídeo quando a
conexão direta falha. Para adicionar depois:

1. Contrate/pegue um TURN: [Metered](https://www.metered.ca/tools/openrelay/)
   (tem plano gratuito), [Twilio](https://www.twilio.com/stun-turn) ou
   rode o seu com [coturn](https://github.com/coturn/coturn) numa VPS barata.
2. Em `public/app.js`, descomente o exemplo em `ICE_SERVERS` e preencha
   `urls`, `username` e `credential`.
3. Republique. Nada mais muda.

> Nota: com TURN, o vídeo dessas conexões passa pelo servidor TURN
> (consome banda dele). Sem TURN, o custo de banda do HypesCast é ~zero.

## Estrutura

```
hypescast-standalone/
├── server.js          # sinalização WebSocket + arquivos estáticos
├── public/
│   ├── index.html     # página (lobby + sala)
│   ├── styles.css     # identidade fogo e água
│   └── app.js         # WebRTC: transmitir/assistir, chat, reconectar
├── test/
│   └── signaling.test.js
├── render.yaml        # deploy em 1 clique no Render
├── package.json
└── README.md
```

## Segurança e privacidade

- Nenhuma conta, senha ou dado pessoal: só o nome que a pessoa digita.
- Salas existem só na memória do servidor e somem quando esvaziam.
- Qualquer pessoa com o código entra na sala — trate o código como senha
  e mande só para a guilda. Sala nova = código novo.
- O vídeo é criptografado pelo próprio WebRTC (DTLS-SRTP) entre os
  navegadores; o servidor nunca vê a tela de ninguém.
