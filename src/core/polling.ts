import { readdir, stat } from "node:fs/promises";
import * as path from "node:path";

import type { BacklogDirResolution } from "./backlogDir";

/** パスごとの「更新日時:サイズ」。ないファイルは含めない */
export type FileSnapshot = ReadonlyMap<string, string>;

/**
 * 一定間隔の確認で、前回と比べるもの。
 * - resolution: 置き場所を解決し直した結果 (置き場所が見つからない画面)
 * - files: 決まったファイルの更新日時・サイズ (カンバンの表示中)
 * - dir: フォルダの .md の一覧と、各ファイルの更新日時・サイズ (それ以外の画面)
 */
export type PollTarget =
  | { kind: "resolution"; fingerprint: string }
  | { kind: "files"; paths: readonly string[]; fingerprint: string }
  | { kind: "dir"; dir: string; fingerprint: string };

/**
 * パスが WSL 側のフォルダを指す UNC パス (`\\wsl.localhost\...` か `\\wsl$\...`) なら true を返す。
 * Windows 側のファイル監視はこのパスの変更を受け取らないため、一定間隔で確かめる。
 */
export function isWslUncPath(p: string): boolean {
  return /^\\\\wsl(\.localhost|\$)\\/i.test(p.replace(/\//g, "\\"));
}

/**
 * 読み込みのあとに、一定間隔で確かめる対象を決める。確かめなくてよい (ファイル監視で足りる) ときは undefined を返す。
 * before は読み込みの前に取ったフォルダの様子で、読み込みの間の変更を次の確認で拾うために、これを比べる元にする。
 */
export function decidePollTarget(params: {
  location: BacklogDirResolution;
  /** カンバンの表示中に、変わったら読み直すファイルのパス。カンバン以外の画面では undefined */
  triggerPaths: readonly string[] | undefined;
  before: FileSnapshot | undefined;
}): PollTarget | undefined {
  const { location, triggerPaths, before } = params;
  if (location.kind === "unavailable") {
    return { kind: "resolution", fingerprint: resolutionFingerprint(location) };
  }
  if (!isWslUncPath(location.dir) || before === undefined) {
    return undefined;
  }
  if (triggerPaths !== undefined) {
    return {
      kind: "files",
      paths: triggerPaths,
      fingerprint: snapshotFingerprint(pickPaths(before, triggerPaths)),
    };
  }
  return {
    kind: "dir",
    dir: location.dir,
    fingerprint: snapshotFingerprint(before),
  };
}

/**
 * 確かめる対象が、前回から変わったら true を返す。
 */
export async function hasPollTargetChanged(
  target: PollTarget,
  resolve: () => Promise<BacklogDirResolution>,
): Promise<boolean> {
  switch (target.kind) {
    case "resolution":
      return resolutionFingerprint(await resolve()) !== target.fingerprint;
    case "files":
      return (
        snapshotFingerprint(await takeFilesSnapshot(target.paths)) !==
        target.fingerprint
      );
    case "dir":
      return (
        snapshotFingerprint(await takeDirSnapshot(target.dir)) !==
        target.fingerprint
      );
  }
}

export interface Poller {
  /** intervalMs 後から、繰り返し確かめる。すでに動いていれば待ち直す */
  start(): void;
  /** すぐに確かめて、そこから繰り返す。確かめている途中なら、終わったあとにもう一度確かめる */
  checkNow(): void;
  /** 繰り返しをやめる。確かめている途中の check は止まらない */
  stop(): void;
}

/**
 * check を intervalMs ごとに繰り返す。前の check が終わってから次を待ち始め、遅くても check は重ならない。
 * check が reject しても繰り返しは続ける。
 */
export function createPoller(
  check: () => Promise<void>,
  intervalMs: number,
): Poller {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let running = false;
  /** 確かめている途中で、すぐに確かめるよう頼まれた */
  let immediateRequested = false;

  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const schedule = () => {
    clear();
    timer = setTimeout(run, intervalMs);
  };
  const run = async () => {
    // stop しても途中の check は止まらないため、終わるまでは次を始めない
    if (running) {
      return;
    }
    running = true;
    try {
      await check();
    } catch {
      // 一時的に読めないことがあるため、次の回でもう一度確かめる
    }
    running = false;
    if (!active) {
      return;
    }
    if (immediateRequested) {
      immediateRequested = false;
      void run();
    } else {
      schedule();
    }
  };

  return {
    start() {
      active = true;
      immediateRequested = false;
      // 途中の check があれば、終わったあとに予約される
      if (!running) {
        schedule();
      }
    },
    checkNow() {
      active = true;
      clear();
      if (running) {
        immediateRequested = true;
      } else {
        void run();
      }
    },
    stop() {
      active = false;
      immediateRequested = false;
      clear();
    },
  };
}

/**
 * 置き場所を解決した結果を、比べられる文字列にする。
 */
export function resolutionFingerprint(location: BacklogDirResolution): string {
  return location.kind === "resolved"
    ? `resolved:${location.dir}`
    : `unavailable:${location.dir ?? ""}:${location.message}`;
}

/**
 * ファイルの様子を、パスの順にそろえて比べられる文字列にする。
 */
export function snapshotFingerprint(snapshot: FileSnapshot): string {
  return JSON.stringify(
    [...snapshot].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/**
 * フォルダ直下の .md のファイルの更新日時とサイズを取る。フォルダが読めなければ空にする。
 */
export async function takeDirSnapshot(dir: string): Promise<FileSnapshot> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return new Map();
  }
  return takeFilesSnapshot(
    entries
      .filter((entry) => entry.endsWith(".md"))
      .map((entry) => path.join(dir, entry)),
  );
}

/**
 * ファイルごとの更新日時とサイズを取る。ないファイルやフォルダは含めない。
 */
export async function takeFilesSnapshot(
  paths: readonly string[],
): Promise<FileSnapshot> {
  const entries = await Promise.all(
    paths.map(async (p): Promise<[string, string] | undefined> => {
      try {
        const s = await stat(p);
        return s.isFile() ? [p, `${s.mtimeMs}:${s.size}`] : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return new Map(entries.filter((e): e is [string, string] => !!e));
}

function pickPaths(
  snapshot: FileSnapshot,
  paths: readonly string[],
): FileSnapshot {
  return new Map(
    paths.flatMap((p) => {
      const value = snapshot.get(p);
      return value === undefined ? [] : [[p, value] as [string, string]];
    }),
  );
}
