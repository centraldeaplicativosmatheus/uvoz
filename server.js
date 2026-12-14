/**
 * UVoz — servidor de comunicação interna da Unicopag.
 *
 * - Express serve o front-end (pasta /public) e a API de contas (/api/*).
 * - MySQL guarda usuários, sessões, canais, mensagens, DMs, menções e leitura.
 * - Socket.io cuida de presença, mensagens em tempo real e sinalização WebRTC.
 * - O namespace "/widget" do Socket.io atende quem escreve pelo widget (public/widget): clientes logados nas
 *   aplicações caem na seção "Atendimento" e visitantes do site, na seção "Leads". A fila aparece para toda a
 *   equipe; o conteúdo, só para quem atende cada uma.
 * - Áudio, vídeo e tela trafegam P2P entre os navegadores (com TURN quando preciso).
 * - Gravações das salas: o navegador de quem grava mistura o áudio e envia em pedaços (/api/recordings/*).
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const { loadDotEnv } = require('./lib/env');
loadDotEnv(__dirname);

const { createPool, migrate } = require('./lib/db');
const { Store, scopeKey, ATTACHMENT_RETENTION_MS } = require('./lib/store');
const auth = require('./lib/auth');
const { SupportStore, parseLead, parseHours, isOpen, contactFileType } = require('./lib/support');
const {
  RecordingStore, recordingMimeType, recordingKind, sanitizeSpeech, EXTENSIONS: RECORDING_EXTENSIONS, UUID_RE,
} = require('./lib/recordings');
const { R2 } = require('./lib/r2');

// ---------------------------------------------------------------------------
// Configuração
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0'; // em produção atrás do Nginx: 127.0.0.1
const ACCESS_CODE = process.env.ACCESS_CODE || ''; // exigido para criar conta (vazio = livre)
const LEGACY_DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');
const MAX_PEERS_PER_ROOM = Number(process.env.MAX_PEERS_PER_ROOM) || 8;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_MESSAGE_ATTACHMENTS = 10 * 1024 * 1024;
const MAX_PROFILE_AVATAR_SIZE = 10 * 1024 * 1024;
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'data', 'uploads');
const AVATAR_DIR = path.join(UPLOAD_DIR, 'avatars');
const ATTACHMENT_TYPES = {
  pdf: { mime: 'application/pdf' },
  txt: { mime: 'text/plain' },
  csv: { mime: 'text/csv' },
  xls: { mime: 'application/vnd.ms-excel' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  ods: { mime: 'application/vnd.oasis.opendocument.spreadsheet' },
  doc: { mime: 'application/msword' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  odt: { mime: 'application/vnd.oasis.opendocument.text' },
  ppt: { mime: 'application/vnd.ms-powerpoint' },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  jpg: { mime: 'image/jpeg' },
  jpeg: { mime: 'image/jpeg' },
  png: { mime: 'image/png' },
  gif: { mime: 'image/gif' },
  webp: { mime: 'image/webp' },
  avif: { mime: 'image/avif' },
  bmp: { mime: 'image/bmp' },
  mp4: { mime: 'video/mp4', video: true },
  webm: { mime: 'video/webm', video: true },
  mov: { mime: 'video/quicktime', video: true },
  m4v: { mime: 'video/x-m4v', video: true },
  avi: { mime: 'video/x-msvideo', video: true },
  mkv: { mime: 'video/x-matroska', video: true },
};
const RESERVED_USERNAMES = new Set(['todos', 'everyone', 'here', 'aqui', 'admin', 'sistema', 'uvoz']);
const PASSWORD_RESET_MASTER_CODE = String(process.env.PASSWORD_RESET_MASTER_CODE || '');
// Redefinição automática na tela de login (mesma exigência do cadastro: o código de acesso, se houver). 0 = desligada.
const PASSWORD_RESET_SELF_SERVICE = !/^(0|false|off|nao|não)$/i.test(String(process.env.PASSWORD_RESET_SELF_SERVICE || '').trim());

// Suporte a clientes (widget)
const SUPPORT_HOURS = parseHours(process.env.SUPPORT_HOURS, process.env.SUPPORT_TIMEZONE || 'America/Sao_Paulo');
const SUPPORT_TEAM_NAME = sanitizeText(process.env.SUPPORT_TEAM_NAME, 40) || 'Suporte Unicopag';
const SUPPORT_TOPICS = (process.env.SUPPORT_TOPICS ?? 'Saques,Vendas e cobranças,Minha conta,Outro assunto')
  .split(',').map((topic) => sanitizeText(topic, 40)).filter(Boolean).slice(0, 6);
// Leads do site: sem LEADS_HOURS, vale o mesmo horário do suporte.
const LEADS_HOURS = process.env.LEADS_HOURS == null
  ? SUPPORT_HOURS : parseHours(process.env.LEADS_HOURS, process.env.SUPPORT_TIMEZONE || 'America/Sao_Paulo');
const LEADS_TEAM_NAME = sanitizeText(process.env.LEADS_TEAM_NAME, 40) || 'Equipe Unicopag';
const MAX_LEAD_MESSAGE_LENGTH = 2000;

// Gravações das salas de voz (lib/recordings.js). Dias que ficam guardadas antes de serem apagadas sozinhas:
// áudio (leve) 30 e vídeo 7 por padrão; 0 = guardar até alguém excluir.
const retentionDays = (raw, fallback) => {
  const days = raw == null || raw === '' ? fallback : Number(raw);
  return Number.isFinite(days) && days > 0 ? days : 0;
};
const RECORDING_RETENTION = {
  audio: retentionDays(process.env.RECORDING_RETENTION_DAYS, 30),
  video: retentionDays(process.env.RECORDING_VIDEO_RETENTION_DAYS, 7),
};
// Vídeos vão para o Cloudflare R2 quando R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID e R2_SECRET_ACCESS_KEY existem.
const R2_CLIENT = R2.fromEnv();
const RECORDING_MAX_MINUTES = Number(process.env.RECORDING_MAX_MINUTES) > 0 ? Number(process.env.RECORDING_MAX_MINUTES) : 240;
// Tamanho máximo por gravação: o áudio tem ~15 MB por hora e o vídeo (720p), ~400 MB por hora.
const RECORDING_MAX_BYTES = { audio: 400 * 1024 * 1024, video: 3 * 1024 * 1024 * 1024 };
const RECORDING_CHUNK_LIMIT = 8 * 1024 * 1024;
// Links para tocar e baixar as gravações sem cabeçalho de login (<video src>, download do navegador).
// Valem por 12 h e para uma pessoa; o segredo muda a cada reinício do servidor.
const RECORDING_LINK_SECRET = crypto.randomBytes(32);
const RECORDING_LINK_TTL_MS = 12 * 3600 * 1000;
const RECORDING_GRACE_MS = 45 * 1000; // depois de parar (ou de uma queda), para os últimos pedaços chegarem
const RECORDING_STALE_MS = 3 * 60 * 1000; // sem pedaços novos há esse tempo: o navegador fechou; encerra
// A partir desta versão o app.js mostra o aviso de gravação; abas mais antigas recebem um aviso para recarregar.
const RECORDING_CLIENT_VERSION = 6;
const LEGACY_RELOAD_MESSAGE = 'O UVoz foi atualizado (agora dá para gravar as chamadas). Recarregue a página com Ctrl+R; '
  + 'no app do Windows, clique em Sair no ícone da bandeja e abra de novo.';

function parseIceServers() {
  const fallback = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (!process.env.ICE_SERVERS) return fallback;
  try {
    const parsed = JSON.parse(process.env.ICE_SERVERS);
    if (Array.isArray(parsed) && parsed.length) return parsed;
  } catch (err) {
    console.warn('[uvoz] ICE_SERVERS inválido, usando STUN padrão:', err.message);
  }
  return fallback;
}
const ICE_SERVERS = parseIceServers();

// TURN com credenciais temporárias (coturn com use-auth-secret / static-auth-secret).
const TURN_SECRET = process.env.TURN_SECRET || '';
const TURN_URLS = (process.env.TURN_URLS || '').split(',').map((u) => u.trim()).filter(Boolean);
const TURN_TTL_SECONDS = Number(process.env.TURN_TTL_SECONDS) || 12 * 3600;

function iceServersFor(id) {
  if (!TURN_SECRET || !TURN_URLS.length) return ICE_SERVERS;
  const username = `${Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS}:${id}`;
  const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
  return [...ICE_SERVERS, { urls: TURN_URLS, username, credential }];
}

function sanitizeText(value, max) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);
}

function slugify(name) {
  return name
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'canal';
}

// ---------------------------------------------------------------------------
// Infra
// ---------------------------------------------------------------------------
const pool = createPool();
const store = new Store(pool);
const recordings = new RecordingStore(pool, { r2: R2_CLIENT, prefix: process.env.R2_PREFIX || 'uvoz/gravacoes' });

const app = express();
app.disable('x-powered-by');
// A finalização de uma gravação traz a linha do tempo de quem falou, maior que 20 kB: tem parser próprio.
const smallJson = express.json({ limit: '20kb' });
app.use((req, res, next) => (req.path.startsWith('/api/recordings/') ? next() : smallJson(req, res, next)));

// ----- Arquivos estáticos ----------------------------------------------------
// O index.html é sempre revalidado e aponta para os arquivos com "?v=<hash do conteúdo>";
// com o hash certo na URL eles são servidos com cache de 1 ano (o hash muda a cada deploy).
const PUBLIC_DIR = path.join(__dirname, 'public');
const VERSIONED = ['styles.css', 'rtc.js', 'app.js', 'sounds/message-notification.mp3'];
const SIO_VERSION = require('socket.io/package.json').version;
const assets = { stamp: '', html: '', hash: {}, version: '' };

function loadAssets() {
  const files = ['index.html', ...VERSIONED].map((f) => path.join(PUBLIC_DIR, f));
  const stamp = files.map((f) => fs.statSync(f).mtimeMs).join(':');
  if (stamp === assets.stamp) return assets;
  let html = fs.readFileSync(files[0], 'utf8');
  let replaced = 0;
  for (const f of VERSIONED) {
    const hash = crypto.createHash('sha1').update(fs.readFileSync(path.join(PUBLIC_DIR, f))).digest('hex').slice(0, 12);
    assets.hash[f] = hash;
    html = html.replace(new RegExp(`(["'])/${f.replace('.', '\\.')}\\1`), (_m, q) => { replaced++; return `${q}/${f}?v=${hash}${q}`; });
  }
  html = html.replace('%SIO_VERSION%', () => { replaced++; return SIO_VERSION; });
  // Versão do app (página + arquivos): vai na página e no "init"; quando muda, as abas abertas recarregam sozinhas.
  assets.version = crypto.createHash('sha1').update(html).digest('hex').slice(0, 12);
  html = html.replace('%APP_VERSION%', () => { replaced++; return assets.version; });
  if (replaced !== VERSIONED.length + 2) console.warn('[uvoz] index.html: nem todas as referências de arquivos foram versionadas');
  assets.stamp = stamp;
  assets.html = html;
  return assets;
}

app.get(['/', '/index.html'], (_req, res) => {
  res.set('Cache-Control', 'no-cache').type('html').send(loadAssets().html);
});
// Central de Ajuda (tutoriais públicos para os clientes): /ajuda e /ajuda/<tutorial> abrem a
// mesma página, que lê public/ajuda/tutoriais.json.
app.get(['/ajuda', '/ajuda/:slug'], (req, res, next) => {
  if (req.params.slug && !/^[a-z0-9-]+$/.test(req.params.slug)) return next();
  res.set('Cache-Control', 'no-cache').sendFile(path.join(PUBLIC_DIR, 'ajuda', 'index.html'));
});
app.use(express.static(PUBLIC_DIR, {
  index: false,
  setHeaders(res, filePath) {
    const name = path.relative(PUBLIC_DIR, filePath).replace(/\\/g, '/');
    const v = res.req.query.v;
    if (VERSIONED.includes(name) && v && v === loadAssets().hash[name]) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  },
}));
// Cliente Socket.io minificado (a URL leva a versão do pacote).
app.use('/vendor/socket.io', express.static(
  path.join(path.dirname(require.resolve('socket.io/package.json')), 'client-dist'),
  { maxAge: '365d', immutable: true },
));
// Supressão de ruído (GTCRN em WebAssembly) usada pelo navegador nas chamadas.
app.use('/vendor/noise', express.static(
  path.dirname(require.resolve('@sapphi-red/web-noise-suppressor')), // .../dist
  { maxAge: '7d' },
));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6, serveClient: false });

/** socketId -> { socketId, userId, channelId, media } */
const voiceStates = new Map();
/** userId -> Set(socketId) */
const userSockets = new Map();

