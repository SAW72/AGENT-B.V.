import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const source = readFileSync(new URL('../src/browserApp.mjs', import.meta.url), 'utf8');
function extract(start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}
describe('Agent BV browser errors and receipt refresh', () => {
  it('shows only actual JSON parse errors as invalid stamp JSON', () => {
    const friendlyError = new Function(extract('function friendlyError', 'function currentProgressStep') + '; return friendlyError;')();
    const message = 'Paste a stamp preimage JSON, or enter a Bot ID and fingerprint from this session.';
    assert.equal(friendlyError(new Error(message)), message);
    assert.equal(friendlyError(new Error('Upstream response is not JSON.')), 'Upstream response is not JSON.');
    const lookup = new Function('els', extract('function preimageFromLookup', 'async function onLookup') + '; return preimageFromLookup;');
    const parse = lookup({ lookupJson: { value: '{not json' } });
    assert.throws(parse, (e) => friendlyError(e) === 'Stamp preimage is not valid JSON.');
  });
  it('refreshes receipt confirmations and finality and stops for a replaced receipt', async () => {
    const state = { lastReceipt: { tx: 'a' } };
    const els = { receiptConfirmations: { textContent: '0' }, receiptFinality: { textContent: 'probabilistic pending' } };
    let calls = 0;
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    const client = { async getFinality() { calls += 1; return { confirmations: 100, label: 'NODE-CLAIMED FINAL' }; } };
    const timer = (fn) => setTimeout(() => { fn(); }, 0);
    const refresh = new Function('state', 'els', 'client', 'setTimeout', extract('let receiptRefreshGeneration', 'async function onAnchor') + '; return refreshReceipt;')(state, els, client, timer);
    refresh('a');
    setTimeout(resolveDone, 30);
    await done;
    assert.equal(els.receiptConfirmations.textContent, '100');
    assert.equal(els.receiptFinality.textContent, 'NODE-CLAIMED FINAL');
    assert.equal(calls, 1);
    state.lastReceipt = { tx: 'b' };
    refresh('b');
    state.lastReceipt = { tx: 'c' };
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 1);
  });
});
