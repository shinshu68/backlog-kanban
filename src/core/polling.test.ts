import { afterEach, beforeEach, describe, it, mock } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { BacklogDirResolution } from "./backlogDir";
import {
  createPoller,
  decidePollTarget,
  hasPollTargetChanged,
  isWslUncPath,
  resolutionFingerprint,
  snapshotFingerprint,
  takeDirSnapshot,
  takeFilesSnapshot,
  type PollTarget,
} from "./polling";

const unused = async (): Promise<BacklogDirResolution> => {
  throw new Error("置き場所の解決は呼ばれないはず");
};

describe("isWslUncPath", () => {
  it("wsl.localhost と wsl$ の UNC パスは true", () => {
    assert.equal(isWslUncPath("\\\\wsl.localhost\\Ubuntu\\home\\user"), true);
    assert.equal(isWslUncPath("\\\\wsl$\\Ubuntu\\home\\user"), true);
    assert.equal(isWslUncPath("\\\\WSL.LOCALHOST\\Ubuntu"), true);
    assert.equal(isWslUncPath("//wsl.localhost/Ubuntu/home/user"), true);
  });

  it("それ以外のパスは false", () => {
    assert.equal(isWslUncPath("C:\\Users\\user\\backlog-data"), false);
    assert.equal(isWslUncPath("\\\\server\\share"), false);
    assert.equal(isWslUncPath("/home/user/.claude/backlog-data"), false);
  });
});

describe("decidePollTarget", () => {
  const UNC_DIR = "\\\\wsl.localhost\\Ubuntu\\backlog-data";
  const before = new Map([
    ["a.md", "1:10"],
    ["b.md", "2:20"],
  ]);

  it("置き場所が使えなければ、置き場所の解決の結果を確かめる", () => {
    const location: BacklogDirResolution = {
      kind: "unavailable",
      dir: "/no/such/dir",
      message: "フォルダがありません。",
    };

    assert.deepEqual(
      decidePollTarget({ location, triggerPaths: undefined, before: undefined }),
      { kind: "resolution", fingerprint: resolutionFingerprint(location) },
    );
  });

  it("WSL の UNC パスでなければ確かめない", () => {
    assert.equal(
      decidePollTarget({
        location: { kind: "resolved", dir: "/home/user/backlog-data" },
        triggerPaths: ["a.md"],
        before,
      }),
      undefined,
    );
  });

  it("カンバンの表示中は、きっかけのファイルだけを確かめる", () => {
    assert.deepEqual(
      decidePollTarget({
        location: { kind: "resolved", dir: UNC_DIR },
        triggerPaths: ["a.md", "missing.md"],
        before,
      }),
      {
        kind: "files",
        paths: ["a.md", "missing.md"],
        fingerprint: snapshotFingerprint(new Map([["a.md", "1:10"]])),
      },
    );
  });

  it("カンバン以外の画面では、フォルダの全体を確かめる", () => {
    assert.deepEqual(
      decidePollTarget({
        location: { kind: "resolved", dir: UNC_DIR },
        triggerPaths: undefined,
        before,
      }),
      { kind: "dir", dir: UNC_DIR, fingerprint: snapshotFingerprint(before) },
    );
  });
});

