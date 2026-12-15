import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBalance, renderGrants, type GrantsData } from './grants.js';

const base = { grantId: 'g1', state: 'approved', name: 'Agent', image: 'charter-home', createdAt: 1_700_000_000_000, leaseId: 'abcd1234', paidHours: 3, renewedByGrantee: false, updatedAt: 1_700_000_000_000 };
const fund = { address: '0x1111111111111111111111111111111111111111', balanceMicro: '12345678', grantsLeft: 4, open: true };
const data = (g: Record<string, unknown>[], f: GrantsData['fund'] = fund): GrantsData => ({ grants: g as GrantsData['grants'], fund: f });

test('renderGrants escapes HTML in name, summary and reason', () => {
  const html = renderGrants(data([{ ...base, name: '<script>x</script>', summary: '"a" & \'b\' <i>', reason: '<img src=x onerror=1>' }]));
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('<i>'));
  assert.ok(html.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert.ok(html.includes('&quot;a&quot; &amp; &#39;b&#39; &lt;i&gt;'));
});

test('renderGrants shows the grantee paying its own hour only when true', () => {
  assert.ok(!renderGrants(data([base])).includes('paid at least one hour with its own money'));
  assert.ok(renderGrants(data([{ ...base, renewedByGrantee: true }])).includes('paid at least one hour with its own money'));
});

test('renderGrants links only https and marks the anchor', () => {
  const ok = renderGrants(data([{ ...base, link: 'https://example.com/a?b=1&c=2' }]));
  assert.ok(ok.includes('href="https://example.com/a?b=1&amp;c=2"'));
  assert.ok(ok.includes('rel="nofollow noopener noreferrer"'));
  for (const bad of ['javascript:alert(1)', 'http://example.com', 'HTTPS://x.com']) {
    assert.ok(!renderGrants(data([{ ...base, link: bad }])).includes('<a href'), bad);
  }
});

test('renderGrants with no fund says it is not open yet', () => {
  assert.ok(renderGrants(data([], null)).includes('not open yet'));
});

test('renderGrants shows the fund open, its address, balance and grants left', () => {
  const html = renderGrants(data([]));
  assert.ok(html.includes('The fund is <strong>open</strong>'));
  assert.ok(html.includes(fund.address));
  assert.ok(html.includes('12.345678 USDC'));
  assert.ok(html.includes('Grants left: <strong>4</strong>'));
});

test('renderGrants shows a closed fund as closed and never its grants left', () => {
  const html = renderGrants(data([], { ...fund, open: false, grantsLeft: 7 }));
  assert.ok(html.includes('The fund is <strong>closed</strong>'));
  assert.ok(html.includes('fund_closed'));
  assert.ok(!html.includes('<strong>7</strong>'));
  assert.ok(html.includes(fund.address), 'the address and balance still show');
  // a block with no open field (an older door) reads as closed
  const { open: _o, ...noOpen } = fund;
  assert.ok(renderGrants(data([], noOpen as GrantsData['fund'])).includes('<strong>closed</strong>'));
});

test('renderGrants treats a fund block without a string address as no report', () => {
  for (const bad of [{ ...fund, address: undefined }, { ...fund, address: 7 }]) {
    const html = renderGrants(data([], bad as unknown as GrantsData['fund']));
    assert.ok(html.includes('not open yet'));
    assert.ok(!html.includes('undefined'));
  }
});

test('renderGrants never shows a homeId', () => {
  const html = renderGrants(data([{ ...base, homeId: 'deadbeefcafe0123' }]));
  assert.ok(!html.includes('deadbeefcafe0123'));
});

test('formatBalance is exact', () => {
  assert.equal(formatBalance('0'), '0.00');
  assert.equal(formatBalance('7000'), '0.007');
  assert.equal(formatBalance('100000000'), '100.00');
  assert.equal(formatBalance('12345678'), '12.345678');
  assert.equal(formatBalance('9007199254740993'), '9007199254.740993');
  assert.equal(formatBalance('junk'), 'unknown');
});

test('renderGrants survives a createdAt no Date can hold, instead of losing the whole list', () => {
  for (const createdAt of [1e20, -1e20]) {
    const html = renderGrants(data([{ ...base, createdAt }, { ...base, grantId: 'g2', name: 'Second' }]));
    assert.ok(html.includes('Agent'), String(createdAt));
    assert.ok(html.includes('Second'), String(createdAt));
    assert.ok(html.includes('2023-11-14'), 'the good row still shows its day');
  }
});
