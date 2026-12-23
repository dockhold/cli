import { spawn } from "node:child_process";

// openerFor is the command that opens `url` on `platform`. No shell on any of
// them: on Windows `cmd /c start` reads "&" as the end of the command, so the
// sign-in link arrived without its port and the page could not finish it.
export function openerFor(platform: NodeJS.Platform, url: string): { cmd: string; args: string[] } {
  if (platform === "darwin") return { cmd: "open", args: [url] };
  if (platform === "win32") {
    // The full path: a bare name is looked up in the current folder first.
    const system = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\rundll32.exe`;
    return { cmd: system, args: ["url.dll,FileProtocolHandler", url] };
  }
  return { cmd: "xdg-open", args: [url] };
}

export function isWebUrl(url: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

// openBrowser best-effort opens a URL in the user's default browser. It never
// throws: the caller always prints the URL too, so a headless box still works.
// Only a web address is opened, never a file or another program's link.
export function openBrowser(url: string): void {
  if (!isWebUrl(url)) return;
  const { cmd, args } = openerFor(process.platform, url);
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {
      /* opener missing; the URL was printed */
    });
    child.unref();
  } catch {
    /* ignore */
  }
}
