/* UVoz — front-end: contas, canais, mensagens diretas, menções, salas de voz/vídeo e tela. */
(function () {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }

    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  };
  const svg = (inner, cls = '') => {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    if (cls) s.setAttribute('class', cls);
    s.innerHTML = inner; // apenas conteúdo estático definido abaixo
    return s;
  };
  const ICONS = {
    speaker: '<path d="M11 5L6 9H3v6h3l5 4zM15.5 8.5a5 5 0 0 1 0 7"/>',
    micOff: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M4 4l16 16"/>',
    cam: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3z"/>',
    screen: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
    edit: '<path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4"/>',
    reply: '<path d="M9 14 4 9l5-5M4 9h11a5 5 0 0 1 0 10h-2"/>',
    expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    at: '<circle cx="12" cy="12" r="4"/><path d="M16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1"/>',
  };

  // -------------------------------------------------------------------------
  // Estado
  // -------------------------------------------------------------------------
  const state = {
    socket: null,
    token: null,
    me: null,
    socketId: null,
    channels: [],
    users: new Map(), // id -> { id, username, displayName, color, avatarVersion, online, lastSeen }
    voice: new Map(), // socketId -> { socketId, userId, channelId, media }
    dms: new Map(), // dmId -> { id, userId, lastMessageAt }
    // Conversas de atendimento (clientes) e de leads (visitantes do site) que aparecem nas filas:
    // id -> { id, inbox: 'support'|'leads', status, assigneeId, lastMessageAt, resolvedCount, contact, app }
    support: new Map(),
    // Por fila: { canAnswer, agentIds }; null se a fila não está em uso. Só quem atende (canAnswer)
    // abre as conversas; os demais veem a fila.
    inboxes: { support: null, leads: null },
    showResolved: { support: false, leads: false },
    unread: new Map(), // 'c:geral' | 'd:12' | 's:7' -> { unread, mentions, lastReadId }
    view: null, // { type: 'channel'|'voice'|'dm'|'support', id }
    conv: new Map(), // key -> { list, hasMore, loading, loaded }
    divider: new Map(), // key -> lastReadId no momento em que a conversa foi aberta
    typing: new Map(), // key -> Map(userId -> timeout)
    call: null, // { channelId, session }
    recordings: new Map(), // channelId -> { id, channelId, userId, startedAt }: salas sendo gravadas agora
    rec: null, // gravação feita por este navegador: { id, channelId, recorder, seq, queue, startedAt, speech, … }
    speaking: new Set(), // socketIds falando
    focusedTile: null,
    detector: null,
    editingId: null,
    iceServers: [],
  };

  const storage = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };

  const KEY_PREFIX = { channel: 'c', dm: 'd', support: 's' };
  const keyOf = (scope) => `${KEY_PREFIX[scope.type]}:${scope.id}`;
  // DMs e atendimentos: toda mensagem recebida conta como aviso (nos canais, só as menções).
  const isDirectKey = (key) => key.startsWith('d:') || key.startsWith('s:');
  const viewScope = () => (state.view && state.view.type !== 'voice' ? { type: state.view.type, id: state.view.id } : null);
  const viewKey = () => (viewScope() ? keyOf(viewScope()) : null);
  const channelById = (id) => state.channels.find((c) => c.id === id);
  const userName = (id) => state.users.get(id)?.displayName || 'Alguém';
  const normalize = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

  // -------------------------------------------------------------------------
  // Utilidades de UI
  // -------------------------------------------------------------------------
  function toast(text, type = 'info') {
    const t = el('div', { class: `toast ${type}` }, text);
    $('#toasts').append(t);
    setTimeout(() => t.classList.add('out'), 3800);
    setTimeout(() => t.remove(), 4300);
  }

  function initials(name) {
    return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('') || '?';
  }

  const avatarImageCache = new Map();
  function loadAvatarImage(user, image) {
    const key = `${user.id}:${user.avatarVersion}`;
    let request = avatarImageCache.get(key);
    if (!request) {
      request = fetch(`/api/users/${encodeURIComponent(user.id)}/avatar?v=${encodeURIComponent(user.avatarVersion)}`, {
        headers: { Authorization: `Bearer ${state.token}` },
      }).then((response) => {
        if (!response.ok) throw new Error('Não foi possível carregar a foto de perfil.');
        return response.blob();
      }).then((blob) => URL.createObjectURL(blob)).catch((err) => {
        avatarImageCache.delete(key);
        console.error('[uvoz] erro carregando foto de perfil:', err);
        return null;
      });
      avatarImageCache.set(key, request);
    }
    request.then((url) => { if (url) image.src = url; });
  }

  function renderAvatar(element, user) {
    element.style.background = user?.color || '#80848e';
    element.replaceChildren(initials(user?.displayName || user?.name));
    if (!user?.id || !user.avatarVersion) return;
    const image = el('img', { class: 'avatar-image', alt: '' });
    element.append(image);
    loadAvatarImage(user, image);
  }

  function avatar(user, size = '') {
    const element = el('div', { class: `avatar ${size}` });
    renderAvatar(element, user);
    return element;
  }

  function avatarWithPresence(user, size = 'sm') {
    return el('div', { class: 'avatar-wrap' }, avatar(user, size), el('span', { class: `presence ${user?.online ? 'on' : 'off'}` }));
  }

  const imageViewerDialog = $('#image-viewer-dialog');
  const imageViewerImage = $('#image-viewer-image');
  function openImageViewer(src, name) {
    imageViewerImage.src = src;
    imageViewerImage.alt = name;
    $('#image-viewer-caption').textContent = name;
    imageViewerDialog.showModal();
  }
  $('#close-image-viewer').addEventListener('click', () => imageViewerDialog.close());
  imageViewerDialog.addEventListener('click', (event) => {
    if (event.target === imageViewerDialog) imageViewerDialog.close();
  });
  imageViewerDialog.addEventListener('close', () => {
    imageViewerImage.removeAttribute('src');
    $('#image-viewer-caption').textContent = '';
  });

  const profileMenuDialog = $('#profile-menu-dialog');
  const profilePhotoDialog = $('#profile-photo-dialog');
  const profilePhotoInput = $('#profile-photo-input');
  const avatarCrop = $('#avatar-crop');
  const avatarCropImage = $('#avatar-crop-image');
  const avatarZoom = $('#avatar-zoom');
  const saveProfilePhoto = $('#save-profile-photo');
  const cancelProfilePhoto = $('#cancel-profile-photo');
  const changeProfilePhoto = $('#change-profile-photo');
  let profilePhotoLoadId = 0;
  let profilePhotoSaving = false;
  const avatarCropState = {
    file: null, mimeType: null, image: null, imageUrl: null, zoom: 1, offsetX: 0, offsetY: 0,
    renderedWidth: 0, renderedHeight: 0, left: 0, top: 0, scale: 1, drag: null,
  };

  function updateAvatarCrop() {
    const image = avatarCropState.image;
    const size = avatarCrop.clientWidth;
    if (!image || !size) return;
    const fitScale = Math.max(size / image.naturalWidth, size / image.naturalHeight);
    const scale = fitScale * avatarCropState.zoom;
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    avatarCropState.offsetX = Math.max(-(width - size) / 2, Math.min((width - size) / 2, avatarCropState.offsetX));
    avatarCropState.offsetY = Math.max(-(height - size) / 2, Math.min((height - size) / 2, avatarCropState.offsetY));
    avatarCropState.renderedWidth = width;
    avatarCropState.renderedHeight = height;
    avatarCropState.scale = scale;
    avatarCropState.left = (size - width) / 2 + avatarCropState.offsetX;
    avatarCropState.top = (size - height) / 2 + avatarCropState.offsetY;
    avatarCropImage.style.width = `${width}px`;
    avatarCropImage.style.height = `${height}px`;
    avatarCropImage.style.left = `${avatarCropState.left}px`;
    avatarCropImage.style.top = `${avatarCropState.top}px`;
  }

  function resetAvatarCrop() {
    profilePhotoLoadId++;
    if (avatarCropState.imageUrl) URL.revokeObjectURL(avatarCropState.imageUrl);
    Object.assign(avatarCropState, {
      file: null, mimeType: null, image: null, imageUrl: null, zoom: 1, offsetX: 0, offsetY: 0,
      renderedWidth: 0, renderedHeight: 0, left: 0, top: 0, scale: 1, drag: null,
    });
    avatarCropImage.removeAttribute('src');
    saveProfilePhoto.disabled = true;
    avatarZoom.value = '1';
  }

  function loadProfilePhoto(file) {
    if (!file) return;
    const extension = file.name.split('.').pop().toLowerCase();
    const expectedType = extension === 'png' ? 'image/png' : ['jpg', 'jpeg'].includes(extension) ? 'image/jpeg' : null;
    if (!expectedType || (file.type && file.type !== expectedType)) {
      toast('Escolha uma imagem PNG ou JPEG (.png, .jpg ou .jpeg).', 'error');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      toast('A imagem deve ter no máximo 10 MB.', 'error');
      return;
    }
    const imageUrl = URL.createObjectURL(file);
    const image = new Image();
    const loadId = ++profilePhotoLoadId;
    image.onload = () => {
      if (loadId !== profilePhotoLoadId) {
        URL.revokeObjectURL(imageUrl);
        return;
      }
      if (avatarCropState.imageUrl) URL.revokeObjectURL(avatarCropState.imageUrl);
      avatarCropState.file = file;
      avatarCropState.mimeType = expectedType;
      avatarCropState.image = image;
      avatarCropState.imageUrl = imageUrl;
      avatarCropState.zoom = 1;
      avatarCropState.offsetX = 0;
      avatarCropState.offsetY = 0;
      avatarCropImage.src = imageUrl;
      avatarZoom.value = '1';
      saveProfilePhoto.disabled = false;
      if (!profilePhotoDialog.open) profilePhotoDialog.showModal();
      requestAnimationFrame(updateAvatarCrop);
    };
    image.onerror = () => {
      URL.revokeObjectURL(imageUrl);
      if (loadId === profilePhotoLoadId) toast('Não foi possível abrir essa imagem.', 'error');
    };
    image.src = imageUrl;
  }

  $('#me-avatar').addEventListener('click', () => {
    $('#profile-email').value = state.me?.email || '';
    profileMenuDialog.showModal();
  });
  $('#edit-profile-photo').addEventListener('click', () => {
    profileMenuDialog.close();
    profilePhotoInput.click();
  });
  $('#save-profile-email').addEventListener('click', async () => {
    const email = $('#profile-email').value.trim();
    if (!email) {
      toast('Informe um email válido.', 'error');
      return;
    }
    const button = $('#save-profile-email');
    button.disabled = true;
    try {
      const response = await fetch('/api/profile/email', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${state.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Não foi possível salvar o email.');
      state.me.email = result.email;
      toast('Email de login atualizado.');
    } catch (err) {
      toast(err.message || 'Não foi possível salvar o email.', 'error');
    } finally {
      button.disabled = false;
    }
  });
  profilePhotoInput.addEventListener('change', () => {
    loadProfilePhoto(profilePhotoInput.files?.[0]);
    profilePhotoInput.value = '';
  });
  changeProfilePhoto.addEventListener('click', () => {
    if (!profilePhotoSaving) profilePhotoInput.click();
  });
  cancelProfilePhoto.addEventListener('click', () => {
    if (!profilePhotoSaving) profilePhotoDialog.close();
  });
  profilePhotoDialog.addEventListener('cancel', (event) => {
    if (profilePhotoSaving) event.preventDefault();
  });
  profilePhotoDialog.addEventListener('close', resetAvatarCrop);
  avatarZoom.addEventListener('input', () => {
    avatarCropState.zoom = Number(avatarZoom.value);
    updateAvatarCrop();
  });
  avatarCrop.addEventListener('pointerdown', (event) => {
    if (!avatarCropState.image) return;
    event.preventDefault();
    avatarCrop.setPointerCapture(event.pointerId);
    avatarCropState.drag = {
      pointerId: event.pointerId, x: event.clientX, y: event.clientY,
      offsetX: avatarCropState.offsetX, offsetY: avatarCropState.offsetY,
    };
  });
  avatarCrop.addEventListener('pointermove', (event) => {
    const drag = avatarCropState.drag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    avatarCropState.offsetX = drag.offsetX + event.clientX - drag.x;
    avatarCropState.offsetY = drag.offsetY + event.clientY - drag.y;
    updateAvatarCrop();
  });
  const stopAvatarCropDrag = (event) => {
    if (avatarCropState.drag?.pointerId === event.pointerId) avatarCropState.drag = null;
  };
  avatarCrop.addEventListener('pointerup', stopAvatarCropDrag);
  avatarCrop.addEventListener('pointercancel', stopAvatarCropDrag);
  window.addEventListener('resize', updateAvatarCrop);

  saveProfilePhoto.addEventListener('click', async () => {
    if (!avatarCropState.image || !state.me || saveProfilePhoto.disabled) return;
    profilePhotoSaving = true;
    saveProfilePhoto.disabled = true;
    cancelProfilePhoto.disabled = true;
    changeProfilePhoto.disabled = true;
    saveProfilePhoto.textContent = 'Salvando…';
    try {
      const size = avatarCrop.clientWidth;
      const sourceSize = size / avatarCropState.scale;
      const sourceX = Math.max(0, Math.min(
        avatarCropState.image.naturalWidth - sourceSize,
        -avatarCropState.left / avatarCropState.scale,
      ));
      const sourceY = Math.max(0, Math.min(
        avatarCropState.image.naturalHeight - sourceSize,
        -avatarCropState.top / avatarCropState.scale,
      ));
      const canvas = document.createElement('canvas');
      canvas.width = 512;
      canvas.height = 512;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Não foi possível preparar a imagem.');
      context.drawImage(
        avatarCropState.image, sourceX, sourceY, sourceSize, sourceSize,
        0, 0, canvas.width, canvas.height,
      );
      const mimeType = avatarCropState.mimeType;
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, mimeType, 0.9));
      if (!blob) throw new Error('Não foi possível preparar a imagem.');
      const extension = mimeType === 'image/png' ? 'png' : 'jpg';
      const response = await fetch('/api/profile/avatar', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${state.token}`,
          'Content-Type': 'application/octet-stream',
          'X-File-Name': encodeURIComponent(`avatar.${extension}`),
        },
        body: blob,
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Não foi possível salvar a foto de perfil.');
      if (!result.user) throw new Error('O servidor não confirmou a atualização da foto.');
      onUserUpdated(result.user);
      profilePhotoDialog.close();
      toast('Foto de perfil atualizada.');
    } catch (err) {
      toast(err.message || 'Não foi possível salvar a foto de perfil.', 'error');
    } finally {
      profilePhotoSaving = false;
      saveProfilePhoto.textContent = 'Salvar foto';
      cancelProfilePhoto.disabled = false;
      changeProfilePhoto.disabled = false;
      if (profilePhotoDialog.open) saveProfilePhoto.disabled = !avatarCropState.image;
    }
  });

  // Formatadores criados uma vez (toLocale*String monta um Intl novo a cada chamada).
  const TIME_FMT = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const DATE_FMT = new Intl.DateTimeFormat('pt-BR');
  const FULL_FMT = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'medium' });
  let dayStart = 0;
  function startOfToday() {
    const now = Date.now();
    if (now < dayStart || now - dayStart >= 86400_000) { const d = new Date(); d.setHours(0, 0, 0, 0); dayStart = d.getTime(); }
    return dayStart;
  }
  function fmtTime(ts) {
    const time = TIME_FMT.format(ts);
    const today = startOfToday();
    if (ts >= today && ts < today + 86400_000) return `Hoje às ${time}`;
    if (ts >= today - 86400_000 && ts < today) return `Ontem às ${time}`;
    return `${DATE_FMT.format(ts)} ${time}`;
  }

  function fmtLastSeen(ts) {
    if (!ts) return 'offline';
    const diff = Date.now() - ts;
    if (diff < 60_000) return 'visto agora há pouco';
    if (diff < 3600_000) return `visto há ${Math.round(diff / 60_000)} min`;
    if (diff < 86400_000) return `visto há ${Math.round(diff / 3600_000)} h`;
    return `visto em ${new Date(ts).toLocaleDateString('pt-BR')}`;
  }

  const URL_RE = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g;
  const MENTION_RE = /@([a-z0-9._-]{2,32})/gi;
  const EVERYONE = new Set(['todos', 'everyone', 'here', 'aqui']);
  let userIdx = null; // refeito só quando a lista de usuários muda (init, user:new)
  const usernameIndex = () => (userIdx ||= new Map([...state.users.values()].map((u) => [u.username.toLowerCase(), u])));

  /** Texto com links e menções destacadas (sem HTML do usuário). */
  function richText(text, isChannel) {
    if (!text.includes('@') && !text.includes('http')) return document.createTextNode(text); // caso comum
    const frag = document.createDocumentFragment();
    const users = usernameIndex();
    const pushMentions = (chunk) => {
      let last = 0;
      for (const m of chunk.matchAll(MENTION_RE)) {
        const before = m.index > 0 ? chunk[m.index - 1] : '';
        if (before && /[\w@]/.test(before)) continue;
        let name = m[1].toLowerCase();
        let tail = '';
        const trimmed = name.replace(/[.,;:!?-]+$/, '');
        if (trimmed !== name) { tail = m[1].slice(trimmed.length); name = trimmed; }
        const user = users.get(name);
        const everyone = isChannel && EVERYONE.has(name);
        if (!user && !everyone) continue;
        if (m.index > last) frag.append(chunk.slice(last, m.index));
        const isMe = user ? user.id === state.me.id : true;
        frag.append(el('span', {
          class: `mention ${isMe ? 'me' : ''}`,
          title: user ? `@${user.username}` : 'Todos do canal',
          onclick: user && user.id !== state.me.id ? () => openDm(user.id) : null,
        }, user ? `@${user.displayName}` : `@${name}`));
        if (tail) frag.append(tail);
        last = m.index + m[0].length;
      }
      if (last < chunk.length) frag.append(chunk.slice(last));
    };
    let last = 0;
    for (const m of text.matchAll(URL_RE)) {
      if (m.index > last) pushMentions(text.slice(last, m.index));
      frag.append(el('a', { href: m[0], target: '_blank', rel: 'noopener noreferrer' }, m[0]));
      last = m.index + m[0].length;
    }
    if (last < text.length) pushMentions(text.slice(last));
    return frag;
  }

  const mentionsMe = (m) => m.author.id !== state.me.id && (m.mentions.includes(state.me.id) || m.mentionsEveryone);

  // -------------------------------------------------------------------------
  // Login / cadastro
  // -------------------------------------------------------------------------
  let authMode = 'login';
  function setAuthMode(mode) {
    authMode = mode;
    document.querySelectorAll('.auth-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    $('#auth-form').classList.toggle('register', mode === 'register');
    $('#auth-submit').textContent = mode === 'login' ? 'Entrar' : 'Criar conta';
    $('#auth-password').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
    $('#forgot-password').hidden = mode !== 'login';
    $('#login-error').textContent = '';
  }
  document.querySelectorAll('.auth-tabs button').forEach((b) => b.addEventListener('click', () => setAuthMode(b.dataset.mode)));

  let authConfig = { requiresAccessCode: false, selfServiceReset: true };
  fetch('/api/config').then((r) => r.json()).then((cfg) => {
    if (!cfg.requiresAccessCode) $('#auth-code-wrap').remove();
    authConfig = cfg;
  }).catch(() => {});

  $('#auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#auth-submit');
    const body = {
      username: $('#auth-username').value.trim(),
      password: $('#auth-password').value,
    };
    if (authMode === 'register') {
      body.displayName = $('#auth-display').value.trim();
      body.email = $('#auth-email').value.trim();
      body.accessCode = $('#auth-code')?.value || '';
    }
    btn.disabled = true;
    $('#login-error').textContent = '';
    try {
      const res = await fetch(`/api/${authMode === 'login' ? 'login' : 'register'}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Não foi possível entrar.');
      storage.set('uvoz:token', data.token);
      $('#auth-password').value = '';
      connect(data.token);
    } catch (err) {
      $('#login-error').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  // Esqueci minha senha: a pessoa digita o nome e a senha nova e já entra (mesma exigência do cadastro).
  const forgotPasswordDialog = $('#forgot-password-dialog');
  const forgotPasswordMessage = $('#forgot-password-message');
  const forgotPasswordAccounts = $('#forgot-password-accounts');
  const forgotPasswordNew = $('#forgot-password-new');
  let forgotPasswordUsername = null; // conta escolhida quando o nome digitado serve para mais de uma
  function clearForgotPassword() {
    for (const id of ['forgot-password-login', 'forgot-password-new', 'forgot-password-code']) $(`#${id}`).value = '';
    $('#forgot-password-show').checked = false;
    forgotPasswordNew.type = 'password';
    forgotPasswordUsername = null;
    forgotPasswordAccounts.hidden = true;
    forgotPasswordAccounts.replaceChildren();
    forgotPasswordMessage.textContent = '';
  }
  $('#forgot-password').addEventListener('click', () => {
    clearForgotPassword();
    const open = authConfig.selfServiceReset !== false;
    $('#forgot-password-intro').textContent = open
      ? 'Digite seu nome e escolha uma senha nova. Você já entra em seguida.'
      : 'Peça um link de redefinição ao administrador do UVoz. Ao abrir o link, você escolhe a senha nova e já entra.';
    for (const id of ['forgot-password-login-wrap', 'forgot-password-new-wrap', 'forgot-password-show-wrap', 'confirm-forgot-password']) $(`#${id}`).hidden = !open;
    $('#forgot-password-code-wrap').hidden = !open || !authConfig.requiresAccessCode;
    const typed = $('#auth-username').value.trim();
    if (typed) $('#forgot-password-login').value = typed;
    forgotPasswordDialog.showModal();
  });
  $('#cancel-forgot-password').addEventListener('click', () => forgotPasswordDialog.close());
  forgotPasswordDialog.addEventListener('close', clearForgotPassword);
  $('#forgot-password-show').addEventListener('change', (e) => {
    forgotPasswordNew.type = e.target.checked ? 'text' : 'password';
  });
  $('#forgot-password-login').addEventListener('input', () => {
    forgotPasswordUsername = null;
    forgotPasswordAccounts.hidden = true;
  });
  async function submitForgotPassword() {
    const login = forgotPasswordUsername || $('#forgot-password-login').value.trim();
    const password = forgotPasswordNew.value;
    if (!login) { forgotPasswordMessage.textContent = 'Digite seu nome, usuário ou email.'; return; }
    if (password.length < 8) { forgotPasswordMessage.textContent = 'A senha deve ter pelo menos 8 caracteres.'; return; }
    const button = $('#confirm-forgot-password');
    button.disabled = true;
    forgotPasswordMessage.textContent = '';
    try {
      const response = await fetch('/api/password-reset/self', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login, password, accessCode: $('#forgot-password-code').value }),
      });
      const result = await response.json().catch(() => ({}));
      if (response.status === 409 && result.accounts) {
        forgotPasswordAccounts.replaceChildren(...result.accounts.map((account) => el('button', {
          type: 'button',
          onclick: () => { forgotPasswordUsername = account.username; submitForgotPassword(); },
        }, account.displayName, el('small', {}, `@${account.username}`))));
        forgotPasswordAccounts.hidden = false;
        forgotPasswordMessage.textContent = result.error;
        return;
      }
      if (!response.ok) throw new Error(result.error || 'Não foi possível salvar a senha.');
      forgotPasswordDialog.close();
      storage.set('uvoz:token', result.token);
      $('#login-error').textContent = '';
      $('#auth-username').value = result.user.username;
      toast(`Senha alterada. Seu usuário é @${result.user.username}.`);
      connect(result.token);
    } catch (err) {
      forgotPasswordMessage.textContent = err.message || 'Não foi possível salvar a senha.';
    } finally {
      button.disabled = false;
    }
  }
  $('#forgot-password-form').addEventListener('submit', (e) => {
    e.preventDefault();
    submitForgotPassword();
  });

  // Link de redefinição (/#redefinir=TOKEN): a pessoa escolhe a senha nova e já entra.
  const resetPasswordDialog = $('#reset-password-dialog');
  const resetPasswordInput = $('#reset-password-input');
  const resetPasswordMessage = $('#reset-password-message');
  let resetPasswordToken = null;
  function resetTokenFromUrl() {
    const match = /^#redefinir=([\w-]{20,100})$/.exec(location.hash);
    if (!match) return null;
    history.replaceState(null, '', location.pathname + location.search);
    return match[1];
  }
  async function openPasswordReset(token) {
    resetPasswordToken = token;
    resetPasswordInput.value = '';
    $('#reset-password-show').checked = false;
    resetPasswordInput.type = 'password';
    resetPasswordMessage.textContent = '';
    $('#reset-password-intro').textContent = 'Conferindo o link…';
    for (const id of ['reset-password-field', 'reset-password-show-wrap', 'confirm-reset-password']) $(`#${id}`).hidden = true;
    if (!resetPasswordDialog.open) resetPasswordDialog.showModal();
    try {
      const response = await fetch(`/api/password-reset/${encodeURIComponent(token)}`);
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Não foi possível conferir o link.');
      $('#reset-password-intro').textContent =
        `Olá, ${result.displayName}! Escolha a nova senha da conta @${result.username}.`;
      for (const id of ['reset-password-field', 'reset-password-show-wrap', 'confirm-reset-password']) $(`#${id}`).hidden = false;
      resetPasswordInput.focus();
    } catch (err) {
      $('#reset-password-intro').textContent = '';
      resetPasswordMessage.textContent = err.message || 'Não foi possível conferir o link.';
    }
  }
  $('#reset-password-show').addEventListener('change', (e) => {
    resetPasswordInput.type = e.target.checked ? 'text' : 'password';
  });
  $('#cancel-reset-password').addEventListener('click', () => resetPasswordDialog.close());
  resetPasswordDialog.addEventListener('close', () => {
    resetPasswordToken = null;
    resetPasswordInput.value = '';
  });
  $('#reset-password-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const password = resetPasswordInput.value;
    if (!resetPasswordToken || $('#confirm-reset-password').hidden) return;
    if (password.length < 8) {
      resetPasswordMessage.textContent = 'A senha deve ter pelo menos 8 caracteres.';
      return;
    }
    const button = $('#confirm-reset-password');
    button.disabled = true;
    resetPasswordMessage.textContent = '';
    try {
      const response = await fetch('/api/password-reset/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: resetPasswordToken, password }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Não foi possível salvar a senha.');
      resetPasswordDialog.close();
      storage.set('uvoz:token', result.token);
      $('#login-error').textContent = '';
      toast('Senha alterada. Bem-vindo de volta!');
      connect(result.token);
    } catch (err) {
      resetPasswordMessage.textContent = err.message || 'Não foi possível salvar a senha.';
    } finally {
      button.disabled = false;
    }
  });
  window.addEventListener('hashchange', () => {
    const token = resetTokenFromUrl();
    if (token) openPasswordReset(token);
  });

  function showLogin(message) {
    clearStagedAttachments();
    document.documentElement.classList.remove('has-session');
    state.me = null;
    clearReplyComposer();
    $('#login').hidden = false;
    $('#app').hidden = true;
    if (message) $('#login-error').textContent = message;
    document.title = 'UVoz · Unicopag';
  }

  $('#logout').addEventListener('click', async () => {
    const token = state.token;
    leaveCall({ silent: true });
    clearReplyComposer();
    for (const request of [...avatarImageCache.values(), ...attachmentImageUrls.values()]) {
      request.then((url) => { if (url) URL.revokeObjectURL(url); });
    }
    avatarImageCache.clear();
    attachmentImageUrls.clear();
    storage.del('uvoz:token');
    state.socket && state.socket.disconnect();
    state.socket = null;
    state.token = null;
    state.view = null;
    state.conv.clear(); state.divider.clear(); pendings.clear(); lastMarked.clear();
    fetch('/api/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
    showLogin();
  });

  // -------------------------------------------------------------------------
  // Conexão em tempo real
  // -------------------------------------------------------------------------
  function connect(token) {
    if (state.socket) state.socket.disconnect();
    state.token = token;
    // "view" vai no handshake para o servidor já devolver as mensagens da conversa aberta junto do init.
    const socket = (state.socket = io({
      // "client" diz ao servidor qual formato de dados este app.js entende (ver CLIENT_VERSION no servidor).
      auth: (cb) => cb({ token: state.token, view: viewScope() || savedView(), client: 6 }),
      transports: ['websocket', 'polling'],
    }));

    socket.on('connect_error', (err) => {
      if (err.message === 'SESSAO_INVALIDA') {
        socket.disconnect();
        storage.del('uvoz:token');
        showLogin('Sua sessão expirou. Entre novamente.');
      } else if (!state.me) {
        $('#login-error').textContent = 'Não foi possível conectar ao servidor. Tentando novamente…';
        $('#me-status').textContent = 'Sem conexão, tentando novamente…';
      }
    });
    socket.on('fatal', ({ error }) => toast(error, 'error'));

    socket.on('init', onInit);
    socket.on('disconnect', (reason) => {
      if (state.call) {
        if (reason === 'io client disconnect' || reason === 'io server disconnect') {
          leaveCall({ silent: true });
          if (reason === 'io server disconnect') toast('Conexão perdida — você saiu da sala de voz.', 'error');
        } else {
          // Queda de rede ou reinício do servidor: mantém microfone/câmera/tela e volta para a sala ao reconectar.
          const call = state.call;
          call.rejoining = true;
          call.oldSocketId = state.socketId; // o servidor pode ainda não ter percebido a queda deste socket
          call.session.dropPeers();
          state.detector && state.detector.clear();
          state.speaking.clear();
          clearTimeout(call.rejoinTimer);
          call.rejoinTimer = setTimeout(() => {
            if (state.call !== call || !call.rejoining) return;
            leaveCall({ silent: true });
            toast('Conexão perdida — você saiu da sala de voz.', 'error');
          }, 20000);
          toast('Conexão instável — reconectando a chamada…');
          scheduleStageRender();
        }
      }
      // O que chegar entre a reconexão e o init entra pela fila, junto da página revalidada (sem buracos).
      for (const conv of state.conv.values()) if (conv.loaded) conv.stale = true;
      if (reason !== 'io client disconnect') $('#me-status').textContent = 'Reconectando…';
    });

    socket.on('presence', ({ userId, online, lastSeen }) => {
      const u = state.users.get(userId);
      if (!u) return;
      u.online = online;
      if (lastSeen) u.lastSeen = lastSeen;
      renderMembers(); renderDms(); renderHeader();
      if (Object.values(state.inboxes).some((box) => box?.agentIds.includes(userId))) renderSupport();
    });
    socket.on('user:new', (u) => { state.users.set(u.id, u); userIdx = null; renderMembers(); });
    socket.on('user:updated', onUserUpdated);

    socket.on('channel:created', (c) => { if (!channelById(c.id)) state.channels.push(c); renderChannels(); });
    socket.on('channel:deleted', ({ channelId }) => {
      state.channels = state.channels.filter((c) => c.id !== channelId);
      state.conv.delete(`c:${channelId}`);
      state.unread.delete(`c:${channelId}`);
      lastMarked.delete(`c:${channelId}`);
      pendings.delete(`c:${channelId}`);
      if (state.call?.channelId === channelId) leaveCall({ silent: true });
      if (state.view?.id === channelId) openDefault();
      renderChannels();
    });

    socket.on('message:new', onMessageNew);
    socket.on('message:updated', onMessageUpdated);
    socket.on('message:deleted', onMessageDeleted);
    socket.on('read:updated', ({ scope, lastReadId }) => {
      const u = state.unread.get(scope);
      if (u && lastReadId >= (u.lastMessageId || 0)) state.unread.delete(scope);
      updateUnreadRow(scope); updateTitle();
    });
    socket.on('typing', onTyping);
    const onConversationUpsert = (inbox) => (conversation) => {
      if (!state.inboxes[inbox]) return;
      const updated = { ...conversation, inbox };
      state.support.set(conversation.id, updated);
      previewCache.delete(conversation.id);
      renderSupport();
      refreshPinnedPreview(conversation.id);
      if (state.view?.type !== 'support' || state.view.id !== conversation.id) return;
      if (canAnswer(updated)) return renderHeader();
      // A conversa aberta foi transferida para outra pessoa e este usuário não atende a fila dela.
      state.unread.delete(`s:${conversation.id}`);
      updateTitle();
      toast(`A conversa com ${updated.contact.name} foi transferida para outra pessoa.`);
      openDefault();
    };
    socket.on('support:transferred', ({ id, byUserId, unread }) => {
      const conversation = state.support.get(id);
      if (!conversation) return;
      const key = `s:${id}`;
      if (unread && viewKey() !== key) state.unread.set(key, unread);
      renderSupport(); updateTitle();
      toast(`${userName(byUserId)} transferiu para você a conversa com ${conversation.contact.name}.`);
    });
    socket.on('support:upsert', onConversationUpsert('support'));
    socket.on('lead:upsert', onConversationUpsert('leads'));
    socket.on('dm:upsert', (dm) => {
      const prev = state.dms.get(dm.id);
      state.dms.set(dm.id, { ...prev, ...dm });
      renderDms();
    });

    socket.on('voice:state', (vs) => {
      if (vs.channelId) state.voice.set(vs.socketId, vs);
      else state.voice.delete(vs.socketId);
      scheduleVoiceLists();
      if (state.call || state.view?.type === 'voice') scheduleStageRender();
    });
    socket.on('voice:peer-joined', (vs) => {
      state.voice.set(vs.socketId, vs);
      if (state.call) state.call.session.ensurePeer(vs.socketId);
      playTone('join');
      scheduleStageRender();
    });
    socket.on('voice:peer-left', ({ socketId }) => {
      if (state.call) state.call.session.removePeer(socketId);
      state.detector && state.detector.untrack(socketId);
      playTone('leave');
      scheduleStageRender();
    });
    socket.on('signal', ({ from, data }) => { if (state.call) state.call.session.handleSignal(from, data); });
    socket.on('recording:state', onRecordingState);
    socket.on('recording:stop-request', ({ id, byUserId }) => {
      if (state.rec?.id === id) stopRecording(state.rec, `${userName(byUserId)} parou a gravação.`, 'info');
    });
  }

  function savedView() {
    try {
      const v = JSON.parse(storage.get('uvoz:view') || 'null');
      return v && ['channel', 'dm', 'support'].includes(v.type) ? { type: v.type, id: v.id } : null;
    } catch { return null; }
  }

  let lastUserId = null;
  function onInit(data) {
    const reconnecting = !!state.me && state.me.id === data.me.id && !$('#app').hidden;
    if (lastUserId !== data.me.id) { // outra conta nesta aba: nada do estado anterior vale
      state.view = null; state.conv.clear(); state.divider.clear(); pendings.clear();
      clearReplyComposer();
      clearStagedAttachments();
    }
    lastUserId = data.me.id;
    lastMarked.clear(); // um read:mark pode ter se perdido na queda; o servidor ignora repetições
    state.me = data.me;
    state.socketId = data.socketId;
    state.channels = data.channels;
    state.iceServers = data.iceServers;
    state.users = new Map(data.users.map((u) => [u.id, u]));
    userIdx = null;
    state.voice = new Map(data.voice.map((v) => [v.socketId, v]));
    state.recordings = new Map((data.recordings || []).map((r) => [r.channelId, r]));
    checkAppVersion(data.version);
    state.dms = new Map(data.dms.map((d) => [d.id, d]));
    state.support = new Map();
    for (const [inbox, queue] of [['support', data.supportQueue], ['leads', data.leadQueue]]) {
      state.inboxes[inbox] = queue ? { canAnswer: !!queue.canAnswer, agentIds: queue.agentIds || [] } : null;
      for (const c of queue?.conversations || []) state.support.set(c.id, { ...c, inbox });
    }
    state.unread = new Map(Object.entries(data.unread));

    // Conversas: mantém só a que está aberta (as outras recarregam sob demanda) e a marca para
    // revalidar. Respostas pendentes de antes da queda nunca chegam, então as flags são zeradas.
    const openKey = viewKey();
    for (const [key, conv] of state.conv) {
      if (key === openKey && conv.loaded) { conv.stale = true; conv.loading = false; conv.promise = null; }
      else state.conv.delete(key);
    }
    if (data.initial) {
      let conv = state.conv.get(data.initial.key);
      if (!conv) { conv = newConv(); state.conv.set(data.initial.key, conv); }
      applyPage(conv, data.initial);
    }

    $('#login').hidden = true;
    $('#app').hidden = false;
    document.documentElement.classList.remove('has-session');
    $('#me-name').textContent = state.me.displayName;
    $('#me-status').textContent = `@${state.me.username}`;
    renderAvatar($('#me-avatar'), state.me);
    renderChannels(); renderSupport(); renderDms(); renderMembers(); updateTitle();

    if (reconnecting && state.view && isValidView(state.view)) {
      // Reconexão: não troca a tela por "Carregando…" nem perde a posição de leitura.
      renderHeader();
      if (state.view.type === 'voice') renderStage();
      else {
        const key = viewKey();
        const conv = state.conv.get(key);
        const u = state.unread.get(key);
        if (u?.unread && !state.divider.has(key)) state.divider.set(key, u.lastReadId || 0);
        if (conv?.loaded && !conv.stale) { renderMessagesKeepingScroll(); markRead(); }
        else loadMessages();
      }
    } else {
      const target = state.view || (() => { try { return JSON.parse(storage.get('uvoz:view') || 'null'); } catch { return null; } })();
      if (target && isValidView(target)) openView(target);
      else openDefault();
    }
    if (state.call?.rejoining) rejoinCall();

    // Em ociosidade: adianta as conversas com não lidas e o filtro de ruído.
    idle(() => {
      [...state.unread.keys()].filter((k) => k !== viewKey()).slice(0, 4).forEach(prefetch);
      if (wantsNoiseAI() && window.UVozRTC.NoiseSuppressor.supported()) window.UVozRTC.preloadNoise();
    });
  }

  // Atualização automática: se o servidor passou a servir outra versão (deploy), a aba recarrega sozinha
  // assim que estiver livre — fora de chamada, sem gravação salvando, mensagem enviando ou janela aberta.
  const APP_VERSION = document.querySelector('meta[name="uvoz-version"]')?.content || '';
  let updateTimer = null;
  function checkAppVersion(serverVersion) {
    if (!/^[0-9a-f]{12}$/.test(APP_VERSION) || !serverVersion || serverVersion === APP_VERSION || updateTimer) return;
    let reloadedFor = null;
    try { reloadedFor = sessionStorage.getItem('uvoz:reloaded-for'); } catch { /* sem sessionStorage */ }
    if (reloadedFor === serverVersion) return; // já recarregou para esta versão: evita recarregar em laço
    const busy = () => !!(state.call || state.rec || savingRecordings || sendingMessage || stagedAttachments.length
      || document.querySelector('dialog[open]'));
    if (state.call) toast('Saiu uma versão nova do UVoz. A página recarrega sozinha quando você sair da chamada.');
    updateTimer = setInterval(() => {
      if (busy()) return;
      clearInterval(updateTimer);
      try { sessionStorage.setItem('uvoz:reloaded-for', serverVersion); } catch { /* sem sessionStorage */ }
      location.reload();
    }, 1000);
  }

  function onUserUpdated(user) {
    const updatedUser = { ...state.users.get(user.id), ...user };
    state.users.set(user.id, updatedUser);
    userIdx = null;
    if (state.me?.id === user.id) {
      state.me = { ...state.me, ...updatedUser };
      $('#me-name').textContent = updatedUser.displayName;
      $('#me-status').textContent = `@${updatedUser.username}`;
      renderAvatar($('#me-avatar'), updatedUser);
    }
    if (replyingTo?.author.id === user.id) renderReplyComposer();
    renderChannels();
    renderDms();
    renderMembers();
    renderHeader();
    if (state.view?.type === 'voice') renderStage();
    else if (state.view) renderMessagesKeepingScroll();
    if (state.call) scheduleStageRender();
  }

  const idle = (fn) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 4000 }) : setTimeout(fn, 1500));

  function isValidView(v) {
    if (v.type === 'dm') return state.dms.has(Number(v.id));
    if (v.type === 'support') return canAnswer(state.support.get(Number(v.id)));
    const c = channelById(v.id);
    return !!c && ((v.type === 'voice') === (c.type === 'voice'));
  }

  function openDefault() {
    const first = state.channels.find((c) => c.type === 'text');
    if (first) openView({ type: 'channel', id: first.id });
  }

  // -------------------------------------------------------------------------
  // Barra lateral
  // -------------------------------------------------------------------------
  function renderChannels() { renderTextChannels(); renderVoiceChannels(); }

  function deleteButton(channel) {
    return el('button', {
      class: 'icon-btn small row-action', title: 'Excluir canal', 'aria-label': `Excluir ${channel.name}`,
      onclick: (e) => {
        e.stopPropagation();
        if (!confirm(`Excluir "${channel.name}"? O histórico será apagado para todos.`)) return;
        state.socket.emit('channel:delete', { channelId: channel.id }, (res) => res?.error && toast(res.error, 'error'));
      },
    }, svg(ICONS.trash));
  }

  function badge(key) {
    const u = state.unread.get(key);
    if (!u) return null;
    const direct = isDirectKey(key);
    const count = direct ? u.unread : u.mentions;
    return count > 0 ? el('span', { class: 'badge', title: direct ? 'Mensagens não lidas' : 'Menções' }, count > 99 ? '99+' : count) : null;
  }

  function renderTextChannels() {
    $('#text-channels').replaceChildren(...state.channels.filter((c) => c.type === 'text').map((c) => {
      const key = `c:${c.id}`;
      const active = state.view?.type === 'channel' && state.view.id === c.id;
      return el('li', {},
        el('div', {
          class: `channel ${active ? 'active' : ''} ${state.unread.get(key)?.unread ? 'unread' : ''}`,
          role: 'button', tabindex: 0, dataset: { key },
          onclick: () => openView({ type: 'channel', id: c.id }),
          onkeydown: (e) => e.key === 'Enter' && openView({ type: 'channel', id: c.id }),
        },
        el('span', { class: 'channel-icon' }, '#'),
        el('span', { class: 'channel-name' }, c.name),
        badge(key),
        deleteButton(c)));
    }));
  }

  const voiceMembers = (channelId) => [...state.voice.values()].filter((v) => v.channelId === channelId);

  function renderVoiceChannels() {
    $('#voice-channels').replaceChildren(...state.channels.filter((c) => c.type === 'voice').map((c) => {
      const members = voiceMembers(c.id);
      const active = state.view?.type === 'voice' && state.view.id === c.id;
      return el('li', {},
        el('div', {
          class: `channel ${active ? 'active' : ''} ${state.call?.channelId === c.id ? 'connected' : ''}`,
          role: 'button', tabindex: 0, dataset: { key: `v:${c.id}` },
          onclick: () => openView({ type: 'voice', id: c.id }),
          ondblclick: () => joinCall(c.id),
          onkeydown: (e) => e.key === 'Enter' && openView({ type: 'voice', id: c.id }),
        },
        el('span', { class: 'channel-icon' }, svg(ICONS.speaker)),
        el('span', { class: 'channel-name' }, c.name),
        state.recordings.has(c.id) ? el('span', { class: 'badge-rec', title: 'Esta sala está sendo gravada' }, 'REC') : null,
        members.length ? el('span', { class: 'channel-count' }, members.length) : null,
        deleteButton(c)),
        members.length ? el('ul', { class: 'voice-members' }, members.map((v) => {
          const u = state.users.get(v.userId) || { displayName: '?' };
          return el('li', { class: `voice-member ${state.speaking.has(v.socketId) ? 'speaking' : ''}`, dataset: { sid: v.socketId } },
            avatar(u, 'xs'),
            el('span', { class: 'voice-member-name' }, u.displayName),
            el('span', { class: 'voice-member-icons' },
              v.media?.screen ? el('span', { class: 'badge-live', title: 'Compartilhando tela' }, 'AO VIVO') : null,
              v.media?.cam ? svg(ICONS.cam, 'mini') : null,
              !v.media?.mic ? svg(ICONS.micOff, 'mini danger') : null));
        })) : null);
    }));
  }

  function renderDms() {
    const list = [...state.dms.values()].sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));
    $('#dm-list').replaceChildren(...list.map((d) => {
      const u = state.users.get(d.userId);
      if (!u) return null;
      const key = `d:${d.id}`;
      const active = state.view?.type === 'dm' && Number(state.view.id) === d.id;
      return el('li', {},
        el('div', {
          class: `channel dm ${active ? 'active' : ''} ${state.unread.get(key)?.unread ? 'unread' : ''}`,
          role: 'button', tabindex: 0, dataset: { key },
          onclick: () => openView({ type: 'dm', id: d.id }),
          onkeydown: (e) => e.key === 'Enter' && openView({ type: 'dm', id: d.id }),
        },
        avatarWithPresence(u, 'xs'),
        el('span', { class: 'channel-name' }, u.displayName),
        badge(key)));
    }).filter(Boolean));
    if (!list.length) $('#dm-list').append(el('li', { class: 'empty-hint muted' }, 'Clique em alguém na lista de membros para conversar.'));
  }

  /** Abre a conversa quem atende a fila dela ou quem a recebeu por transferência. */
  const canAnswer = (conversation) => !!conversation
    && (!!state.inboxes[conversation.inbox]?.canAnswer || conversation.assigneeId === state.me.id);
  const firstNameOf = (user) => String(user?.displayName || '').trim().split(/\s+/)[0] || '';

  const INBOX_UI = {
    support: {
      id: 'support', me: 'Você atende os clientes', openLabel: 'Em atendimento',
      empty: 'Ninguém em atendimento agora.', resolvedLabel: 'Já atendidos',
    },
    leads: {
      id: 'leads', me: 'Você atende os leads do site', openLabel: 'Em aberto',
      empty: 'Nenhum lead em aberto.', resolvedLabel: 'Já atendidos',
    },
  };

  /**
   * Seções "Atendimento" (clientes) e "Leads" (visitantes do site): quem atende, as conversas em aberto
   * e, sob demanda, as já atendidas. Toda a equipe vê as filas; só quem atende cada uma abre as conversas.
   */
  function renderSupport() {
    for (const inbox of Object.keys(INBOX_UI)) renderInbox(inbox);
  }

  function renderInbox(inbox) {
    const ui = INBOX_UI[inbox];
    const box = state.inboxes[inbox];
    $(`#${ui.id}-section`).hidden = !box;
    if (!box) return;
    const all = [...state.support.values()].filter((c) => c.inbox === inbox).sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    const open = all.filter((c) => c.status === 'open');
    const resolved = all.filter((c) => c.status !== 'open');

    $(`#${ui.id}-agents`).replaceChildren(...box.agentIds.map((id) => state.users.get(id)).filter(Boolean).map((u) => {
      const isMe = u.id === state.me.id;
      return el('li', {
        class: `support-agent ${isMe ? '' : 'clickable'}`,
        title: isMe ? ui.me : `Enviar mensagem para ${u.displayName}`,
        onclick: isMe ? null : () => openDm(u.id),
      },
      avatarWithPresence(u, 'xs'),
      el('span', { class: 'channel-name' }, u.displayName),
      el('small', { class: 'muted' }, 'atende'));
    }));

    const row = (c) => {
      const key = `s:${c.id}`;
      const isOpen = c.status === 'open';
      const active = state.view?.type === 'support' && state.view.id === c.id;
      const done = c.resolvedCount || 0;
      const history = done ? `${done} ${done === 1 ? 'atendimento concluído' : 'atendimentos concluídos'}` : 'primeiro atendimento';
      // Com quem está a conversa: a vez no rodízio dos leads ou quem a recebeu por transferência.
      const owner = state.users.get(c.assigneeId) || null;
      const mine = !!owner && owner.id === state.me.id;
      const openable = canAnswer(c);
      const access = openable
        ? { role: 'button', tabindex: 0,
          onclick: () => openView({ type: 'support', id: c.id }),
          onkeydown: (e) => e.key === 'Enter' && openView({ type: 'support', id: c.id }) }
        // Não abre a conversa, mas pode apagar mensagens do cliente: o clique fixa o painel com as opções.
        : state.me.canDeleteSupport
          ? { role: 'button', tabindex: 0,
            onclick: () => togglePinnedPreview(c.id),
            onkeydown: (e) => e.key === 'Enter' && togglePinnedPreview(c.id) }
          : {};
      return el('li', {},
        el('div', {
          class: `channel dm support-row ${isOpen ? '' : 'resolved'} ${openable ? '' : state.me.canDeleteSupport ? 'moderable' : 'readonly'} ${active || pinnedPreview === c.id ? 'active' : ''} ${state.unread.get(key)?.unread ? 'unread' : ''}`,
          dataset: { key },
          // Sem "title": o balão de prévia (ao passar o mouse ou focar) já traz estes dados e as mensagens.
          'aria-label': [c.contact.name, c.app.name, history, owner ? `com ${mine ? 'você' : owner.displayName}` : null,
            openable ? null : 'só quem atende abre a conversa'].filter(Boolean).join(' · '),
          onmouseenter: (e) => schedulePreview(c.id, e.currentTarget),
          onmouseleave: hidePreview,
          onfocus: (e) => schedulePreview(c.id, e.currentTarget),
          onblur: hidePreview,
          ...access,
        },
        avatar({ displayName: c.contact.name, color: c.contact.color }, 'xs'),
        el('span', { class: 'channel-name' }, c.contact.name),
        badge(key),
        isOpen && owner ? el('small', { class: `support-owner ${mine ? 'mine' : ''}` }, mine ? 'você' : firstNameOf(owner)) : null,
        !isOpen && done ? el('span', { class: 'support-count' }, done > 99 ? '99+' : done) : null));
    };

    $(`#${ui.id}-open-label`).textContent = `${ui.openLabel} — ${open.length}`;
    $(`#${ui.id}-list`).replaceChildren(...open.map(row));
    if (!open.length) $(`#${ui.id}-list`).append(el('li', { class: 'empty-hint muted' }, ui.empty));

    // O servidor envia os atendidos mais recentes; acima desse limite a contagem é "N+".
    const toggle = $(`#${ui.id}-resolved-toggle`);
    const expanded = state.showResolved[inbox];
    toggle.hidden = !resolved.length;
    toggle.replaceChildren(
      el('span', { class: 'support-caret' }, expanded ? '▾' : '▸'),
      `${ui.resolvedLabel} — ${resolved.length >= 50 ? '50+' : resolved.length}`);
    toggle.setAttribute('aria-expanded', String(expanded));
    $(`#${ui.id}-resolved`).hidden = !expanded || !resolved.length;
    $(`#${ui.id}-resolved`).replaceChildren(...resolved.map(row));
  }
  for (const [inbox, ui] of Object.entries(INBOX_UI)) {
    $(`#${ui.id}-resolved-toggle`).addEventListener('click', () => {
      state.showResolved[inbox] = !state.showResolved[inbox];
      renderInbox(inbox);
    });
  }
  // Prévia da conversa ao passar o mouse na fila: as últimas mensagens, para toda a equipe.
  const previewCache = new Map(); // id -> { messages, hasMore }; descartada quando a conversa muda
  const previewPop = $('#support-preview');
  let previewTimer = null;
  let previewFor = null; // { id, anchor } da linha sob o mouse

  // Painel fixo: quem pode apagar mensagens de clientes clica na conversa e o balão fica aberto, com as
  // opções, até clicar fora ou apertar Esc. Não depende de manter o mouse em cima.
  let pinnedPreview = null; // id da conversa com o painel fixo

  function schedulePreview(id, anchor) {
    if (pinnedPreview != null) return; // o painel fixo não é trocado por passar o mouse em outra linha
    if (!window.matchMedia('(hover: hover)').matches) return; // em telas de toque não há "passar o mouse"
    clearTimeout(previewTimer);
    previewFor = { id, anchor };
    previewTimer = setTimeout(() => showPreview(id, anchor), 350);
  }

  /** Fecha a prévia de passar o mouse; o painel fixo só fecha com `force`. */
  function hidePreview(force) {
    if (pinnedPreview != null && force !== true) return;
    clearTimeout(previewTimer);
    const wasPinned = pinnedPreview != null;
    pinnedPreview = null;
    previewFor = null;
    previewPop.hidden = true;
    if (wasPinned) renderSupport();
  }

  function togglePinnedPreview(id) {
    if (pinnedPreview === id) return hidePreview(true);
    clearTimeout(previewTimer);
    pinnedPreview = id;
    renderSupport(); // marca a linha; a âncora é a linha redesenhada
    const anchor = document.querySelector(`.support-row[data-key="s:${id}"]`);
    if (!anchor) return hidePreview(true);
    previewFor = { id, anchor };
    showPreview(id, anchor);
  }

  /** Redesenha o painel fixo (mensagem nova, apagada, conversa transferida). */
  function refreshPinnedPreview(id) {
    if (pinnedPreview !== id) return;
    previewCache.delete(id);
    const anchor = previewAnchor(id);
    if (!anchor || !state.support.has(id)) return hidePreview(true);
    showPreview(id, anchor);
  }

  document.addEventListener('pointerdown', (e) => {
    if (pinnedPreview == null) return;
    // Clique em outra conversa troca o painel (togglePinnedPreview); fechar aqui redesenharia a linha clicada.
    if (previewPop.contains(e.target) || e.target.closest?.('.support-row.moderable')) return;
    hidePreview(true);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pinnedPreview != null) hidePreview(true); });

  /** Linha da fila sob a prévia aberta; a fila pode ter sido redesenhada desde que o mouse chegou. */
  function previewAnchor(id) {
    if (previewFor?.id !== id) return null;
    if (!previewFor.anchor.isConnected) {
      previewFor.anchor = document.querySelector(`.support-row[data-key="s:${id}"]`) || previewFor.anchor;
    }
    return previewFor.anchor.isConnected ? previewFor.anchor : null;
  }

  function showPreview(id, anchor) {
    const conversation = state.support.get(id);
    anchor = previewAnchor(id) || anchor;
    if (!conversation || !anchor.isConnected) return;
    renderPreview(conversation, previewCache.get(id) || null, anchor);
    if (previewCache.has(id)) return;
    state.socket.emit('support:preview', { id }, (res) => {
      if (res?.error || !res?.messages) {
        const current = previewAnchor(id);
        if (current) renderPreview(conversation, { error: res?.error || 'Não foi possível carregar a conversa.' }, current);
        return;
      }
      previewCache.set(id, res);
      const current = previewAnchor(id);
      if (current) renderPreview(state.support.get(id) || conversation, res, current);
    });
  }

  function renderPreview(c, data, anchor) {
    const owner = state.users.get(c.assigneeId);
    const done = c.resolvedCount || 0;
    const meta = [c.app.name,
      c.status === 'open' ? (c.inbox === 'leads' ? 'em aberto' : 'em atendimento') : 'atendido',
      done ? `${done} ${done === 1 ? 'atendimento concluído' : 'atendimentos concluídos'}` : null,
      owner ? `com ${owner.id === state.me.id ? 'você' : owner.displayName}` : null].filter(Boolean).join(' · ');
    const pinned = pinnedPreview === c.id && !!state.me.canDeleteSupport;
    const who = (m) => (m.from === 'contact' ? c.contact.name : firstNameOf(state.users.get(m.authorId)) || 'Equipe');
    const line = (m) => {
      const files = m.files ? `${m.files === 1 ? '📎 1 arquivo' : `📎 ${m.files} arquivos`}` : '';
      if (m.from === 'system') return el('li', { class: 'preview-system' }, m.text);
      return el('li', { class: `preview-msg ${m.from}` },
        el('div', { class: 'preview-author' }, el('strong', {}, who(m)), el('time', { class: 'muted' }, fmtTime(m.ts)),
          pinned && m.from === 'contact' ? el('button', {
            type: 'button', class: 'preview-delete', 'aria-label': 'Apagar mensagem do cliente',
            onclick: () => deleteContactMessage(m.id, () => refreshPinnedPreview(c.id)),
          }, svg(ICONS.trash), 'Apagar') : null),
        el('div', { class: 'preview-text' }, [m.text, files].filter(Boolean).join(' ')));
    };
    const body = !data ? el('p', { class: 'muted preview-note' }, 'Carregando…')
      : data.error ? el('p', { class: 'muted preview-note' }, data.error)
        : !data.messages.length ? el('p', { class: 'muted preview-note' }, 'Nenhuma mensagem ainda.')
          : el('ul', { class: 'preview-list' },
            data.hasMore ? el('li', { class: 'preview-system' }, 'mensagens anteriores…') : null,
            data.messages.map(line));
    previewPop.replaceChildren(
      el('header', { class: 'preview-head' },
        avatar({ displayName: c.contact.name, color: c.contact.color }, 'sm'),
        el('div', { class: 'preview-title' }, el('strong', {}, c.contact.name), el('small', { class: 'muted' }, meta)),
        pinned ? el('button', {
          type: 'button', class: 'icon-btn small', title: 'Fechar', 'aria-label': 'Fechar', onclick: () => hidePreview(true),
        }, '✕') : null),
      body,
      pinned ? el('p', { class: 'muted preview-note' }, 'Apague as mensagens do cliente que quiser. Clique fora para fechar.')
        : canAnswer(c) ? null
          : el('p', { class: 'muted preview-note' }, state.me.canDeleteSupport
            ? 'Clique na conversa para apagar mensagens do cliente.' : 'Só quem atende abre e responde a conversa.'));
    previewPop.classList.toggle('interactive', pinned);
    previewPop.hidden = false;
    // Ao lado da linha, sem sair da tela; as mensagens mais recentes ficam à vista.
    const rect = anchor.getBoundingClientRect();
    const height = previewPop.offsetHeight;
    const left = Math.min(rect.right + 8, window.innerWidth - previewPop.offsetWidth - 8);
    const top = Math.max(8, Math.min(rect.top - 12, window.innerHeight - height - 8));
    previewPop.style.left = `${Math.max(8, left)}px`;
    previewPop.style.top = `${top}px`;
    const list = previewPop.querySelector('.preview-list');
    if (list) list.scrollTop = list.scrollHeight;
  }
  $('.sidebar-scroll').addEventListener('scroll', () => hidePreview(), { passive: true });

  const viewedConversation = () => (state.view?.type === 'support' ? state.support.get(state.view.id) : null);
  $('#support-status').addEventListener('click', () => {
    const conversation = viewedConversation();
    if (!conversation) return;
    const status = conversation.status === 'open' ? 'resolved' : 'open';
    state.socket.emit('support:status', { id: conversation.id, status }, (res) => res?.error && toast(res.error, 'error'));
  });
  $('#support-take').addEventListener('click', () => {
    const conversation = viewedConversation();
    if (!conversation) return;
    state.socket.emit('support:take', { id: conversation.id }, (res) => res?.error && toast(res.error, 'error'));
  });

  // Transferência: quem está com a conversa escolhe a pessoa da equipe que vai continuar o atendimento.
  const transferDialog = $('#transfer-dialog');
  function renderTransferResults() {
    const conversation = viewedConversation();
    if (!conversation) return transferDialog.close();
    const q = normalize($('#transfer-search').value);
    const agentIds = state.inboxes[conversation.inbox]?.agentIds || [];
    const list = [...state.users.values()]
      .filter((u) => u.id !== state.me.id && u.id !== conversation.assigneeId
        && (!q || normalize(u.displayName).includes(q) || u.username.includes(q)))
      .sort((a, b) => (agentIds.includes(b.id) - agentIds.includes(a.id)) || (b.online - a.online)
        || a.displayName.localeCompare(b.displayName, 'pt-BR'))
      .slice(0, 30);
    $('#transfer-results').replaceChildren(...list.map((u) => el('li', {},
      el('button', { type: 'button', class: 'dm-result', onclick: () => transferTo(conversation, u) },
        avatarWithPresence(u, 'sm'),
        el('span', { class: 'member-info' }, el('span', {}, u.displayName),
          el('small', { class: 'muted' }, agentIds.includes(u.id) ? `@${u.username} · atende esta fila` : `@${u.username}`))))));
    if (!list.length) $('#transfer-results').append(el('li', { class: 'muted empty-hint' }, 'Ninguém encontrado.'));
  }
  function transferTo(conversation, user) {
    transferDialog.close();
    state.socket.emit('support:transfer', { id: conversation.id, userId: user.id }, (res) => {
      if (res?.error) return toast(res.error, 'error');
      toast(`Conversa com ${conversation.contact.name} transferida para ${user.displayName}.`);
    });
  }
  $('#support-transfer').addEventListener('click', () => {
    const conversation = viewedConversation();
    if (!conversation) return;
    $('#transfer-title').textContent = `Transferir a conversa com ${conversation.contact.name}`;
    $('#transfer-search').value = '';
    renderTransferResults();
    transferDialog.showModal();
    $('#transfer-search').focus();
  });
  $('#transfer-search').addEventListener('input', renderTransferResults);
  $('#transfer-search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('#transfer-results .dm-result')?.click(); }
  });

  function renderMembers() {
    const all = [...state.users.values()].sort((a, b) => a.displayName.localeCompare(b.displayName, 'pt-BR'));
    const inVoice = new Map();
    for (const v of state.voice.values()) if (!inVoice.has(v.userId)) inVoice.set(v.userId, v);
    const group = (title, users) => users.length ? [
      el('div', { class: 'section-title' }, el('span', {}, `${title} — ${users.length}`)),
      el('ul', { class: 'member-list-ul' }, users.map((u) => {
        const vs = inVoice.get(u.id);
        const room = vs && channelById(vs.channelId);
        const isMe = u.id === state.me.id;
        return el('li', {
          class: `member ${u.online ? '' : 'offline'} ${isMe ? '' : 'clickable'}`,
          title: isMe ? '' : `Enviar mensagem para ${u.displayName}`,
          onclick: isMe ? null : () => openDm(u.id),
        },
        avatarWithPresence(u, 'sm'),
        el('div', { class: 'member-info' },
          el('span', {}, u.displayName, isMe ? el('small', { class: 'muted' }, ' (você)') : null),
          room ? el('small', { class: 'muted member-room' }, svg(ICONS.speaker, 'mini'), room.name)
            : el('small', { class: 'muted' }, `@${u.username}`)));
      })),
    ] : [];
    $('#member-list').replaceChildren(...group('Online', all.filter((u) => u.online)), ...group('Offline', all.filter((u) => !u.online)));
  }

  function updateTitle() {
    let total = 0;
    for (const [key, u] of state.unread) total += isDirectKey(key) ? u.unread : u.mentions;
    const title = total ? `(${total}) UVoz · Unicopag` : 'UVoz · Unicopag';
    if (document.title !== title) document.title = title;
    // App instalado (PWA): contador no ícone da barra de tarefas / tela inicial.
    try {
      (total ? navigator.setAppBadge?.(total) : navigator.clearAppBadge?.())?.catch?.(() => {});
    } catch { /* sem suporte */ }
  }

  /** Atualiza só a linha de uma conversa (negrito + selo), sem refazer as listas. */
  function updateUnreadRow(key) {
    const row = document.querySelector(`#sidebar .channel[data-key="${CSS.escape(key)}"]`);
    if (!row) {
      if (key.startsWith('d:')) renderDms();
      if (key.startsWith('s:')) renderSupport();
      return;
    }
    row.classList.toggle('unread', !!state.unread.get(key)?.unread);
    row.querySelector('.badge')?.remove();
    const b = badge(key);
    if (b) row.querySelector('.channel-name').after(b);
  }

  function markActiveRow() {
    const v = state.view;
    const key = !v ? null : v.type === 'voice' ? `v:${v.id}` : viewKey();
    document.querySelectorAll('#sidebar .channel').forEach((n) => n.classList.toggle('active', n.dataset.key === key));
  }

  // Listas que mudam em rajada com eventos de voz: no máximo um redesenho por quadro.
  let voiceListsQueued = false;
  function scheduleVoiceLists() {
    if (voiceListsQueued) return;
    voiceListsQueued = true;
    (document.hidden ? setTimeout : requestAnimationFrame)(() => { voiceListsQueued = false; renderVoiceChannels(); renderMembers(); });
  }

  // Passou o mouse numa conversa: adianta o carregamento para a troca ser instantânea.
  let hoverTimer = null;
  $('#sidebar').addEventListener('pointerover', (e) => {
    const row = e.target.closest?.('.channel[data-key]');
    clearTimeout(hoverTimer);
    if (!row || row.dataset.key.startsWith('v:') || e.pointerType === 'touch') return;
    hoverTimer = setTimeout(() => prefetch(row.dataset.key), 80);
  });

  $('#toggle-members').addEventListener('click', () => document.body.classList.toggle('hide-members'));
  $('#toggle-sidebar').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
  // Gaveta de canais no celular: tocar no fundo escurecido (pseudo-elemento de .main) ou Esc fecha.
  const mainEl = document.querySelector('.main');
  mainEl.addEventListener('click', (e) => { if (e.target === mainEl) $('#sidebar').classList.remove('open'); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#sidebar').classList.remove('open'); });

  // -------------------------------------------------------------------------
  // Navegação
  // -------------------------------------------------------------------------
  function openView(view) {
    view = { type: view.type, id: view.type === 'dm' || view.type === 'support' ? Number(view.id) : view.id };
    const prevKey = viewKey();
    const nextKey = view.type === 'voice' ? null : keyOf(view);
    if (prevKey !== nextKey && stagedAttachments?.length && !sendingMessage) {
      stagedAttachments.length = 0;
      renderStagedAttachments();
      toast('Os arquivos selecionados foram removidos ao trocar de conversa.', 'info');
    }
    state.view = view;
    storage.set('uvoz:view', JSON.stringify(view));
    $('#sidebar').classList.remove('open');
    closeMentionPopup();
    state.editingId = null;
    const key = viewKey();
    if (view.type === 'voice' || (prevKey && prevKey !== key)) clearReplyComposer();
    if (prevKey && prevKey !== key) { state.divider.delete(prevKey); trimConv(prevKey); }

    if (view.type === 'voice') {
      $('#chat-view').hidden = true;
      $('#stage-view').hidden = false;
      if (wantsNoiseAI() && window.UVozRTC.NoiseSuppressor.supported()) window.UVozRTC.preloadNoise();
      renderStage();
    } else {
      $('#chat-view').hidden = false;
      $('#stage-view').hidden = true;
      const u = state.unread.get(key);
      if (u && u.unread && !state.divider.has(key)) state.divider.set(key, u.lastReadId || 0);
      $('#composer-input').placeholder = view.type === 'dm'
        ? `Mensagem para @${state.users.get(state.dms.get(view.id)?.userId)?.displayName || ''}`
        : view.type === 'support'
          ? `Responder a ${state.support.get(view.id)?.contact.name || 'cliente'}`
          : `Conversar em #${channelById(view.id)?.name || ''}`;
      $('#composer-input').value = storage.get(`uvoz:draft:${key}`) || '';
      autoGrow();
      loadMessages();
      renderTyping();
      if (window.matchMedia('(min-width: 801px)').matches) setTimeout(() => $('#composer-input').focus(), 0);
    }
    renderHeader();
    markActiveRow();
  }

  /** Link para continuar a conversa com o lead no WhatsApp; números sem código do país são do Brasil. */
  function whatsappLink(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 10) return null;
    return `https://wa.me/${digits.length <= 11 ? `55${digits}` : digits}`;
  }

  function renderHeader() {
    const v = state.view;
    if (!v) return;
    const icon = $('#header-icon');
    const av = $('#header-avatar');
    av.hidden = true;
    icon.hidden = false;
    $('#room-recordings').hidden = true;
    const conversation = v.type === 'support' ? state.support.get(v.id) : null;
    const statusButton = $('#support-status');
    const isLead = conversation?.inbox === 'leads';
    const whatsapp = isLead ? whatsappLink(conversation.contact.phone) : null;
    statusButton.hidden = !conversation;
    // "Assumir" aparece quando a conversa está com outra pessoa (nos leads, também quando está sem ninguém).
    $('#support-take').hidden = !conversation || conversation.assigneeId === state.me.id
      || (!isLead && !conversation.assigneeId);
    $('#support-transfer').hidden = !conversation;
    $('#lead-whatsapp').hidden = !whatsapp;
    if (whatsapp) $('#lead-whatsapp').href = whatsapp;
    if (conversation) {
      const { contact, app } = conversation;
      const owner = state.users.get(conversation.assigneeId) || null;
      const withOwner = owner ? `com ${owner.id === state.me.id ? 'você' : owner.displayName}` : null;
      icon.hidden = true;
      av.hidden = false;
      av.replaceChildren(avatar({ displayName: contact.name, color: contact.color }, 'xs'));
      $('#header-title').textContent = contact.name;
      $('#header-topic').textContent = (isLead
        ? [app.name, contact.phone, contact.email, withOwner || 'sem responsável']
        : [app.name, contact.email, `conta ${contact.externalId}`, withOwner]).filter(Boolean).join(' · ');
      statusButton.textContent = conversation.status === 'open' ? 'Resolver' : 'Reabrir';
      statusButton.classList.toggle('btn-primary', conversation.status === 'open');
    } else if (v.type === 'dm') {
      const u = state.users.get(state.dms.get(v.id)?.userId);
      icon.hidden = true;
      av.hidden = false;
      av.replaceChildren(avatarWithPresence(u, 'xs'));
      $('#header-title').textContent = u?.displayName || 'Mensagem direta';
      $('#header-topic').textContent = u ? `@${u.username} · ${u.online ? 'online' : fmtLastSeen(u.lastSeen)}` : '';
    } else {
      const c = channelById(v.id);
      icon.replaceChildren(v.type === 'voice' ? svg(ICONS.speaker) : '#');
      $('#room-recordings').hidden = v.type !== 'voice';
      $('#header-title').textContent = c?.name || '';
      $('#header-topic').textContent = v.type === 'voice' ? 'Sala de voz e vídeo' : (c?.topic || '');
    }
  }

  async function openDm(userId) {
    const existing = [...state.dms.values()].find((d) => d.userId === userId);
    if (existing) return openView({ type: 'dm', id: existing.id });
    state.socket.emit('dm:open', { userId }, (res) => {
      if (res?.error) return toast(res.error, 'error');
      state.dms.set(res.dm.id, { ...state.dms.get(res.dm.id), ...res.dm });
      renderDms();
      openView({ type: 'dm', id: res.dm.id });
    });
  }

  // Nova DM: seletor de pessoas
  const dmDialog = $('#dm-dialog');
  function renderDmResults() {
    const q = normalize($('#dm-search').value);
    const list = [...state.users.values()]
      .filter((u) => u.id !== state.me.id && (!q || normalize(u.displayName).includes(q) || u.username.includes(q)))
      .sort((a, b) => (b.online - a.online) || a.displayName.localeCompare(b.displayName, 'pt-BR'))
      .slice(0, 30);
    $('#dm-results').replaceChildren(...list.map((u) => el('li', {},
      el('button', { type: 'button', class: 'dm-result', onclick: () => { dmDialog.close(); openDm(u.id); } },
        avatarWithPresence(u, 'sm'),
        el('span', { class: 'member-info' }, el('span', {}, u.displayName), el('small', { class: 'muted' }, `@${u.username}`))))));
    if (!list.length) $('#dm-results').append(el('li', { class: 'muted empty-hint' }, 'Ninguém encontrado.'));
  }
  $('#new-dm').addEventListener('click', () => {
    $('#dm-search').value = '';
    renderDmResults();
    dmDialog.showModal();
    $('#dm-search').focus();
  });
  $('#dm-search').addEventListener('input', renderDmResults);
  $('#dm-search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('#dm-results .dm-result')?.click(); }
  });

  // Criação de canais
  const createDialog = $('#create-dialog');
  let createType = 'text';
  document.querySelectorAll('[data-create]').forEach((btn) => btn.addEventListener('click', () => {
    createType = btn.dataset.create;
    $('#create-title').textContent = createType === 'text' ? 'Criar canal de texto' : 'Criar sala de voz e vídeo';
    $('#create-topic-wrap').hidden = createType !== 'text';
    $('#create-name').value = '';
    $('#create-topic').value = '';
    $('#create-name').placeholder = createType === 'text' ? 'novo-canal' : 'Nova sala';
    createDialog.showModal();
  }));
  createDialog.addEventListener('close', () => {
    if (createDialog.returnValue !== 'ok') return;
    const name = $('#create-name').value.trim();
    if (!name) return;
    state.socket.emit('channel:create', { name, type: createType, topic: $('#create-topic').value }, (res) => {
      if (res?.error) return toast(res.error, 'error');
      if (!channelById(res.channel.id)) state.channels.push(res.channel);
      renderChannels();
      openView({ type: res.channel.type === 'voice' ? 'voice' : 'channel', id: res.channel.id });
    });
  });

  // -------------------------------------------------------------------------
  // Mensagens
  // -------------------------------------------------------------------------
  const box = $('#messages');
  const attachmentImageUrls = new Map();
  function loadAttachmentImage(attachment, image) {
    let imageUrl = attachmentImageUrls.get(attachment.id);
    if (!imageUrl) {
      imageUrl = fetch(`/api/attachments/${encodeURIComponent(attachment.id)}`, {
        headers: { Authorization: `Bearer ${state.token}` },
      }).then((response) => {
        if (!response.ok) throw new Error('Arquivo indisponível.');
        return response.blob();
      }).then((blob) => URL.createObjectURL(blob)).catch((err) => {
        attachmentImageUrls.delete(attachment.id);
        console.error('[uvoz] erro carregando anexo de imagem:', err);
        toast(err.message, 'error');
        return null;
      });
      attachmentImageUrls.set(attachment.id, imageUrl);
    }
    imageUrl.then((url) => { if (url) image.src = url; });
  }

  function replyReferenceNode(message) {
    if (!message) return null;
    const user = state.users.get(message.author.id);
    const authorName = user?.displayName || message.author.name;
    const author = { ...user, id: message.author.id, displayName: authorName, color: user?.color || message.author.color };
    const imageAttachment = message.attachments?.find((attachment) => attachment.type.startsWith('image/'));
    const firstAttachment = message.attachments?.[0];
    const excerpt = message.text?.trim()
      || (imageAttachment ? imageAttachment.name : firstAttachment?.name)
      || 'Mensagem sem texto';
    const thumbnail = imageAttachment
      ? el('img', { class: 'reply-thumbnail', alt: imageAttachment.name, loading: 'lazy' })
      : null;
    if (thumbnail) loadAttachmentImage(imageAttachment, thumbnail);
    return el('div', { class: 'reply-reference' },
      avatar(author, 'xs'),
      el('div', { class: 'reply-reference-info' },
        el('strong', { title: authorName }, authorName),
        el('span', { class: 'reply-reference-text', title: excerpt }, excerpt)),
      thumbnail);
  }

  const newConv = () => ({ list: [], hasMore: false, loading: false, loaded: false, stale: false, promise: null, queue: [] });
  const scopeOfKey = (key) => (key.startsWith('d:') ? { type: 'dm', id: Number(key.slice(2)) }
    : key.startsWith('s:') ? { type: 'support', id: Number(key.slice(2)) }
      : { type: 'channel', id: key.slice(2) });
  const msgSel = (id) => `.msg[data-id="${id}"]`;
  const loadingHint = () => el('div', { class: 'messages-loading muted' }, 'Role para cima para ver mensagens antigas…');
  const dividerNode = () => el('div', { class: 'new-divider' }, el('span', {}, 'Novas mensagens'));

  /** Aplica a página mais recente vinda do servidor a uma conversa (nova ou já em cache). */
  function applyPage(conv, page) {
    const msgs = page.messages;
    if (conv.loaded && msgs.length && conv.list.some((x) => x.id >= msgs[0].id)) {
      // Há sobreposição com o que já estava na tela: troca o trecho final (pega edições e exclusões).
      conv.list = [...conv.list.filter((x) => x.id < msgs[0].id), ...msgs];
    } else {
      conv.list = msgs;
      conv.hasMore = page.hasMore;
    }
    // Mensagens que chegaram por evento enquanto a página estava a caminho.
    for (const m of conv.queue) {
      if (!conv.list.length || m.id > conv.list[conv.list.length - 1].id) conv.list.push(m);
    }
    if (conv.queue.length) conv.list.sort((x, y) => x.id - y.id);
    conv.queue = [];
    conv.loaded = true;
    conv.stale = false;
    conv.loading = false;
  }

  /** Busca (uma única vez por conversa) a página mais recente. Não toca no DOM. */
  function fetchConv(scope) {
    const key = keyOf(scope);
    let conv = state.conv.get(key);
    if (conv?.loaded && !conv.stale) return Promise.resolve(conv);
    if (conv?.promise) return conv.promise;
    if (!conv) { conv = newConv(); state.conv.set(key, conv); }
    const c = conv;
    c.promise = new Promise((resolve, reject) => {
      state.socket.emit('messages:get', { scope }, (res) => {
        if (state.conv.get(key) !== c) return reject(new Error('descartada'));
        c.promise = null;
        if (res?.error) {
          if (!c.loaded) state.conv.delete(key);
          return reject(new Error(res.error));
        }
        applyPage(c, res);
        resolve(c);
      });
    });
    return c.promise;
  }

  function prefetch(key) {
    if (!state.socket?.connected || state.conv.get(key)?.loaded) return;
    const scope = scopeOfKey(key);
    if (!isValidView(scope)) return;
    fetchConv(scope).catch(() => {});
  }

  /** Ao sair de uma conversa longa, guarda só o final (o resto volta com a rolagem). */
  function trimConv(key) {
    const conv = state.conv.get(key);
    if (!conv || !conv.loaded || conv.loading || conv.list.length <= 150) return;
    conv.list = conv.list.slice(-100);
    conv.hasMore = true;
  }

  function loadMessages() {
    const scope = viewScope();
    const key = keyOf(scope);
    const conv = state.conv.get(key);
    const hadList = !!conv?.loaded;
    if (hadList) {
      renderMessages({ toBottom: true });
      markRead();
      if (!conv.stale) return;
    } else {
      // Só mostra "Carregando…" se a resposta demorar; em rede boa a troca é direta.
      box.replaceChildren();
      setTimeout(() => {
        if (viewKey() === key && !state.conv.get(key)?.loaded && !box.firstChild) {
          box.replaceChildren(el('div', { class: 'messages-loading muted' }, 'Carregando mensagens…'));
        }
      }, 150);
    }
    fetchConv(scope).then(() => {
      if (viewKey() !== key) return;
      if (hadList) renderMessagesKeepingScroll(); else renderMessages({ toBottom: true });
      markRead();
    }).catch((err) => {
      if (err.message !== 'descartada' && viewKey() === key) toast(err.message, 'error');
    });
  }

  function loadOlder() {
    const scope = viewScope();
    if (!scope) return;
    const key = keyOf(scope);
    const conv = state.conv.get(key);
    if (!conv || !conv.loaded || !conv.hasMore || conv.loading || !conv.list.length) return;
    conv.loading = true;
    const before = conv.list[0].id;
    state.socket.emit('messages:get', { scope, before }, (res) => {
      if (state.conv.get(key) !== conv) return;
      conv.loading = false;
      if (res?.error || conv.list[0]?.id !== before) return; // a lista mudou enquanto a página vinha
      const page = res.messages;
      const oldFirst = conv.list[0];
      conv.list = [...page, ...conv.list];
      conv.hasMore = res.hasMore;
      if (viewKey() !== key) return;

      const prevHeight = box.scrollHeight;
      const prevTop = box.scrollTop;
      const dividerAfter = state.divider.get(key);
      const top = box.firstElementChild;
      if (!top || top.classList.contains('msg') || (dividerAfter != null && page.some((m) => m.id > dividerAfter))) {
        renderMessages(); // casos raros: refaz tudo
      } else {
        // Insere só a página antiga no topo; o que já estava na tela não é recriado.
        const frag = document.createDocumentFragment();
        page.forEach((m, i) => frag.append(messageNode(m, isGrouped(page[i - 1], m))));
        const newTop = conv.hasMore ? loadingHint() : welcomeNode();
        top.replaceWith(newTop);
        newTop.after(frag);
        const oldNode = box.querySelector(msgSel(oldFirst.id));
        const grouped = isGrouped(page[page.length - 1], oldFirst);
        if (oldNode && grouped !== oldNode.classList.contains('grouped') && state.editingId !== oldFirst.id
          && !oldNode.previousElementSibling?.classList.contains('new-divider')) {
          oldNode.replaceWith(messageNode(oldFirst, grouped));
        }
      }
      box.scrollTop = prevTop + (box.scrollHeight - prevHeight);
    });
  }
  box.addEventListener('scroll', () => { if (box.scrollTop < 120) loadOlder(); }, { passive: true });

  const isGrouped = (prev, m) => prev && prev.author.id === m.author.id && prev.author.name === m.author.name
    && m.ts - prev.ts < 5 * 60 * 1000;

  function deleteContactMessage(id, done) {
    if (!confirm('Apagar esta mensagem do cliente? Ela some também para o cliente e não pode ser recuperada.')) return;
    state.socket.emit('message:delete', { id }, (res) => (res?.error ? toast(res.error, 'error') : done?.()));
  }

  function messageActions(m) {
    // Atendimentos: o cliente já recebeu a mensagem, então não há editar, apagar nem citar. Só quem
    // tem a permissão apaga o que o cliente escreveu.
    if (m.scope.type === 'support') {
      if (!m.fromContact || !state.me.canDeleteSupport) return null;
      return el('div', { class: 'msg-actions' }, el('button', {
        type: 'button',
        class: 'icon-btn small danger', title: 'Apagar', 'aria-label': 'Apagar mensagem do cliente',
        onclick: () => deleteContactMessage(m.id),
      }, svg(ICONS.trash)));
    }
    const isMine = m.author.id === state.me.id;
    return el('div', { class: 'msg-actions' },
      isMine && m.text ? el('button', { type: 'button', class: 'icon-btn small', title: 'Editar', 'aria-label': 'Editar mensagem', onclick: () => startEdit(m.id) }, svg(ICONS.edit)) : null,
      el('button', {
        type: 'button', class: 'icon-btn small', title: 'Responder', 'aria-label': 'Responder mensagem',
        onclick: () => {
          replyingTo = m;
          renderReplyComposer();
          input.focus();
        },
      }, svg(ICONS.reply)),
      isMine ? el('button', {
        type: 'button',
        class: 'icon-btn small danger', title: 'Apagar', 'aria-label': 'Apagar mensagem',
        onclick: () => {
          if (!confirm('Apagar esta mensagem?')) return;
          state.socket.emit('message:delete', { id: m.id }, (res) => res?.error && toast(res.error, 'error'));
        },
      }, svg(ICONS.trash)) : null);
  }

  function messageBody(m) {
    const isChannel = m.scope.type === 'channel';
    if (state.editingId === m.id) {
      const ta = el('textarea', { class: 'edit-input', rows: 1, maxlength: 4000 });
      ta.value = m.text;
      const save = () => {
        const text = ta.value.trim();
        if (!text) return;
        if (text === m.text) { state.editingId = null; return rerenderMessage(m.id); }
        state.socket.emit('message:edit', { id: m.id, text }, (res) => {
          if (res?.error) return toast(res.error, 'error');
          if (state.editingId === m.id) state.editingId = null;
          rerenderMessage(m.id);
        });
      };
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save(); }
        if (e.key === 'Escape') { state.editingId = null; rerenderMessage(m.id); }
      });
      setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); ta.style.height = ta.scrollHeight + 'px'; }, 0);
      return el('div', { class: 'msg-content' },
        m.replyTo ? replyReferenceNode(m.replyTo) : null,
        el('div', { class: 'msg-edit' }, ta,
          el('small', { class: 'muted' }, 'Enter para salvar · Esc para cancelar')));
    }
    const text = m.text ? el('div', { class: 'msg-text' }, richText(m.text, isChannel),
      m.editedTs ? el('small', { class: 'edited muted', title: fmtTime(m.editedTs) }, ' (editado)') : null) : null;
    const attachments = (m.attachments || []).map((attachment) => {
      const item = el('div', { class: 'message-attachment' });
      const download = async () => {
        try {
          const response = await fetch(`/api/attachments/${encodeURIComponent(attachment.id)}`, {
            headers: { Authorization: `Bearer ${state.token}` },
          });
          if (!response.ok) throw new Error('Não foi possível baixar o arquivo.');
          const url = URL.createObjectURL(await response.blob());
          const link = el('a', { href: url, download: attachment.name });
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60_000);
        } catch (err) {
          toast(err.message, 'error');
        }
      };
      if (attachment.type.startsWith('image/')) {
        const image = el('img', { class: 'attachment-preview', alt: attachment.name, title: attachment.name });
        image.addEventListener('click', () => {
          const src = image.getAttribute('src');
          if (src) openImageViewer(src, attachment.name);
        });
        loadAttachmentImage(attachment, image);
        item.append(image);
      }
      item.append(el('button', { type: 'button', class: 'attachment-download', onclick: download },
        `${attachment.name} · ${(attachment.size / (1024 * 1024)).toFixed(2)} MB`));
      return item;
    });
    return el('div', { class: 'msg-content' },
      m.replyTo ? replyReferenceNode(m.replyTo) : null,
      text,
      attachments.length ? el('div', { class: 'message-attachments' }, attachments) : null);
  }

  function messageNode(m, grouped) {
    if (m.system) {
      return el('div', { class: 'msg system', dataset: { id: m.id } }, el('span', { title: FULL_FMT.format(m.ts) }, m.text));
    }
    const cls = `msg ${grouped ? 'grouped' : ''} ${mentionsMe(m) ? 'mentioned' : ''}`;
    const author = state.users.get(m.author.id);
    const name = author?.displayName || m.author.name;
    const color = author?.color || m.author.color;
    if (grouped) {
      return el('div', { class: cls, dataset: { id: m.id } },
        el('span', { class: 'msg-hover-time' }, TIME_FMT.format(m.ts)),
        messageBody(m), messageActions(m));
    }
    return el('div', { class: cls, dataset: { id: m.id } },
      avatar({ ...author, id: m.author.id, displayName: name, color }),
      el('div', { class: 'msg-body' },
        el('div', { class: 'msg-head' },
          el('strong', {
            style: `color:${color}`,
            class: m.author.id && m.author.id !== state.me.id ? 'clickable' : '',
            onclick: m.author.id && m.author.id !== state.me.id ? () => openDm(m.author.id) : null,
          }, name),
          m.fromContact ? el('small', { class: 'msg-tag' }, state.support.get(m.scope.id)?.inbox === 'leads' ? 'lead' : 'cliente') : null,
          el('time', { class: 'muted', title: FULL_FMT.format(m.ts) }, fmtTime(m.ts))),
        messageBody(m)),
      messageActions(m));
  }

  function welcomeNode() {
    const v = state.view;
    if (v.type === 'support') {
      const conversation = state.support.get(v.id);
      const contact = conversation?.contact;
      if (conversation?.inbox === 'leads') {
        const whatsapp = whatsappLink(contact.phone);
        const detail = (label, value) => (value ? el('p', { class: 'muted lead-detail' }, el('strong', {}, `${label}: `), value) : null);
        return el('div', { class: 'messages-welcome' },
          avatar({ displayName: contact.name, color: contact.color }, 'xl'),
          el('h2', {}, contact.name),
          el('p', { class: 'muted' }, `Lead que chegou pelo chat de ${conversation.app.name}. As respostas aparecem para a pessoa no próprio site.`),
          detail('WhatsApp', whatsapp
            ? el('a', { href: whatsapp, target: '_blank', rel: 'noopener noreferrer' }, contact.phone) : contact.phone),
          detail('E-mail', contact.email),
          detail('Página', contact.source));
      }
      return el('div', { class: 'messages-welcome' },
        avatar({ displayName: contact?.name, color: contact?.color }, 'xl'),
        el('h2', {}, contact?.name || ''),
        el('p', { class: 'muted' }, `Este é o começo do atendimento.${conversation ? ` O cliente escreve pela aplicação ${conversation.app.name}.` : ''}`));
    }
    if (v.type === 'dm') {
      const u = state.users.get(state.dms.get(v.id)?.userId);
      return el('div', { class: 'messages-welcome' },
        avatar(u, 'xl'),
        el('h2', {}, u?.displayName || ''),
        el('p', { class: 'muted' }, `Este é o começo da sua conversa direta com @${u?.username || ''}.`));
    }
    const c = channelById(v.id);
    return el('div', { class: 'messages-welcome' },
      el('div', { class: 'welcome-icon' }, '#'),
      el('h2', {}, `Bem-vindo(a) a #${c?.name || ''}!`),
      el('p', { class: 'muted' }, c?.topic || 'Este é o começo do canal.'));
  }

  function renderMessages({ toBottom = false } = {}) {
    const key = viewKey();
    const conv = state.conv.get(key);
    if (!conv) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    const nodes = [];
    nodes.push(conv.hasMore ? loadingHint() : welcomeNode());
    const dividerAfter = state.divider.get(key);
    let dividerPlaced = false;
    conv.list.forEach((m, i) => {
      let grouped = isGrouped(conv.list[i - 1], m);
      if (dividerAfter != null && !dividerPlaced && m.id > dividerAfter && m.author.id !== state.me.id) {
        nodes.push(dividerNode());
        dividerPlaced = true;
        grouped = false;
      }
      nodes.push(messageNode(m, grouped));
    });
    for (const p of pendings.get(key) || []) nodes.push(p.node);
    box.replaceChildren(...nodes);
    if (toBottom) {
      const div = box.querySelector('.new-divider');
      if (div && div.offsetTop > box.clientHeight / 2) box.scrollTop = div.offsetTop - 80;
      else box.scrollTop = box.scrollHeight;
    } else if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  /** Refaz a lista sem tirar o usuário do ponto em que estava lendo. */
  function renderMessagesKeepingScroll() {
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    const top = box.scrollTop;
    renderMessages();
    box.scrollTop = nearBottom ? box.scrollHeight : top;
  }

  /** Recria só o nó de uma mensagem (edição, cancelamento, atualização). */
  function rerenderMessage(id) {
    const conv = state.conv.get(viewKey());
    const m = conv?.list.find((x) => x.id === id);
    const node = box.querySelector(msgSel(id));
    if (m && node) node.replaceWith(messageNode(m, node.classList.contains('grouped')));
  }

  const lastMarked = new Map(); // key -> último id já enviado em read:mark
  function markRead() {
    const scope = viewScope();
    if (!scope || document.hidden) return;
    const key = keyOf(scope);
    const conv = state.conv.get(key);
    const last = conv?.list[conv.list.length - 1];
    if (state.unread.has(key)) { state.unread.delete(key); updateUnreadRow(key); updateTitle(); }
    if (!last || (lastMarked.get(key) || 0) >= last.id) return;
    lastMarked.set(key, last.id);
    state.socket.emit('read:mark', { scope, messageId: last.id });
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) markRead(); });
  window.addEventListener('focus', markRead);

  // ----- Envio otimista -------------------------------------------------------
  // A mensagem aparece na hora (meio apagada) e é trocada pela definitiva quando o servidor confirma.
  const pendings = new Map(); // key -> [{ text, node, m }]
  function dropPending(key, match) {
    const list = pendings.get(key);
    if (!list) return false;
    const i = list.findIndex(match);
    if (i === -1) return false;
    list[i].node.remove();
    list.splice(i, 1);
    if (!list.length) pendings.delete(key);
    return true;
  }

  function addPending(scope, text, replyTo) {
    const key = keyOf(scope);
    const conv = state.conv.get(key);
    const list = pendings.get(key) || [];
    const prev = list.length ? list[list.length - 1].m : conv?.list[conv.list.length - 1];
    const m = {
      id: `p${Date.now()}${list.length}`, scope, text, ts: Date.now(), editedTs: null, mentions: [], mentionsEveryone: false,
      author: { id: state.me.id, name: state.me.displayName, color: state.me.color },
      replyTo: replyTo || null,
    };
    const node = messageNode(m, isGrouped(prev, m));
    node.classList.add('pending');
    node.querySelector('.msg-actions')?.remove();
    const pend = { text, node, m };
    list.push(pend);
    pendings.set(key, list);
    if (conv?.loaded && viewKey() === key) { box.append(node); box.scrollTop = box.scrollHeight; }
    return pend;
  }

  function onMessageNew(m) {
    const key = keyOf(m.scope);
    const conv = state.conv.get(key);
    let added = false;
    if (conv?.loaded && !conv.stale) {
      if (!conv.list.some((x) => x.id === m.id)) { conv.list.push(m); added = true; }
    } else if (conv) conv.queue.push(m); // página a caminho: entra quando ela chegar
    if (m.author.id) clearTyping(key, m.author.id);
    else if (m.fromContact) clearTyping(key, `contact:${m.author.name}`);
    if (m.scope.type === 'dm') {
      const dm = state.dms.get(m.scope.id);
      if (dm) dm.lastMessageAt = m.ts;
    }

    const isOpen = viewKey() === key;
    const viewing = isOpen && !document.hidden;
    const mine = m.author.id === state.me.id;
    // Em atendimentos só as mensagens do cliente pedem atenção (não os avisos do sistema nem as respostas de colegas).
    const direct = m.scope.type === 'dm' || (m.scope.type === 'support' && m.fromContact);
    const counts = m.scope.type === 'support' ? direct : !m.system;

    if (!mine && !viewing && counts) {
      const u = state.unread.get(key) || { unread: 0, mentions: 0, lastReadId: 0 };
      if (!state.unread.has(key) && conv?.list.length > 1) u.lastReadId = conv.list[conv.list.length - 2].id;
      u.unread += 1;
      if (direct || mentionsMe(m)) u.mentions += 1;
      u.lastMessageId = m.id;
      state.unread.set(key, u);
      if (isOpen && !state.divider.has(key)) state.divider.set(key, u.lastReadId);
    }

    if (isOpen && added) {
      // Só o nó novo entra no DOM; a lista não é refeita.
      const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
      if (mine) dropPending(key, (p) => p.text === m.text);
      let grouped = isGrouped(conv.list[conv.list.length - 2], m);
      const dividerAfter = state.divider.get(key);
      if (dividerAfter != null && !mine && m.id > dividerAfter && !box.querySelector('.new-divider')) {
        box.append(dividerNode());
        grouped = false;
      }
      box.append(messageNode(m, grouped));
      for (const p of pendings.get(key) || []) box.append(p.node); // pendentes continuam no fim
      if (nearBottom || mine) box.scrollTop = box.scrollHeight;
    } else if (!isOpen && added && !conv.loading && conv.list.length > 200) {
      conv.list = conv.list.slice(-100);
      conv.hasMore = true;
    }

    if (mine) return;
    if (viewing) { markRead(); return; }
    if (!counts) return;
    updateUnreadRow(key);
    updateTitle();
    if (direct || mentionsMe(m)) notify(m);
  }

  function onMessageUpdated(m) {
    const key = keyOf(m.scope);
    const conv = state.conv.get(key);
    if (!conv) return;
    conv.queue = conv.queue.map((x) => (x.id === m.id ? m : x));
    const idx = conv.list.findIndex((x) => x.id === m.id);
    if (idx !== -1) conv.list[idx] = m;
    const referenced = [];
    for (const candidate of [...conv.list, ...conv.queue]) {
      if (candidate.replyTo?.id === m.id) {
        candidate.replyTo = m;
        if (!referenced.includes(candidate.id)) referenced.push(candidate.id);
      }
    }
    if (replyingTo?.id === m.id) {
      replyingTo = m;
      renderReplyComposer();
    }
    if (idx === -1 && !referenced.length) return;
    if (viewKey() === key) {
      if (idx !== -1 && state.editingId !== m.id) rerenderMessage(m.id);
      for (const id of referenced) rerenderMessage(id);
    }
  }

  function onMessageDeleted({ id, scope }) {
    const key = keyOf(scope);
    const conv = state.conv.get(key);
    if (!conv) return;
    const referenced = [];
    for (const message of [...conv.list, ...conv.queue]) {
      if (message.replyTo?.id === id) {
        message.replyTo = null;
        if (!referenced.includes(message.id)) referenced.push(message.id);
      }
    }
    conv.queue = conv.queue.filter((x) => x.id !== id);
    conv.list = conv.list.filter((x) => x.id !== id);
    if (replyingTo?.id === id) clearReplyComposer();
    if (state.editingId === id) state.editingId = null;
    if (viewKey() !== key) return;
    for (const messageId of referenced) rerenderMessage(messageId);
    const node = box.querySelector(msgSel(id));
    if (!node) return;
    const next = node.nextElementSibling;
    const wasHead = !node.classList.contains('grouped');
    node.remove();
    // A mensagem seguinte era continuação da apagada: passa a mostrar autor e hora.
    if (wasHead && next?.classList.contains('grouped') && !next.classList.contains('pending')) {
      const nm = conv.list.find((x) => x.id === Number(next.dataset.id));
      if (nm && state.editingId !== nm.id) next.replaceWith(messageNode(nm, false));
    }
  }

  function startEdit(id) {
    const prev = state.editingId;
    state.editingId = id;
    if (prev && prev !== id) rerenderMessage(prev);
    rerenderMessage(id);
  }

  // Composer
  const input = $('#composer-input');
  const replyPreview = $('#reply-preview');
  const fileInput = $('#attachment-input');
  const attachmentList = $('#attachment-list');
  const stagedAttachments = [];
  let replyingTo = null;
  const MAX_MESSAGE_ATTACHMENTS = 10 * 1024 * 1024;
  const MAX_MESSAGE_IMAGES = 5;
  const ALLOWED_ATTACHMENT_EXTENSIONS = new Set([
    'pdf', 'txt', 'csv', 'xls', 'xlsx', 'ods', 'doc', 'docx', 'odt', 'ppt', 'pptx',
    'jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp',
    'mp4', 'webm', 'mov', 'm4v', 'avi', 'mkv',
  ]);
  let sendingMessage = false;
  let lastTypingSent = 0;
  function renderReplyComposer() {
    replyPreview.hidden = !replyingTo;
    if (!replyingTo) {
      replyPreview.replaceChildren();
      return;
    }
    replyPreview.replaceChildren(
      replyReferenceNode(replyingTo),
      el('button', {
        type: 'button', class: 'icon-btn small', title: 'Cancelar resposta', 'aria-label': 'Cancelar resposta',
        onclick: clearReplyComposer,
      }, svg(ICONS.close)),
    );
  }
  function clearReplyComposer() {
    replyingTo = null;
    renderReplyComposer();
  }
  function formatFileSize(size) {
    return size < 1024 * 1024 ? `${(size / 1024).toFixed(0)} KB` : `${(size / (1024 * 1024)).toFixed(2)} MB`;
  }
  function renderStagedAttachments() {
    attachmentList.hidden = !stagedAttachments.length;
    attachmentList.replaceChildren(...stagedAttachments.map((item) => el('span', { class: 'attachment-chip' },
      el('span', { class: 'attachment-chip-name', title: item.file.name }, `${item.file.name} · ${formatFileSize(item.file.size)}`),
      el('button', {
        type: 'button', 'aria-label': `Remover ${item.file.name}`, disabled: sendingMessage,
        onclick: () => { stagedAttachments.splice(stagedAttachments.indexOf(item), 1); renderStagedAttachments(); },
      }, '×'))));
  }
  function clearStagedAttachments() {
    stagedAttachments.length = 0;
    renderStagedAttachments();
  }
  function addFiles(files) {
    const newFiles = [...files];
    if (!newFiles.length) return;
    if (sendingMessage) return toast('Aguarde o envio atual antes de anexar outros arquivos.', 'info');
    let total = stagedAttachments.reduce((sum, item) => sum + item.file.size, 0);
    let imageCount = stagedAttachments.filter((item) =>
      item.file.type.startsWith('image/') ||
      ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'].includes(item.file.name.split('.').pop().toLowerCase()),
    ).length;
    for (const file of newFiles) {
      const extension = file.name.split('.').pop().toLowerCase();
      if (!ALLOWED_ATTACHMENT_EXTENSIONS.has(extension)) {
        toast(`Formato não permitido: ${file.name}`, 'error');
        continue;
      }
      const isImage = file.type.startsWith('image/') ||
        ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp'].includes(extension);
      if (isImage && imageCount >= MAX_MESSAGE_IMAGES) {
        toast('Você pode enviar no máximo 5 imagens por mensagem.', 'error');
        continue;
      }
      if (file.size > MAX_MESSAGE_ATTACHMENTS || total + file.size > MAX_MESSAGE_ATTACHMENTS) {
        toast('O limite total de arquivos por mensagem é 10 MB.', 'error');
        continue;
      }
      stagedAttachments.push({ file, id: null });
      total += file.size;
      if (isImage) imageCount += 1;
    }
    renderStagedAttachments();
  }
  async function uploadAttachment(item, token) {
    if (item.id) return item.id;
    const response = await fetch('/api/attachments', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(item.file.name),
      },
      body: item.file,
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Não foi possível anexar o arquivo.');
    item.id = result.attachment.id;
    return item.id;
  }
  function autoGrow() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 200) + 'px';
  }
  input.addEventListener('input', () => {
    autoGrow();
    const key = viewKey();
    if (key) storage.set(`uvoz:draft:${key}`, input.value);
    updateMentionPopup();
    if (Date.now() - lastTypingSent > 2500 && input.value.trim()) {
      lastTypingSent = Date.now();
      state.socket.emit('typing', { scope: viewScope() });
    }
  });
  input.addEventListener('click', updateMentionPopup);
  input.addEventListener('blur', () => setTimeout(closeMentionPopup, 150));
  input.addEventListener('keydown', (e) => {
    if (mentionState.open && handleMentionKey(e)) return;
    if (e.key === 'ArrowUp' && !input.value && state.view?.type !== 'support') {
      const conv = state.conv.get(viewKey());
      const mine = conv?.list.slice().reverse().find((m) => m.author.id === state.me.id);
      if (mine) { e.preventDefault(); startEdit(mine.id); }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $('#composer').requestSubmit();
    }
  });
  $('#attach-files').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    addFiles(fileInput.files);
    fileInput.value = '';
  });
  input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) {
      for (const item of e.clipboardData?.items || []) {
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    }
    if (files.length) {
      e.preventDefault();
      addFiles(files);
    }
  });
  const clipboardMenu = $('#clipboard-menu');
  input.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    clipboardMenu.style.left = `${Math.min(e.clientX, window.innerWidth - 200)}px`;
    clipboardMenu.style.top = `${Math.min(e.clientY, window.innerHeight - 48)}px`;
    clipboardMenu.hidden = false;
  });
  document.addEventListener('pointerdown', (e) => {
    if (!clipboardMenu.contains(e.target)) clipboardMenu.hidden = true;
  });
  $('#clipboard-paste').addEventListener('click', async () => {
    clipboardMenu.hidden = true;
    try {
      if (navigator.clipboard?.read) {
        const clipboardItems = await navigator.clipboard.read();
        const files = [];
        for (const clipboardItem of clipboardItems) {
          for (const type of clipboardItem.types) {
            if (type.startsWith('image/')) {
              const blob = await clipboardItem.getType(type);
              const extension = type.split('/')[1].replace('jpeg', 'jpg');
              files.push(new File([blob], `imagem-colada-${Date.now()}.${extension}`, { type }));
            }
          }
        }
        if (files.length) addFiles(files);
        else if (navigator.clipboard.readText) {
          const text = await navigator.clipboard.readText();
          input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
        } else {
          toast('Use Ctrl + V para colar o conteúdo da área de transferência.', 'error');
        }
      } else {
        toast('Use Ctrl + V para colar o conteúdo da área de transferência.', 'error');
      }
    } catch (err) {
      toast(err.message || 'Não foi possível acessar a área de transferência. Use Ctrl + V.', 'error');
    }
  });
  $('#composer').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    const scope = viewScope();
    if ((!text && !stagedAttachments.length) || !scope || sendingMessage) return;
    if (!state.socket?.connected) return toast('Sem conexão no momento. Tente de novo em instantes.', 'error');
    const key = keyOf(scope);
    const token = state.token;
    const socket = state.socket;
    const files = stagedAttachments.slice();
    const replyTo = replyingTo;
    sendingMessage = true;
    $('#attach-files').disabled = true;
    renderStagedAttachments();
    const pend = text ? addPending(scope, text, replyTo) : null;
    try {
      const attachmentIds = [];
      for (const item of files) {
        if (state.token !== token || state.socket !== socket) throw new Error('A sessão mudou. Envie a mensagem novamente.');
        attachmentIds.push(await uploadAttachment(item, token));
      }
      if (state.token !== token || state.socket !== socket || !socket.connected) {
        throw new Error('A conexão mudou. Envie a mensagem novamente.');
      }
      const result = await new Promise((resolve) => {
        socket.timeout(15000).emit(
          'message:send',
          { scope, text, attachmentIds, replyToId: replyTo?.id || null },
          (err, res) => resolve({ err, res }),
        );
      });
      if (result.err || result.res?.error) {
        if (pend) dropPending(key, (p) => p === pend);
        throw new Error(result.err ? 'A mensagem não foi enviada. Verifique sua conexão.' : result.res.error);
      }
      if (result.res?.message) onMessageNew(result.res.message);
      if (replyingTo?.id === replyTo?.id) clearReplyComposer();
      stagedAttachments.splice(0, files.length);
      renderStagedAttachments();
      if (input.value.trim() === text) {
        input.value = '';
        storage.del(`uvoz:draft:${key}`);
        autoGrow();
      }
      closeMentionPopup();
      lastTypingSent = 0;
    } catch (err) {
      if (pend) dropPending(key, (p) => p === pend);
      toast(err.message, 'error');
    } finally {
      sendingMessage = false;
      $('#attach-files').disabled = false;
      renderStagedAttachments();
      input.focus();
    }
  });

  // ----- Autocompletar menções ----------------------------------------------
  const mentionState = { open: false, items: [], index: 0, start: 0 };
  const popup = $('#mention-popup');

  function closeMentionPopup() {
    mentionState.open = false;
    popup.hidden = true;
  }

  function updateMentionPopup() {
    if (state.view?.type === 'support') return closeMentionPopup(); // o texto vai para um cliente
    const caret = input.selectionStart;
    const before = input.value.slice(0, caret);
    const m = before.match(/(^|\s)@([\p{L}\p{N}._-]{0,32})$/u);
    if (!m) return closeMentionPopup();
    const q = normalize(m[2]);
    const items = [...state.users.values()]
      .filter((u) => u.id !== state.me.id && (!q || u.username.startsWith(q) || normalize(u.displayName).split(/\s+/).some((w) => w.startsWith(q)) || normalize(u.displayName).startsWith(q)))
      .sort((a, b) => (b.online - a.online) || a.displayName.localeCompare(b.displayName, 'pt-BR'))
      .slice(0, 8)
      .map((u) => ({ insert: u.username, user: u }));
    if (state.view?.type === 'channel' && (!q || 'todos'.startsWith(q) || 'everyone'.startsWith(q))) {
      items.push({ insert: 'todos', label: '@todos', hint: 'Notifica todos do canal' });
    }
    if (!items.length) return closeMentionPopup();
    mentionState.open = true;
    mentionState.items = items;
    mentionState.index = Math.min(mentionState.index, items.length - 1);
    mentionState.start = caret - m[2].length - 1;
    renderMentionPopup();
  }

  function renderMentionPopup() {
    popup.hidden = false;
    popup.replaceChildren(
      el('div', { class: 'mention-title' }, 'Mencionar'),
      ...mentionState.items.map((it, i) => el('div', {
        class: `mention-item ${i === mentionState.index ? 'active' : ''}`, role: 'option',
        onmousedown: (e) => { e.preventDefault(); applyMention(i); },
        onmousemove: () => { if (mentionState.index !== i) { mentionState.index = i; renderMentionPopup(); } },
      },
      it.user ? avatarWithPresence(it.user, 'xs') : el('span', { class: 'mention-at' }, svg(ICONS.at)),
      el('span', {}, it.user ? it.user.displayName : it.label),
      el('small', { class: 'muted' }, it.user ? `@${it.user.username}` : it.hint))));
  }

  function handleMentionKey(e) {
    if (e.key === 'ArrowDown') { mentionState.index = (mentionState.index + 1) % mentionState.items.length; renderMentionPopup(); }
    else if (e.key === 'ArrowUp') { mentionState.index = (mentionState.index - 1 + mentionState.items.length) % mentionState.items.length; renderMentionPopup(); }
    else if (e.key === 'Enter' || e.key === 'Tab') applyMention(mentionState.index);
    else if (e.key === 'Escape') closeMentionPopup();
    else return false;
    e.preventDefault();
    return true;
  }

  function applyMention(i) {
    const it = mentionState.items[i];
    if (!it) return;
    const caret = input.selectionStart;
    const text = `@${it.insert} `;
    input.value = input.value.slice(0, mentionState.start) + text + input.value.slice(caret);
    const pos = mentionState.start + text.length;
    input.setSelectionRange(pos, pos);
    input.focus();
    closeMentionPopup();
    autoGrow();
  }

  // ----- Digitando… ----------------------------------------------------------
  // Quem digita é um usuário (userId) ou, em atendimentos, o cliente (identificado por "contact:<nome>").
  function onTyping({ scope, userId, name }) {
    const key = keyOf(scope);
    const who = userId ?? `contact:${name}`;
    if (!state.typing.has(key)) state.typing.set(key, new Map());
    const map = state.typing.get(key);
    clearTimeout(map.get(who));
    map.set(who, setTimeout(() => clearTyping(key, who), 4000));
    renderTyping();
  }
  function clearTyping(key, userId) {
    const map = state.typing.get(key);
    if (!map || !map.has(userId)) return;
    clearTimeout(map.get(userId));
    map.delete(userId);
    renderTyping();
  }
  function renderTyping() {
    const names = [...(state.typing.get(viewKey())?.keys() || [])]
      .map((who) => (typeof who === 'string' ? who.slice('contact:'.length) : userName(who)));
    $('#typing').textContent = !names.length ? ''
      : names.length === 1 ? `${names[0]} está digitando…`
      : names.length <= 3 ? `${names.join(', ')} estão digitando…` : 'Várias pessoas estão digitando…';
  }

  // ----- Notificações --------------------------------------------------------
  document.addEventListener('pointerdown', function askOnce() {
    document.removeEventListener('pointerdown', askOnce);
    if ('Notification' in window && Notification.permission === 'default' && !$('#app').hidden) {
      Notification.requestPermission().catch(() => {});
    }
  });

  function notify(m) {
    playNotificationSound();
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (!document.hidden && document.hasFocus()) return;
    const author = state.users.get(m.author.id)?.displayName || m.author.name;
    const where = m.scope.type === 'dm' ? 'mensagem direta'
      : m.scope.type === 'support' ? (state.support.get(m.scope.id)?.inbox === 'leads' ? 'lead do site' : 'suporte')
        : `#${channelById(m.scope.id)?.name || ''}`;
    try {
      const n = new Notification(`${author} (${where})`, { body: m.text.slice(0, 180), tag: keyOf(m.scope) });
      n.onclick = () => { window.focus(); openView(m.scope); n.close(); };
    } catch { /* navegador sem suporte */ }
  }

  // -------------------------------------------------------------------------
  // Voz / vídeo / tela
  // -------------------------------------------------------------------------
  function newSession(iceServers) {
    return new window.UVozRTC.VoiceSession({
      myId: state.socket.id,
      iceServers: iceServers || state.iceServers,
      sendSignal: (to, data) => state.socket.emit('signal', { to, data }),
      onChange: scheduleStageRender,
      noiseSuppression: wantsNoiseAI(),
    });
  }

  let joinSeq = 0;
  async function joinCall(channelId) {
    if (state.call?.channelId === channelId) return openView({ type: 'voice', id: channelId });
    if (!window.RTCPeerConnection || !navigator.mediaDevices) {
      return toast('Seu navegador não suporta chamadas. Use Chrome, Edge ou Firefox atualizados (via HTTPS).', 'error');
    }
    if (state.call) leaveCall({ silent: true });
    $('#stage-join').disabled = true;
    const RTC = window.UVozRTC;
    const wantAI = wantsNoiseAI() && RTC.NoiseSuppressor.supported();
    if (wantAI) RTC.preloadNoise();
    // O microfone é pedido em paralelo com a entrada na sala (antes era um depois do outro).
    const micP = RTC.VoiceSession.captureMic(wantAI).catch((err) => { console.warn('[rtc] microfone indisponível', err); return null; });
    const stopMic = () => micP.then((t) => t && t.stop());
    const seq = ++joinSeq;

    state.socket.timeout(10000).emit('voice:join', { channelId }, async (err, res) => {
      if (seq !== joinSeq) return stopMic(); // outra entrada foi pedida depois desta
      $('#stage-join').disabled = false;
      if (err) { stopMic(); return toast('Não foi possível entrar na sala. Verifique sua conexão.', 'error'); }
      if (res?.error) { stopMic(); return toast(res.error, 'error'); }
      if (state.call) { state.call.session.close(); state.call = null; } // sem voice:leave: o servidor já trocou de sala

      const session = newSession(res.iceServers);
      const call = (state.call = { channelId, session });
      state.detector ||= new RTC.SpeakingDetector(onSpeakingChange);
      const current = () => state.call === call;

      // Espera o microfone só um instante: com a permissão já concedida, a 1ª oferta já sai com áudio.
      const early = await Promise.race([micP, new Promise((r) => setTimeout(() => r(undefined), 300))]);
      if (!current()) return stopMic();
      if (early) session.useMic(early);

      connectToPeers(call, res.peers);
      publishMedia();
      playTone('join');
      $('#voice-panel').hidden = false;
      $('#voice-panel-room').textContent = channelById(channelId)?.name || '';
      $('#panel-mic').disabled = false;
      openView({ type: 'voice', id: channelId });
      const recording = state.recordings.get(channelId);
      if (recording) toast(`Esta chamada está sendo gravada por ${recording.userId === state.me.id ? 'você' : userName(recording.userId)}.`);

      if (early === undefined) { // permissão ainda pendente: entra ouvindo e liga o microfone quando vier
        const track = await micP;
        if (!current()) return track && track.stop();
        if (track) { session.useMic(track); publishMedia(); }
      }
      if (!session.micTrack) return toast('Microfone indisponível — você entrou apenas ouvindo.', 'error');

      // O filtro de ruído entra em seguida, trocando a faixa sem renegociar (não segura a entrada).
      if (wantAI) {
        state.noiseBusy = true; updateControls();
        const ok = await session.setNoiseSuppression(true, { keepConstraints: true });
        state.noiseBusy = false;
        if (!current()) return;
        updateControls();
        if (!ok) toast('Supressão de ruído com IA indisponível neste navegador — usando o filtro padrão.', 'error');
      }
    });
  }

  /**
   * Quem já está na sala inicia a conexão com quem chega (evento voice:peer-joined). Quem chega só
   * responde — se os dois lados ofertassem ao mesmo tempo, a colisão atrasaria a conexão em vários
   * segundos. O temporizador cobre o caso em que o outro lado não tem nada a enviar (sem microfone)
   * e por isso não oferta.
   */
  function connectToPeers(call, peers) {
    for (const peer of peers) state.voice.set(peer.socketId, peer);
    setTimeout(() => {
      if (state.call !== call || call.rejoining) return;
      for (const peer of peers) {
        if (state.voice.get(peer.socketId)?.channelId === call.channelId) call.session.ensurePeer(peer.socketId);
      }
      scheduleStageRender();
    }, 700);
  }

  /** Depois de uma queda de conexão: volta para a mesma sala reaproveitando microfone, câmera e tela. */
  function rejoinCall() {
    const call = state.call;
    if (!call) return;
    state.socket.emit('voice:join', { channelId: call.channelId, replaces: call.oldSocketId }, (res) => {
      if (state.call !== call) return;
      clearTimeout(call.rejoinTimer);
      if (res?.error) {
        leaveCall({ silent: true });
        return toast(`Não foi possível voltar para a sala: ${res.error}`, 'error');
      }
      call.rejoining = false;
      call.session.reconnect({ myId: state.socket.id, iceServers: res.iceServers || state.iceServers });
      connectToPeers(call, res.peers);
      publishMedia();
      if (state.rec && state.rec.channelId === call.channelId) resumeRecording(state.rec);
      toast('Chamada reconectada.');
    });
  }

  function leaveCall({ silent = false } = {}) {
    if (!state.call) return;
    if (state.rec) stopRecording(state.rec);
    clearTimeout(state.call.rejoinTimer);
    state.call.session.close();
    state.call = null;
    state.noiseBusy = false;
    state.focusedTile = null;
    state.detector && state.detector.clear();
    state.speaking.clear();
    if (state.socket?.connected) state.socket.emit('voice:leave', {});
    if (!silent) playTone('leave');
    $('#voice-panel').hidden = true;
    $('#panel-mic').disabled = true;
    $('#panel-mic').classList.remove('off');
    $('#stage-grid').replaceChildren();
    tiles.clear();
    renderStage();
    renderVoiceChannels();
  }

  function publishMedia() {
    if (!state.call) return;
    const media = state.call.session.mediaState();
    state.socket.emit('voice:media', media);
    const mine = state.voice.get(state.socket.id);
    if (mine) mine.media = media;
    updateControls();
    renderVoiceChannels();
    scheduleStageRender();
  }

  function updateControls() {
    const s = state.call?.session;
    const media = s ? s.mediaState() : { mic: false, cam: false, screen: false };
    $('#ctl-mic').classList.toggle('off', !media.mic);
    $('#panel-mic').classList.toggle('off', !!s && !media.mic);
    $('#ctl-cam').classList.toggle('off', !media.cam);
    $('#ctl-screen').classList.toggle('on', media.screen);
    const noiseOn = s ? s.noiseAIActive : wantsNoiseAI();
    const noiseBtn = $('#ctl-noise');
    noiseBtn.classList.toggle('ns-off', !noiseOn);
    noiseBtn.setAttribute('aria-pressed', String(noiseOn));
    noiseBtn.disabled = !window.UVozRTC.NoiseSuppressor.supported() || state.noiseBusy || (!!s && !s.rawMicTrack);
    noiseBtn.title = !window.UVozRTC.NoiseSuppressor.supported()
      ? 'Supressão de ruído com IA não é suportada neste navegador'
      : `Supressão de ruído com IA: ${noiseOn ? 'ligada' : 'desligada'} (Ctrl+B)`;
    $('#ctl-screen').querySelector('span').textContent = media.screen ? 'Parar' : 'Tela';
    updateRecordingUI();
  }

  async function toggleMic() {
    const s = state.call?.session;
    if (!s) return;
    if (!s.micTrack) {
      const ok = await s.startMic();
      if (ok && s.wantNoiseAI) s.setNoiseSuppression(true, { keepConstraints: true }).then(() => state.call?.session === s && updateControls());
      if (!ok) return toast('Não foi possível acessar o microfone. Verifique as permissões do navegador.', 'error');
    } else {
      s.setMicEnabled(!s.micEnabled);
    }
    playTone(s.micEnabled ? 'unmute' : 'mute');
    publishMedia();
  }

  function wantsNoiseAI() {
    return storage.get('uvoz:noise') !== '0';
  }

  async function toggleNoise() {
    const s = state.call?.session;
    if (!s || !s.rawMicTrack || state.noiseBusy) return;
    const want = !s.noiseAIActive;
    state.noiseBusy = true;
    updateControls();
    try {
      const active = await s.setNoiseSuppression(want);
      if (state.call?.session !== s) return;
      if (want && !active) toast('Não foi possível ligar a supressão de ruído com IA.', 'error');
      else {
        storage.set('uvoz:noise', active ? '1' : '0');
        toast(active ? 'Supressão de ruído ligada' : 'Supressão de ruído desligada');
      }
    } finally {
      state.noiseBusy = false;
      updateControls();
    }
  }

  async function toggleCam() {
    const s = state.call?.session;
    if (!s) return;
    if (s.camTrack) s.stopCamera();
    else {
      try { await s.startCamera(); } catch { return toast('Não foi possível acessar a câmera. Verifique as permissões do navegador.', 'error'); }
    }
    publishMedia();
  }

  async function toggleScreen() {
    const s = state.call?.session;
    if (!s) return;
    if (s.screen) s.stopScreen();
    else {
      if (!navigator.mediaDevices.getDisplayMedia) return toast('Compartilhamento de tela não é suportado neste dispositivo.', 'error');
      try {
        await s.startScreen();
        state.focusedTile = 'me:screen';
      } catch (err) {
        if (err?.name !== 'NotAllowedError') toast('Não foi possível compartilhar a tela.', 'error');
        return;
      }
    }
    publishMedia();
  }

  $('#stage-join').addEventListener('click', () => joinCall(state.view.id));
  $('#ctl-mic').addEventListener('click', toggleMic);
  $('#panel-mic').addEventListener('click', toggleMic);
  $('#ctl-noise').addEventListener('click', toggleNoise);
  $('#ctl-cam').addEventListener('click', toggleCam);
  $('#ctl-screen').addEventListener('click', toggleScreen);
  $('#ctl-rec-audio').addEventListener('click', () => toggleRecording('audio'));
  $('#ctl-rec-video').addEventListener('click', () => toggleRecording('video'));
  $('#ctl-leave').addEventListener('click', () => leaveCall());
  $('#voice-panel-leave').addEventListener('click', () => leaveCall());
  $('#voice-panel-room').addEventListener('click', () => state.call && openView({ type: 'voice', id: state.call.channelId }));
  document.addEventListener('keydown', (e) => {
    if (!state.call || !(e.ctrlKey || e.metaKey)) return;
    if (e.key.toLowerCase() === 'd') { e.preventDefault(); toggleMic(); }
    if (e.key.toLowerCase() === 'e') { e.preventDefault(); toggleCam(); }
    if (e.key.toLowerCase() === 'b') { e.preventDefault(); toggleNoise(); }
  });
  window.addEventListener('beforeunload', () => state.call && state.call.session.close());

  function onSpeakingChange(socketId, speaking) {
    if (speaking) state.speaking.add(socketId); else state.speaking.delete(socketId);
    recordSpeech(socketId, speaking);
    const tile = tiles.get(`${socketId === state.socket?.id ? 'me' : socketId}:cam`);
    if (tile) tile.root.classList.toggle('speaking', speaking);
    document.querySelectorAll(`.voice-member[data-sid="${CSS.escape(socketId)}"]`)
      .forEach((n) => n.classList.toggle('speaking', speaking));
  }

  // -------------------------------------------------------------------------
  // Gravação das chamadas (para mandar para a IA depois)
  // -------------------------------------------------------------------------
  // Dois botões: "Gravar áudio" e "Gravar vídeo" (a chamada como aparece na tela, com a voz). Quem clica mistura
  // o áudio da sala no próprio navegador e envia um pedaço a cada 10 s (uma queda perde só o último pedaço).
  // Todos na sala veem o aviso e qualquer um pode parar. Junto vai a linha do tempo de quem falou, vinda do
  // detector de fala, para a IA saber de quem é cada voz.
  const KIND_LABEL = { audio: 'áudio', video: 'vídeo' };
  const recordingKindOf = (r) => (r?.kind === 'video' ? 'video' : 'audio');
  const CHUNK_RETRY_DELAYS = [1, 2, 4, 8, 15, 15, 15, 15, 15, 15].map((s) => s * 1000); // ~2 min, cobre um deploy
  const MAX_SPEECH_SEGMENTS = 20000;
  let savingRecordings = 0; // gravações paradas ainda enviando o fim (a atualização automática espera)
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const pad2 = (n) => String(n).padStart(2, '0');

  function fmtClock(ms, withHours = false) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const rest = `${pad2(Math.floor((total % 3600) / 60))}:${pad2(total % 60)}`;
    return h || withHours ? `${pad2(h)}:${rest}` : rest;
  }
  const fmtSize = (bytes) => (bytes < 1048576
    ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1).replace('.', ',')} MB`);
  const fmtMinutes = (m) => (m % 60 ? `${m} minutos` : m === 60 ? '1 hora' : `${m / 60} horas`);

  /** Faixas que entram na gravação: meu microfone, o som da minha tela e o áudio de todos na sala. */
  function recordingTracks() {
    const s = state.call?.session;
    if (!s) return [];
    const tracks = [];
    if (s.micTrack) tracks.push(s.micTrack);
    if (s.screen) tracks.push(...s.screen.getAudioTracks());
    for (const [peerId, peer] of s.peers) {
      if (state.voice.get(peerId)?.channelId !== state.call.channelId) continue;
      for (const stream of peer.streams.values()) tracks.push(...stream.getAudioTracks());
    }
    return tracks;
  }

  /** O que a gravação em vídeo desenha: os mesmos blocos do palco, com nome, foto e quem está falando. */
  function recordingScene() {
    if (!state.call) return [];
    return desiredTiles().map((t) => {
      const sid = t.local ? state.socket?.id : t.sid;
      const photo = tiles.get(t.key)?.root.querySelector('.avatar-image');
      return {
        kind: t.kind,
        stream: t.stream,
        showVideo: !!t.showVideo,
        name: t.kind === 'screen' ? `Tela de ${t.user.displayName}` : t.user.displayName,
        color: t.user.color,
        initials: initials(t.user.displayName),
        avatarSrc: photo?.getAttribute('src') || null,
        speaking: t.kind === 'cam' && state.speaking.has(sid),
      };
    });
  }

  function syncRecording() {
    const rec = state.rec;
    if (rec?.recorder && !rec.stopping && state.call?.channelId === rec.channelId) rec.recorder.sync(recordingTracks());
  }

  function toggleRecording(kind) {
    const call = state.call;
    if (!call) return;
    if (state.rec) {
      if (state.rec.channelId === call.channelId) stopRecording(state.rec);
      return;
    }
    const active = state.recordings.get(call.channelId);
    if (active) {
      if (!confirm(`${userName(active.userId)} está gravando esta chamada (${KIND_LABEL[recordingKindOf(active)]}). Parar a gravação?`)) return;
      state.socket.emit('recording:stop', { channelId: call.channelId }, (res) => res?.error && toast(res.error, 'error'));
      return;
    }
    startRecording(kind);
  }

  function startRecording(kind) {
    const call = state.call;
    const { CallRecorder } = window.UVozRTC;
    if (!CallRecorder.supported(kind)) return toast(`Este navegador não consegue gravar ${kind === 'video' ? 'vídeo' : 'a chamada'}. Use o Chrome ou o Edge atualizados.`, 'error');
    if (call.rejoining) return toast('Espere a chamada reconectar para gravar.', 'error');
    const rec = {
      id: null, kind, channelId: call.channelId, token: state.token, recorder: null, seq: 0, queue: Promise.resolve(),
      startedAt: 0, speech: [], open: new Map(), starting: true, stopping: false, failed: false,
    };
    state.rec = rec;
    updateRecordingUI();
    state.socket.timeout(10000).emit('recording:start', { channelId: call.channelId, mimeType: CallRecorder.mimeType(kind) }, (err, res) => {
      rec.starting = false;
      if (state.rec !== rec) { // cancelada (saiu da sala) enquanto o servidor respondia
        if (res?.recording) {
          state.socket.emit('recording:stop', { channelId: rec.channelId });
          rec.id = res.recording.id;
          finishOnServer(rec, 0); // sem nenhum pedaço, o servidor descarta
        }
        return;
      }
      const error = err ? 'Não foi possível começar a gravação. Verifique sua conexão.' : res?.error;
      if (error) {
        // Sem resposta, o servidor pode ter começado mesmo assim: desfaz (só se a gravação for minha).
        if (err) state.socket.emit('recording:stop', { channelId: rec.channelId, onlyMine: true });
        state.rec = null;
        updateRecordingUI();
        return toast(error, 'error');
      }
      rec.id = res.recording.id;
      state.recordings.set(rec.channelId, res.recording);
      rec.recorder = new CallRecorder({
        kind,
        scene: recordingScene,
        onData: (blob) => queueChunk(rec, blob),
        onError: (e) => {
          console.error('[uvoz] erro no gravador:', e);
          stopRecording(rec, 'O gravador do navegador falhou e a gravação foi encerrada.');
        },
      });
      try {
        rec.recorder.start(recordingTracks());
      } catch (e) {
        console.error('[uvoz] erro iniciando o gravador:', e);
        rec.startedAt = Date.now();
        return stopRecording(rec, 'Não foi possível iniciar o gravador deste navegador.');
      }
      rec.startedAt = Date.now();
      for (const sid of state.speaking) recordSpeech(sid, true); // quem já está falando entra a partir do zero
      rec.limitTimer = setTimeout(() => stopRecording(rec, `A gravação chegou ao limite de ${fmtMinutes(res.maxMinutes)} e foi encerrada.`, 'info'),
        res.maxMinutes * 60_000);
      playTone('record');
      toast(`Gravando ${kind === 'video' ? 'vídeo e áudio' : 'o áudio'} da chamada. Todos na sala veem o aviso de gravação.`);
      updateRecordingUI();
      renderVoiceChannels();
    });
  }

  function queueChunk(rec, blob) {
    const seq = rec.seq++;
    rec.queue = rec.queue.then(async () => {
      if (rec.failed) return;
      try {
        await uploadChunk(rec, seq, blob);
      } catch (err) {
        rec.failed = true;
        console.error('[uvoz] erro enviando a gravação:', err);
        stopRecording(rec, `A gravação foi interrompida: ${err.message}`);
      }
    });
  }

  /** Envia um pedaço; em queda de rede ou deploy tenta de novo por uns 2 minutos, sempre na ordem. */
  async function uploadChunk(rec, seq, blob) {
    for (let attempt = 0; ; attempt++) {
      let response = null;
      try {
        response = await fetch(`/api/recordings/${encodeURIComponent(rec.id)}/chunks/${seq}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rec.token}`, 'Content-Type': 'application/octet-stream' },
          body: blob,
        });
      } catch { /* sem rede: tenta de novo */ }
      if (response?.ok) return;
      const body = response ? await response.json().catch(() => ({})) : {};
      const retry = !response || response.status >= 500 || body.retry;
      if (!retry || attempt >= CHUNK_RETRY_DELAYS.length) throw new Error(body.error || 'não foi possível enviar o áudio ao servidor.');
      await sleep(CHUNK_RETRY_DELAYS[attempt]);
    }
  }

  /** Avisa o servidor do fim. Devolve 'saved', 'empty' (nada foi gravado) ou 'failed'. */
  async function finishOnServer(rec, durationMs) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const response = await fetch(`/api/recordings/${encodeURIComponent(rec.id)}/finish`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rec.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ durationMs, speech: rec.speech }),
        });
        if (response.ok) return (await response.json()).recording ? 'saved' : 'empty';
        if (response.status < 500) return 'failed';
      } catch { /* sem rede: tenta de novo */ }
      await sleep(2000 * (attempt + 1));
    }
    return 'failed';
  }

  async function stopRecording(rec, message = null, type = 'error') {
    if (!rec || rec.stopping) return;
    rec.stopping = true;
    clearTimeout(rec.limitTimer);
    if (state.rec === rec) state.rec = null;
    if (rec.id && state.recordings.get(rec.channelId)?.id === rec.id) state.recordings.delete(rec.channelId);
    updateRecordingUI();
    renderVoiceChannels();
    if (message) toast(message, type);
    if (!rec.recorder) return; // ainda não tinha começado
    // Tira o aviso da sala na hora; o servidor ainda aceita os pedaços que faltam por alguns segundos.
    if (state.socket?.connected) state.socket.emit('recording:stop', { channelId: rec.channelId });
    const durationMs = Date.now() - rec.startedAt;
    for (const seg of rec.open.values()) if (rec.speech.length < MAX_SPEECH_SEGMENTS) rec.speech.push([seg.userId, seg.start, durationMs]);
    rec.open.clear();
    savingRecordings++;
    let result;
    try {
      await rec.recorder.stop(); // o último pedaço entra na fila antes de terminar
      await rec.queue;
      if (!message) toast('Salvando a gravação…');
      result = await finishOnServer(rec, durationMs);
    } finally {
      savingRecordings--;
    }
    if (result === 'saved') {
      toast(rec.failed ? 'Parte da gravação foi salva. Veja em "Gravações", no topo da sala.' : 'Gravação salva. Veja em "Gravações", no topo da sala.');
    } else if (result === 'empty') {
      toast('A gravação ficou vazia e foi descartada.', 'error');
    } else {
      toast('Não foi possível concluir a gravação. O que já foi enviado aparece em "Gravações" em alguns minutos.', 'error');
    }
    if (recordingsDialog.open) loadRecordings();
  }

  /** Depois de uma queda: o servidor volta a mostrar o aviso e a aceitar os pedaços desta gravação. */
  function resumeRecording(rec) {
    state.socket.emit('recording:resume', { id: rec.id }, (res) => {
      if (state.rec !== rec) return;
      if (res?.error) return stopRecording(rec, `A gravação foi encerrada: ${res.error}`);
      state.recordings.set(rec.channelId, res.recording);
      updateRecordingUI();
      renderVoiceChannels();
    });
  }

  /** Linha do tempo de quem falou, em ms desde o início da gravação: [[userId, início, fim], …]. */
  function recordSpeech(socketId, speaking) {
    const rec = state.rec;
    if (!rec?.startedAt || rec.stopping) return;
    const t = Date.now() - rec.startedAt;
    if (speaking) {
      const userId = socketId === state.socket?.id ? state.me.id : state.voice.get(socketId)?.userId;
      if (userId && !rec.open.has(socketId)) rec.open.set(socketId, { userId, start: t });
      return;
    }
    const seg = rec.open.get(socketId);
    if (!seg) return;
    rec.open.delete(socketId);
    if (t > seg.start && rec.speech.length < MAX_SPEECH_SEGMENTS) rec.speech.push([seg.userId, seg.start, t]);
  }

  function onRecordingState({ channelId, recording }) {
    const before = state.recordings.get(channelId);
    if (recording) state.recordings.set(channelId, recording);
    else state.recordings.delete(channelId);
    const inRoom = state.call?.channelId === channelId;
    const mine = (r) => !!r && (state.rec?.id === r.id || r.userId === state.me.id);
    if (inRoom && recording && !before && !mine(recording)) {
      playTone('record');
      toast(`${userName(recording.userId)} começou a gravar esta chamada (${KIND_LABEL[recordingKindOf(recording)]}).`);
    }
    if (inRoom && !recording && before && !mine(before)) toast('A gravação desta chamada foi encerrada.');
    renderVoiceChannels();
    updateRecordingUI();
    if (!recording && recordingsDialog.open) setTimeout(loadRecordings, 2000);
  }

  let recTicker = null;
  function updateRecordingUI() {
    const call = state.call;
    const { CallRecorder } = window.UVozRTC;
    const mine = state.rec && state.rec.channelId === call?.channelId ? state.rec : null;
    const active = call ? state.recordings.get(call.channelId) : null;
    const since = mine ? mine.startedAt : active?.startedAt;
    const elapsed = since ? fmtClock(Date.now() - since) : '';
    // Durante uma gravação fica só o botão dela (vermelho, com o tempo); o outro some.
    const current = mine ? mine.kind : active ? recordingKindOf(active) : null;
    for (const kind of ['audio', 'video']) {
      const btn = $(`#ctl-rec-${kind}`);
      const on = current === kind;
      btn.hidden = !!current && !on;
      btn.classList.toggle('rec', on);
      btn.setAttribute('aria-pressed', String(on));
      btn.disabled = !call || !!mine?.starting || (!current && !CallRecorder.supported(kind));
      btn.querySelector('span').textContent = on
        ? (mine ? (mine.starting ? 'Iniciando…' : elapsed) : 'Gravando')
        : kind === 'video' ? 'Gravar vídeo' : 'Gravar áudio';
      btn.title = on && mine ? 'Parar a gravação'
        : on ? `${userName(active.userId)} está gravando. Clique para parar.`
          : !CallRecorder.supported(kind) ? 'Este navegador não consegue gravar a chamada'
            : kind === 'video' ? 'Gravar a chamada em vídeo (câmeras, telas e voz) para mandar para a IA depois'
              : 'Gravar só o áudio da chamada para mandar para a IA depois';
    }
    const banner = $('#stage-rec');
    const show = !!since;
    banner.hidden = !show;
    if (show) {
      const by = (mine || active.userId === state.me.id) ? 'você' : userName(active.userId);
      banner.textContent = `Gravando ${KIND_LABEL[current]} ${elapsed} · por ${by}`;
    }
    const tick = !!(call && since);
    if (tick && !recTicker) recTicker = setInterval(updateRecordingUI, 1000);
    if (!tick && recTicker) { clearInterval(recTicker); recTicker = null; }
  }

  // ----- Lista de gravações ----------------------------------------------------
  const recordingsDialog = $('#recordings-dialog');
  const recordingPlayers = new Map(); // id -> <audio>/<video> (mantidos ao redesenhar, para não parar de tocar)
  let recordingsSeq = 0;

  $('#room-recordings').addEventListener('click', () => {
    $('#recordings-list').replaceChildren(el('li', { class: 'muted recordings-empty' }, 'Carregando…'));
    loadRecordings();
    recordingsDialog.showModal();
  });
  recordingsDialog.addEventListener('close', () => {
    for (const player of recordingPlayers.values()) { player.pause(); player.removeAttribute('src'); player.load(); }
    recordingPlayers.clear();
    $('#recordings-list').replaceChildren();
  });

  function loadRecordings() {
    const seq = ++recordingsSeq;
    state.socket.emit('recording:list', {}, (res) => {
      if (seq !== recordingsSeq || !recordingsDialog.open) return;
      if (res?.error) return toast(res.error, 'error');
      const keep = (days, what) => (days ? `${what} por ${days} dia${days === 1 ? '' : 's'}` : null);
      const kept = [keep(res.retention?.audio, 'áudios'), keep(res.retention?.video, 'vídeos')].filter(Boolean);
      $('#recordings-hint').textContent = 'Aqui ficam as gravações das chamadas em que você estava'
        + (kept.length ? ` (${kept.join(' e ')}; depois são apagadas sozinhas)` : '')
        + '. Para mandar para a IA, baixe a gravação e o arquivo "Quem falou".';
      const list = $('#recordings-list');
      if (!res.recordings.length) {
        return list.replaceChildren(el('li', { class: 'muted recordings-empty' }, 'Nenhuma gravação ainda. Numa sala, clique em "Gravar".'));
      }
      list.replaceChildren(...res.recordings.map(recordingItem));
    });
  }

  function recordingItem(r) {
    const ready = r.status === 'ready';
    const video = recordingKindOf(r) === 'video';
    const others = r.participants.filter((id) => id !== r.startedBy).map(userName);
    const meta = [
      ready ? fmtClock(r.durationMs || 0) : r.status === 'finishing' ? 'salvando…' : 'gravando agora…',
      ready ? fmtSize(r.sizeBytes) : null,
      r.startedBy ? `gravada por ${r.startedBy === state.me.id ? 'você' : userName(r.startedBy)}` : null,
      others.length ? `com ${others.join(', ')}` : null,
      ready && r.expiresAt ? `apagada em ${DATE_FMT.format(r.expiresAt)}` : null,
    ].filter(Boolean).join(' · ');
    const button = (label, onclick, extra = {}) => el('button', { type: 'button', class: 'btn', onclick, ...extra }, label);
    const actions = ready ? [
      button(video ? 'Assistir' : 'Ouvir', (e) => playRecording(r, e.currentTarget)),
      button(video ? 'Baixar vídeo' : 'Baixar áudio', () => downloadRecording(r), { class: 'btn btn-primary' }),
      r.hasSpeech ? button('Quem falou (.txt)', (e) => downloadSpeech(r, e.currentTarget),
        { title: 'Texto com quem falou em cada trecho: envie junto do áudio para a IA saber de quem é cada voz' }) : null,
      r.startedBy === state.me.id ? el('button', {
        type: 'button', class: 'icon-btn danger', title: 'Excluir gravação', 'aria-label': 'Excluir gravação',
        onclick: () => deleteRecording(r),
      }, svg(ICONS.trash)) : null,
    ] : [];
    return el('li', { class: 'recording-item' },
      el('div', { class: 'recording-head' },
        el('span', { class: `recording-kind ${video ? 'video' : ''}` }, video ? 'Vídeo' : 'Áudio'),
        el('strong', {}, r.channelName), el('span', { class: 'muted' }, fmtTime(r.startedAt))),
      el('div', { class: 'recording-meta muted' }, meta),
      actions.length ? el('div', { class: 'recording-actions' }, actions) : null,
      recordingPlayers.get(r.id) || null);
  }

  async function busy(button, label, fn) {
    const original = button.textContent;
    button.disabled = true;
    button.textContent = label;
    try { await fn(); } catch (err) { toast(err.message, 'error'); } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }

  function saveFile(blob, name) {
    const url = URL.createObjectURL(blob);
    const link = el('a', { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  function recordingFileName(r) {
    const d = new Date(r.startedAt);
    const room = normalize(r.channelName).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'sala';
    return `gravacao-${recordingKindOf(r) === 'video' ? 'video' : 'audio'}-${room}-${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}-${pad2(d.getHours())}h${pad2(d.getMinutes())}`;
  }

  /** Toca direto do servidor (link assinado), que entrega aos poucos e deixa avançar sem baixar tudo. */
  function playRecording(r, button) {
    const existing = recordingPlayers.get(r.id);
    if (existing) { existing.play().catch(() => {}); return; }
    const video = recordingKindOf(r) === 'video';
    const player = el(video ? 'video' : 'audio', { controls: true, playsinline: video, preload: 'metadata', src: r.url });
    player.addEventListener('error', () => toast('Não foi possível tocar a gravação. Feche e abra a lista de novo.', 'error'));
    recordingPlayers.set(r.id, player);
    button.closest('.recording-item')?.append(player);
    player.play().catch(() => {});
  }

  /** O navegador baixa direto para o disco (sem passar pela memória da página), com o nome do arquivo certo. */
  function downloadRecording(r) {
    const link = el('a', { href: r.downloadUrl });
    document.body.append(link);
    link.click();
    link.remove();
  }

  function downloadSpeech(r, button) {
    busy(button, 'Gerando…', () => new Promise((resolve, reject) => {
      state.socket.timeout(15000).emit('recording:speech', { id: r.id }, (err, res) => {
        if (err || res?.error) return reject(new Error(res?.error || 'Não foi possível gerar o arquivo.'));
        saveFile(new Blob([speechText(r, res.speech)], { type: 'text/plain;charset=utf-8' }), `${recordingFileName(r)}-quem-falou.txt`);
        resolve();
      });
    }));
  }

  /** Texto para mandar junto do áudio: quem estava na chamada e quem falou em cada trecho. */
  function speechText(r, segments) {
    // Junta falas seguidas da mesma pessoa com pausas curtas e descarta ruídos muito curtos (tosse, clique).
    const merged = [];
    for (const [userId, start, end] of [...segments].sort((a, b) => a[1] - b[1])) {
      const last = merged[merged.length - 1];
      if (last && last[0] === userId && start - last[2] <= 1500) last[2] = Math.max(last[2], end);
      else merged.push([userId, start, end]);
    }
    const lines = [
      `Gravação da sala "${r.channelName}"`,
      `Início: ${FULL_FMT.format(r.startedAt)}`,
      `Duração: ${fmtClock(r.durationMs || 0, true)}`,
      r.startedBy ? `Gravada por: ${userName(r.startedBy)}` : null,
      `Participantes: ${r.participants.map(userName).join(', ')}`,
      '',
      'Quem falou em cada trecho (tempo contado a partir do início do áudio):',
      ...merged.filter(([, start, end]) => end - start >= 500)
        .map(([userId, start, end]) => `${fmtClock(start, true)} – ${fmtClock(end, true)}  ${userName(userId)}`),
      '',
      'Os trechos vêm da detecção de voz da chamada e podem variar em um ou dois segundos.',
      'Envie este arquivo junto com o áudio para a IA identificar quem disse o quê.',
    ];
    return `${lines.filter((l) => l !== null).join('\n')}\n`;
  }

  function deleteRecording(r) {
    if (!confirm(`Excluir a gravação de "${r.channelName}" (${fmtTime(r.startedAt)})? Ela some para todos que participaram.`)) return;
    state.socket.emit('recording:delete', { id: r.id }, (res) => {
      if (res?.error) return toast(res.error, 'error');
      const player = recordingPlayers.get(r.id);
      if (player) { player.audio.pause(); URL.revokeObjectURL(player.url); recordingPlayers.delete(r.id); }
      toast('Gravação excluída.');
      loadRecordings();
    });
  }

  // ----- Palco (grade de vídeos) ---------------------------------------------
  const tiles = new Map(); // key -> { root, video, audio, label, stream, audioStream }
  let renderQueued = false;
  function scheduleStageRender() {
    if (renderQueued) return;
    renderQueued = true;
    // Com a aba em segundo plano o requestAnimationFrame não roda — e é o render que liga o áudio de quem entra.
    (document.hidden ? setTimeout : requestAnimationFrame)(() => { renderQueued = false; renderStage(); });
  }

  // Não usa track.muted: o Chrome pode manter a trilha "muted" mesmo recebendo quadros após renegociações.
  // A fonte de verdade é o estado publicado pelo participante (câmera/tela ligada) + trilha ativa.
  const liveVideo = (stream) => !!stream && stream.getVideoTracks().some((t) => t.readyState === 'live');

  function desiredTiles() {
    const out = [];
    const s = state.call.session;
    const me = state.me;
    out.push({ key: 'me:cam', user: me, kind: 'cam', stream: s.main, showVideo: !!s.camTrack, local: true, muted: !s.mediaState().mic });
    if (s.screen) out.push({ key: 'me:screen', user: me, kind: 'screen', stream: s.screen, showVideo: true, local: true });

    for (const [peerId, peer] of s.peers) {
      const vs = state.voice.get(peerId);
      if (!vs || vs.channelId !== state.call.channelId) continue;
      const user = state.users.get(vs.userId) || { displayName: '?', color: '#80848e' };
      const media = vs.media || {};
      const camStream = (media.cameraStreamId && peer.streams.get(media.cameraStreamId))
        || [...peer.streams.values()].find((st) => st.id !== media.screenStreamId) || null;
      out.push({
        key: `${peerId}:cam`, sid: peerId, user, kind: 'cam', stream: camStream, audioStream: camStream,
        showVideo: !!media.cam && liveVideo(camStream), muted: !media.mic,
        connecting: !['connected', 'completed', 'new'].includes(peer.pc.connectionState),
      });
      if (media.screen) {
        const scr = media.screenStreamId ? peer.streams.get(media.screenStreamId) : null;
        out.push({ key: `${peerId}:screen`, sid: peerId, user, kind: 'screen', stream: scr, audioStream: scr, showVideo: liveVideo(scr) });
      }
    }
    return out;
  }

  function buildTile(t) {
    const video = el('video', { autoplay: true, playsinline: true, muted: true });
    video.muted = true;
    const audio = t.local ? null : el('audio', { autoplay: true });
    const label = el('div', { class: 'tile-label' });
    const fsBtn = el('button', { class: 'icon-btn tile-btn', title: 'Tela cheia', 'aria-label': 'Tela cheia' }, svg(ICONS.expand));
    const root = el('div', { class: `tile ${t.kind}`, dataset: { key: t.key } },
      video, el('div', { class: 'tile-avatar' }, avatar(t.user, 'xl')), audio, label,
      el('div', { class: 'tile-actions' }, fsBtn));
    root.addEventListener('click', (e) => {
      if (e.target.closest('.tile-btn')) return;
      state.focusedTile = state.focusedTile === t.key ? null : t.key;
      renderStage();
    });
    fsBtn.addEventListener('click', () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else root.requestFullscreen?.().catch(() => {});
    });
    return { root, video, audio, label, labelKey: '', stream: null, audioStream: null };
  }

  function renderStage() {
    // Parte visual da tela da sala (só quando ela está aberta).
    if (state.view?.type === 'voice') {
      const channel = channelById(state.view.id);
      if (channel) {
        const inThisRoom = state.call?.channelId === channel.id;
        $('#stage-empty').hidden = inThisRoom;
        $('#stage').hidden = !inThisRoom;
        if (!inThisRoom) {
          const members = voiceMembers(channel.id).map((v) => userName(v.userId));
          $('#stage-empty-title').textContent = channel.name;
          $('#stage-empty-members').textContent = members.length
            ? `Na sala: ${[...new Set(members)].join(', ')}`
            : 'Ninguém por aqui ainda. Entre e chame o time!';
          $('#stage-join').textContent = state.call ? 'Trocar para esta sala' : 'Entrar na sala';
        }
      }
    }
    // Blocos e áudio da chamada ativa: sempre sincronizados, mesmo com outra tela aberta
    // (senão quem entra na sala enquanto você está num canal de texto fica mudo para você).
    if (!state.call) return;

    const wanted = desiredTiles();
    const wantedKeys = new Set(wanted.map((t) => t.key));
    for (const [key, tile] of tiles) if (!wantedKeys.has(key)) { tile.root.remove(); tiles.delete(key); }
    if (state.focusedTile && !wantedKeys.has(state.focusedTile)) state.focusedTile = null;
    if (!state.focusedTile) {
      const screen = wanted.find((t) => t.kind === 'screen' && !t.local);
      if (screen) state.focusedTile = screen.key;
    }

    const grid = $('#stage-grid');
    grid.classList.toggle('focus-mode', !!state.focusedTile);
    const count = String(Math.min(wanted.length, 9));
    if (grid.dataset.count !== count) grid.dataset.count = count;

    for (const t of wanted) {
      let tile = tiles.get(t.key);
      if (!tile) { tile = buildTile(t); tiles.set(t.key, tile); }
      if (tile.stream !== t.stream) { tile.stream = t.stream; tile.video.srcObject = t.stream || null; }
      if (tile.audio && tile.audioStream !== t.audioStream) {
        tile.audioStream = t.audioStream;
        tile.audio.srcObject = t.audioStream || null;
        tile.audio.play?.().catch(() => {});
      }
      if (t.showVideo && tile.video.paused) tile.video.play().catch(() => {});
      tile.root.classList.toggle('has-video', !!t.showVideo);
      tile.root.classList.toggle('mirror', !!t.local && t.kind === 'cam');
      tile.root.classList.toggle('focused', state.focusedTile === t.key);
      tile.root.classList.toggle('connecting', !!t.connecting);
      const sid = t.local ? state.socket.id : t.sid;
      tile.root.classList.toggle('speaking', t.kind === 'cam' && state.speaking.has(sid));
      const labelKey = `${t.kind}|${!!t.local}|${!!t.muted}|${!!t.connecting}|${t.user.displayName}`;
      if (tile.labelKey !== labelKey) { // o rótulo só é refeito quando muda
        tile.labelKey = labelKey;
        tile.label.replaceChildren(...[
          t.muted && t.kind === 'cam' ? svg(ICONS.micOff, 'mini danger') : null,
          t.kind === 'screen' ? svg(ICONS.screen, 'mini') : null,
          t.kind === 'screen' ? `Tela de ${t.local ? 'você' : t.user.displayName}` : (t.local ? `${t.user.displayName} (você)` : t.user.displayName),
          t.connecting ? el('small', { class: 'muted' }, ' · conectando…') : null,
        ].filter(Boolean));
      }
      if (t.kind === 'cam' && state.detector) {
        if (t.local) { if (state.socket.id) state.detector.track(state.socket.id, state.call.session.main); }
        else if (t.audioStream) state.detector.track(sid, t.audioStream);
      }
    }
    // Ordena com o mínimo de movimentos: tirar e recolocar um <video> no DOM causa engasgo.
    // (O bloco em foco vai para o topo por CSS, com "order".)
    let ref = grid.firstElementChild;
    for (const t of wanted) {
      const root = tiles.get(t.key).root;
      if (root === ref) ref = ref.nextElementSibling;
      else grid.insertBefore(root, ref);
    }
    syncRecording();
    updateControls();
  }

  // -------------------------------------------------------------------------
  // Sons curtos gerados via WebAudio
  // -------------------------------------------------------------------------
  let toneCtx = null;
  let toneIdle = null;
  let notificationBufferPromise = null;
  let notificationBusyUntil = 0;
  const notificationSoundUrl = $('#notification-sound-resource')?.src;
  function loadNotificationBuffer() {
    if (!notificationBufferPromise) {
      notificationBufferPromise = fetch(notificationSoundUrl)
        .then((response) => {
          if (!response.ok) throw new Error('Não foi possível carregar o som de notificação.');
          return response.arrayBuffer();
        })
        .then((data) => {
          toneCtx ||= new (window.AudioContext || window.webkitAudioContext)();
          return toneCtx.decodeAudioData(data);
        })
        .catch((err) => {
          notificationBufferPromise = null;
          console.error('[uvoz] erro carregando o som de notificação:', err);
          return null;
        });
    }
    return notificationBufferPromise;
  }

  function playNotificationSound() {
    try {
      toneCtx ||= new (window.AudioContext || window.webkitAudioContext)();
      if (toneCtx.state === 'suspended') toneCtx.resume().catch((err) => {
        console.error('[uvoz] não foi possível iniciar o áudio de notificação:', err);
      });
      clearTimeout(toneIdle);
      loadNotificationBuffer().then((buffer) => {
        if (!buffer) return playTone('notify');
        const source = toneCtx.createBufferSource();
        const gain = toneCtx.createGain();
        const compressor = toneCtx.createDynamicsCompressor();
        source.buffer = buffer;
        gain.gain.value = 1.5;
        compressor.threshold.value = -3;
        compressor.knee.value = 0;
        compressor.ratio.value = 12;
        compressor.attack.value = 0.003;
        compressor.release.value = 0.15;
        source.connect(gain).connect(compressor).connect(toneCtx.destination);
        source.start();
        notificationBusyUntil = performance.now() + buffer.duration * 1000;
        toneIdle = setTimeout(() => toneCtx.suspend().catch((err) => {
          console.error('[uvoz] não foi possível suspender o áudio:', err);
        }), (buffer.duration + 1) * 1000);
      });
    } catch (err) {
      console.error('[uvoz] erro ao reproduzir o som de notificação:', err);
    }
  }

  function playTone(kind) {
    try {
      toneCtx ||= new (window.AudioContext || window.webkitAudioContext)();
      if (toneCtx.state === 'suspended') toneCtx.resume().catch(() => {});
      clearTimeout(toneIdle); // libera o dispositivo de áudio quando não há som tocando
      const idleDelay = Math.max(1500, notificationBusyUntil - performance.now() + 500);
      toneIdle = setTimeout(() => toneCtx.suspend().catch(() => {}), idleDelay);
      const notes = { join: [523, 784], leave: [784, 523], mute: [440], unmute: [660], notify: [880, 1175], record: [880, 660, 880] }[kind] || [600];
      let t = toneCtx.currentTime;
      for (const f of notes) {
        const o = toneCtx.createOscillator();
        const g = toneCtx.createGain();
        o.type = 'sine';
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.08, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.14);
        o.connect(g).connect(toneCtx.destination);
        o.start(t);
        o.stop(t + 0.15);
        t += 0.1;
      }
    } catch { /* sem áudio */ }
  }

  loadNotificationBuffer();

  // -------------------------------------------------------------------------
  // Início
  // -------------------------------------------------------------------------
  setAuthMode('login');
  const savedToken = storage.get('uvoz:token');
  const resetToken = resetTokenFromUrl();
  if (resetToken) {
    // Link de redefinição: sai da sessão salva neste navegador (pode ser de outra pessoa) e pede a senha nova.
    storage.del('uvoz:token');
    showLogin();
    openPasswordReset(resetToken);
  } else if (savedToken) connect(savedToken);
})();
