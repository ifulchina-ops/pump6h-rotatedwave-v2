// SPDX-License-Identifier: MIT
import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy } from './strategy.ts';

runBot(createStrategy());