/** Gravação em andamento por sala: channelId -> { id, channelId, userId, socketId, startedAt } */
const activeRecordings = new Map();
/** Gravações recém-paradas que ainda aceitam os últimos pedaços: recordingId -> prazo */
const closingRecordings = new Map();

const isOnline = (userId) => (userSockets.get(userId)?.size || 0) > 0;
const emptyMedia = () => ({ mic: false, cam: false, screen: false, cameraStreamId: null, screenStreamId: null });

// ---------------------------------------------------------------------------
// Suporte a clientes: o que é compartilhado entre o widget e a caixa de Suporte
// ---------------------------------------------------------------------------
const support = new SupportStore(pool, store);
const widget = io.of('/widget'); // clientes; isolado do namespace padrão, que é só da equipe
/**
 * As duas filas. `room` reúne os sockets de quem atende (namespace padrão) e `event` avisa a equipe de que
 * uma conversa mudou; `widgetRoom` reúne, no namespace do widget, quem escreve para aquela fila.
 */
const INBOXES = {
  support: {
    room: 'support', event: 'support:upsert', widgetRoom: 'inbox:support',
    hours: SUPPORT_HOURS, teamName: SUPPORT_TEAM_NAME, topics: SUPPORT_TOPICS, attachments: true,
  },
  // Visitantes anônimos não enviam arquivos: o widget do site é público.
  leads: {
    room: 'leads', event: 'lead:upsert', widgetRoom: 'inbox:leads',
    hours: LEADS_HOURS, teamName: LEADS_TEAM_NAME, topics: [], attachments: false,
  },
};
// Versão do formato do "init" que o app.js desta versão entende (enviada por ele na conexão).
// Abas abertas antes de um deploy continuam com o app.js antigo até serem recarregadas.
const CLIENT_VERSION = 5;
const contactRoom = (appId, externalId) => `contact:${appId}:${externalId}`;
const roomOfConversation = (conversation) => contactRoom(conversation.app.id, conversation.contact.externalId);
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'Suporte';

/** O que o widget mostra sobre a equipe: online só dentro do horário e com algum atendente conectado. */
function supportTeam(inbox) {
  const box = INBOXES[inbox];
  const open = isOpen(box.hours);
  return {
    name: box.teamName,
    online: open && [...support.agents[inbox]].some(isOnline),
    hours: open ? null : `Respondemos ${box.hours.text}`,
  };
}

const lastTeamState = {};
function broadcastSupportTeam() {
  for (const [inbox, box] of Object.entries(INBOXES)) {
    const team = supportTeam(inbox);
    const snapshot = JSON.stringify(team);
    if (snapshot === lastTeamState[inbox]) continue;
    lastTeamState[inbox] = snapshot;
    widget.to(box.widgetRoom).emit('team:updated', team);
  }
}

/**
 * Avisa a equipe de que um atendimento mudou. Quem atende recebe a conversa completa; os demais
 * recebem só o que aparece na fila (nome do cliente e situação), sem dados de contato.
 */
function emitSupportUpsert(conversation) {
  const box = INBOXES[conversation.inbox];
  const rooms = conversationRooms(conversation);
  io.to(rooms).emit(box.event, conversation);
  io.except(rooms).emit(box.event, support.queueItem(conversation));
}

/**
 * Salas de quem acompanha a conversa por dentro: quem atende a fila e o responsável por ela, que pode
 * ser alguém de fora da fila quando a conversa foi transferida.
 */
function conversationRooms(conversation) {
  const rooms = [INBOXES[conversation.inbox].room];
  if (conversation.assigneeId) rooms.push(`user:${conversation.assigneeId}`);
  return rooms;
}

/**
 * Leads novos alternam entre quem atende, de preferência entre quem está online. O responsável é
 * mantido enquanto continuar atendendo leads ou se recebeu a conversa por transferência. Devolve a
 * conversa, atualizada se mudou.
 */
async function assignLead(conversation) {
  // Quem recebeu a conversa por transferência continua com ela, mesmo sem atender a fila de leads.
  if (conversation.assigneeId && (conversation.assignedBy || support.isAgent(conversation.assigneeId, 'leads'))) return conversation;
  const agents = [...support.agents.leads];
  const online = agents.filter(isOnline);
  const userId = await support.nextLeadAgent(online.length ? online : agents);
  if (!userId) return conversation;
  await support.assign(conversation.id, userId);
  return support.getConversation(conversation.id);
}

/** Mensagem no formato do widget: sem dados internos da equipe além do primeiro nome de quem respondeu. */
function toWidgetMessage(message, clientId) {
  const from = message.system ? 'system' : message.fromContact ? 'contact' : 'agent';
  return {
    id: message.id, from, text: message.text, ts: message.ts, attachments: message.attachments,
    author: from === 'agent' ? { name: firstName(message.author.name) } : null,
    ...(clientId ? { clientId } : {}),
  };
}

/** Aviso do sistema na conversa, visível para o cliente e para os atendentes. */
async function supportSystemMessage(conversation, text) {
  const id = await support.createSystemMessage(conversation.id, text);
  const { message } = await store.getMessage(id);
  io.to(conversationRooms(conversation)).emit('message:new', message);
  widget.to(roomOfConversation(conversation)).emit('message:new', toWidgetMessage(message));
}

/**
 * Grava a mensagem de quem escreve pelo widget e avisa a equipe e as outras abas da pessoa.
 * `socket` é a conexão que enviou (não recebe a própria mensagem de volta); sem ele, todas recebem.
 * Devolve { message, conversationId } no formato do widget, ou { error }.
 */
async function receiveContactMessage({ clientApp, identity, text, attachmentIds, clientId, socket }) {
  const created = await support.createContactMessage({ app: clientApp, identity, text, attachmentIds, clientId });
  if (created.error) return created;
  const { message } = await store.getMessage(created.messageId);
  const result = { message: toWidgetMessage(message, clientId), conversationId: created.conversationId };
  if (created.duplicate) return result; // reenvio de algo que já tinha chegado

  let conversation = await support.getConversation(created.conversationId);
  if (conversation.inbox === 'leads') conversation = await assignLead(conversation);
  const box = INBOXES[conversation.inbox];
  const room = roomOfConversation(conversation);
  emitSupportUpsert(conversation); // antes da mensagem: a conversa pode ser nova
  io.to(conversationRooms(conversation)).emit('message:new', message);
  (socket ? socket.to(room) : widget.to(room)).emit('message:new', result.message);
  if (!isOpen(box.hours) && await support.claimAutoNotice(conversation.id)) {
    await supportSystemMessage(conversation,
      `Recebemos sua mensagem. Nosso atendimento funciona ${box.hours.text}, e respondemos assim que voltarmos.`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// API HTTP de contas
// ---------------------------------------------------------------------------
const loginByUser = new auth.RateLimiter(10, 15 * 60 * 1000);
const loginByIp = new auth.RateLimiter(50, 15 * 60 * 1000);
const registerByIp = new auth.RateLimiter(10, 60 * 60 * 1000);

const clientIp = (req) =>
  String(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.socket.remoteAddress || '').slice(0, 64);

const asyncRoute = (fn) => (req, res) => fn(req, res).catch((err) => {
  console.error('[uvoz] erro na API:', err);
  res.status(500).json({ error: 'Erro interno. Tente novamente.' });
});

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}

app.get('/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ ok: true, online: userSockets.size, db: 'ok' });
}));

app.get('/api/config', (_req, res) => res.json({ requiresAccessCode: !!ACCESS_CODE, selfServiceReset: PASSWORD_RESET_SELF_SERVICE }));

app.post('/api/register', asyncRoute(async (req, res) => {
  const ip = clientIp(req);
  if (registerByIp.blocked(ip)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde um pouco.' });
  registerByIp.hit(ip);

  const username = String(req.body?.username || '').trim().toLowerCase();
  const displayName = sanitizeText(req.body?.displayName, 40);
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 255);
  const password = String(req.body?.password || '');
  const accessCode = String(req.body?.accessCode || '');

  if (ACCESS_CODE && accessCode !== ACCESS_CODE) return res.status(403).json({ error: 'Código de acesso inválido.' });
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    return res.status(400).json({ error: 'Usuário deve ter 3 a 32 caracteres: letras minúsculas, números, ponto, hífen ou _.' });
  }
  if (RESERVED_USERNAMES.has(username)) return res.status(400).json({ error: 'Esse nome de usuário é reservado.' });
  if (!displayName) return res.status(400).json({ error: 'Informe seu nome.' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Informe um email válido.' });
  if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'A senha deve ter pelo menos 8 caracteres.' });
  if (store.usernames.has(username)) return res.status(409).json({ error: 'Esse usuário já existe.' });

  let user;
  try {
    user = await store.createUser({ username, displayName, email, passwordHash: await auth.hashPassword(password) });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY' && String(err.sqlMessage || '').includes('users_email_unique')) {
      return res.status(409).json({ error: 'Esse email já está vinculado a outra conta.' });
    }
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Esse usuário já existe.' });
    throw err;
  }
  const token = await auth.createSession(pool, user.id, req.headers['user-agent']);
  io.emit('user:new', { ...user, online: false, lastSeen: null });
  res.status(201).json({ token, user });
}));

