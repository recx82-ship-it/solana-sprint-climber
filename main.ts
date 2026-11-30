// "Climber" — a pump.fun bonding-curve bot for the agent-fun/replay/v2 harness.
//
// Run by the grader as `node /bot/main.ts`. The strategy lives in strategy.ts; the
// SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte in vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
