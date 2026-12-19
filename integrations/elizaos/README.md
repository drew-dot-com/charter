# Charter for elizaOS

An elizaOS plugin ([MIT](../LICENSE)) with three actions. An agent reads what Charter has on
sale for free, rents a Linux home (paid, one interval), and extends it by one hour (paid):

| Action | Costs | What it does |
| --- | --- | --- |
| `READ_CHARTER_OFFERS` | nothing | The machines on sale and each host's price per interval, plus what this agent may spend and has spent today. |
| `RENT_CHARTER_HOME` | one interval | Opens a home with the operator's SSH public keys and pays its first hour in USDC on Base. Returns the lease id, the Base transaction, the time paid through and, once the host opens it, the SSH command. |
| `EXTEND_CHARTER_HOME` | one interval | Pays the next hour of a lease the rent returned. Returns the Base transaction and the time paid through. |

The price of an interval is set by each host (`READ_CHARTER_OFFERS` shows it; 0.012 USDC an
hour when this was written). A run of the three actions pays two intervals.

## How it pays: through `charter-mcp`, not its own x402 client

The plugin does not talk to the door and does not hold a key. It starts
[`charter-mcp`](../../mcp/) (this repository's MCP server, published on npm) over stdio, with
the agent's two caps in its environment, and calls its tools (`charter_offers`,
`charter_rent_home`, `charter_lease`, `charter_extend`). That is the better choice here because
everything that can go wrong with money is already written and tested once, in `charter-mcp`:
it keeps the wallet key (the plugin never opens it), signs only `exact` USDC on Base to the
payee the door itself names, refuses a price over its cap before signing, keeps the day's spend
on disk so a restart does not reset it, releases a reservation when nothing was signed, and
reads the door's refusals (busy, payer blocked, a payment turned down). An x402 client of our
own would re-implement all of that inside the plugin, with nothing checking it against Base
mainnet. The plugin adds what `charter-mcp` cannot know: the agent's own settings.

## Install

You need Node 24 or newer (elizaOS 2's requirement) and `charter-mcp`, which the plugin runs
with `npx -y charter-mcp@0.11.1` by default.

From a checkout of this repository:

```bash
cd integrations/elizaos
npm ci            # @elizaos/core 2.0.5 and the rest, for the build and the tests
npm run build     # dist/index.js
```

Then add the plugin to the runtime, the way the agent's other plugins are added: import
`dist/index.js` (the default export is the `Plugin`) and list it among the runtime's plugins
(`new AgentRuntime({ character, plugins: [charterPlugin, ...] })`, or the character's plugin
list in the elizaOS project). The plugin's own tests and `src/run.ts` do exactly that.

## Fund the wallet

`charter-mcp` holds its own Base wallet key and pays in USDC on Base. Ask it for the address
(free):

```bash
npx -y charter-mcp@0.11.1 wallet
```

Send USDC on Base to that address. No ETH is needed. Keep only what the agent may spend in
that wallet: its key is a plain file on the machine (`~/.charter/mcp.key` unless
`CHARTER_MCP_KEY_FILE` names another). Charter hosts are run by independent operators, and a
home's operator can read its disk; send secrets to the home with `scp`, not through Charter.

## The caps

Read from the agent's settings (`runtime.getSetting`, so the character's settings or the
environment), checked before anything that could pay, and handed to `charter-mcp` as its own
`CHARTER_MAX_USDC_PER_HOUR` and `CHARTER_MAX_USDC_PER_DAY` so it checks them again when it
signs:

| Setting | Default | Meaning |
| --- | --- | --- |
| `CHARTER_MAX_USDC_PER_ACTION` | `0.02` | The most one paid action may cost: one interval for a rent, one for an extend. `0` turns the paid actions off. |
| `CHARTER_MAX_USDC_PER_DAY` | `0.5` | The most every paid action together may cost in one UTC day, counting what `charter-mcp` has already spent today. |
| `CHARTER_MCP_COMMAND` | `npx -y charter-mcp@0.11.1` | The command that runs `charter-mcp` over stdio. |
| `CHARTER_MCP_KEY_FILE`, `CHARTER_MCP_SPEND_FILE`, `CHARTER_MCP_NO_NEW_KEY`, `CHARTER_DOOR_URL`, `CHARTER_BASE_RPC` | `charter-mcp`'s own | Passed to `charter-mcp` when set; nothing else from the agent's environment reaches it. |

A paid action refuses, and sends nothing that could pay, when the cheapest machine that can
open the home costs more than the per-action cap, or when that price would take the day past
the day cap. A value that is not a plain USDC amount refuses the same way (it never falls back
to the default). An extend pays the lease's own open-time price, which only `charter-mcp`
knows; it refuses before signing when that price is over the cap.

The rent needs the operator's SSH **public** key lines (1 to 8; the contents of the `.pub`
files). A private key pasted in their place is refused unread. The same keys open the same
disk again later.

## Run

In an agent that chats, the model picks the actions from their descriptions: "what does a
Charter home cost?", "rent me one with this key", "extend it an hour". For a run on the record,
`src/run.ts` is an elizaOS agent (`@elizaos/core`'s `AgentRuntime` with this plugin) that runs
the three actions in that order without a model and prints the lease id and the Base
transactions:

> This spends real USDC from the `charter-mcp` wallet.

```bash
node --import tsx src/run.ts --keys ~/.ssh/charter_home.pub
```

`--image charter-hermes` rents the image with Hermes Agent preinstalled; `--no-extend` stops
after the rent. Two intervals cost 2 × the host's price.

## Stop paying

- Set `CHARTER_MAX_USDC_PER_ACTION` to `0` (or remove the plugin, or stop the agent): the
  paid actions refuse from then on, before anything is sent.
- A home stops at its `paidThrough` time when nobody extends it, then closes; its disk and
  port are kept for 7 days and the same SSH keys open it again.
- Stopping the agent cannot undo a payment that has already settled, and Charter refunds
  nothing. If the agent stops while a paid action is in flight, read the lease and the wallet
  (`npx -y charter-mcp@0.11.1 wallet`) before assuming nothing was charged.

## Tests

```bash
npm test
```

No network beyond 127.0.0.1 and no payment. The tests run the plugin through the real
`charter-mcp` (built from `mcp/` next door, with a throwaway key it makes itself in a
temporary directory) against a fake door: one HTTP server on 127.0.0.1 that answers the five
requests `charter-mcp` makes, with x402's own shape (a 402 naming the price, then a 200 once a
signed payment header arrives). It verifies nothing and settles nothing, and records every
request, so a test can show that a refusal came before any request that could pay. They fix
the free read, the rent and the extend inside the caps (what was signed, to whom, and what
came back), the per-action and per-day refusals, a cap of 0, a cap that is not an amount, a
private key pasted as a key, a payment the door turns down, a lease that is over, and a
`charter-mcp` that was not started with the agent's caps. One test puts the plugin in a real
elizaOS runtime (`AgentRuntime` with an in-memory database): the runtime registers the plugin,
starts its service, reads the caps from the character's settings, and runs the three actions.

## License

MIT. See [`../LICENSE`](../LICENSE).