app.post('/api/login', asyncRoute(async (req, res) => {
  const ip = clientIp(req);
  const username = String(req.body?.username || '').trim().toLowerCase().slice(0, 32);
  const password = String(req.body?.password || '').slice(0, 200);
  const key = `u:${username}`;
  if (loginByIp.blocked(ip) || loginByUser.blocked(key)) {
    return res.status(429).json({ error: 'Muitas tentativas. Aguarde 15 minutos.' });
  }
  const row = username ? await store.findUserForLogin(username) : null;
  const ok = row ? await auth.verifyPassword(password, row.password_hash) : await auth.verifyAgainstDummy(password);
  if (!ok) {
    loginByIp.hit(ip);
    loginByUser.hit(key);
    return res.status(401).json({ error: 'Usuário ou senha incorretos.' });
  }
  loginByUser.reset(key);
  const token = await auth.createSession(pool, row.id, req.headers['user-agent']);
  res.json({ token, user: store.publicUser(row) });
}));

// Redefinição de senha: quem tem o código mestre (administração) gera um link de uso único
// e envia para a pessoa; ela abre o link, escolhe a senha nova e já entra.
const resetLinkByIp = new auth.RateLimiter(10, 60 * 60 * 1000);
const resetTokenByIp = new auth.RateLimiter(30, 15 * 60 * 1000);
const sameSecret = (a, b) => {
  const [ha, hb] = [a, b].map((value) => crypto.createHash('sha256').update(String(value)).digest());
  return crypto.timingSafeEqual(ha, hb);
};

// Redefinição automática: a pessoa informa o nome (ou usuário/email) e a senha nova, com a mesma
// exigência do cadastro (código de acesso da empresa, quando configurado), e já entra.
const selfResetByIp = new auth.RateLimiter(10, 60 * 60 * 1000);
const plainText = (value) => String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

async function findAccountsForReset(login) {
  const typed = String(login || '').trim().toLowerCase().replace(/^@/, '');
  if (store.usernames.has(typed)) return [store.users.get(store.usernames.get(typed))];
  if (typed.includes('@')) {
    const row = await store.findUserByEmail(typed);
    return row ? [store.users.get(row.id)].filter(Boolean) : [];
  }
  const wanted = plainText(login);
  if (wanted.length < 2) return [];
  const all = [...store.users.values()];
  const exact = all.filter((u) => plainText(u.displayName) === wanted);
  if (exact.length) return exact;
  const words = wanted.split(' ');
  return all.filter((u) => {
    const name = ` ${plainText(u.displayName)} ${plainText(u.username).replace(/[._-]+/g, ' ')}`;
    return words.every((word) => name.includes(` ${word}`));
  });
}

app.post('/api/password-reset/self', asyncRoute(async (req, res) => {
  const ip = clientIp(req);
  if (!PASSWORD_RESET_SELF_SERVICE) return res.status(403).json({ error: 'Peça um link de redefinição ao administrador do UVoz.' });
  if (selfResetByIp.blocked(ip)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde um pouco antes de tentar de novo.' });
  const login = String(req.body?.login || '').slice(0, 255);
  const password = String(req.body?.password || '');
  if (!login.trim()) return res.status(400).json({ error: 'Digite seu nome, usuário ou email.' });
  if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'A senha deve ter pelo menos 8 caracteres.' });
  if (ACCESS_CODE && !sameSecret(req.body?.accessCode || '', ACCESS_CODE)) {
    selfResetByIp.hit(ip);
    return res.status(403).json({ error: 'Código de acesso da empresa incorreto.' });
  }
  const matches = await findAccountsForReset(login);
  if (!matches.length) {
    selfResetByIp.hit(ip);
    return res.status(404).json({ error: 'Não encontramos uma conta com esse nome. Tente o nome que aparece para os colegas, seu usuário ou seu email.' });
  }
  if (matches.length > 1) {
    return res.status(409).json({
      error: 'Encontramos mais de uma conta. Qual é a sua?',
      accounts: matches.slice(0, 8).map((u) => ({ username: u.username, displayName: u.displayName })),
    });
  }
  const user = matches[0];
  selfResetByIp.hit(ip);
  await store.resetPassword(user.id, await auth.hashPassword(password));
  loginByUser.reset(`u:${user.username}`);
  console.log(`[uvoz] senha redefinida na tela de login: @${user.username} (ip ${ip})`);
  const token = await auth.createSession(pool, user.id, req.headers['user-agent']);
  res.json({ token, user });
}));

app.post('/api/password-reset/link', asyncRoute(async (req, res) => {
  const ip = clientIp(req);
  if (resetLinkByIp.blocked(ip)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde antes de tentar novamente.' });
  const login = String(req.body?.username || '').trim().toLowerCase().replace(/^@/, '').slice(0, 255);
  const masterCode = String(req.body?.masterCode || '');
  if (!PASSWORD_RESET_MASTER_CODE) return res.status(503).json({ error: 'A redefinição de senha não está configurada no servidor.' });
  if (!login || !masterCode) return res.status(400).json({ error: 'Informe o usuário e o código mestre.' });
  if (!sameSecret(masterCode, PASSWORD_RESET_MASTER_CODE)) {
    resetLinkByIp.hit(ip);
    return res.status(401).json({ error: 'Código mestre incorreto.' });
  }
  const user = login.includes('@') ? await store.findUserByEmail(login) : await store.findUserForLogin(login);
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado. Confira o nome de usuário (o que aparece depois do @).' });
  const token = await store.createPasswordResetToken(user.id);
  res.json({
    token,
    username: user.username,
    displayName: user.display_name,
    expiresInHours: Math.round(store.passwordResetTtlMs / 3600000),
  });
}));

app.get('/api/password-reset/:token', asyncRoute(async (req, res) => {
  const ip = clientIp(req);
  if (resetTokenByIp.blocked(ip)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde um pouco.' });
  const reset = await store.getPasswordResetUser(req.params.token);
  const user = reset && store.users.get(reset.userId);
  if (!user) {
    resetTokenByIp.hit(ip);
    return res.status(404).json({ error: 'Este link de redefinição é inválido, já foi usado ou expirou. Peça um novo.' });
  }
  res.json({ username: user.username, displayName: user.displayName });
}));

app.post('/api/password-reset/complete', asyncRoute(async (req, res) => {
  const ip = clientIp(req);
  if (resetTokenByIp.blocked(ip)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde um pouco.' });
  const password = String(req.body?.password || '');
  if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'A senha deve ter pelo menos 8 caracteres.' });
  const reset = await store.getPasswordResetUser(req.body?.token);
  const user = reset && store.users.get(reset.userId);
  const done = user && await store.consumePasswordResetToken(reset.tokenHash, reset.userId, await auth.hashPassword(password));
  if (!done) {
    resetTokenByIp.hit(ip);
    return res.status(404).json({ error: 'Este link de redefinição é inválido, já foi usado ou expirou. Peça um novo.' });
  }
  loginByUser.reset(`u:${user.username}`);
  const token = await auth.createSession(pool, user.id, req.headers['user-agent']);
  res.json({ token, user });
}));

app.post('/api/profile/email', asyncRoute(async (req, res) => {
  const userId = await auth.userIdFromToken(pool, bearer(req));
  if (!userId || !store.users.has(userId)) return res.status(401).json({ error: 'Sessão inválida.' });
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 255);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Informe um email válido.' });
  try {
    await store.setUserEmail(userId, email);
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Esse email já está vinculado a outra conta.' });
    throw err;
  }
  res.json({ ok: true, email });
}));

app.post('/api/logout', asyncRoute(async (req, res) => {
  await auth.deleteSession(pool, bearer(req));
  res.json({ ok: true });
}));

app.post('/api/profile/avatar', express.raw({ type: 'application/octet-stream', limit: MAX_PROFILE_AVATAR_SIZE }), asyncRoute(async (req, res) => {
  const userId = await auth.userIdFromToken(pool, bearer(req));
  if (!userId || !store.users.has(userId)) return res.status(401).json({ error: 'Sessão inválida.' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Selecione uma imagem válida.' });

  let originalName;
  try { originalName = decodeURIComponent(String(req.headers['x-file-name'] || '')); }
  catch { return res.status(400).json({ error: 'Nome de arquivo inválido.' }); }
  originalName = path.basename(originalName.replace(/[\\/]/g, path.sep))
    .replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 255);
  const extension = path.extname(originalName).slice(1).toLowerCase();
  const mimeType = extension === 'png' ? 'image/png' : ['jpg', 'jpeg'].includes(extension) ? 'image/jpeg' : null;
  const validSignature = mimeType === 'image/png'
    ? req.body.length >= 8 && req.body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    : mimeType === 'image/jpeg' && req.body.length >= 3 && req.body[0] === 0xff && req.body[1] === 0xd8 && req.body[2] === 0xff;
  if (!mimeType || !validSignature) return res.status(400).json({ error: 'Use uma imagem PNG ou JPEG válida.' });
  if (req.body.length > MAX_PROFILE_AVATAR_SIZE) return res.status(413).json({ error: 'A imagem deve ter no máximo 10 MB.' });

  const updatedAt = Math.max(Date.now(), Number(store.users.get(userId).avatarVersion || 0) + 1);
  const result = await store.setUserAvatar(userId, { data: req.body, mimeType, updatedAt });
  if (!result) {
    return res.status(404).json({ error: 'Usuário não encontrado.' });
  }
  if (result.previousStorageName) {
    await fs.promises.unlink(path.join(AVATAR_DIR, result.previousStorageName)).catch((err) => {
      if (err.code !== 'ENOENT') console.error('[uvoz] erro removendo avatar anterior:', err);
    });
  }
  const user = {
    ...result.user,
    online: isOnline(userId),
    lastSeen: store.lastSeenAt.get(userId) || null,
  };
  io.emit('user:updated', user);
  res.json({ user });
}));

app.get('/api/users/:id/avatar', asyncRoute(async (req, res) => {
  const userId = await auth.userIdFromToken(pool, bearer(req));
  if (!userId || !store.users.has(userId)) return res.status(401).json({ error: 'Sessão inválida.' });
  const targetId = Number(req.params.id);
  if (!Number.isSafeInteger(targetId) || targetId <= 0) return res.status(404).json({ error: 'Foto não encontrada.' });
  const avatar = await store.getUserAvatar(targetId);
  if (!avatar || !['image/png', 'image/jpeg'].includes(avatar.mimeType)) {
    return res.status(404).json({ error: 'Foto não encontrada.' });
  }
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=31536000, immutable',
    'Content-Type': avatar.mimeType,
  });
  if (Buffer.isBuffer(avatar.data)) return res.send(avatar.data);
  if (!avatar.storageName || !/^[0-9a-f-]{36}$/i.test(avatar.storageName)) {
    return res.status(404).json({ error: 'Foto não encontrada.' });
  }
  let legacyData;
  try {
    const filePath = path.join(AVATAR_DIR, avatar.storageName);
    const stat = await fs.promises.stat(filePath);
    if (stat.size > MAX_PROFILE_AVATAR_SIZE) {
      console.error('[uvoz] avatar legado excede o limite permitido:', avatar.storageName);
      return res.status(500).json({ error: 'Não foi possível carregar a foto.' });
    }
    legacyData = await fs.promises.readFile(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Foto não encontrada.' });
    throw err;
  }
  if (!legacyData.length) return res.status(404).json({ error: 'Foto não encontrada.' });
  const migrated = await store.persistLegacyAvatar(targetId, avatar.storageName, legacyData);
  if (!migrated) {
    const refreshedAvatar = await store.getUserAvatar(targetId);
    if (Buffer.isBuffer(refreshedAvatar?.data)) {
      res.set('Content-Type', refreshedAvatar.mimeType);
      return res.send(refreshedAvatar.data);
    }
  }
  res.send(legacyData);
}));

