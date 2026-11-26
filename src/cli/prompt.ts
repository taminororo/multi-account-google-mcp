import readline from "node:readline";
import { Writable } from "node:stream";

/** 1行入力。対話用の出力は stderr に出す(stdout は MCP サーバーと同じく汚さない方針) */
export async function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await new Promise((resolve) => rl.question(question, (answer) => resolve(answer.trim())));
  } finally {
    rl.close();
  }
}

/** 入力内容を画面に表示しない1行入力(クライアントシークレット用) */
export async function askHidden(question: string): Promise<string> {
  process.stderr.write(question);
  let muted = true;
  const mutedOut = new Writable({
    write(chunk, _enc, cb) {
      if (!muted) process.stderr.write(chunk);
      cb();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output: mutedOut, terminal: true });
  try {
    return await new Promise((resolve) =>
      rl.question("", (answer) => {
        muted = false;
        process.stderr.write("\n");
        resolve(answer.trim());
      }),
    );
  } finally {
    rl.close();
  }
}

export async function confirm(question: string): Promise<boolean> {
  const answer = await ask(`${question} [y/N] `);
  return /^y(es)?$/i.test(answer);
}
