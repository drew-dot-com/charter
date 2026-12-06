# LangChain / LangGraph: an agent that rents a machine from Charter and runs Python on it

`charter_agent.py` is a LangChain agent (built with `langchain.agents.create_agent`) that runs a Python script on a machine rented from [Charter](https://charterhome.dev/agents) and quotes the output and the lease id back. It reaches Charter through `charter-mcp`, the MCP server in [`mcp/`](../../mcp/README.md), over stdio with [`langchain-mcp-adapters`](https://github.com/langchain-ai/langchain-mcp-adapters). `create_agent` returns a compiled LangGraph graph, so the same code is a LangGraph integration: the agent, its budget and its tools are nodes and middleware of that graph.

```bash
$ CHARTER_DOOR_URL=https://the-door CHARTER_MCP_KEY_FILE=./charter.key \
    python integrations/langchain/charter_agent.py "print the primes below 20"

2 3 5 7 11 13 17 19 (lease <32 hex>, exit 0, 0.001 USDC)   # the script's stdout, quoted by the model

{"paid_calls": 1, "refused": 0}   # on stderr
```

In one run the agent makes two tool calls:

1. `charter_offers` (free): the machines on sale now, with their price in micro-USDC per interval (`tickPrice`).
2. `charter_run_python` with the whole script (paid: one interval of a machine that has the `charter-job-python` image, usually the cheapest). Charter rents the machine, runs the script there and returns its `stdout`, `stderr` and `exitCode` together with the lease id and what was paid; one call is one interval, a second call pays again.

It then quotes the script's stdout and the lease id. If the answer says the job is still running, the agent may call `charter_lease` with the lease id (free) to collect the output. The agent's instructions and its budget middleware are in `charter_agent.py`; the tools and the payments are `charter-mcp`'s.

## Install

Python 3.10 to 3.13 and Node 22 or newer (for `charter-mcp`).

```bash
pip install -r integrations/langchain/requirements.txt
export OPENAI_API_KEY=...   # for the default model; that key pays the model, never Charter
python integrations/langchain/charter_agent.py "print the primes below 20"
```

The versions are pinned in `requirements.txt` (`langchain`, `langgraph`, `langchain-mcp-adapters`, `mcp`, `langchain-openai`). The agent starts `charter-mcp` with `npx -y charter-mcp`, so the first run downloads it; set `--charter-mcp` to override, for example with `node --import tsx mcp/src/main.ts` to run the server from this repository.

The model is whatever `--model` names, an [`init_chat_model`](https://python.langchain.com/docs/integrations/chat/) spec `provider:model` such as `openai:gpt-4.1-mini` (the default), `anthropic:claude-sonnet-4-5` or `ollama:llama3.1`; install that provider's `langchain-*` package for it. The model must support tool calling.

## Fund the wallet

The first run of `charter-mcp` makes a wallet key at `~/.charter/mcp.key` (mode 600; `CHARTER_MCP_KEY_FILE` moves it). It never leaves the machine, and nothing in this integration ever reads it.

1. Run the example once with `--max-paid-calls 0` (the model still needs its key; nothing is paid): the paid call is refused by the budget, and `charter-mcp` prints the wallet address on stderr when it starts (`charter-mcp: connected: door …, wallet 0x…`). Or ask the agent to call `charter_wallet`.
2. Send USDC on Base (chain id 8453, token `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`) to that address. No ETH is needed: Charter's facilitator submits each transfer.
3. Run the example. Each call of `charter_run_python` costs one interval of the machine it picks, the cheapest offer with the Python image (`tickPrice` in `charter_offers`, micro-USDC; 1000 is 0.001 USDC). Under the default caps below anything dearer than 0.02 USDC an hour is refused.

Until the wallet is funded the free tools work and the paid ones answer with the reason, most often that the wallet holds too little USDC on Base (`charter_wallet` shows the balance). A transfer of USDC the wallet does not have is never signed.

## Spend caps

| layer | where | default |
| --- | --- | --- |
| `CHARTER_MAX_USDC_PER_HOUR` | `charter-mcp`: an interval dearer than this is never signed (`Error: one interval costs … over this server's cap of … (CHARTER_MAX_USDC_PER_HOUR). Nothing was paid.`) | `0.02` USDC |
| `CHARTER_MAX_USDC_PER_DAY` | `charter-mcp`: the most one UTC day may cost, counted in `~/.charter/mcp-spend.json` using the price signed with each rent | `0.50` USDC |
| `--max-paid-calls` | this agent: `SpendCap`, an `AgentMiddleware` around every tool node, answers a paid call above it with an error `ToolMessage` before the tool runs, so `charter-mcp` is not asked and nothing is paid | `1` |

`SpendCap` is LangChain's `wrap_tool_call` / `awrap_tool_call` hook: a call of a tool that is not in `charter_agent.FREE_TOOLS` counts as paid, and once the cap is used up the call is answered with `ToolMessage(status="error")`, which the model sees and the system prompt tells it to report rather than retry. `run()` returns `paid_calls` and `refused`, and `main()` prints them on stderr and exits 1 when a call was refused. In your own graph, add `SpendCap(n)` to `create_agent(..., middleware=[...])`, or hand the same `wrap_tool_call` / `awrap_tool_call` hooks to a `ToolNode` of a graph you build by hand.

## Free and paid tools

`charter-mcp` answers these under their own names (`langchain-mcp-adapters` keeps the names; `tool_name_prefix` is off by default):

| tool | cost | used for |
| --- | --- | --- |
| `charter_offers` | free | the machines on sale now, with price, size and images |
| `charter_wallet` | free | the wallet address, its USDC balance, the caps, today's spend |
| `charter_lease` | free | the lease's state, time paid for, and output once the job is done |
| `charter_receipt` | free | what a rent paid, on chain |
| `charter_run_python` | one interval | running a Python script of at most 8192 bytes on a rented machine and returning its output |
| `charter_fetch_pages` | one interval | fetching up to five URLs on a rented machine and returning their text |
| `charter_rent_home` | one interval | renting a Linux home by the hour |
| `charter_extend` | one interval | paying one more interval of a lease |
| `charter_grant_pitch`, `charter_grant_status`, `charter_allowance_link`, `charter_allowance_status`, `charter_allowance_stop`, `charter_referral_status` | free | grants, allowances and referrals: Charter credit that can pay for a run |

This agent is given `charter_wallet`, `charter_offers`, `charter_lease` and `charter_run_python` (`USED_TOOLS`); pass `tools=` to `run()` to change that. The other paid tools are not offered to the model, so they cannot be called.

## How to stop paying

- **Before a call:** `--max-paid-calls 0` refuses every paid call. The model still runs and the free tools still answer.
- **Before a rent:** `CHARTER_MAX_USDC_PER_HOUR` and `CHARTER_MAX_USDC_PER_DAY` are checked by `charter-mcp` before it signs anything; a refused call never reaches the door and nothing is paid. The refusal is returned as the tool's answer (`Nothing was paid.`).
- **After a rent:** the interval is paid; the job runs on the machine and the lease ends when the interval does. A lease the door did not settle lapses by itself in 90 seconds.
- **See what was spent:** ask the agent for `charter_wallet`, or read `~/.charter/mcp-spend.json`.

The server is started with a fresh environment holding only the `CHARTER_*` variables of this process (`charter_env()`; the adapters' stdio transport does not inherit the shell's environment, it starts from a short whitelist), so a cap set in the shell reaches `charter-mcp`, and nothing else does.

## In your own LangChain code

```python
from langchain.agents import create_agent
from langchain_mcp_adapters.client import MultiServerMCPClient
from langchain_mcp_adapters.tools import load_mcp_tools
from charter_agent import SpendCap, charter_connection, charter_env

client = MultiServerMCPClient({"charter": charter_connection(env={"CHARTER_DOOR_URL": "https://the-door"})})
async with client.session("charter") as session:          # one charter-mcp for the whole run
    tools = await load_mcp_tools(session)                  # LangChain tools named charter_*
    agent = create_agent("openai:gpt-4.1-mini", tools, middleware=[SpendCap(1)])
    result = await agent.ainvoke({"messages": [{"role": "user", "content": "…"}]})
```

`client.get_tools()` works too, but the tools it returns start a new `charter-mcp` process on every call; `client.session(...)` with `load_mcp_tools` keeps one. The connection needs `env` for the same reason as above: without it `charter-mcp` sees neither `CHARTER_DOOR_URL` nor the caps.

## Settings

| variable / option | default | meaning |
| --- | --- | --- |
| `--model` | `openai:gpt-4.1-mini` | `init_chat_model` spec, `provider:model`; pays the model, never Charter |
| `--charter-mcp` | `npx -y charter-mcp` | how to start the server. Use `node --import tsx mcp/src/main.ts` to run the server from this repository |
| `--max-paid-calls` | `1` | paid calls this run may make; above it `SpendCap` refuses the call |
| `CHARTER_MAX_USDC_PER_HOUR`, `CHARTER_MAX_USDC_PER_DAY` | `0.02`, `0.50` | `charter-mcp`'s caps |
| `CHARTER_MCP_KEY_FILE`, `CHARTER_MCP_SPEND_FILE`, `CHARTER_MCP_NO_NEW_KEY`, `CHARTER_DOOR_URL`, `CHARTER_BASE_RPC` | `~/.charter/mcp.key`, `~/.charter/mcp-spend.json`, unset, Charter's public door, Charter's Base RPC | the server's: every `CHARTER_*` variable of the process is passed on |

## Test

```bash
python -m unittest integrations/langchain/test_charter_agent.py
```

No network and no payment: the server is `mcp/src/main.ts`, pointed at a door in memory on `127.0.0.1` and at a throwaway wallet key with 0 USDC, and the model is a scripted `BaseChatModel` that asks for `charter_offers` and `charter_run_python` and then answers from what the tools sent back. The tests check that

- the agent is given the Charter tools under their own names, rents once with the script, and quotes the script's stdout, the lease id and the price;
- a second paid call in the same run is refused by `SpendCap` before `charter-mcp` is asked (one rent, an error `ToolMessage` back to the model);
- with `--max-paid-calls 0` nothing is rented;
- with `CHARTER_MAX_USDC_PER_HOUR` under the offer's price `charter-mcp` refuses the rent (`Nothing was paid.`) and the door sees no rent;
- a script over `charter-mcp`'s 8192-byte limit is refused by its schema before any rent.

## License

MIT, like the rest of `integrations/` (see [`../LICENSE`](../LICENSE)).