app.post('/api/attachments', express.raw({ type: 'application/octet-stream', limit: MAX_MESSAGE_ATTACHMENTS }), asyncRoute(async (req, res) => {
  const userId = await auth.userIdFromToken(pool, bearer(req));
  if (!userId || !store.users.has(userId)) return res.status(401).json({ error: 'Sessão inválida.' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Arquivo vazio ou inválido.' });

  let originalName;
  try { originalName = decodeURIComponent(String(req.headers['x-file-name'] || '')); }
  catch { return res.status(400).json({ error: 'Nome de arquivo inválido.' }); }
  originalName = path.basename(originalName.replace(/[\\/]/g, path.sep))
    .replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 255);
  const extension = path.extname(originalName).slice(1).toLowerCase();
  const type = ATTACHMENT_TYPES[extension];
  if (!originalName || !type) return res.status(400).json({ error: 'Formato de arquivo não permitido.' });
  if (req.body.length > MAX_MESSAGE_ATTACHMENTS) return res.status(413).json({ error: 'O limite total por mensagem é 10 MB.' });

  const id = crypto.randomUUID();
  const storageName = crypto.randomUUID();
  await store.createPendingAttachment({
    id, storageName, uploaderId: userId, originalName,
    mimeType: type.mime, size: req.body.length, data: req.body,
  });
  res.status(201).json({ attachment: { id, name: originalName, size: req.body.length, type: type.mime } });
}));

app.get('/api/attachments/:id', asyncRoute(async (req, res) => {
  const userId = await auth.userIdFromToken(pool, bearer(req));
  if (!userId || !store.users.has(userId)) return res.status(401).json({ error: 'Sessão inválida.' });
  const attachment = await store.getAttachment(req.params.id);
  if (!attachment || !attachment.message_id) return res.status(404).json({ error: 'Arquivo não encontrado.' });
  const message = await store.getMessage(attachment.message_id);
  const scope = message && await resolveScope(message.message.scope, userId);
  if (!scope) return res.status(404).json({ error: 'Arquivo não encontrado.' });
  res.type(attachment.mime_type);
  res.set('X-Content-Type-Options', 'nosniff');
  if (Buffer.isBuffer(attachment.file_data)) {
    res.attachment(attachment.original_name);
    res.set('Content-Type', attachment.mime_type);
    return res.send(attachment.file_data);
  }
  if (!attachment.storage_name || !/^[0-9a-f-]{36}$/i.test(attachment.storage_name)) {
    console.error('[uvoz] anexo sem dados armazenados e com identificador legado inválido:', attachment.id);
    return res.status(500).json({ error: 'Não foi possível carregar o arquivo.' });
  }
  const filePath = path.join(UPLOAD_DIR, attachment.storage_name);
  let data;
  try {
    const stat = await fs.promises.stat(filePath);
    if (stat.size > MAX_MESSAGE_ATTACHMENTS) {
      console.error('[uvoz] anexo legado excede o limite permitido:', attachment.id);
      return res.status(500).json({ error: 'Não foi possível carregar o arquivo.' });
    }
    data = await fs.promises.readFile(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(404).json({ error: 'Arquivo não encontrado.' });
    throw err;
  }
  const migrated = await store.persistLegacyAttachmentData(attachment.id, data, Number(attachment.created_at));
  if (!migrated) {
    const refreshedAttachment = await store.getAttachment(attachment.id);
    if (!refreshedAttachment) return res.status(404).json({ error: 'Arquivo não encontrado.' });
    if (Buffer.isBuffer(refreshedAttachment.file_data)) {
      res.attachment(refreshedAttachment.original_name);
      res.set('Content-Type', refreshedAttachment.mime_type);
      return res.send(refreshedAttachment.file_data);
    }
  }
  res.attachment(attachment.original_name);
  res.set('Content-Type', attachment.mime_type);
  return res.send(data);
}));

// ---------------------------------------------------------------------------
// Gravações das salas de voz
// ---------------------------------------------------------------------------
// O navegador de quem grava mistura o áudio da chamada e envia um pedaço a cada poucos segundos; ao parar,
// avisa o fim com a duração e a linha do tempo de quem falou. Só quem estava na sala ouve e baixa.
const publicRecording = (r) => ({ id: r.id, channelId: r.channelId, userId: r.userId, startedAt: r.startedAt, kind: r.kind });
const usersInRoom = (channelId) =>
  [...new Set([...voiceStates.values()].filter((v) => v.channelId === channelId).map((v) => v.userId))];

function broadcastRecording(channelId) {
  const active = activeRecordings.get(channelId);
  io.emit('recording:state', { channelId, recording: active ? publicRecording(active) : null });
}

/** Tira o aviso de gravação da sala; os pedaços que faltam ainda são aceitos por alguns segundos. */
function endActiveRecording(channelId) {
  const active = activeRecordings.get(channelId);
  if (!active) return null;
  activeRecordings.delete(channelId);
  closingRecordings.set(active.id, Date.now() + RECORDING_GRACE_MS);
  broadcastRecording(channelId);
  return active;
}

function recordingAcceptsChunks(id, userId) {
  for (const active of activeRecordings.values()) if (active.id === id) return active.userId === userId;
  return (closingRecordings.get(id) || 0) > Date.now();
}

/** Abas com um app.js anterior ao aviso de gravação: pede para recarregarem (o "fatal" vira um aviso na tela). */
function warnLegacyRecordingClients(channelId) {
  for (const v of voiceStates.values()) {
    if (v.channelId !== channelId) continue;
    const s = io.sockets.sockets.get(v.socketId);
    if (s && !(s.data.client >= RECORDING_CLIENT_VERSION)) {
      s.emit('fatal', { error: 'Esta chamada está sendo gravada. Recarregue a página (Ctrl+R) para ver o aviso de gravação.' });
    }
  }
}

async function finishRecording(rec, durationMs, speech) {
  if (rec.channel_id && activeRecordings.get(rec.channel_id)?.id === rec.id) endActiveRecording(rec.channel_id);
  closingRecordings.delete(rec.id);
  const elapsed = Math.max(0, Date.now() - Number(rec.started_at));
  let duration = Number(durationMs);
  if (!Number.isFinite(duration) || duration <= 0) duration = Number(rec.updated_at) - Number(rec.started_at);
  duration = Math.round(Math.min(Math.max(duration, 0), elapsed + 5000));
  const participants = new Set(await recordings.participantIds(rec.id));
  return recordings.finish(rec.id, { durationMs: duration, speech: sanitizeSpeech(speech, duration, participants) });
}

const RECORDING_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: process.env.SUPPORT_TIMEZONE || 'America/Sao_Paulo',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** "gravacao-video-sala-geral-2026-11-30-14h05.webm", no horário de Brasília (ou de SUPPORT_TIMEZONE). */
function recordingFileName(rec) {
  const p = Object.fromEntries(RECORDING_DATE_FMT.formatToParts(new Date(Number(rec.started_at))).map((x) => [x.type, x.value]));
  const stamp = `${p.year}-${p.month}-${p.day}-${p.hour}h${p.minute}`;
  const kind = recordingKind(rec.mime_type) === 'video' ? 'video' : 'audio';
  return `gravacao-${kind}-${slugify(rec.channel_name) || 'sala'}-${stamp}.${RECORDING_EXTENSIONS[rec.mime_type] || 'webm'}`;
}

const recordingLinkSig = (id, userId, exp) =>
  crypto.createHmac('sha256', RECORDING_LINK_SECRET).update(`${id}:${userId}:${exp}`).digest('base64url');

/** Links da gravação para esta pessoa: "url" para tocar na página e "downloadUrl" para baixar. */
function recordingLinks(id, userId) {
  const exp = Date.now() + RECORDING_LINK_TTL_MS;
  const url = `/api/recordings/${id}/file?u=${userId}&exp=${exp}&sig=${recordingLinkSig(id, userId, exp)}`;
  return { url, downloadUrl: `${url}&download=1` };
}

/** Quem abriu o link (null se o link não vale). */
function recordingLinkUser(id, query) {
  const userId = Number(query.u);
  const exp = Number(query.exp);
  if (!Number.isSafeInteger(userId) || !(exp > Date.now())) return null;
  const expected = Buffer.from(recordingLinkSig(id, userId, exp));
  const given = Buffer.from(String(query.sig || ''));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? userId : null;
}

/** "bytes=início-fim" (um trecho só). null = arquivo inteiro; false = trecho impossível. */
function parseRange(header, total) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start;
  let end;
  if (!m[1]) { start = Math.max(0, total - Number(m[2])); end = total - 1; }
  else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1; }
  return start <= end && start < total ? { start, end } : false;
}

async function requireUser(req, res) {
  const userId = await auth.userIdFromToken(pool, bearer(req));
  if (!userId || !store.users.has(userId)) {
    res.status(401).json({ error: 'Sessão inválida.' });
    return null;
  }
  return userId;
}

