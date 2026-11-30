/**
 * Gravações das salas de voz, só de áudio ou de vídeo com áudio.
 *
 * Quem clica em "Gravar" mistura no próprio navegador o áudio da chamada (o microfone dele e o que recebe dos
 * outros) — e, no vídeo, desenha a chamada como aparece na tela — e envia o arquivo em pedaços de alguns
 * segundos enquanto grava. O arquivo é a concatenação dos pedaços, em ordem; uma queda do navegador perde só o
 * último pedaço.
 *
 * Onde fica: áudio, no MySQL (é leve e entra nos backups). Vídeo, no R2 quando ele está configurado (lib/r2.js):
 * os pedaços chegam no MySQL e, a cada 8 MB, sobem como uma parte do envio em partes do R2 e saem do banco. No
 * fim, a parte 1 é reenviada com a duração no cabeçalho e o R2 junta tudo num arquivo só. Sem R2, o vídeo fica
 * no MySQL como o áudio.
 *
 * Quem pode ouvir e baixar: as pessoas que estavam na sala em algum momento da gravação (participantes).
 */
const crypto = require('crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIME_TYPES = new Set(['audio/webm', 'audio/ogg', 'audio/mp4', 'video/webm', 'video/mp4']);
const EXTENSIONS = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'video/webm': 'webm', 'video/mp4': 'mp4' };
const WEBM_TYPES = new Set(['audio/webm', 'video/webm']);
const MAX_SPEECH_SEGMENTS = 20000;
const PART_BYTES = 8 * 1024 * 1024; // o R2 exige partes de 5 MB ou mais (menos a última)

/** Tipo base aceito ("audio/webm;codecs=opus" -> "audio/webm"); null se não for um formato de áudio suportado. */
function recordingMimeType(value) {
  const base = String(value || '').split(';')[0].trim().toLowerCase();
  return MIME_TYPES.has(base) ? base : null;
}

/** 'video' ou 'audio', pelo tipo do arquivo. */
const recordingKind = (mimeType) => (String(mimeType).startsWith('video/') ? 'video' : 'audio');

class RecordingStore {
  /** r2: cliente do R2 (null = tudo no MySQL); prefix: pasta das gravações dentro do bucket. */
  constructor(pool, { r2 = null, prefix = 'uvoz/gravacoes' } = {}) {
    this.pool = pool;
    this.r2 = r2;
    this.prefix = prefix.replace(/^\/+|\/+$/g, '');
    this.locks = new Map(); // id -> Promise: envios ao R2 de uma gravação, um de cada vez
  }

  /** Executa fn depois das operações no R2 já pedidas para esta gravação. */
  withLock(id, fn) {
    const run = (this.locks.get(id) || Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => {});
    this.locks.set(id, tail);
    tail.then(() => { if (this.locks.get(id) === tail) this.locks.delete(id); });
    return run;
  }

  async create({ channelId, channelName, startedBy, mimeType, participantIds }) {
    const id = crypto.randomUUID();
    const now = Date.now();
    const toR2 = !!this.r2 && recordingKind(mimeType) === 'video';
    const month = new Date(now).toISOString().slice(0, 7).replace('-', '/');
    await this.pool.query(
      `INSERT INTO recordings (id, channel_id, channel_name, started_by, status, mime_type, started_at, updated_at, storage, r2_key)
       VALUES (?, ?, ?, ?, 'recording', ?, ?, ?, ?, ?)`,
      [id, channelId, channelName, startedBy, mimeType, now, now, toR2 ? 'r2' : 'db',
        toR2 ? `${this.prefix}/${month}/${id}.${EXTENSIONS[mimeType]}` : null],
    );
    await this.addParticipants(id, participantIds);
    return { id, startedAt: now };
  }

  async get(id) {
    if (!UUID_RE.test(String(id))) return null;
    const [rows] = await this.pool.query(
      `SELECT id, channel_id, channel_name, started_by, status, mime_type, started_at, updated_at, ended_at,
              duration_ms, size_bytes, chunk_count, storage, r2_key
       FROM recordings WHERE id = ?`,
      [id],
    );
    return rows[0] || null;
  }

  async addParticipants(id, userIds) {
    const ids = [...new Set(userIds)].filter((u) => Number.isSafeInteger(u) && u > 0);
    if (!ids.length) return;
    await this.pool.query(
      'INSERT IGNORE INTO recording_participants (recording_id, user_id) VALUES ?',
      [ids.map((u) => [id, u])],
    );
  }

