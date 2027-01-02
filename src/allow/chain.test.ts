import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { generatePrivateKey } from 'viem/accounts';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, multicall3Abi, parseAbiParameters, toFunctionSelector, type Hex } from 'viem';
import { baseChain, NotSent } from './chain.js';

const TEST_KEY = generatePrivateKey();
const RECIPIENT = '0x000000000000000000000000000000000000dead';

type RpcHandler = (method: string, params: unknown[]) => { status?: number; result?: unknown; error?: { code: number; message: string } };

async function withMockRpc(
  onSend: RpcHandler,
  run: (rpcUrl: string, methods: string[]) => Promise<void>,
): Promise<void> {
  const methods: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: number; method: string; params?: unknown[] };
      methods.push(body.method);
      const custom = onSend(body.method, body.params ?? []);
      if (custom.status && custom.status !== 200) {
        res.writeHead(custom.status, { 'content-type': 'text/plain' });
        res.end('bad gateway');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (custom.error) {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: custom.error }));
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: custom.result }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const rpcUrl = `http://127.0.0.1:${addr.port}/secret-provider-key`;
  try {
    await run(rpcUrl, methods);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

function defaultPrepare(method: string): { result?: unknown; error?: { code: number; message: string } } {
  switch (method) {
    case 'eth_chainId':
      return { result: '0x2105' };
    case 'eth_getTransactionCount':
      return { result: '0x1' };
    case 'eth_getBlockByNumber':
      return { result: { number: '0x100', baseFeePerGas: '0x3b9aca00', transactions: [] } };
    case 'eth_maxPriorityFeePerGas':
      return { result: '0x3b9aca00' };
    case 'eth_estimateGas':
      return { result: '0x10000' };
    default:
      return { error: { code: -32601, message: `unexpected method: ${method}` } };
  }
}

function assertSingleBroadcastWithoutReceipt(methods: string[]) {
  assert.deepEqual(
    methods.filter((method) => method === 'eth_sendRawTransaction' || method === 'eth_getTransactionReceipt'),
    ['eth_sendRawTransaction'],
  );
}

describe('baseChain.refund sendRawTransaction rejection classification', () => {
  const insufficient = 'not sent: insufficient funds for gas * price + value';
  const rejected = 'not sent: transaction rejected by node';
  for (const [message, expected] of [
    ['insufficient funds for gas * price + value', insufficient],
    ['exceeds transaction sender account balance', insufficient],
    ['insufficient funds for gas * price + value: balance 0, tx cost 21000000000000, overshot 21000000000000', insufficient],
    ['transaction underpriced', rejected],
    ['max fee per gas less than block base fee: node diagnostics', rejected],
    ['fee cap less than block base fee', rejected],
    ['transaction is outdated', rejected],
    ['intrinsic gas too low', rejected],
    ['intrinsic gas too high', rejected],
    ['gas limit reached', rejected],
    ['exceeds block gas limit', rejected],
  ] as const) {
    it(`throws NotSent without node details for ${message}`, async () => {
      await withMockRpc(
        (method) =>
          method === 'eth_sendRawTransaction'
            ? { error: { code: -32000, message } }
            : defaultPrepare(method),
        async (rpcUrl, methods) => {
          const chain = baseChain({ key: TEST_KEY, rpcUrl });
          await assert.rejects(() => chain.refund(RECIPIENT, 10_000n), (err: unknown) => {
            assert(err instanceof NotSent);
            assert.equal(err.message, expected);
            return true;
          });
          assertSingleBroadcastWithoutReceipt(methods);
        },
      );
    });
  }

  for (const [label, message, code = -32000] of [
    ['already known', 'already known'],
    ['already imported despite the rejection code', 'transaction already imported', -32003],
    ['nonce too low', 'nonce too low'],
    ['replacement transaction underpriced', 'replacement transaction underpriced'],
    ['quoted gas rejection', 'gateway timed out checking gas limit reached'],
    ['provider rate limit', 'rate limit exceeded'],
    ['suffix-only insufficient funds', 'tx rejected: insufficient funds for gas * price + value'],
    ['insufficient funds followed by unrelated text', 'insufficient funds for gas * price + value check timed out'],
    ['underpriced followed by unrelated text', 'transaction underpriced check timed out'],
  ] as const) {
    it(`preserves unknown broadcast state (non-NotSent) for ${label}`, async () => {
      await withMockRpc(
        (method) =>
          method === 'eth_sendRawTransaction'
            ? { error: { code, message } }
            : defaultPrepare(method),
        async (rpcUrl, methods) => {
          const chain = baseChain({ key: TEST_KEY, rpcUrl });
          await assert.rejects(
            () => chain.refund(RECIPIENT, 10_000n),
            (err: unknown) => {
              assert(err instanceof Error);
              assert(!(err instanceof NotSent), `expected non-NotSent for ${label}`);
              assert(!err.message.includes('secret-provider-key'));
              return true;
            },
          );
          assertSingleBroadcastWithoutReceipt(methods);
        },
      );
    });
  }

  it('keeps broadcast state unknown and scrubs the URL without resending after HTTP 502', async () => {
    await withMockRpc(
      (method) => (method === 'eth_sendRawTransaction' ? { status: 502 } : defaultPrepare(method)),
      async (rpcUrl, methods) => {
        const chain = baseChain({ key: TEST_KEY, rpcUrl });
        await assert.rejects(
          () => chain.refund(RECIPIENT, 10_000n),
          (err: unknown) => {
            assert(err instanceof Error);
            assert(!(err instanceof NotSent));
            assert(!err.message.includes('secret-provider-key'));
            return true;
          },
        );
        assertSingleBroadcastWithoutReceipt(methods);
      },
    );
  });

  for (const message of ['execution reverted', 'nonce too low']) {
    it(`throws NotSent before broadcast when gas estimation fails with ${message}`, async () => {
      await withMockRpc(
        (method) =>
          method === 'eth_estimateGas'
            ? { error: { code: -32000, message } }
            : defaultPrepare(method),
        async (rpcUrl, methods) => {
          const chain = baseChain({ key: TEST_KEY, rpcUrl });
          await assert.rejects(
            () => chain.refund(RECIPIENT, 10_000n),
            (err: unknown) => err instanceof NotSent,
          );
          assert(methods.includes('eth_estimateGas'));
          assert(!methods.includes('eth_sendRawTransaction'));
          assert(!methods.includes('eth_getTransactionReceipt'));
        },
      );
    });
  }
});

async function refundWithReceiptError(failureAt: 'initial' | 'poll') {
  const hash = `0x${'33'.repeat(32)}`;
  const receiptQueries: unknown[][] = [];
  await withMockRpc(
    (method, params) => {
      switch (method) {
        case 'eth_sendRawTransaction':
          return { result: hash };
        case 'eth_getTransactionReceipt':
          receiptQueries.push(params);
          // viem polls after either a pending receipt or a failed initial lookup.
          if (receiptQueries.length === (failureAt === 'initial' ? 1 : 2)) {
            return { error: { code: -32000, message: 'transaction underpriced' } };
          }
          if (receiptQueries.length === 1) return { result: null };
          return { result: { transactionHash: hash, blockNumber: '0x101', status: '0x1', logs: [] } };
        case 'eth_blockNumber':
          return { result: '0x101' };
        case 'eth_getTransactionByHash':
          return { result: { hash, nonce: '0x1', blockNumber: null } };
        default:
          return defaultPrepare(method);
      }
    },
    async (rpcUrl, methods) => {
      const chain = baseChain({ key: TEST_KEY, rpcUrl });
      const refund = chain.refund(RECIPIENT, 10_000n);
      if (failureAt === 'initial') {
        assert.deepEqual(await refund, { tx: hash });
      } else {
        await assert.rejects(refund, (err: unknown) => err instanceof Error && !(err instanceof NotSent));
      }
      assert.equal(methods.filter((method) => method === 'eth_sendRawTransaction').length, 1);
      assert.deepEqual(receiptQueries, [[hash], [hash]]);
    },
  );
}

it('returns the original hash after a transient initial receipt error', () => refundWithReceiptError('initial'));
it('does not treat a receipt polling error as a rejected broadcast', () => refundWithReceiptError('poll'));

for (const [label, status] of [
  ['success', '0x1'],
  ['revert', '0x0'],
  ['missing status', undefined],
  ['null status', null],
  ['unknown status', '0x2'],
] as const) {
  it(`classifies a broadcast refund receipt with ${label}`, async () => {
    const hash = `0x${'22'.repeat(32)}`;
    const receiptQueries: unknown[][] = [];
    await withMockRpc(
      (method, params) => {
        switch (method) {
          case 'eth_sendRawTransaction':
            return { result: hash };
          case 'eth_getTransactionReceipt':
            receiptQueries.push(params);
            return { result: { transactionHash: hash, blockNumber: '0x100', status, logs: [] } };
          default:
            return defaultPrepare(method);
        }
      },
      async (rpcUrl, methods) => {
        const chain = baseChain({ key: TEST_KEY, rpcUrl });
        const refund = chain.refund(RECIPIENT, 10_000n);
        if (status === '0x1') {
          assert.deepEqual(await refund, { tx: hash });
        } else {
          await assert.rejects(refund, (err: unknown) => {
            assert(err instanceof Error);
            assert.equal(err instanceof NotSent, status === '0x0');
            assert.equal(err.message, `transaction ${hash} ${status === '0x0' ? 'reverted' : 'has unknown receipt status'}`);
            return true;
          });
        }
        assert.deepEqual(
          methods.filter((method) => method === 'eth_sendRawTransaction' || method === 'eth_getTransactionReceipt'),
          ['eth_sendRawTransaction', 'eth_getTransactionReceipt'],
        );
        assert.deepEqual(receiptQueries, [[hash]]);
      },
    );
  });
}

/** A pull whose period, at the block it is mined in, is not the one read before it was sent. `fails`: how often that block cannot be read. */
async function pullAcrossTheChange(fails: number) {
  const hash = `0x${'44'.repeat(32)}`;
  const A = '0x4444444444444444444444444444444444444444';
  const p = { signature: '0xabcdef', chainId: 8453, permission: { account: A, spender: A, token: A, allowance: '5208000', period: 2_592_000, start: 1000, end: 281474976710655, salt: '0x01', extraData: '0x' } };
  const PERIOD_OF = toFunctionSelector('getCurrentPeriod((address,address,address,uint160,uint48,uint48,uint48,uint256,bytes))');
  const IS_VALID = toFunctionSelector('isValid((address,address,address,uint160,uint48,uint48,uint48,uint256,bytes))');
  const period = (start: number, spend: bigint): Hex => encodeAbiParameters(parseAbiParameters('uint48, uint48, uint160'), [start, start + 2_592_000 - 1, spend]);
  const asked: unknown[] = [];
  let out: unknown;
  await withMockRpc(
    (method, params) => {
      if (method === 'eth_sendRawTransaction') return { result: hash };
      if (method === 'eth_getTransactionReceipt') return { result: { transactionHash: hash, blockNumber: '0x101', status: '0x1', logs: [] } };
      if (method !== 'eth_call') return defaultPrepare(method);
      const data = (params[0] as { data: Hex }).data;
      if (data.startsWith(PERIOD_OF)) {
        asked.push(params[1]);
        if (asked.length <= fails) return { error: { code: -32000, message: 'header not found' } };
        return { result: period(1000 + 2_592_000, 168_000n) };
      }
      const calls = decodeFunctionData({ abi: multicall3Abi, data }).args![0] as readonly { callData: Hex }[];
      const answer = (d: Hex): Hex => (d.startsWith(PERIOD_OF) ? period(1000, 0n) : encodeAbiParameters(parseAbiParameters('bool'), [d.startsWith(IS_VALID)]));
      return { result: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: calls.map((c) => ({ success: true, returnData: answer(c.callData) })) }) };
    },
    async (rpcUrl) => {
      out = await baseChain({ key: TEST_KEY, rpcUrl }).pull(p, 168_000n).catch((e: unknown) => e);
    },
  );
  return { out, asked, hash };
}

it('a pull says the period of the block it was mined in, also when that block is there only at the second try', async () => {
  const { out, asked, hash } = await pullAcrossTheChange(1);
  assert.deepEqual(out, { tx: hash, periodEndsAt: (1000 + 2 * 2_592_000) * 1000 });
  assert.deepEqual(asked, ['0x101', '0x101']);
});

it('a pull whose block cannot be read is one without an answer, not one that was never sent', async () => {
  const { out, asked } = await pullAcrossTheChange(99);
  assert(out instanceof Error && !(out instanceof NotSent));
  assert.match(out.message, /mined, but its period could not be read at block 257/);
  assert(!out.message.includes('secret-provider-key'));
  assert.equal(asked.length, 3);
});
