# Charter from LangChain / LangGraph

A LangGraph agent that rents compute on [Charter](../../README.md) through
[`charter-mcp`](../../mcp/README.md), loaded with LangChain's MCP adapters
(`langchain-mcp-adapters`). The agent writes no payment code: charter-mcp
holds the wallet, enforces the spend caps and pays the door in USDC on Base
over x402.

The example agent, in one file (`agent.py`):

1. calls `charter_offers` to see the machines for rent and their prices,
2. runs a small NumPy job on a rented machine with `charter_run_python`,
3. reads the result, polling `charter_lease` if the job outlives the wait.

## Install

Needs Python 3.11+ and Node 22 (charter-mcp runs under `npx`).

```sh
pip install -r requirements.txt   # pinned versions
export OPENAI_API_KEY=...         # or edit default_model() in agent.py
python agent.py
```

Any LangChain chat model works — `agent.py` uses `ChatOpenAI`
(`CHARTER_EXAMPLE_MODEL`, default `gpt-4o-mini`); swap `default_model()` for
`ChatAnthropic`, `ChatOllama`, … and the graph is unchanged. The model only
ever sees four tools: `charter_offers`, `charter_run_python`, `charter_lease`
and `charter_wallet`. charter-mcp's home-renting and page-fetching tools are
filtered out.

## Fund the wallet

charter-mcp pays from its own wallet, created on first run (a plain key file;
`CHARTER_MCP_KEY_FILE` changes where). Ask it for the address:

```sh
npx -y charter-mcp@0.9.0 wallet
```

or call the `charter_wallet` tool — both are free and show the address, the
USDC balance on Base, the caps and what has been spent today. Send USDC **on
Base** (chain id 8453) to that address; no ETH is needed. One Python job costs
one interval of the machine that runs it — hosts set their own prices, and
`charter_offers` shows the price before anything is paid. Keep only what the
rent needs in this wallet: the key is a plain file on the machine. Never
commit the key file.

## Spend caps

charter-mcp refuses a paid call that would break a cap, before paying:

| Variable | Meaning | Default |
| --- | --- | --- |
| `CHARTER_MAX_USDC_PER_HOUR` | Most one interval may cost | `0.02` USDC |
| `CHARTER_MAX_USDC_PER_DAY` | Most that may be spent per day (UTC) | `0.50` USDC |

Set them in the environment before starting the agent; `agent.py` passes them
through to the charter-mcp subprocess:

```sh
export CHARTER_MAX_USDC_PER_HOUR=0.02
export CHARTER_MAX_USDC_PER_DAY=0.50
python agent.py
```

Two more settings exist if you need them: `CHARTER_DOOR_URL` points
charter-mcp at another door, and `CHARTER_BASE_RPC` at another Base RPC
endpoint.

## Free and paid tools

| Tool | Cost | What it does |
| --- | --- | --- |
| `charter_offers` | Free | Machines for rent: price per interval, CPU, memory, images, the host's record |
| `charter_wallet` | Free | The payer wallet: address, balance, caps, spent today, how to fund it |
| `charter_lease` | Free | State of a lease this server opened; a finished job's output |
| `charter_run_python` | **Paid** | Run a Python 3 script (≤ 8 KiB, NumPy, no network) once on a rented machine; returns stdout, stderr, exit code |

## Stop paying

Nothing recurs: a Python job is paid for exactly one interval, once. To stop
everything, stop the agent — no lease stays open. Money left in the wallet
stays in the wallet; charter-mcp spends only when a paid tool is called and a
cap allows it. Lower `CHARTER_MAX_USDC_PER_DAY` to the price of one job if the
agent should never run two.

## Test

`test_agent.py` runs the real agent graph against a fake door — a local MCP
server subprocess with canned Charter answers — with a scripted chat model.
No network, no payment, no API key:

```sh
pip install pytest
python -m pytest test_agent.py
```

It checks that the agent calls `charter_offers` before `charter_run_python`,
sends the example's job script unchanged, and reports the job's output and
lease id.

## Real paid run

Not yet recorded. The acceptance evidence for this example is one real run of
`python agent.py` against the live door, showing the lease id and the Base
transaction hash from the `charter_run_python` answer. That needs the
charter-mcp wallet funded with a few cents of USDC on Base (see *Fund the
wallet*); the run itself prints both values, and they belong in this section.
Nothing here is simulated: until the wallet is funded, this section stays
empty rather than inventing a hash.
