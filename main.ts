// SPDX-License-Identifier: MIT
import { runBot } from './vendor/agentfun-bot.ts';
import { makeStrategy } from './strategy.ts';

await runBot(makeStrategy());
