#!/usr/bin/env node
// The `sess` executable: `sess verify <file>` (see ./verify.ts) and `sess answer <link>` (see
// ./answer.ts, Sess Decision 0022 car d).
import { runAnswer } from './answer.js';
import { runCli } from './verify.js';

const argv = process.argv.slice(2);
const io = {
  stdout: (text: string) => process.stdout.write(text),
  stderr: (text: string) => process.stderr.write(text),
};
process.exitCode =
  argv[0] === 'answer'
    ? await runAnswer(argv.slice(1), {
        ...io,
        stdin: async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
          return Buffer.concat(chunks).toString('utf8');
        },
      })
    : await runCli(argv, io);
