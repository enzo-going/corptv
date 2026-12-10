const fs = require('fs');
const { createHash, timingSafeEqual } = require('crypto');

const DEVICE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{43,128}$/;

function createDeviceAuth(file) {
  if (!file) return null;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || Array.isArray(data) || typeof data !== 'object') {
    throw new Error('O arquivo de credenciais dos aparelhos deve ser um objeto JSON.');
  }
  const entries = Object.entries(data);
  if (!entries.length || entries.some(([id, hash]) => !DEVICE_ID.test(id) ||
      typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) ||
      new Set(entries.map(([, hash]) => hash)).size !== entries.length) {
    throw new Error('Configure IDs de aparelhos e hashes SHA-256 distintos.');
  }
  const keys = new Map(entries.map(([id, hash]) => [id, Buffer.from(hash, 'hex')]));
  return req => {
    const id = req.get('x-corptv-device');
    const authorization = req.get('authorization') || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const key = keys.get(id);
    if (!req.secure || !key || !TOKEN.test(token)) return null;
    const digest = createHash('sha256').update(token).digest();
    return timingSafeEqual(digest, key) ? id : null;
  };
}

module.exports = { createDeviceAuth, DEVICE_ID, TOKEN };
