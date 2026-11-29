import { describe, it } from "node:test";
import * as assert from "node:assert/strict";

import { runCommand } from "./runCommand";

const node = process.execPath;

describe("runCommand", () => {
  it("終了コードと出力を返す", async () => {
    const result = await runCommand(
      node,
      ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"],
      { timeoutMs: 10_000 },
    );

    assert.equal(result.exitCode, 3);
    assert.equal(result.stdout.toString(), "out");
    assert.equal(result.stderr.toString(), "err");
    assert.equal(result.timedOut, false);
    assert.equal(result.spawnError, undefined);
  });

  it("指定した環境変数を、今の環境変数に足して渡す", async () => {
    const result = await runCommand(
      node,
      ["-e", "process.stdout.write(process.env.BK_TEST + ':' + !!(process.env.PATH ?? process.env.Path))"],
      { timeoutMs: 10_000, env: { BK_TEST: "x" } },
    );

    assert.equal(result.stdout.toString(), "x:true");
  });

  it("上限の時間を過ぎたら止めて、timedOut にする", async () => {
    const result = await runCommand(node, ["-e", "setTimeout(() => {}, 60000)"], {
      timeoutMs: 200,
    });

    assert.equal(result.timedOut, true);
    assert.notEqual(result.exitCode, 0);
  });

  it(
    "Windows では、上限の時間を過ぎたら子のプロセスも止める",
    // 子が残る問題は Windows のラッパー経由でだけ起きる
    { skip: process.platform !== "win32" },
    async () => {
      const script = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" }); process.stdout.write(String(c.pid)); setTimeout(() => {}, 60000)`;

      const result = await runCommand(node, ["-e", script], { timeoutMs: 2_000 });
      await new Promise((resolve) => setTimeout(resolve, 1_000));

      const grandchild = Number(result.stdout.toString());
      assert.ok(grandchild > 0);
      assert.throws(() => process.kill(grandchild, 0));
    },
  );

  it("子孫が出力のパイプを持ったまま残っても、上限の時間を過ぎたら返る", async () => {
    const script = `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true }).unref(); process.stdout.write("out")`;
    const startedAt = Date.now();

    const result = await runCommand(node, ["-e", script], { timeoutMs: 2_000 });

    assert.ok(Date.now() - startedAt < 6_000);
    assert.equal(result.timedOut, true);
    assert.equal(result.stdout.toString(), "out");
  });

  it(
    "子が SIGTERM を無視しても、上限の時間を過ぎたら止める",
    // Windows にはシグナルがなく、taskkill /f で止めるため
    { skip: process.platform === "win32" },
    async () => {
      const script = `process.on("SIGTERM", () => {}); setTimeout(() => {}, 10000)`;
      const startedAt = Date.now();

      const result = await runCommand(node, ["-e", script], { timeoutMs: 2_000 });

      assert.ok(Date.now() - startedAt < 6_000);
      assert.equal(result.timedOut, true);
    },
  );

  it("コマンドがなければ、起動できなかった理由を返す", async () => {
    const result = await runCommand("no-such-command-bk", [], { timeoutMs: 10_000 });

    // PATH に読めないフォルダがある環境では ENOENT ではなく EACCES になるため、コード名では確かめない
    assert.match(result.spawnError ?? "", /no-such-command-bk/);
    assert.equal(result.exitCode, null);
    assert.equal(result.timedOut, false);
  });
});
