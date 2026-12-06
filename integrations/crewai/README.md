# CrewAI: a crew that fetches pages on a rented Charter machine

`charter_crew.py` is a one-agent crew built on [CrewAI](https://docs.crewai.com/) that fetches web pages on a Linux home rented from [Charter](https://charterhome.dev/agents) and summarizes them. The crew reaches Charter through `charter-mcp`, the MCP server every Charter client uses: CrewAI starts it over stdio and gives the agent four of its tools. Nothing here reads the wallet key or signs anything; `charter-mcp` holds the key, and pays only when a paid tool is called.

```bash
$ python charter_crew.py https://example.com https://www.iana.org/help/example-domains

SUMMARY: example.com is a placeholder domain reserved for documentation ...
The second page did not resolve (ERR_NAME_NOT_RESORVED); nothing was guessed.
leaseId: <32 hex>

paid calls: 1; refused by the budget: 0
```

In one run the agent makes two tool calls:

1. `charter_fetch_pages` with every URL (paid: one interval, the host's hourly price). Charter rents a machine, fetches all of the pages there, and returns their text; one call pays for up to five URLs, a second call pays again.
2. `charter_lease` with the new lease id (free), only if the answer says the job is still running.

It then summarizes each page in at most three sentences and quotes the lease id. The agent, its goal, its expected output and the budget hook are in `charter_crew.py`; the tools and the payments are `charter-mcp`'s.

## Install

Python 3.10 to 3.13 and Node 22 or newer (for `charter-mcp`).

```bash
pip install "crewai[tools]" "crewai-tools[mcp]"
python charter_crew.py https://example.com
```

In your own project, copy `charter_crew.py` next to your code and call `charter_server()`, `fetch_agent()` and `summarize_crew()` from it. The crew starts `charter-mcp` with `npx -y charter-mcp`, so the first run downloads it; set `CHARTER_MCP` to override the command (see below).

The model is whatever `--model` names, a CrewAI (LiteLLM) model string such as `openai/gpt-4o-mini`, `anthropic/claude-sonnet-4-5` or `ollama/llama3.1`; without it CrewAI's own default. That key pays the model, not Charter. The model must support tool calling.

## Fund the wallet

The first run of `charter-mcp` makes a wallet key at `~/.charter/mcp.key` (mode 600). It never leaves the machine, and nothing in this integration ever reads it.

1. Run the example once with `--max-paid-calls 0` (the model still needs its key; nothing is paid): the paid call is refused, and `charter-mcp` prints the wallet address on stderr when it starts (`charter-mcp: connected: door …, wallet 0x…`). Or ask the crew to call `charter_wallet`.
2. Send USDC on Base (chain id 8453, token `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`) to that address. No ETH is needed: Charter's facilitator submits each transfer.
3. Run the example. Each interval costs the host's price (`tickPrice` in `charter_offers`, in micro-USDC); under the default caps below anything dearer than 0.02 USDC an hour is refused.

Until the wallet is funded the free tools work and the paid ones answer with the reason, most often that the wallet holds too little USDC on Base (`charter_wallet` shows the balance). A transfer of USDC the wallet does not hold cannot settle, so it costs nothing.

## Spend caps

Three layers bound what one run can spend, and the first two are on the machine, not in the prompt:

| layer | where | default |
| --- | --- | --- |
| `CHARTER_MAX_USDC_PER_HOUR` | `charter-mcp`: a dearer interval is never signed | `0.02` USDC |
| `CHARTER_MAX_USDC_PER_DAY` | `charter-mcp`: the most one UTC day may cost, counted in `~/.charter/mcp-spend.json` under a lock, so a restart changes nothing | `0.50` USDC |
| `--max-paid-calls` | this crew: a `before_tool_call` hook (`CharterBudget`) refuses a paid call above it before the tool, and any payment, runs; CrewAI tells the model the call was blocked | `1` |

On top of these, the agent is limited to `--max-iter` model turns (5), and its goal tells it to fetch every page in one call. To lower a cap for one run:

```bash
CHARTER_MAX_USDC_PER_DAY=0.05 python charter_crew.py --max-paid-calls 1 https://example.com
```

## Free and paid tools

The agent is offered four of `charter-mcp`'s tools, through CrewAI's static tool filter, and nothing else:

| tool | cost | used for |
| --- | --- | --- |
| `charter_offers` | free | the machines on sale now, with price, size and images |
| `charter_wallet` | free | the wallet address, its USDC balance, the caps, today's spend |
| `charter_fetch_pages` | one interval | fetching up to five URLs on a rented machine and returning their text |
| `charter_lease` | free | the lease's state, time paid for, and output once the job is done |

A free tool never signs anything. A paid tool signs only an `exact` USDC transfer on Base, to the payee Charter's door names at `GET /v1/door`, after the door has answered 402 with that amount; the test below covers the whole path against a door in memory.

CrewAI shows MCP tools to the model under the server's name: with the default command the agent calls `npx_y_charter_mcp_charter_fetch_pages`. `charter_tool_name()` maps such a name back to the Charter tool, which is how the budget hook counts paid calls whatever the command.

## How to stop paying

Nothing here is recurring. A fetch job is paid up to its `paidThrough` time and then stops; no tool renews it on its own, and the process ends after one run.

- **Stop after this run:** do nothing; the lease runs out at `paidThrough`.
- **Fetch nothing more:** pass `--max-paid-calls 0`, which makes every `charter_fetch_pages` call refused, or set the agent's goal to the free tools only.
- **Make paying impossible on this machine:** delete `~/.charter/mcp.key` (keep a copy if the wallet has USDC you want back), or run with `CHARTER_MCP_NO_NEW_KEY=1` and no key file: the free tools work, the paid ones stay off.
- **See what was spent:** ask the crew for `charter_wallet`, or read `~/.charter/mcp-spend.json`.

## Settings

| variable | default | meaning |
| --- | --- | --- |
| `MODEL` | CrewAI's default | `--model`: the model's LiteLLM string; pays the model, never Charter |
| `CHARTER_MCP` | `npx -y charter-mcp` | how to start the server. Use `node --import tsx mcp/src/main.ts` to run the server in this repository |
| `CHARTER_MAX_USDC_PER_HOUR`, `CHARTER_MAX_USDC_PER_DAY` | `0.02`, `0.50` | `charter-mcp`'s caps |
| `CHARTER_MCP_KEY_FILE`, `CHARTER_MCP_SPEND_FILE`, `CHARTER_MCP_NO_NEW_KEY`, `CHARTER_DOOR_URL`, `CHARTER_BASE_RPC` | | `charter-mcp`'s other settings, passed through unchanged |

The server is started with a fresh environment holding only the `CHARTER_*` variables of this process (CrewAI's stdio transport does not inherit the shell's), so a cap set in the shell reaches `charter-mcp`, and nothing else does.

## Test

```bash
python -m unittest integrations/crewai/test_charter_crew.py
```

No network and no payment: the server is `mcp/src/main.ts`, pointed at a door in memory on `127.0.0.1` and at a throwaway wallet key with 0 USDC, and the model is a script that asks for `charter_fetch_pages` and then gives a fixed summary. The tests check that the agent is offered exactly the four tools, that one rent is paid and the page text and lease id reach the model, that a second paid call is refused by the hook before `charter-mcp` is asked and is not counted as paid, that `--max-paid-calls 0` pays nothing, that `charter-mcp`'s own cap refuses a dearer interval with `Nothing was paid`, and that more than five URLs are refused before any server starts.

## License

MIT, like the rest of `integrations/` (see [`../LICENSE`](../LICENSE)).
