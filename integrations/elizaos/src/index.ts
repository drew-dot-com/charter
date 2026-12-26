/**
 * The Charter plugin for elizaOS: an agent reads what Charter has on sale for free, and rents or
 * extends a Linux home with USDC on Base through charter-mcp, never past the caps in its own
 * settings. See README.md.
 */
import type { Plugin } from '@elizaos/core';
import { charterActions, EXTEND_HOME, READ_OFFERS, RENT_HOME } from './actions.js';
import { CharterService } from './service.js';

export const charterPlugin: Plugin = {
  name: 'charter',
  description:
    'Rent a Linux home on Charter with USDC on Base: read the offers for free, rent a home (paid), extend it by one hour (paid), inside the caps in the agent\'s settings.',
  packageName: 'charter-elizaos-plugin',
  services: [CharterService],
  actions: [...charterActions],
};

export default charterPlugin;
export { charterActions, EXTEND_HOME, READ_OFFERS, RENT_HOME, extendHomeAction, readDoor, readOffersAction, rentHomeAction, usableHomeOffers } from './actions.js';
export { charterService, CharterService, TOOLS } from './service.js';
export {
  amountMicro,
  CapError,
  CHARTER_MCP_VERSION,
  DEFAULT_COMMAND,
  DEFAULT_PER_ACTION_USDC,
  DEFAULT_PER_DAY_USDC,
  MCP_PER_DAY,
  MCP_PER_HOUR,
  microToUsdc,
  readCaps,
  readCommand,
  SETTING,
  usdcToMicro,
} from './settings.js';
export { CharterMcpClient, parseResult } from './charter.js';