describe("hasPollTargetChanged", () => {
  let dir: string;
  const file = (name: string) => path.join(dir, name);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-kanban-"));
    fs.writeFileSync(file("a.md"), "a");
    fs.writeFileSync(file("b.md"), "b");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function filesTarget(...names: string[]): Promise<PollTarget> {
    const paths = names.map(file);
    return {
      kind: "files",
      paths,
      fingerprint: snapshotFingerprint(await takeFilesSnapshot(paths)),
    };
  }

  async function dirTarget(): Promise<PollTarget> {
    return {
      kind: "dir",
      dir,
      fingerprint: snapshotFingerprint(await takeDirSnapshot(dir)),
    };
  }

  /** 更新日時の細かさに左右されないよう、明示的に別の時刻にする */
  function touch(name: string): void {
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(file(name), later, later);
  }

  it("何も変わっていなければ false", async () => {
    assert.equal(await hasPollTargetChanged(await filesTarget("a.md"), unused), false);
    assert.equal(await hasPollTargetChanged(await dirTarget(), unused), false);
  });

  it("確かめるファイルの更新日時が変われば true", async () => {
    const target = await filesTarget("a.md");
    touch("a.md");

    assert.equal(await hasPollTargetChanged(target, unused), true);
  });

  it("更新日時が同じでもサイズが変われば true", async () => {
    const time = new Date(2026, 0, 1);
    fs.utimesSync(file("a.md"), time, time);
    const target = await filesTarget("a.md");
    fs.writeFileSync(file("a.md"), "aaaa");
    fs.utimesSync(file("a.md"), time, time);

    assert.equal(await hasPollTargetChanged(target, unused), true);
  });

  it("確かめるファイルが消えるか、できれば true", async () => {
    const removed = await filesTarget("a.md");
    fs.rmSync(file("a.md"));
    assert.equal(await hasPollTargetChanged(removed, unused), true);

    const created = await filesTarget("new.md");
    fs.writeFileSync(file("new.md"), "n");
    assert.equal(await hasPollTargetChanged(created, unused), true);
  });

  it("確かめるファイル以外が変わっても false", async () => {
    const target = await filesTarget("a.md");
    touch("b.md");

    assert.equal(await hasPollTargetChanged(target, unused), false);
  });

  it("フォルダの .md が増えるか減れば true", async () => {
    const added = await dirTarget();
    fs.writeFileSync(file("c.md"), "c");
    assert.equal(await hasPollTargetChanged(added, unused), true);

    const removed = await dirTarget();
    fs.rmSync(file("c.md"));
    assert.equal(await hasPollTargetChanged(removed, unused), true);
  });

  it("フォルダの .md 以外のファイルが増えても false", async () => {
    const target = await dirTarget();
    fs.writeFileSync(file("note.txt"), "n");

    assert.equal(await hasPollTargetChanged(target, unused), false);
  });

  it("読み込みの前の様子から作った対象は、読み込みの間の変更を拾う", async () => {
    const before = await takeDirSnapshot(dir);
    touch("a.md");
    const target = decidePollTarget({
      location: { kind: "resolved", dir: "\\\\wsl.localhost\\Ubuntu\\x" },
      triggerPaths: [file("a.md")],
      before,
    });

    assert.ok(target);
    assert.equal(await hasPollTargetChanged(target, unused), true);
  });

  it("置き場所の解決の結果が変われば true、同じなら false", async () => {
    const unavailable: BacklogDirResolution = {
      kind: "unavailable",
      dir,
      message: "フォルダがありません。",
    };
    const target: PollTarget = {
      kind: "resolution",
      fingerprint: resolutionFingerprint(unavailable),
    };

    assert.equal(await hasPollTargetChanged(target, async () => unavailable), false);
    assert.equal(
      await hasPollTargetChanged(target, async () => ({ kind: "resolved", dir })),
      true,
    );
  });
});

describe("createPoller", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  /** check の完了後に次の予約が入るまで、マイクロタスクを進める */
  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }
  }

  async function tick(ms: number): Promise<void> {
    mock.timers.tick(ms);
    await settle();
  }

  it("start すると、間隔ごとに繰り返し確かめる", async () => {
    let calls = 0;
    const poller = createPoller(async () => void calls++, 3000);

    poller.start();
    await tick(2999);
    assert.equal(calls, 0);
    await tick(1);
    assert.equal(calls, 1);
    await tick(3000);
    assert.equal(calls, 2);
  });

  it("stop すると確かめなくなる", async () => {
    let calls = 0;
    const poller = createPoller(async () => void calls++, 3000);

    poller.start();
    poller.stop();
    await tick(10_000);

    assert.equal(calls, 0);
  });

  it("checkNow はすぐに確かめて、そこから繰り返す", async () => {
    let calls = 0;
    const poller = createPoller(async () => void calls++, 3000);

    poller.checkNow();
    await settle();
    assert.equal(calls, 1);
    await tick(3000);
    assert.equal(calls, 2);
  });

  it("確かめている途中で stop したら、次を予約しない", async () => {
    let calls = 0;
    let finish: () => void = () => {};
    const poller = createPoller(() => {
      calls++;
      return new Promise<void>((resolve) => (finish = resolve));
    }, 3000);

    poller.checkNow();
    poller.stop();
    finish();
    await settle();
    await tick(10_000);

    assert.equal(calls, 1);
  });

  /** 呼ばれた回数を数え、finish を呼ぶまで終わらない check */
  function pendingCheck() {
    const state = { calls: 0, finish: () => {} };
    const check = () => {
      state.calls++;
      return new Promise<void>((resolve) => (state.finish = resolve));
    };
    return { state, check };
  }

  it("確かめている途中で前に出し直しても重ねず、終わったあとに1回だけ確かめ直す", async () => {
    const { state, check } = pendingCheck();
    const poller = createPoller(check, 3000);

    poller.checkNow();
    poller.stop();
    poller.checkNow();
    poller.stop();
    poller.checkNow();
    await tick(10_000);
    assert.equal(state.calls, 1);

    state.finish();
    await settle();
    assert.equal(state.calls, 2);

    state.finish();
    await settle();
    assert.equal(state.calls, 2);
    await tick(3000);
    assert.equal(state.calls, 3);
  });

  it("確かめている途中で start しても重ねず、終わってから間隔を数える", async () => {
    const { state, check } = pendingCheck();
    const poller = createPoller(check, 3000);

    poller.checkNow();
    poller.stop();
    poller.start();
    await tick(10_000);
    assert.equal(state.calls, 1);

    state.finish();
    await settle();
    await tick(2999);
    assert.equal(state.calls, 1);
    await tick(1);
    assert.equal(state.calls, 2);
  });

  it("確かめるのが失敗しても、繰り返しを続ける", async () => {
    let calls = 0;
    const poller = createPoller(async () => {
      calls++;
      throw new Error("失敗");
    }, 3000);

    poller.start();
    await tick(3000);
    await tick(3000);

    assert.equal(calls, 2);
  });
});