  async participantIds(id) {
    const [rows] = await this.pool.query('SELECT user_id FROM recording_participants WHERE recording_id = ?', [id]);
    return rows.map((r) => Number(r.user_id));
  }

  async isParticipant(id, userId) {
    const [rows] = await this.pool.query(
      'SELECT 1 FROM recording_participants WHERE recording_id = ? AND user_id = ?', [id, userId],
    );
    return rows.length > 0;
  }

  /**
   * Guarda o pedaço "seq" (0, 1, 2…). Repetir um pedaço já guardado não faz nada (o navegador reenvia quando
   * a resposta se perde); pular um pedaço é recusado, para o arquivo nunca ficar com buraco.
   */
  async appendChunk(id, userId, seq, data, maxBytes) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query(
        'SELECT started_by, status, mime_type, chunk_count, size_bytes, storage FROM recordings WHERE id = ? FOR UPDATE', [id],
      );
      const rec = rows[0];
      let result;
      if (!rec || Number(rec.started_by) !== userId) result = { status: 404, error: 'Gravação não encontrada.' };
      else if (rec.status !== 'recording') result = { status: 409, error: 'A gravação já foi encerrada.' };
      else if (seq < Number(rec.chunk_count)) result = { ok: true };
      else if (seq > Number(rec.chunk_count)) result = { status: 409, error: 'Pedaço fora de ordem.', expected: Number(rec.chunk_count) };
      else if (Number(rec.size_bytes) + data.length > maxBytes[recordingKind(rec.mime_type)]) {
        result = { status: 413, error: 'A gravação atingiu o tamanho máximo.' };
      }
      else {
        await conn.query('INSERT INTO recording_chunks (recording_id, seq, data, size) VALUES (?, ?, ?, ?)', [id, seq, data, data.length]);
        await conn.query(
          'UPDATE recordings SET chunk_count = chunk_count + 1, size_bytes = size_bytes + ?, updated_at = ? WHERE id = ?',
          [data.length, Date.now(), id],
        );
        result = { ok: true, stored: true };
      }
      await conn.commit();
      // Vídeo no R2: a cada 8 MB, sobe uma parte. Se o R2 falhar, os pedaços esperam no banco pela próxima vez.
      if (result.stored && rec.storage === 'r2') {
        await this.withLock(id, () => this.flushToR2(id, false))
          .catch((err) => console.error('[uvoz] erro enviando parte da gravação ao R2:', err.message));
      }
      return result;
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  requireR2() {
    if (!this.r2) throw new Error('Gravação guardada no R2, mas o R2 não está configurado (R2_* no .env).');
    return this.r2;
  }

  /** Junta os pedaços de "from" a "to" (inclusive) num só buffer. */
  async chunkData(id, from, to) {
    const parts = [];
    await this.eachChunk(id, (data) => { parts.push(data); }, from, to);
    return Buffer.concat(parts);
  }

