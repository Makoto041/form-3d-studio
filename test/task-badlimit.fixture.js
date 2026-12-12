// 試験専用: heap_size_limit を、上限より大きい値で偽って知らせる入口（上限が効いていない子の代わり）。
import { serveTasks } from '../server/tasks/serve.js';

const send = process.send.bind(process);
process.send = (msg, ...rest) => send(msg?.ready === true ? { ...msg, heapLimit: 8 * 1024 ** 3 } : msg, ...rest);
serveTasks((name) => (name === 'echo' ? (input) => input : null));
