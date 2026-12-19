import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { decodeFunctionData, encodeAbiParameters, parseAbi, parseAbiParameters, toFunctionSelector, type Hex } from 'viem';
import { BASE_USDC } from '../fund/door-client.js';
import type { SignedPermission } from '../door/allowances.js';
import { baseChain } from './chain.js';

const KEY = `0x${'1'.repeat(64)}` as const;
const ACCOUNT = `0x${'a'.repeat(40)}`;
const SPENDER = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';
const MANAGER = '0xf85210b21cc50302f477ba56686d2019dc9b67ad';
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const INVALID_SIGNATURE_SELECTOR = '0x8baa579f';
const SP_TUPLE = '(address,address,address,uint160,uint48,uint48,uint48,uint256,bytes)';
const SEL_GET_PERIOD = toFunctionSelector(`getCurrentPeriod(${SP_TUPLE})`);
const SEL_IS_REVOKED = toFunctionSelector(`isRevoked(${SP_TUPLE})`);
const SEL_IS_VALID = toFunctionSelector(`isValid(${SP_TUPLE})`);
const SEL_APPROVE = toFunctionSelector(`approveWithSignature(${SP_TUPLE},bytes)`);
const MULTICALL3_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) returns (Result[] returnData)',
]);

function makePermission(): SignedPermission {
  const now = Math.floor(Date.now() / 1000);
  return {
    chainId: 8453,
    permission: {
      account: ACCOUNT,
      spender: SPENDER,
      token: BASE_USDC,
      allowance: '500000',
      period: 86400,
      start: now - 60,
      end: now + 86400 * 30,
      salt: '1',
      extraData: '0x',
    },
    signature: '0xdeadbeef',
  };
}

interface MockRpcOpts {
  usdcBalance: bigint;
  isRevoked?: boolean;
  isApprovedOnchain?: boolean;
  periodSpent?: bigint;
  approveRevertData?: Hex;
  spendRevertData?: Hex;
}

