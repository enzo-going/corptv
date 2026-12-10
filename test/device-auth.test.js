const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createDeviceAuth } = require('../src/device-auth');

test('autenticação forte vincula credencial e aparelho e exige HTTPS', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'corptv-device-auth-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const file = path.join(temp, 'keys.json');
  const id = randomUUID();
  const token = randomBytes(32).toString('base64url');
  fs.writeFileSync(file, JSON.stringify({ [id]: createHash('sha256').update(token).digest('hex') }));
  const authenticate = createDeviceAuth(file);
  const request = (device, credential, secure) => ({
    secure,
    get: name => name === 'authorization' ? 'Bearer ' + credential : device,
  });
  assert.equal(authenticate(request(id, token, true)), id);
  assert.equal(authenticate(request(id, token, false)), null);
  assert.equal(authenticate(request(randomUUID(), token, true)), null);
  assert.equal(authenticate(request(id, '', true)), null);
});