  /** Sobe como próxima parte os pedaços que ainda estão só no banco (8 MB ou mais; no fim, o que sobrar). */
  async flushToR2(id, final) {
    const r2 = this.requireR2();
    const [[rec]] = await this.pool.query('SELECT mime_type, r2_key, r2_upload_id, r2_parts FROM recordings WHERE id = ?', [id]);
    if (!rec) return;
    const parts = JSON.parse(rec.r2_parts || '[]');
    if (final && !parts.length) return; // gravação curta: vai inteira num envio só (finishR2)
    const [pending] = await this.pool.query(
      'SELECT seq, size FROM recording_chunks WHERE recording_id = ? AND part IS NULL ORDER BY seq', [id],
    );
    const total = pending.reduce((sum, c) => sum + Number(c.size), 0);
    if (!pending.length || (!final && total < PART_BYTES)) return;
    let uploadId = rec.r2_upload_id;
    if (!uploadId) {
      uploadId = await r2.createMultipart(rec.r2_key, rec.mime_type);
      await this.pool.query('UPDATE recordings SET r2_upload_id = ? WHERE id = ?', [uploadId, id]);
    }
    const first = Number(pending[0].seq);
    const last = Number(pending[pending.length - 1].seq);
    const data = await this.chunkData(id, first, last);
    const n = parts.length + 1;
    parts.push({ n, etag: await r2.uploadPart(rec.r2_key, uploadId, n, data), size: data.length });
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('UPDATE recordings SET r2_parts = ? WHERE id = ?', [JSON.stringify(parts), id]);
      // Os pedaços da parte 1 ficam (o cabeçalho é corrigido no fim); os demais já estão no R2 e saem do banco.
      if (n === 1) await conn.query('UPDATE recording_chunks SET part = 1 WHERE recording_id = ? AND seq BETWEEN ? AND ?', [id, first, last]);
      else await conn.query('DELETE FROM recording_chunks WHERE recording_id = ? AND seq BETWEEN ? AND ?', [id, first, last]);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  /** Fim de uma gravação guardada no R2 (ver finish). Pode ser repetido se falhar no meio. */
  async finishR2(id, { durationMs, speech }) {
    const r2 = this.requireR2();
    const [[rec]] = await this.pool.query(
      'SELECT status, mime_type, chunk_count, duration_ms, r2_key, r2_upload_id, r2_parts FROM recordings WHERE id = ?', [id],
    );
    if (!rec) return null;
    if (rec.status === 'ready') return this.summary(id);
    if (rec.status === 'recording') {
      // Não aceita mais pedaços e guarda duração e falas: se o R2 falhar, a limpeza tenta de novo com elas.
      await this.pool.query(
        "UPDATE recordings SET status = 'finishing', duration_ms = ?, speech = ? WHERE id = ? AND status = 'recording'",
        [Math.round(durationMs), speech?.length ? JSON.stringify(speech) : null, id],
      );
    } else if (rec.duration_ms != null) {
      durationMs = Number(rec.duration_ms);
    }
    if (!Number(rec.chunk_count)) {
      if (rec.r2_upload_id) await r2.abortMultipart(rec.r2_key, rec.r2_upload_id);
      await this.pool.query('DELETE FROM recordings WHERE id = ?', [id]);
      return null;
    }
    const webm = WEBM_TYPES.has(rec.mime_type) && durationMs > 0;
    let size;
    if (!JSON.parse(rec.r2_parts || '[]').length) {
      const whole = await this.chunkData(id, 0, Number.MAX_SAFE_INTEGER);
      const body = (webm && patchWebmDuration(whole, durationMs)) || whole;
      await r2.put(rec.r2_key, body, rec.mime_type);
      if (rec.r2_upload_id) await r2.abortMultipart(rec.r2_key, rec.r2_upload_id).catch(() => {});
      size = body.length;
    } else {
      await this.flushToR2(id, true);
      const [[now]] = await this.pool.query('SELECT r2_upload_id, r2_parts FROM recordings WHERE id = ?', [id]);
      const parts = JSON.parse(now.r2_parts);
      if (webm) {
        const [firstRows] = await this.pool.query(
          'SELECT MIN(seq) AS a, MAX(seq) AS b FROM recording_chunks WHERE recording_id = ? AND part = 1', [id],
        );
        const range = firstRows[0];
        const head = range.a == null ? null : await this.chunkData(id, Number(range.a), Number(range.b));
        const patched = head && patchWebmDuration(head, durationMs);
        if (patched) parts[0] = { n: 1, etag: await r2.uploadPart(rec.r2_key, now.r2_upload_id, 1, patched), size: patched.length };
      }
      try {
        await r2.completeMultipart(rec.r2_key, now.r2_upload_id, parts);
      } catch (err) {
        // Uma tentativa anterior pode ter completado o envio e caído antes de salvar no banco.
        if (!(await r2.exists(rec.r2_key))) throw err;
      }
      size = parts.reduce((sum, p) => sum + p.size, 0);
    }
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM recording_chunks WHERE recording_id = ?', [id]);
      await conn.query(
        `UPDATE recordings SET status = 'ready', ended_at = ?, duration_ms = ?, size_bytes = ?, r2_upload_id = NULL, r2_parts = NULL
         WHERE id = ?`,
        [Date.now(), Math.round(durationMs), size, id],
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    return this.summary(id);
  }

  /** Link temporário do R2 para tocar ou baixar a gravação. */
  r2Link(rec, { download, fileName }) {
    const name = String(fileName).replace(/[^\w.-]/g, '_');
    return this.requireR2().presignGet(rec.r2_key, {
      expiresIn: 3600,
      contentType: rec.mime_type,
      disposition: download ? `attachment; filename="${name}"` : 'inline',
    });
  }

  /**
   * Encerra a gravação: grava a duração no cabeçalho do arquivo (o navegador não grava, e sem ela os players
   * não mostram o tempo total nem deixam avançar), a linha do tempo de quem falou e marca como pronta.
   * Gravação sem nenhum pedaço é apagada. Devolve o resumo, ou null se não sobrou gravação.
   */
  async finish(id, { durationMs, speech }) {
    const [[head]] = await this.pool.query('SELECT storage FROM recordings WHERE id = ?', [id]);
    if (head?.storage === 'r2') return this.withLock(id, () => this.finishR2(id, { durationMs, speech }));
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query('SELECT status, mime_type, chunk_count FROM recordings WHERE id = ? FOR UPDATE', [id]);
      const rec = rows[0];
      if (!rec || rec.status !== 'recording') {
        await conn.commit();
        return rec ? this.summary(id) : null;
      }
      if (!Number(rec.chunk_count)) {
        await conn.query('DELETE FROM recordings WHERE id = ?', [id]);
        await conn.commit();
        return null;
      }
      if (WEBM_TYPES.has(rec.mime_type) && durationMs > 0) {
        const [[first]] = await conn.query('SELECT data FROM recording_chunks WHERE recording_id = ? AND seq = 0', [id]);
        const patched = first && patchWebmDuration(first.data, durationMs);
        if (patched) {
          await conn.query('UPDATE recording_chunks SET data = ?, size = ? WHERE recording_id = ? AND seq = 0', [patched, patched.length, id]);
        }
      }
      const [[size]] = await conn.query(
        'SELECT COALESCE(SUM(size), 0) AS bytes FROM recording_chunks WHERE recording_id = ?', [id],
      );
      await conn.query(
        `UPDATE recordings SET status = 'ready', ended_at = ?, duration_ms = ?, size_bytes = ?, speech = ?
         WHERE id = ?`,
        [Date.now(), Math.round(durationMs), Number(size.bytes), speech?.length ? JSON.stringify(speech) : null, id],
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    return this.summary(id);
  }

  async summary(id) {
    const list = await this.list({ ids: [id] });
    return list[0] || null;
  }

  /** Gravações em que a pessoa estava (ou as dos ids informados), da mais nova para a mais antiga. */
  async list({ userId = null, ids = null, limit = 100 }) {
    const [rows] = userId != null
      ? await this.pool.query(
        `SELECT r.id, r.channel_id, r.channel_name, r.started_by, r.status, r.mime_type, r.started_at, r.ended_at,
                r.duration_ms, r.size_bytes, r.speech IS NOT NULL AS has_speech
         FROM recordings r
         JOIN recording_participants p ON p.recording_id = r.id AND p.user_id = ?
         ORDER BY r.started_at DESC LIMIT ?`,
        [userId, limit],
      )
      : await this.pool.query(
        `SELECT id, channel_id, channel_name, started_by, status, mime_type, started_at, ended_at,
                duration_ms, size_bytes, speech IS NOT NULL AS has_speech
         FROM recordings WHERE id IN (?)`,
        [ids],
      );
    if (!rows.length) return [];
    const [people] = await this.pool.query(
      'SELECT recording_id, user_id FROM recording_participants WHERE recording_id IN (?)', [rows.map((r) => r.id)],
    );
    const byRecording = new Map();
    for (const p of people) {
      if (!byRecording.has(p.recording_id)) byRecording.set(p.recording_id, []);
      byRecording.get(p.recording_id).push(Number(p.user_id));
    }
    return rows.map((r) => ({
      id: r.id,
      channelId: r.channel_id,
      channelName: r.channel_name,
      startedBy: r.started_by == null ? null : Number(r.started_by),
      status: r.status,
      mimeType: r.mime_type,
      startedAt: Number(r.started_at),
      endedAt: r.ended_at == null ? null : Number(r.ended_at),
      durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
      sizeBytes: Number(r.size_bytes),
      hasSpeech: !!Number(r.has_speech),
      participants: byRecording.get(r.id) || [],
    }));
  }

  /** Linha do tempo de quem falou: [[userId, inícioMs, fimMs], …]. */
  async speech(id) {
    const [rows] = await this.pool.query('SELECT speech FROM recordings WHERE id = ?', [id]);
    if (!rows[0]?.speech) return [];
    try { return JSON.parse(rows[0].speech); } catch { return []; }
  }

  /** Tamanho de cada pedaço, em ordem: [{ seq, size }] (para servir trechos do arquivo sem ler o resto). */
  async chunkSizes(id) {
    const [rows] = await this.pool.query('SELECT seq, size FROM recording_chunks WHERE recording_id = ? ORDER BY seq', [id]);
    return rows.map((r) => ({ seq: Number(r.seq), size: Number(r.size) }));
  }

  /** Entrega os pedaços de "from" a "to", em ordem e de poucos em poucos (sem o arquivo inteiro na memória). */
  async eachChunk(id, fn, from = 0, to = Number.MAX_SAFE_INTEGER) {
    let next = from;
    for (;;) {
      const [rows] = await this.pool.query(
        'SELECT seq, data FROM recording_chunks WHERE recording_id = ? AND seq >= ? AND seq <= ? ORDER BY seq LIMIT 8',
        [id, next, to],
      );
      if (!rows.length) return;
      for (const row of rows) {
        if ((await fn(row.data, Number(row.seq))) === false) return;
      }
      next = Number(rows[rows.length - 1].seq) + 1;
    }
  }

  /** Apaga a gravação (no R2 também). Se o R2 falhar, não apaga do banco, para tentar de novo depois. */
  async delete(id) {
    await this.withLock(id, async () => {
      const [[rec]] = await this.pool.query('SELECT storage, r2_key, r2_upload_id FROM recordings WHERE id = ?', [id]);
      if (!rec) return;
      if (rec.storage === 'r2') {
        const r2 = this.requireR2();
        if (rec.r2_upload_id) await r2.abortMultipart(rec.r2_key, rec.r2_upload_id);
        await r2.delete(rec.r2_key);
      }
      await this.pool.query('DELETE FROM recordings WHERE id = ?', [id]);
    });
  }

  /** Gravações que pararam de receber áudio (navegador fechado ou travado) há mais de "olderThan". */
  async stale(olderThan) {
    const [rows] = await this.pool.query(
      "SELECT id, started_at, updated_at FROM recordings WHERE status IN ('recording', 'finishing') AND updated_at < ?",
      [olderThan],
    );
    return rows.map((r) => ({ id: r.id, startedAt: Number(r.started_at), updatedAt: Number(r.updated_at) }));
  }

  /** Apaga, uma por vez, as gravações prontas de um tipo ('audio' ou 'video') feitas antes de "olderThan". */
  async purgeExpired(kind, olderThan) {
    const [rows] = await this.pool.query(
      "SELECT id FROM recordings WHERE status = 'ready' AND mime_type LIKE ? AND started_at < ?", [`${kind}/%`, olderThan],
    );
    let removed = 0;
    for (const row of rows) {
      try {
        await this.delete(row.id);
        removed++;
      } catch (err) {
        console.error('[uvoz] erro apagando gravação vencida:', row.id, err.message);
      }
    }
    return removed;
  }
}

/** Linha do tempo de quem falou vinda do navegador: só participantes, tempos inteiros e dentro da duração. */
function sanitizeSpeech(list, durationMs, participantIds) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const item of list.slice(0, MAX_SPEECH_SEGMENTS)) {
    if (!Array.isArray(item) || item.length !== 3) continue;
    const [userId, start, rawEnd] = item;
    if (!participantIds.has(userId) || !Number.isSafeInteger(start) || !Number.isSafeInteger(rawEnd)) continue;
    const end = Math.min(rawEnd, durationMs);
    if (start < 0 || end <= start) continue;
    out.push([userId, start, end]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// WebM (Matroska/EBML): o MediaRecorder grava sem a duração no cabeçalho.
// ---------------------------------------------------------------------------
const EBML_ID = 0x1a45dfa3;
const SEGMENT_ID = 0x18538067;
const INFO_ID = 0x1549a966;
const CLUSTER_ID = 0x1f43b675;
const TIMECODE_SCALE_ID = 0x2ad7b1;
const DURATION_ID = 0x4489;

/** Lê um elemento EBML em "pos": id, tamanho e onde começam os dados. null se estiver truncado. */
function readElement(buf, pos) {
  const idLen = vintLength(buf[pos]);
  if (!idLen || idLen > 4 || pos + idLen > buf.length) return null;
  let id = 0;
  for (let i = 0; i < idLen; i++) id = id * 256 + buf[pos + i];
  const sizePos = pos + idLen;
  const sizeLen = vintLength(buf[sizePos]);
  if (!sizeLen || sizePos + sizeLen > buf.length) return null;
  let size = buf[sizePos] & (0xff >> sizeLen);
  let unknown = size === (0xff >> sizeLen);
  for (let i = 1; i < sizeLen; i++) {
    size = size * 256 + buf[sizePos + i];
    if (buf[sizePos + i] !== 0xff) unknown = false;
  }
  return { start: pos, id, idLen, sizeLen, size, unknown, dataStart: sizePos + sizeLen };
}

function vintLength(first) {
  if (!first) return 0; // undefined (fim do buffer) ou 0x00 (inválido)
  let len = 1;
  for (let mask = 0x80; !(first & mask); mask >>= 1) len++;
  return len;
}

/** Tamanho EBML em "len" bytes (o marcador de comprimento fica no primeiro byte). */
function encodeSize(value, len) {
  const out = Buffer.alloc(len);
  let v = value;
  for (let i = len - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
  out[0] |= 0x80 >> (len - 1);
  return out;
}

/**
 * Devolve uma cópia do início do arquivo com a duração (em ms) no Segment > Info, ou null se o formato não
 * for o esperado. Se a duração já existir, só troca o valor — chamar duas vezes dá o mesmo resultado.
 */
function patchWebmDuration(buf, durationMs) {
  if (!Buffer.isBuffer(buf) || !(durationMs > 0)) return null;
  const header = readElement(buf, 0);
  if (!header || header.id !== EBML_ID || header.unknown) return null;
  const segment = readElement(buf, header.dataStart + header.size);
  if (!segment || segment.id !== SEGMENT_ID) return null;
  const segmentEnd = segment.unknown ? buf.length : Math.min(buf.length, segment.dataStart + segment.size);
  for (let pos = segment.dataStart; pos < segmentEnd;) {
    const el = readElement(buf, pos);
    if (!el || el.unknown || el.id === CLUSTER_ID) return null;
    if (el.id === INFO_ID) return patchInfo(buf, el, durationMs);
    pos = el.dataStart + el.size;
  }
  return null;
}

function patchInfo(buf, info, durationMs) {
  const infoEnd = info.dataStart + info.size;
  if (infoEnd > buf.length) return null;
  let timecodeScale = 1_000_000; // padrão do Matroska: 1 ms
  let duration = null;
  for (let pos = info.dataStart; pos < infoEnd;) {
    const el = readElement(buf, pos);
    if (!el || el.unknown || el.dataStart + el.size > infoEnd) return null;
    if (el.id === TIMECODE_SCALE_ID && el.size >= 1 && el.size <= 6) timecodeScale = buf.readUIntBE(el.dataStart, el.size);
    if (el.id === DURATION_ID) duration = el;
    pos = el.dataStart + el.size;
  }
  if (!timecodeScale) return null;
  const value = (durationMs * 1e6) / timecodeScale; // a duração é medida em unidades de TimecodeScale
  if (duration) {
    const out = Buffer.from(buf);
    if (duration.size === 8) out.writeDoubleBE(value, duration.dataStart);
    else if (duration.size === 4) out.writeFloatBE(value, duration.dataStart);
    else return null;
    return out;
  }
  const element = Buffer.alloc(11);
  element.writeUInt16BE(DURATION_ID, 0);
  element[2] = 0x88; // tamanho: 8 bytes
  element.writeDoubleBE(value, 3);
  const newSize = info.size + element.length;
  let sizeLen = info.sizeLen;
  while (newSize >= 2 ** (7 * sizeLen) - 1) sizeLen++;
  if (sizeLen > 8) return null;
  return Buffer.concat([
    buf.subarray(0, info.start + info.idLen),
    encodeSize(newSize, sizeLen),
    buf.subarray(info.dataStart, infoEnd),
    element,
    buf.subarray(infoEnd),
  ]);
}

module.exports = { RecordingStore, recordingMimeType, recordingKind, sanitizeSpeech, patchWebmDuration, EXTENSIONS, UUID_RE };
