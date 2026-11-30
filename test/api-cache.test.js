'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app', 'api.js'), 'utf8');

test('sign-out clears member API cache while retaining public provider configuration', async () => {
  const records = [
    new URL('https://example.test/api/config'),
    new URL('https://example.test/api/me'),
    new URL('https://example.test/api/home'),
  ];
  const deleted = [];
  const cache = {
    async keys() { return records.map((url) => ({ url: url.href })); },
    async delete(request) {
      const url = typeof request === 'string' ? request : request.url;
      deleted.push(new URL(url).pathname);
      return true;
    },
  };
  const sandbox = {
    window: {},
    caches: {
      async keys() { return ['ff-v10']; },
      async open() { return cache; },
    },
    URL,
    fetch: async () => { throw new Error('not used'); },
  };
  sandbox.window.caches = sandbox.caches;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  await sandbox.window.Api.clearSaved();
  assert.deepEqual(deleted.sort(), ['/api/home', '/api/me']);
});