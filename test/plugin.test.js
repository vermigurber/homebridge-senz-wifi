import test from 'node:test';
import assert from 'node:assert/strict';
import initialize from '../index.js';

test('exports a Homebridge v2 initializer', () => {
  assert.equal(typeof initialize, 'function');
});

test('registers the SenzWifi platform with Homebridge', () => {
  const calls = [];
  initialize({registerPlatform: (...args) => calls.push(args)});
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'SenzWifi');
  assert.equal(typeof calls[0][1], 'function');
});

test('platform accepts config and registers Homebridge lifecycle callbacks', () => {
  let Platform;
  initialize({registerPlatform: (_name, klass) => {Platform = klass;}});
  const hooks = new Map();
  const api = {on: (name, callback) => hooks.set(name, callback)};
  const log = {info() {}, warn() {}, error() {}};
  const platform = new Platform(log, {email:'test@example.invalid', password:'test'}, api);
  assert.equal(typeof platform.fetchState, 'function');
  assert.equal(typeof platform.poll, 'function');
  assert.equal(typeof platform.write, 'function');
  assert.equal(typeof hooks.get('didFinishLaunching'), 'function');
  assert.equal(typeof hooks.get('shutdown'), 'function');
});

function makePlatform() {
  let Platform;
  initialize({registerPlatform: (_name, klass) => {Platform = klass;}});
  return new Platform({info() {}, warn() {}, error() {}}, {
    email: 'account@example.invalid', password: 'synthetic-password'
  }, {on() {}});
}

test('login rejects redirects and uses the fixed HTTPS API origin', async (t) => {
  const platform = makePlatform();
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'https://www.pentairthermalwifi.com/api/authenticate/user');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.cache, 'no-store');
    assert.equal(opts.referrerPolicy, 'no-referrer');
    return {ok: true, status: 200, json: async () => ({SessionId: 'synthetic-session'})};
  });
  await platform.client.login();
});

test('API error content is not returned in thrown error', async (t) => {
  const platform = makePlatform();
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, status: 200, json: async () => ({ErrorCode: 'syntheticSessionSecret'})
  }));
  await assert.rejects(platform.client.login(), err => {
    assert.equal(err.message, 'SENZ API error');
    assert.ok(!err.message.includes('syntheticSessionSecret'));
    return true;
  });
});

test('network errors with sensitive detail are replaced with a generic error', async (t) => {
  const platform = makePlatform();
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('synthetic-session-and-password');
  });
  await assert.rejects(platform.client.login(), {message: 'SENZ network error'});
});