app.post('/api/recordings/:id/chunks/:seq', express.raw({ type: 'application/octet-stream', limit: RECORDING_CHUNK_LIMIT }), asyncRoute(async (req, res) => {
  const userId = await requireUser(req, res);
  if (!userId) return;
  const { id } = req.params;
  const seq = Number(req.params.seq);
  if (!UUID_RE.test(id) || !Number.isSafeInteger(seq) || seq < 0) return res.status(404).json({ error: 'Gravação não encontrada.' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Pedaço de áudio vazio.' });
  // Só com o aviso de gravação na sala (ou logo depois de parar). Numa queda, o navegador tenta de novo
  // até reconectar e retomar a gravação.
  if (!recordingAcceptsChunks(id, userId)) return res.status(409).json({ error: 'A gravação não está ativa.', retry: true });
  const result = await recordings.appendChunk(id, userId, seq, req.body, RECORDING_MAX_BYTES);
  if (result.status === 413) {
    // Chegou ao tamanho máximo: encerra com o que já foi gravado.
    const rec = await recordings.get(id);
    if (rec) await finishRecording(rec, null, null);
  }
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.json({ ok: true });
}));

app.post('/api/recordings/:id/finish', express.json({ limit: '2mb' }), asyncRoute(async (req, res) => {
  const userId = await requireUser(req, res);
  if (!userId) return;
  const rec = await recordings.get(req.params.id);
  if (!rec || Number(rec.started_by) !== userId) return res.status(404).json({ error: 'Gravação não encontrada.' });
  res.json({ recording: await finishRecording(rec, req.body?.durationMs, req.body?.speech) });
}));

// Aceita o login no cabeçalho ou um link assinado (para <audio>/<video> e para o download do navegador, que
// baixa direto para o disco). Atende "Range" para avançar o vídeo sem baixar tudo.
app.get('/api/recordings/:id/file', asyncRoute(async (req, res) => {
  let userId;
  if (req.query.sig) {
    userId = recordingLinkUser(req.params.id, req.query);
    if (!userId || !store.users.has(userId)) return res.status(403).json({ error: 'Link expirado. Abra a lista de gravações de novo.' });
  } else {
    userId = await requireUser(req, res);
    if (!userId) return;
  }
  const rec = await recordings.get(req.params.id);
  if (!rec || !(await recordings.isParticipant(rec.id, userId))) return res.status(404).json({ error: 'Gravação não encontrada.' });
  if (rec.status !== 'ready') return res.status(409).json({ error: 'A gravação ainda não terminou.' });
  if (rec.storage === 'r2') { // o R2 entrega direto (com Range), por um link que vale 1 hora
    res.set('Cache-Control', 'private, no-store');
    return res.redirect(302, recordings.r2Link(rec, { download: !!req.query.download, fileName: recordingFileName(rec) }));
  }
  const chunks = await recordings.chunkSizes(rec.id);
  const total = chunks.reduce((sum, c) => sum + c.size, 0);
  const range = parseRange(req.headers.range, total);
  if (range === false) return res.status(416).set('Content-Range', `bytes */${total}`).end();
  const { start, end } = range || { start: 0, end: total - 1 };
  if (req.query.download) res.attachment(recordingFileName(rec));
  res.status(range ? 206 : 200).set({
    'Content-Type': rec.mime_type,
    'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  if (range) res.set('Content-Range', `bytes ${start}-${end}/${total}`);
  if (req.method === 'HEAD' || !total) return res.end();
  // Pedaços que cobrem o trecho pedido e onde cada um começa no arquivo.
  const offsets = new Map();
  let first = null;
  let last = null;
  for (let i = 0, pos = 0; i < chunks.length; pos += chunks[i].size, i++) {
    if (pos + chunks[i].size <= start || pos > end) continue;
    offsets.set(chunks[i].seq, pos);
    if (first === null) first = chunks[i].seq;
    last = chunks[i].seq;
  }
  let closed = false;
  res.on('close', () => { closed = true; });
  try {
    await recordings.eachChunk(rec.id, (whole, seq) => {
      if (closed) return false;
      const pos = offsets.get(seq);
      const data = whole.subarray(Math.max(0, start - pos), Math.min(whole.length, end - pos + 1));
      if (res.write(data)) return true;
      return new Promise((resolve) => {
        const done = () => { res.off('drain', done); res.off('close', done); resolve(!closed); };
        res.on('drain', done);
        res.on('close', done);
      });
    }, first, last);
    res.end();
  } catch (err) {
    console.error('[uvoz] erro enviando gravação:', err);
    res.destroy(err);
  }
}));

// ---------------------------------------------------------------------------
// Socket.io
// ---------------------------------------------------------------------------
io.use(async (socket, next) => {
  try {
    const userId = await auth.userIdFromToken(pool, socket.handshake.auth?.token);
    if (!userId || !store.users.has(userId)) return next(new Error('SESSAO_INVALIDA'));
    socket.data.userId = userId;
    socket.data.client = Number(socket.handshake.auth?.client) || 0;
    next();
  } catch (err) {
    console.error('[uvoz] erro na autenticação do socket:', err);
    next(new Error('ERRO_SERVIDOR'));
  }
});

/** Resolve e autoriza um scope vindo do cliente. */
async function resolveScope(scope, userId) {
  if (scope?.type === 'channel') {
    const channel = store.getChannel(scope.id);
    return channel && channel.type === 'text' ? { type: 'channel', id: channel.id } : null;
  }
  if (scope?.type === 'dm') {
    const dm = await store.getDm(scope.id);
    if (!dm || !store.dmMembers(dm).includes(userId)) return null;
    return { type: 'dm', id: dm.id, dm };
  }
  if (scope?.type === 'support') {
    // Toda a equipe vê as filas, mas só abre a conversa quem atende a fila dela ou quem a recebeu por
    // transferência. O responsável (assigneeId) indica de quem é a vez.
    const conversation = await support.getConversation(scope.id);
    if (!support.canAccess(userId, conversation)) return null;
    return { type: 'support', id: conversation.id, conversation };
  }
  return null;
}

/** Envia um evento para quem pode ver o scope. */
function emitToScope(scope, event, payload) {
  if (scope.type === 'channel') return io.emit(event, payload);
  if (scope.type === 'support') return io.to(conversationRooms(scope.conversation)).emit(event, payload);
  const [a, b] = store.dmMembers(scope.dm);
  io.to(`user:${a}`).to(`user:${b}`).emit(event, payload);
}

io.on('connection', async (socket) => {
  const userId = socket.data.userId;
  const me = store.users.get(userId);
  socket.join(`user:${userId}`);

  if (!userSockets.has(userId)) userSockets.set(userId, new Set());
  const firstSocket = userSockets.get(userId).size === 0;
  userSockets.get(userId).add(socket.id);
  if (firstSocket) socket.broadcast.emit('presence', { userId, online: true });
  // Filas (suporte, leads) que este usuário atende.
  const myInboxes = Object.keys(INBOXES).filter((inbox) => support.isAgent(userId, inbox));
  for (const inbox of myInboxes) socket.join(INBOXES[inbox].room);
  if (myInboxes.length && firstSocket) broadcastSupportTeam();

  // Registrado antes de qualquer await para não perder uma desconexão rápida.
  socket.on('disconnect', () => {
    leaveVoice(socket);
    const set = userSockets.get(userId);
    if (set) {
      set.delete(socket.id);
      if (!set.size) {
        userSockets.delete(userId);
        io.emit('presence', { userId, online: false, lastSeen: Date.now() });
        store.touchUser(userId).catch(() => {});
        if (myInboxes.length) broadcastSupportTeam();
      }
    }
  });

  // Handler com tratamento de erro e resposta padrão.
  const on = (event, fn) => socket.on(event, async (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      const result = await fn(payload || {});
      reply(result ?? { ok: true });
    } catch (err) {
      console.error(`[uvoz] erro em ${event}:`, err);
      reply({ error: 'Erro interno. Tente novamente.' });
    }
  });

  // ----- Canais ------------------------------------------------------------
  on('channel:create', async (p) => {
    const name = sanitizeText(p.name, 40);
    const type = p.type === 'voice' ? 'voice' : 'text';
    if (!name) return { error: 'Nome do canal obrigatório.' };
    if (store.countChannels() >= 100) return { error: 'Limite de canais atingido.' };
    const base = slugify(name);
    let id = base;
    for (let i = 2; store.channelIdExists(id); i++) id = `${base}-${i}`;
    const channel = await store.createChannel({
      id,
      name: type === 'text' ? name.toLowerCase().replace(/\s+/g, '-') : name,
      type,
      topic: type === 'text' ? sanitizeText(p.topic, 120) : '',
      createdBy: userId,
    });
    io.emit('channel:created', channel);
    return { channel };
  });

  on('channel:delete', async (p) => {
    const channel = store.getChannel(p.channelId);
    if (!channel) return { error: 'Canal não encontrado.' };
    if (channel.type === 'text' && store.countChannels('text') <= 1) {
      return { error: 'É preciso manter ao menos um canal de texto.' };
    }
    for (const vs of [...voiceStates.values()]) {
      if (vs.channelId === channel.id) {
        const s = io.sockets.sockets.get(vs.socketId);
        if (s) leaveVoice(s);
      }
    }
    await store.deleteChannel(channel.id);
    io.emit('channel:deleted', { channelId: channel.id });
    return { ok: true };
  });

  // ----- Mensagens ---------------------------------------------------------
  on('messages:get', async (p) => {
    const scope = await resolveScope(p.scope, userId);
    if (!scope) return { error: 'Conversa não encontrada.' };
    return store.getMessages(scope, p.before);
  });

  on('message:send', async (p) => {
    const scope = await resolveScope(p.scope, userId);
    if (!scope) return { error: 'Conversa não encontrada.' };
    const text = sanitizeText(p.text, MAX_MESSAGE_LENGTH);
    const attachmentIds = Array.isArray(p.attachmentIds) ? p.attachmentIds : [];
    // O widget do cliente não mostra citações, então atendimentos não usam "responder a".
    const replyToId = p.replyToId == null || scope.type === 'support' ? null : Number(p.replyToId);
    if (replyToId !== null && (!Number.isSafeInteger(replyToId) || replyToId <= 0)) {
      return { error: 'Mensagem respondida inválida.' };
    }
    if (!text && !attachmentIds.length) return { error: 'Mensagem vazia.' };
    const message = await store.createMessage(scope, userId, text, attachmentIds, replyToId);
    if (message.error) return message;
    if (scope.type === 'support') {
      const conversation = await support.getConversation(scope.id);
      scope.conversation = conversation; // a mensagem pode ter reaberto a conversa
      emitSupportUpsert(conversation);
      widget.to(roomOfConversation(conversation)).emit('message:new', toWidgetMessage(message));
    }
    if (scope.type === 'dm') {
      for (const member of store.dmMembers(scope.dm)) {
        io.to(`user:${member}`).emit('dm:upsert', store.publicDm({ ...scope.dm, last_message_at: message.ts }, member));
      }
    }
    emitToScope(scope, 'message:new', message);
    return { message };
  });

  on('message:edit', async (p) => {
    const found = await store.getMessage(p.id);
    if (!found || found.row.author_id !== userId) return { error: 'Você só pode editar suas mensagens.' };
    const scope = await resolveScope(found.message.scope, userId);
    if (!scope) return { error: 'Conversa não encontrada.' };
    if (scope.type === 'support') return { error: 'Mensagens enviadas a clientes não podem ser editadas.' };
    const text = sanitizeText(p.text, MAX_MESSAGE_LENGTH);
    if (!text) return { error: 'Mensagem vazia.' };
    const message = await store.editMessage(found.message.id, text, scope.type === 'channel');
    emitToScope(scope, 'message:updated', message);
    return { message };
  });

  on('message:delete', async (p) => {
    const found = await store.getMessage(p.id);
    // Mensagem escrita por cliente ou lead: só quem tem a permissão apaga, mesmo sem atender a fila
    // (a prévia da conversa já é visível para toda a equipe).
    const fromContact = found?.message.scope.type === 'support' && found.message.fromContact;
    let scope;
    if (fromContact) {
      if (!support.canDeleteContactMessages(userId)) return { error: 'Você não tem permissão para apagar mensagens de clientes.' };
      const conversation = await support.getConversation(found.message.scope.id);
      if (!conversation) return { error: 'Conversa não encontrada.' };
      scope = { type: 'support', id: conversation.id, conversation };
    } else {
      if (!found || found.row.author_id !== userId) return { error: 'Você só pode apagar suas mensagens.' };
      scope = await resolveScope(found.message.scope, userId);
      if (!scope) return { error: 'Conversa não encontrada.' };
      if (scope.type === 'support') return { error: 'Mensagens enviadas a clientes não podem ser apagadas.' };
    }
    const storedFiles = await store.deleteMessage(found.message.id);
    for (const storageName of storedFiles) {
      await fs.promises.unlink(path.join(UPLOAD_DIR, storageName)).catch((err) => {
        if (err.code !== 'ENOENT') console.error('[uvoz] erro removendo anexo:', err);
      });
    }
    const payload = { id: found.message.id, scope: found.message.scope };
    if (fromContact) {
      const { conversation } = scope;
      console.log(`[uvoz] ${me.username} apagou a mensagem ${payload.id} de "${conversation.contact.name}" (atendimento ${conversation.id})`);
      // Quem apagou pode não atender a fila: recebe a confirmação na própria sala.
      io.to([...conversationRooms(conversation), `user:${userId}`]).emit('message:deleted', payload);
      widget.to(roomOfConversation(conversation)).emit('message:deleted', { id: payload.id });
      emitSupportUpsert(conversation); // descarta a prévia que a equipe tem em cache
    } else {
      emitToScope(scope, 'message:deleted', payload);
    }
    return { ok: true };
  });

  on('read:mark', async (p) => {
    const scope = await resolveScope(p.scope, userId);
    const messageId = Number(p.messageId) || 0;
    if (!scope || !messageId) return { ok: false };
    await store.markRead(userId, scope, messageId);
    socket.to(`user:${userId}`).emit('read:updated', { scope: scopeKey(scope), lastReadId: messageId });
    return { ok: true };
  });

  on('typing', async (p) => {
    const scope = await resolveScope(p.scope, userId);
    if (!scope) return { ok: false };
    const payload = { scope: { type: scope.type, id: scope.id }, userId };
    if (scope.type === 'channel') socket.broadcast.emit('typing', payload);
    else if (scope.type === 'support') {
      socket.to(conversationRooms(scope.conversation)).emit('typing', payload);
      widget.to(roomOfConversation(scope.conversation)).emit('typing', { name: firstName(me.displayName) });
    } else {
      const other = store.dmMembers(scope.dm).find((m) => m !== userId);
      if (other) io.to(`user:${other}`).emit('typing', payload);
    }
    return { ok: true };
  });

  // ----- Atendimentos de suporte ---------------------------------------------
  on('support:status', async (p) => {
    const scope = await resolveScope({ type: 'support', id: p.id }, userId);
    if (!scope) return { error: 'Atendimento não encontrado.' };
    const status = p.status === 'resolved' ? 'resolved' : 'open';
    const changed = await support.setStatus(scope.id, status, userId);
    const conversation = await support.getConversation(scope.id);
    if (changed) {
      emitSupportUpsert(conversation);
      if (status === 'resolved') await supportSystemMessage(conversation, 'Atendimento encerrado');
    }
    return { conversation };
  });

  // Quem atende a fila assume uma conversa que estava com outra pessoa (ou sem ninguém).
  on('support:take', async (p) => {
    const scope = await resolveScope({ type: 'support', id: p.id }, userId);
    if (!scope) return { error: 'Atendimento não encontrado.' };
    if (scope.conversation.assigneeId === userId) return { conversation: scope.conversation };
    return { conversation: await transferConversation(scope.conversation, userId, userId) };
  });

  // Passa a conversa para outra pessoa da equipe, que passa a abri-la e respondê-la mesmo sem atender a fila.
  on('support:transfer', async (p) => {
    const scope = await resolveScope({ type: 'support', id: p.id }, userId);
    if (!scope) return { error: 'Atendimento não encontrado.' };
    const toUserId = Number(p.userId);
    if (!store.users.has(toUserId)) return { error: 'Pessoa não encontrada.' };
    if (scope.conversation.assigneeId === toUserId) return { error: 'A conversa já está com essa pessoa.' };
    return { conversation: await transferConversation(scope.conversation, toUserId, userId) };
  });

  // Prévia da conversa para quem passa o mouse na fila: toda a equipe vê, sem abrir nem responder.
  on('support:preview', async (p) => {
    const conversation = await support.getConversation(p.id);
    if (!conversation) return { error: 'Atendimento não encontrado.' };
    return support.preview(conversation.id);
  });

  // ----- Mensagens diretas -------------------------------------------------
  on('dm:open', async (p) => {
    const otherId = Number(p.userId);
    if (!store.users.has(otherId) || otherId === userId) return { error: 'Usuário não encontrado.' };
    const dm = await store.openDm(userId, otherId);
    io.to(`user:${userId}`).emit('dm:upsert', store.publicDm(dm, userId));
    return { dm: store.publicDm(dm, userId) };
  });

  // ----- Salas de voz / vídeo ---------------------------------------------
  on('voice:join', async (p) => {
    const channel = store.getChannel(p.channelId);
    if (!channel || channel.type !== 'voice') return { error: 'Sala não encontrada.' };
    // Reentrada após queda de rede: o socket antigo do mesmo usuário pode ainda constar na sala.
    const ghost = typeof p.replaces === 'string' && p.replaces !== socket.id ? voiceStates.get(p.replaces) : null;
    if (ghost && ghost.userId === userId) {
      const old = io.sockets.sockets.get(p.replaces);
      if (old) { leaveVoice(old); old.disconnect(true); }
      else { voiceStates.delete(p.replaces); io.emit('voice:state', { socketId: p.replaces, userId, channelId: null }); }
    }
    const current = [...voiceStates.values()].filter((v) => v.channelId === channel.id && v.socketId !== socket.id);
    const mine = voiceStates.get(socket.id);
    if (mine?.channelId === channel.id) return { peers: current, iceServers: iceServersFor(socket.id) };
    if (current.length >= MAX_PEERS_PER_ROOM) return { error: `Sala cheia (máx. ${MAX_PEERS_PER_ROOM} pessoas).` };
    leaveVoice(socket);
    const state = { socketId: socket.id, userId, channelId: channel.id, media: emptyMedia() };
    voiceStates.set(socket.id, state);
    socket.join(`voice:${channel.id}`);
    socket.to(`voice:${channel.id}`).emit('voice:peer-joined', state);
    io.emit('voice:state', state);
    if (socket.data.client < RECORDING_CLIENT_VERSION) socket.emit('fatal', { error: LEGACY_RELOAD_MESSAGE });
    const recording = activeRecordings.get(channel.id);
    if (recording) { // quem entra numa sala sendo gravada passa a ter acesso à gravação
      recordings.addParticipants(recording.id, [userId]).catch((err) => console.error('[uvoz] erro registrando participante da gravação:', err));
      warnLegacyRecordingClients(channel.id);
    }
    return { peers: current, iceServers: iceServersFor(socket.id) };
  });

  on('voice:leave', async () => {
    leaveVoice(socket);
    return { ok: true };
  });

  socket.on('voice:media', (p) => {
    const state = voiceStates.get(socket.id);
    if (!state) return;
    state.media = {
      mic: !!p?.mic,
      cam: !!p?.cam,
      screen: !!p?.screen,
      cameraStreamId: sanitizeText(p?.cameraStreamId, 100) || null,
      screenStreamId: sanitizeText(p?.screenStreamId, 100) || null,
    };
    io.emit('voice:state', state);
  });

  // Repasse de sinalização WebRTC — apenas entre sockets na mesma sala.
  socket.on('signal', (p) => {
    const mine = voiceStates.get(socket.id);
    const target = voiceStates.get(p?.to);
    if (!mine || !target || mine.channelId !== target.channelId) return;
    io.to(target.socketId).emit('signal', { from: socket.id, data: p.data });
  });

  // ----- Gravações das salas ------------------------------------------------
  // Uma gravação por sala; todos na sala veem o aviso e qualquer um deles pode parar.
  const displayName = (id) => store.users.get(id)?.displayName || 'Alguém';

  on('recording:start', async (p) => {
    const channel = store.getChannel(p.channelId);
    if (!channel || voiceStates.get(socket.id)?.channelId !== channel.id) return { error: 'Entre na sala para gravar.' };
    const mimeType = recordingMimeType(p.mimeType);
    if (!mimeType) return { error: 'Este navegador não grava em um formato suportado.' };
    const current = activeRecordings.get(channel.id);
    if (current) {
      return { error: current.userId === userId ? 'Você já está gravando esta sala.' : `${displayName(current.userId)} já está gravando esta sala.` };
    }
    const { id, startedAt } = await recordings.create({
      channelId: channel.id, channelName: channel.name, startedBy: userId, mimeType, participantIds: usersInRoom(channel.id),
    });
    // Enquanto o banco respondia, outra pessoa pode ter começado a gravar ou você pode ter saído da sala.
    if (activeRecordings.has(channel.id) || voiceStates.get(socket.id)?.channelId !== channel.id) {
      await recordings.delete(id);
      return { error: 'Não foi possível começar a gravação. Tente de novo.' };
    }
    const active = { id, channelId: channel.id, userId, socketId: socket.id, startedAt, kind: recordingKind(mimeType) };
    activeRecordings.set(channel.id, active);
    broadcastRecording(channel.id);
    warnLegacyRecordingClients(channel.id);
    return { recording: publicRecording(active), maxMinutes: RECORDING_MAX_MINUTES };
  });

  // Depois de uma queda de conexão (ou de um deploy), o navegador que continuou gravando volta a ser o dono do aviso.
  on('recording:resume', async (p) => {
    const rec = await recordings.get(p.id);
    if (!rec || Number(rec.started_by) !== userId || rec.status !== 'recording') return { error: 'A gravação não foi encontrada.' };
    const channelId = rec.channel_id;
    const current = activeRecordings.get(channelId);
    if (!channelId || voiceStates.get(socket.id)?.channelId !== channelId || (current && current.id !== rec.id)) {
      closingRecordings.set(rec.id, Date.now() + RECORDING_GRACE_MS); // deixa chegar o que já foi gravado
      return { error: current && current.id !== rec.id ? `${displayName(current.userId)} começou outra gravação nesta sala.` : 'Você não está mais na sala.' };
    }
    closingRecordings.delete(rec.id);
    const active = {
      id: rec.id, channelId, userId, socketId: socket.id, startedAt: Number(rec.started_at), kind: recordingKind(rec.mime_type),
    };
    activeRecordings.set(channelId, active);
    broadcastRecording(channelId);
    warnLegacyRecordingClients(channelId);
    await recordings.addParticipants(rec.id, usersInRoom(channelId));
    return { recording: publicRecording(active), maxMinutes: RECORDING_MAX_MINUTES };
  });

  on('recording:stop', async (p) => {
    const active = activeRecordings.get(p.channelId);
    if (!active || (p.onlyMine && active.userId !== userId)) return { ok: true };
    if (active.userId !== userId && voiceStates.get(socket.id)?.channelId !== active.channelId) {
      return { error: 'Entre na sala para parar a gravação.' };
    }
    endActiveRecording(active.channelId);
    if (active.socketId !== socket.id) io.to(active.socketId).emit('recording:stop-request', { id: active.id, byUserId: userId });
    return { ok: true };
  });

  on('recording:list', async () => ({
    recordings: (await recordings.list({ userId })).map((r) => {
      const kind = recordingKind(r.mimeType);
      const days = RECORDING_RETENTION[kind];
      return {
        ...r, kind, expiresAt: days ? r.startedAt + days * 86400_000 : null,
        ...(r.status === 'ready' ? recordingLinks(r.id, userId) : {}),
      };
    }),
    retention: RECORDING_RETENTION,
  }));

  on('recording:speech', async (p) => {
    const rec = await recordings.get(p.id);
    if (!rec || !(await recordings.isParticipant(rec.id, userId))) return { error: 'Gravação não encontrada.' };
    return { speech: await recordings.speech(rec.id) };
  });

  on('recording:delete', async (p) => {
    const rec = await recordings.get(p.id);
    if (!rec || !(await recordings.isParticipant(rec.id, userId))) return { error: 'Gravação não encontrada.' };
    if (Number(rec.started_by) !== userId) return { error: 'Só quem gravou pode excluir a gravação.' };
    if (rec.status !== 'ready') return { error: 'Espere a gravação terminar de salvar para excluí-la.' };
    try {
      await recordings.delete(rec.id);
    } catch (err) {
      console.error('[uvoz] erro excluindo gravação:', err.message);
      return { error: 'Não foi possível apagar o arquivo da gravação agora. Tente de novo em instantes.' };
    }
    return { ok: true };
  });

  // ----- Estado inicial ------------------------------------------------------
  // Enviado depois de registrar os handlers: o que o cliente emitir logo após conectar não se perde.
  try {
    // Cada fila aparece para toda a equipe quando há alguém definido para atendê-la.
    const [dms, supportConversations, leadConversations] = await Promise.all([
      store.listDms(userId),
      support.agents.support.size ? support.listConversations('support') : null,
      support.agents.leads.size ? support.listConversations('leads') : null,
    ]);
    const isSupportAgent = myInboxes.includes('support');
    const isLeadAgent = myInboxes.includes('leads');
    // null quando a fila não está em uso. Quem atende (canAnswer) recebe os dados de contato e abre as
    // conversas; os demais veem a fila e abrem só as conversas transferidas para eles.
    const queueFor = (inbox, conversations, canAnswer) => conversations && {
      canAnswer,
      agentIds: [...support.agents[inbox]],
      conversations: conversations.map((c) => (canAnswer || c.assigneeId === userId ? c : support.queueItem(c))),
    };
    // Conversas que este usuário abre: as das filas que atende e as que recebeu por transferência.
    const answerable = [...(supportConversations || []), ...(leadConversations || [])].filter((c) => support.canAccess(userId, c));
    const [unread, initial, ownEmail] = await Promise.all([
      store.unreadSummary(userId, dms, answerable.map((c) => c.id)),
      initialMessages(socket.handshake.auth?.view, userId),
      store.getUserEmail(userId),
    ]);
    socket.emit('init', {
      me: { ...me, email: ownEmail, support: isSupportAgent, leads: isLeadAgent, canDeleteSupport: support.canDeleteContactMessages(userId) },
      socketId: socket.id,
      channels: store.listChannels(),
      users: [...store.users.values()].map((u) => ({ ...u, online: isOnline(u.id), lastSeen: store.lastSeenAt.get(u.id) || null })),
      voice: [...voiceStates.values()],
      recordings: [...activeRecordings.values()].map(publicRecording),
      dms,
      // Formato antigo (lista só para quem atende), mantido para abas abertas antes da fila para toda a equipe.
      support: isSupportAgent ? supportConversations : null,
      supportQueue: queueFor('support', supportConversations, isSupportAgent),
      leadQueue: queueFor('leads', leadConversations, isLeadAgent),
      unread,
      initial, // mensagens da conversa que o cliente vai abrir (economiza uma ida e volta)
      iceServers: iceServersFor(socket.id),
      maxPeersPerRoom: MAX_PEERS_PER_ROOM,
      version: assets.version,
    });
    // Abas abertas antes da gravação de chamadas não sabem recarregar sozinhas: pede que recarreguem.
    if (socket.data.client < RECORDING_CLIENT_VERSION) socket.emit('fatal', { error: LEGACY_RELOAD_MESSAGE });
    // Aba de quem atende carregada antes desta versão: funciona no formato antigo, mas só vê as filas novas ao recarregar.
    if ((myInboxes.length || answerable.length) && !(Number(socket.handshake.auth?.client) >= CLIENT_VERSION)) {
      socket.emit('fatal', { error: 'O UVoz foi atualizado. Recarregue a página (Ctrl+R) para usar as novidades do atendimento.' });
    }
  } catch (err) {
    console.error('[uvoz] erro ao iniciar sessão:', err);
    socket.emit('fatal', { error: 'Não foi possível carregar seus dados.' });
    socket.disconnect(true);
  }
});

/**
 * Troca o responsável pela conversa e avisa a equipe. Quem a recebe de outra pessoa ganha o aviso e a
 * contagem de mensagens que ainda não leu; quem a perde e não atende a fila volta a ver só a fila.
 */
async function transferConversation(previous, toUserId, byUserId) {
  await support.assign(previous.id, toUserId, byUserId);
  const conversation = await support.getConversation(previous.id);
  emitSupportUpsert(conversation);
  if (toUserId !== byUserId) {
    const unread = await store.unreadSummary(toUserId, [], [conversation.id]);
    io.to(`user:${toUserId}`).emit('support:transferred', {
      id: conversation.id, byUserId, unread: unread[`s:${conversation.id}`] || null,
    });
  }
  return conversation;
}

/** Primeira página da conversa que o cliente tinha aberta; null em qualquer problema. */
async function initialMessages(view, userId) {
  try {
    if (!view || typeof view !== 'object' || !['channel', 'dm', 'support'].includes(view.type)) return null;
    if (!['string', 'number'].includes(typeof view.id)) return null;
    const scope = await resolveScope({ type: view.type, id: view.id }, userId);
    if (!scope) return null;
    const page = await store.getMessages(scope);
    return { key: scopeKey(scope), messages: page.messages, hasMore: page.hasMore };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Widget: clientes das aplicações conectadas e visitantes do site
// ---------------------------------------------------------------------------
const widgetMessagesByContact = new auth.RateLimiter(20, 60 * 1000);
const widgetUploadsByContact = new auth.RateLimiter(30, 10 * 60 * 1000);
const visitorsByIp = new auth.RateLimiter(8, 60 * 60 * 1000);

// O que o widget do site mostra antes de o visitante se identificar. Sem autenticação: só dados públicos.
app.get('/api/widget/apps/:id', asyncRoute(async (req, res) => {
  const clientApp = await support.getApp(req.params.id);
  if (!clientApp || clientApp.inbox !== 'leads') return res.status(404).json({ error: 'Chat indisponível.' });
  res.set('Cache-Control', 'no-store').json({ team: supportTeam('leads') });
}));

/**
 * O visitante do site se identifica (nome e WhatsApp) e envia a primeira mensagem. Cria o contato, a
 * conversa na fila de leads e devolve a chave com que o widget passa a se conectar.
 */
app.post('/api/widget/visitors', asyncRoute(async (req, res) => {
  const clientApp = await support.getApp(req.body?.app);
  if (!clientApp || clientApp.inbox !== 'leads') return res.status(404).json({ error: 'Chat indisponível.' });
  const ip = clientIp(req);
  if (visitorsByIp.blocked(ip)) return res.status(429).json({ error: 'Muitas tentativas. Tente de novo mais tarde.' });

  const parsed = parseLead(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const text = sanitizeText(req.body?.message, MAX_LEAD_MESSAGE_LENGTH);
  if (!text) return res.status(400).json({ error: 'Escreva sua mensagem.' });
  visitorsByIp.hit(ip);

  const visitor = await support.createVisitor(clientApp.id, parsed.lead);
  const sent = await receiveContactMessage({
    clientApp, identity: visitor.identity, text, attachmentIds: [], clientId: null,
  });
  if (sent.error) return res.status(400).json({ error: sent.error });
  res.status(201).json({ token: visitor.token });
}));

widget.use(async (socket, next) => {
  try {
    const result = await support.authenticate(socket.handshake.auth?.app, socket.handshake.auth?.token);
    if (result.error) return next(new Error(result.error));
    socket.data.app = result.app;
    socket.data.identity = result.identity;
    next();
  } catch (err) {
    console.error('[uvoz] erro na autenticação do widget:', err);
    next(new Error('ERRO_SERVIDOR'));
  }
});

widget.on('connection', async (socket) => {
  const { app: clientApp, identity } = socket.data;
  const box = INBOXES[clientApp.inbox];
  const room = contactRoom(clientApp.id, identity.id);
  const limitKey = `${clientApp.id}:${identity.id}`;
  let conversationId = null; // só existe depois da primeira mensagem do cliente
  socket.join([room, box.widgetRoom]);

  const on = (event, fn) => socket.on(event, async (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      reply((await fn(payload || {})) ?? { ok: true });
    } catch (err) {
      console.error(`[uvoz] erro em widget ${event}:`, err);
      reply({ error: 'Erro interno. Tente novamente.' });
    }
  });

  const findConversation = async () => {
    const contact = await support.findContact(clientApp.id, identity.id);
    const conversation = contact ? await support.getConversationByContact(contact.id) : null;
    conversationId = conversation?.id || null;
    return conversation;
  };

  on('message:send', async (p) => {
    if (widgetMessagesByContact.blocked(limitKey)) return { error: 'Muitas mensagens em pouco tempo. Aguarde um instante.' };
    widgetMessagesByContact.hit(limitKey);
    const text = sanitizeText(p.text, MAX_MESSAGE_LENGTH);
    const attachmentIds = Array.isArray(p.attachmentIds) ? p.attachmentIds : [];
    const clientId = typeof p.clientId === 'string' && /^[\w-]{1,40}$/.test(p.clientId) ? p.clientId : null;
    if (!text && !attachmentIds.length) return { error: 'Mensagem vazia.' };
    if (attachmentIds.length && !box.attachments) return { error: 'Este chat não aceita arquivos.' };

    const sent = await receiveContactMessage({ clientApp, identity, text, attachmentIds, clientId, socket });
    if (sent.error) return sent;
    conversationId = sent.conversationId;
    return { message: sent.message };
  });

  on('messages:get', async (p) => {
    const conversation = await findConversation();
    if (!conversation) return { messages: [], hasMore: false };
    const page = await store.getMessages({ type: 'support', id: conversation.id }, Number(p.before) || undefined);
    return { messages: page.messages.map((m) => toWidgetMessage(m)), hasMore: page.hasMore };
  });

  socket.on('typing', () => {
    if (!conversationId) return;
    // Mesmo corte de 40 caracteres do nome gravado nas mensagens, para o "digitando" sumir quando a mensagem chega.
    io.to(box.room).emit('typing', { scope: { type: 'support', id: conversationId }, userId: null, name: identity.name.slice(0, 40) });
  });

  socket.on('read:mark', (p) => {
    const lastId = store.lastIds.get(`s:${conversationId}`) || 0;
    const messageId = Math.min(Number(p?.messageId) || 0, lastId);
    if (!conversationId || messageId <= 0) return;
    support.markContactRead(conversationId, messageId)
      .catch((err) => console.error('[uvoz] erro em widget read:mark:', err));
  });

  // Estado inicial, depois de registrar os handlers.
  try {
    const conversation = await findConversation();
    const page = conversation
      ? await store.getMessages({ type: 'support', id: conversation.id })
      : { messages: [], hasMore: false };
    socket.emit('init', {
      contact: { name: identity.name },
      team: supportTeam(clientApp.inbox),
      topics: box.topics,
      features: { attachments: box.attachments },
      messages: page.messages.map((m) => toWidgetMessage(m)),
      hasMore: page.hasMore,
      lastReadId: conversation?.contactLastReadId || 0,
    });
  } catch (err) {
    console.error('[uvoz] erro ao iniciar o widget:', err);
    socket.disconnect(true);
  }
});

/** Autentica uma requisição HTTP do widget. Responde 401 e devolve null se o token não vale. */
async function widgetSession(req, res) {
  const result = await support.authenticate(req.headers['x-widget-app'], bearer(req));
  if (!result.error) return result;
  res.status(401).json({
    code: result.error,
    error: result.error === 'TOKEN_EXPIRADO' ? 'Sua sessão expirou.' : 'Acesso não autorizado.',
  });
  return null;
}

app.post('/api/widget/attachments', express.raw({ type: 'application/octet-stream', limit: MAX_MESSAGE_ATTACHMENTS }), asyncRoute(async (req, res) => {
  const session = await widgetSession(req, res);
  if (!session) return;
  if (!INBOXES[session.app.inbox].attachments) return res.status(403).json({ error: 'Este chat não aceita arquivos.' });
  const limitKey = `${session.app.id}:${session.identity.id}`;
  if (widgetUploadsByContact.blocked(limitKey)) return res.status(429).json({ error: 'Muitos arquivos em pouco tempo. Aguarde alguns minutos.' });
  widgetUploadsByContact.hit(limitKey);
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Arquivo vazio ou inválido.' });

  let originalName;
  try { originalName = decodeURIComponent(String(req.headers['x-file-name'] || '')); }
  catch { return res.status(400).json({ error: 'Nome de arquivo inválido.' }); }
  originalName = path.basename(originalName.replace(/[\\/]/g, path.sep))
    .replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 255);
  const mimeType = originalName ? contactFileType(path.extname(originalName).slice(1).toLowerCase(), req.body) : null;
  if (!mimeType) return res.status(400).json({ error: 'Formato de arquivo não permitido.' });

  const contact = await support.ensureContact(session.app.id, session.identity);
  const id = crypto.randomUUID();
  await store.createPendingAttachment({
    id, storageName: crypto.randomUUID(), contactId: contact.id, originalName,
    mimeType, size: req.body.length, data: req.body,
  });
  res.status(201).json({ attachment: { id, name: originalName, size: req.body.length, type: mimeType } });
}));

app.get('/api/widget/attachments/:id', asyncRoute(async (req, res) => {
  const session = await widgetSession(req, res);
  if (!session) return;
  const notFound = () => res.status(404).json({ error: 'Arquivo não encontrado.' });
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return notFound();
  const [contact, attachment] = await Promise.all([
    support.findContact(session.app.id, session.identity.id),
    store.getAttachment(req.params.id),
  ]);
  if (!contact || !attachment || !Buffer.isBuffer(attachment.file_data)) return notFound();
  if (!(await support.contactCanReadAttachment(contact.id, attachment))) return notFound();
  res.set('X-Content-Type-Options', 'nosniff');
  res.attachment(attachment.original_name);
  res.set('Content-Type', attachment.mime_type);
  res.send(attachment.file_data);
}));

function leaveVoice(socket) {
  const state = voiceStates.get(socket.id);
  if (!state) return;
  voiceStates.delete(socket.id);
  // Quem gravava saiu (ou caiu): o aviso sai da sala. Se for só uma queda, o navegador retoma ao voltar.
  if (activeRecordings.get(state.channelId)?.socketId === socket.id) endActiveRecording(state.channelId);
  socket.leave(`voice:${state.channelId}`);
  socket.to(`voice:${state.channelId}`).emit('voice:peer-left', { socketId: socket.id });
  io.emit('voice:state', { socketId: socket.id, userId: state.userId, channelId: null });
}

app.use((err, req, res, next) => {
  if (['/api/attachments', '/api/widget/attachments'].includes(req.path) && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'O limite total por mensagem é 10 MB.' });
  }
  if (req.path === '/api/profile/avatar' && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'A imagem deve ter no máximo 10 MB.' });
  }
  if (req.path.startsWith('/api/recordings/') && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Pedaço de gravação grande demais.' });
  }
  console.error('[uvoz] erro HTTP:', err);
  next(err);
});

