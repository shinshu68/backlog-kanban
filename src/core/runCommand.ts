import { execFile } from "node:child_process";

export interface CommandResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
  /** 上限の時間を過ぎて止めたとき true */
  timedOut: boolean;
  /** コマンドを起動できなかったとき (コマンドがないなど) の理由 */
  spawnError?: string;
}

export type RunCommand = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; env?: Readonly<Record<string, string>> },
) => Promise<CommandResult>;

/**
 * コマンドを実行し、終了コードと出力を返す。失敗しても reject しない。
 * timeoutMs を過ぎたら、子のプロセスごと止め、出力はそこまでに受け取った分を返す。
 */
export const runCommand: RunCommand = (file, args, options) =>
  new Promise((resolve) => {
    let timedOut = false;
    const child = execFile(
      file,
      [...args],
      {
        encoding: "buffer",
        env: { ...process.env, ...options.env },
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        clearTimeout(timer);
        const code = (error as { code?: unknown } | null)?.code;
        resolve({
          exitCode: error ? (typeof code === "number" ? code : null) : 0,
          stdout,
          stderr,
          timedOut,
          spawnError:
            error && typeof code === "string" ? error.message : undefined,
        });
      },
    );
    const timer = setTimeout(() => {
      timedOut = true;
      // Windows の git.exe は別の git を起動するラッパーで、execFile の timeout や child.kill では
      // ラッパーだけが終わって子が残るため、taskkill でプロセスの木ごと止める
      if (process.platform === "win32" && child.pid !== undefined) {
        execFile(
          "taskkill",
          ["/pid", String(child.pid), "/t", "/f"],
          { windowsHide: true },
          (error) => {
            if (error) {
              child.kill();
            }
          },
        );
      } else {
        // 既定の SIGTERM は子が無視でき、終了するまで返らないため
        child.kill("SIGKILL");
      }
      // execFile は出力のパイプが閉じるまで callback を呼ばず、止め損ねた子孫がパイプを持つと返らないため
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, options.timeoutMs);
  });
