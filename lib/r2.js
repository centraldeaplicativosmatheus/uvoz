/**
 * Cliente mínimo do Cloudflare R2 (API compatível com S3, assinatura AWS SigV4), sem dependências.
 * Usado para guardar os vídeos das gravações fora do MySQL.
 *
 * Configuração (.env): R2_ENDPOINT (https://<conta>.r2.cloudflarestorage.com), R2_BUCKET, R2_ACCESS_KEY_ID e
 * R2_SECRET_ACCESS_KEY. Sem elas, R2.fromEnv() devolve null e os vídeos ficam no banco.
 */
const crypto = require('crypto');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
// Codificação exigida pela assinatura (RFC 3986): encodeURIComponent deixa ! ' ( ) * sem codificar.
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const xmlEscape = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

class R2 {
  constructor({ endpoint, bucket, accessKeyId, secretAccessKey, region = 'auto' }) {
    this.endpoint = new URL(endpoint);
    this.bucket = bucket;
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.region = region;
  }

  static fromEnv(env = process.env) {
    const { R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = env;
    if (!R2_ENDPOINT || !R2_BUCKET || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) return null;
    return new R2({
      endpoint: R2_ENDPOINT, bucket: R2_BUCKET, accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY,
    });
  }

  /** Caminho no formato "/bucket/chave", cada parte codificada (as barras da chave ficam). */
  path(key) {
    const base = this.endpoint.pathname.replace(/\/+$/, '');
    return `${base}/${rfc3986(this.bucket)}/${key.split('/').map(rfc3986).join('/')}`;
  }

  scope(date) {
    return `${date}/${this.region}/s3/aws4_request`;
  }

  signature(date, stringToSign) {
    const kDate = hmac(`AWS4${this.secretAccessKey}`, date);
    const kSigning = hmac(hmac(hmac(kDate, this.region), 's3'), 'aws4_request');
    return crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  }

  static stamp(now = new Date()) {
    const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    return { amzDate, date: amzDate.slice(0, 8) };
  }

  static canonicalQuery(query) {
    return Object.keys(query).sort().map((k) => `${rfc3986(k)}=${rfc3986(String(query[k]))}`).join('&');
  }

  /** Requisição assinada; lança erro se a resposta não for 2xx (exceto os status em "allow"). */
  async request(method, key, { query = {}, headers = {}, body = null, allow = [] } = {}) {
    const { amzDate, date } = R2.stamp();
    const payloadHash = sha256(body || '');
    const path = this.path(key);
    const canonicalQuery = R2.canonicalQuery(query);
    const host = this.endpoint.host;
    const canonicalRequest = [
      method, path, canonicalQuery,
      `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`,
      'host;x-amz-content-sha256;x-amz-date', payloadHash,
    ].join('\n');
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, this.scope(date), sha256(canonicalRequest)].join('\n');
    const authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${this.scope(date)}, `
      + `SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${this.signature(date, stringToSign)}`;
    const url = `${this.endpoint.protocol}//${host}${path}${canonicalQuery ? `?${canonicalQuery}` : ''}`;
    const res = await fetch(url, {
      method,
      body,
      headers: { ...headers, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate, Authorization: authorization },
    });
    if (!res.ok && !allow.includes(res.status)) {
      const text = await res.text().catch(() => '');
      throw new Error(`R2 ${method} ${key}: HTTP ${res.status} ${text.slice(0, 300)}`);
    }
    return res;
  }

  async put(key, body, contentType) {
    await this.request('PUT', key, { body, headers: { 'Content-Type': contentType } });
  }

  async exists(key) {
    return (await this.request('HEAD', key, { allow: [404] })).status === 200;
  }

  async delete(key) {
    await this.request('DELETE', key, { allow: [404] });
  }

  /** Envio em partes (todas com 5 MB ou mais, menos a última). Devolve o UploadId. */
  async createMultipart(key, contentType) {
    const res = await this.request('POST', key, { query: { uploads: '' }, headers: { 'Content-Type': contentType } });
    const uploadId = (/<UploadId>([^<]+)<\/UploadId>/.exec(await res.text()) || [])[1];
    if (!uploadId) throw new Error(`R2 POST ${key}?uploads: resposta sem UploadId`);
    return uploadId;
  }

  /** Envia (ou reenvia, trocando) a parte "partNumber". Devolve o ETag dela. */
  async uploadPart(key, uploadId, partNumber, body) {
    const res = await this.request('PUT', key, { query: { partNumber, uploadId }, body });
    const etag = res.headers.get('etag');
    if (!etag) throw new Error(`R2 PUT ${key} parte ${partNumber}: resposta sem ETag`);
    return etag;
  }

  async completeMultipart(key, uploadId, parts) {
    const xml = `<CompleteMultipartUpload>${parts
      .map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${xmlEscape(p.etag)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
    const res = await this.request('POST', key, { query: { uploadId }, body: Buffer.from(xml), headers: { 'Content-Type': 'application/xml' } });
    // O S3 pode responder 200 com um erro no corpo.
    const text = await res.text();
    if (/<Error>/.test(text)) throw new Error(`R2 completar ${key}: ${text.slice(0, 300)}`);
  }

  async abortMultipart(key, uploadId) {
    await this.request('DELETE', key, { query: { uploadId }, allow: [404] });
  }

  /**
   * Link temporário para baixar/tocar direto do R2 (aceita Range). "disposition" e "contentType" viram os
   * cabeçalhos da resposta (nome do arquivo no download).
   */
  presignGet(key, { expiresIn = 3600, disposition, contentType } = {}) {
    const { amzDate, date } = R2.stamp();
    const query = {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${this.accessKeyId}/${this.scope(date)}`,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': String(expiresIn),
      'X-Amz-SignedHeaders': 'host',
    };
    if (disposition) query['response-content-disposition'] = disposition;
    if (contentType) query['response-content-type'] = contentType;
    const path = this.path(key);
    const canonicalQuery = R2.canonicalQuery(query);
    const host = this.endpoint.host;
    const canonicalRequest = ['GET', path, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, this.scope(date), sha256(canonicalRequest)].join('\n');
    return `${this.endpoint.protocol}//${host}${path}?${canonicalQuery}&X-Amz-Signature=${this.signature(date, stringToSign)}`;
  }
}

module.exports = { R2 };