// ---------------------------------------------------------------------------
// Inicialização
// ---------------------------------------------------------------------------
async function main() {
  await migrate(pool);
  await store.loadUsers();
  await store.seedChannels(LEGACY_DATA_FILE);
  await store.loadChannels();
  await support.loadAgents();
  await support.loadLastIds(); // depois de loadChannels, que recria o cache de últimos ids
  setInterval(broadcastSupportTeam, 60 * 1000).unref(); // abertura e fechamento do horário de atendimento
  await fs.promises.mkdir(UPLOAD_DIR, { recursive: true });
  const runAttachmentCleanup = async () => {
    await store.purgePendingAttachments(UPLOAD_DIR, Date.now() - 24 * 3600 * 1000);
    await store.purgeExpiredAttachments(UPLOAD_DIR, Date.now() - ATTACHMENT_RETENTION_MS);
  };
  await runAttachmentCleanup().catch((err) => console.error('[uvoz] erro limpando anexos:', err));
  setInterval(() => runAttachmentCleanup()
    .catch((err) => console.error('[uvoz] erro limpando anexos:', err)), 60 * 60 * 1000).unref();
  // Gravações: a cada minuto, encerra as que pararam de receber pedaços (navegador fechado) ou que não
  // terminaram de subir para o R2; a cada hora, apaga as vencidas (do banco e do R2).
  const finishStaleRecordings = async () => {
    const now = Date.now();
    for (const [id, deadline] of closingRecordings) if (deadline < now) closingRecordings.delete(id);
    // Também as que ainda mostram o aviso na sala: o navegador manda um pedaço a cada 10 s.
    for (const stale of await recordings.stale(now - RECORDING_STALE_MS)) {
      if (closingRecordings.has(stale.id)) continue;
      const rec = await recordings.get(stale.id);
      if (rec) {
        await finishRecording(rec, null, null)
          .catch((err) => console.error('[uvoz] erro encerrando gravação', stale.id, err.message));
      }
    }
  };
  const purgeExpiredRecordings = async () => {
    for (const [kind, days] of Object.entries(RECORDING_RETENTION)) {
      if (!days) continue;
      const removed = await recordings.purgeExpired(kind, Date.now() - days * 86400_000);
      if (removed) console.log(`[uvoz] ${removed} gravação(ões) de ${kind === 'video' ? 'vídeo' : 'áudio'} com mais de ${days} dias apagada(s)`);
    }
  };
  setInterval(() => finishStaleRecordings()
    .catch((err) => console.error('[uvoz] erro na limpeza das gravações:', err)), 60 * 1000).unref();
  purgeExpiredRecordings().catch((err) => console.error('[uvoz] erro apagando gravações vencidas:', err));
  setInterval(() => purgeExpiredRecordings()
    .catch((err) => console.error('[uvoz] erro apagando gravações vencidas:', err)), 60 * 60 * 1000).unref();
  loadAssets();
  await auth.purgeExpiredSessions(pool);
  setInterval(() => auth.purgeExpiredSessions(pool).catch(() => {}), 6 * 3600 * 1000).unref();

  server.listen(PORT, HOST, () => {
    console.log(`[uvoz] rodando em http://${HOST}:${PORT}`);
    if (!ACCESS_CODE) console.log('[uvoz] ATENÇÃO: ACCESS_CODE não definido — qualquer pessoa pode criar conta.');
    console.log(`[uvoz] TURN ${TURN_SECRET && TURN_URLS.length ? 'ativo: ' + TURN_URLS.join(', ') : 'desativado (apenas STUN)'}`);
    console.log(`[uvoz] gravações: vídeos ${R2_CLIENT ? `no R2 (bucket ${R2_CLIENT.bucket})` : 'no banco (R2 não configurado)'}; `
      + `apagadas depois de ${RECORDING_RETENTION.audio || '∞'} dias (áudio) e ${RECORDING_RETENTION.video || '∞'} dias (vídeo)`);
    for (const [inbox, box] of Object.entries(INBOXES)) {
      console.log(`[uvoz] ${inbox === 'leads' ? 'leads' : 'suporte'}: ${support.agents[inbox].size} atendente(s); horário ${box.hours ? box.hours.text : 'não configurado (sempre aberto)'}`);
    }
  });
}

main().catch((err) => {
  console.error('[uvoz] falha ao iniciar:', err);
  process.exit(1);
});
