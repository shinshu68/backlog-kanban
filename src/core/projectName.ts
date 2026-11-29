import * as path from "node:path";

import { runCommand, type RunCommand } from "./runCommand";

/** git が応答しないときに、カンバンを開く処理を止めないための上限 */
const GIT_TIMEOUT_MS = 5_000;

export interface GitInfo {
  /** origin の URL。リポジトリでない、origin がない、git がない場合は undefined */
  originUrl?: string;
  /** git のトップディレクトリのパス。リポジトリでない、git がない場合は undefined */
  topLevel?: string;
  /** git が上限の時間内に応答せず、読めなかった項目があるとき true */
  timedOut?: boolean;
}

/**
 * バックログのファイル名の候補を、探す順に返す。
 * origin のリポジトリ名 → git のトップディレクトリ名 → フォルダ名の順で、重複は除く。
 */
export function projectNameCandidates(
  folderPath: string,
  git: GitInfo,
): string[] {
  const candidates = [
    git.originUrl && repoNameFromUrl(git.originUrl),
    git.topLevel && baseName(git.topLevel),
    baseName(folderPath),
  ];
  return [...new Set(candidates.filter((c): c is string => !!c))];
}

/**
 * origin の URL からリポジトリ名を取り出す。取り出せなければ undefined を返す。
 */
export function repoNameFromUrl(url: string): string | undefined {
  const withoutGit = url.endsWith(".git") ? url.slice(0, -".git".length) : url;
  const afterSlash = withoutGit.slice(withoutGit.lastIndexOf("/") + 1);
  const afterColon = afterSlash.slice(afterSlash.lastIndexOf(":") + 1);
  return afterColon || undefined;
}

/**
 * フォルダの git の情報を読む。読めなかった項目は undefined にする。
 */
export async function readGitInfo(
  folderPath: string,
  run: RunCommand = runCommand,
): Promise<GitInfo> {
  let timedOut = false;
  const runGit = async (args: string[]): Promise<string | undefined> => {
    const command = gitCommand(folderPath, args, process.platform);
    const result = await run(command.file, command.args, {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    timedOut ||= result.timedOut;
    if (result.exitCode !== 0) {
      return undefined;
    }
    return result.stdout.toString("utf8").trim() || undefined;
  };
  const [originUrl, topLevel] = await Promise.all([
    runGit(["remote", "get-url", "origin"]),
    runGit(["rev-parse", "--show-toplevel"]),
  ]);
  return timedOut ? { originUrl, topLevel, timedOut } : { originUrl, topLevel };
}

/**
 * フォルダで git を実行するコマンドを返す。
 * Windows で WSL 側のフォルダ (`\\wsl.localhost\<ディストリビューション>\...`) を開いているときは、WSL 側の git を呼ぶ。
 */
export function gitCommand(
  folderPath: string,
  args: readonly string[],
  platform: NodeJS.Platform,
): { file: string; args: string[] } {
  // Windows の git は、所有者が違う WSL 側のリポジトリを dubious ownership で拒むため。
  // safe.directory を渡すと、他人の置いた設定でコマンドが動くのを防ぐ保護が外れるため使わない
  const wsl =
    platform === "win32"
      ? /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(\\.*)?$/i.exec(folderPath)
      : null;
  if (!wsl) {
    return { file: "git", args: ["-C", folderPath, ...args] };
  }
  const [, distro, rest = "\\"] = wsl;
  return {
    file: "wsl.exe",
    args: [
      "-d",
      distro,
      "--cd",
      rest.replace(/\\/g, "/"),
      "-e",
      "git",
      ...args,
    ],
  };
}

// Windows の git は `C:/Users/...` のように `/` 区切りでパスを返すため、
// 実行環境の path ではなく、どちらの区切りも扱える win32 の basename を使う
function baseName(p: string): string {
  return path.win32.basename(p);
}