async function withMockBaseRpc(
  opts: MockRpcOpts,
  fn: (rpcUrl: string, seen: string[]) => Promise<void>,
): Promise<void> {
  const seen: string[] = [];
  const now = Math.floor(Date.now() / 1000);
  const periodEncoded = encodeAbiParameters(
    parseAbiParameters('(uint48 start, uint48 end, uint160 spend)'),
    [{ start: now - 60, end: now + 86340, spend: opts.periodSpent ?? 0n }],
  );
  const boolEncoded = (v: boolean) => encodeAbiParameters(parseAbiParameters('bool'), [v]);
  const balanceReply = encodeAbiParameters(parseAbiParameters('uint256'), [opts.usdcBalance]);

  const answerInner = (callData: Hex): Hex => {
    const sel = callData.slice(0, 10).toLowerCase();
    if (sel === SEL_GET_PERIOD) return periodEncoded;
    if (sel === SEL_IS_REVOKED) return boolEncoded(opts.isRevoked ?? false);
    if (sel === SEL_IS_VALID) return boolEncoded(opts.isApprovedOnchain ?? false);
    throw new Error(`unexpected inner selector ${sel}`);
  };

  const handleOne = (rpc: { id: unknown; method: string; params?: unknown[] }) => {
    if (rpc.method === 'eth_chainId') return { jsonrpc: '2.0', id: rpc.id, result: '0x2105' };
    if (rpc.method === 'eth_call') {
      const call = (rpc.params?.[0] ?? {}) as { to?: string; data?: Hex };
      const to = (call.to ?? '').toLowerCase();
      const data = (call.data ?? '0x') as Hex;
      const sel = data.slice(0, 10).toLowerCase();
      if (to === MULTICALL3) {
        if (!seen.includes('multicall')) seen.push('multicall');
        const decoded = decodeFunctionData({ abi: MULTICALL3_ABI, data });
        const inner = decoded.args[0] as ReadonlyArray<{ callData: Hex }>;
        const reply = encodeAbiParameters(
          parseAbiParameters('(bool success, bytes returnData)[]'),
          [inner.map((c) => ({ success: true, returnData: answerInner(c.callData) }))],
        );
        return { jsonrpc: '2.0', id: rpc.id, result: reply };
      }
      if (to === BASE_USDC.toLowerCase()) {
        seen.push('balanceOf');
        return { jsonrpc: '2.0', id: rpc.id, result: balanceReply };
      }
      if (to === MANAGER) {
        if (sel === SEL_IS_VALID) {
          seen.push('isValid');
          return { jsonrpc: '2.0', id: rpc.id, result: boolEncoded(opts.isApprovedOnchain ?? false) };
        }
        const isApprove = sel === SEL_APPROVE;
        seen.push(isApprove ? 'approveWithSignature' : 'spend');
        const revert = isApprove ? opts.approveRevertData : opts.spendRevertData;
        if (revert !== undefined) {
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            error: { code: 3, message: 'execution reverted', data: revert },
          };
        }
        return { jsonrpc: '2.0', id: rpc.id, result: boolEncoded(true) };
      }
    }
    return { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: `unexpected ${rpc.method}` } };
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const out = Array.isArray(body) ? body.map(handleOne) : handleOne(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const rpcUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(rpcUrl, seen);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('canPull rejects a forged signature as invalid even when the account holds 0 USDC', async () => {
  await withMockBaseRpc(
    { usdcBalance: 0n, isApprovedOnchain: false, approveRevertData: INVALID_SIGNATURE_SELECTOR },
    async (rpcUrl, seen) => {
      const chain = baseChain({ key: KEY, rpcUrl });
      const r = await chain.canPull(makePermission(), 7_000n);
      assert.deepEqual(r.ok, false);
      assert.equal(!r.ok && r.why, 'invalid', `expected invalid, got ${JSON.stringify(r)} (calls: ${seen.join(',')})`);
      assert.ok(seen.includes('approveWithSignature'), 'must simulate approveWithSignature before short-circuiting on 0 balance');
    },
  );
});

test('canPull reports revoked on a revoked permission even when the account holds 0 USDC', async () => {
  await withMockBaseRpc(
    { usdcBalance: 0n, isRevoked: true, isApprovedOnchain: false },
    async (rpcUrl) => {
      const chain = baseChain({ key: KEY, rpcUrl });
      const r = await chain.canPull(makePermission(), 7_000n);
      assert.deepEqual(r.ok, false);
      assert.equal(!r.ok && r.why, 'revoked', `expected revoked, got ${JSON.stringify(r)}`);
    },
  );
});

test('canPull rejects a forged signature as invalid even when period remainingSpend < micro', async () => {
  await withMockBaseRpc(
    { usdcBalance: 0n, isApprovedOnchain: false, periodSpent: 500_000n, approveRevertData: INVALID_SIGNATURE_SELECTOR },
    async (rpcUrl, seen) => {
      const chain = baseChain({ key: KEY, rpcUrl });
      const r = await chain.canPull(makePermission(), 7_000n);
      assert.deepEqual(r.ok, false);
      assert.equal(!r.ok && r.why, 'invalid', `expected invalid, got ${JSON.stringify(r)} (calls: ${seen.join(',')})`);
      assert.ok(seen.includes('approveWithSignature'));
    },
  );
});

test('canPull reports short when signature is valid on a 0-USDC wallet, and ok when funded', async () => {
  await withMockBaseRpc(
    { usdcBalance: 0n, isApprovedOnchain: false },
    async (rpcUrl, seen) => {
      const chain = baseChain({ key: KEY, rpcUrl });
      const r = await chain.canPull(makePermission(), 7_000n);
      assert.deepEqual(r.ok, false);
      assert.equal(!r.ok && r.why, 'short');
      assert.deepEqual(seen, ['multicall', 'approveWithSignature', 'balanceOf']);
    },
  );

  await withMockBaseRpc(
    { usdcBalance: 100_000n, isApprovedOnchain: true },
    async (rpcUrl, seen) => {
      const chain = baseChain({ key: KEY, rpcUrl });
      const r = await chain.canPull(makePermission(), 7_000n);
      assert.deepEqual(r, { ok: true });
      assert.deepEqual(seen, ['multicall', 'balanceOf', 'spend']);
    },
  );
});
