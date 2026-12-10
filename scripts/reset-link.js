#!/usr/bin/env node
/**
 * Gera um link de uso único para a pessoa criar uma senha nova (vale 24 horas).
 * Uso (na pasta do site): node scripts/reset-link.js <usuario ou email>
 * Na Forge: aba "Commands" do site, com o diretório "current".
 */
const path = require('path');
const { loadDotEnv } = require('../lib/env');
loadDotEnv(path.join(__dirname, '..'));
const { createPool } = require('../lib/db');
const { Store } = require('../lib/store');

(async () => {
  const login = String(process.argv[2] || '').trim().toLowerCase().replace(/^@/, '');
  if (!login) {
    console.error('Uso: node scripts/reset-link.js <usuario ou email>');
    process.exit(1);
  }
  const pool = createPool();
  const store = new Store(pool);
  const user = login.includes('@') ? await store.findUserByEmail(login) : await store.findUserForLogin(login);
  if (!user) { console.error(`Usuário "${login}" não encontrado.`); process.exit(1); }
  const token = await store.createPasswordResetToken(user.id);
  const base = String(process.env.PUBLIC_URL || 'https://uvoz.on-forge.com').replace(/\/+$/, '');
  console.log(`Link para ${user.display_name} (@${user.username}) criar uma senha nova (vale 24 horas, uso único):`);
  console.log(`${base}/#redefinir=${token}`);
  await pool.end();
})().catch((err) => { console.error(err); process.exit(1); });
