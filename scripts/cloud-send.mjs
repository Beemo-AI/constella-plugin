#!/usr/bin/env node
// Runs in the background of a cloud session, started by cloud-hook.mjs: cloud-send.mjs <folder> <session id>.
// It sends the lines that wait in the folder (lib/cloud-sender.mjs) and ends. It prints nothing.

import { runSender } from './lib/cloud-sender.mjs';
import { cloudSessionId } from './lib/cloud-session.mjs';

process.emitWarning = () => {};

const [dir, sessionId] = process.argv.slice(2);
const leave = () => process.exit(0);
process.on('uncaughtException', leave);
process.on('unhandledRejection', leave);
if (dir && sessionId && sessionId === cloudSessionId(process.env)) runSender({ env: process.env, dir, sessionId }).then(leave, leave);
