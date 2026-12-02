// Update checks against the GitHub releases of this repo.
//
// 1. Signed in-app update (Tauri updater + latest.json): download, verify,
//    install and relaunch.
// 2. Fallback if no signed update is published: compare with the latest
//    GitHub release and offer to open its download page.

const REPO = 'monkzoren/SnapNote';

export interface UpdateInfo {
  version: string;
  /** Present when the update can be installed in-app. */
  install?: (onProgress: (pct: number) => void) => Promise<void>;
  /** Release page, for the download fallback. */
  url: string;
}

function newer(a: string, b: string): boolean {
  const pa = a.replace(/^v/, '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  }
  return false;
}

export async function currentVersion(): Promise<string> {
  const { getVersion } = await import('@tauri-apps/api/app');
  return getVersion();
}

/** Returns the available update, or null when up to date. Throws if offline. */
export async function checkForUpdate(): Promise<UpdateInfo | null> {
  const current = await currentVersion();
  const page = (v: string) => `https://github.com/${REPO}/releases/tag/v${v.replace(/^v/, '')}`;

  try {
    const { check } = await import('@tauri-apps/plugin-updater');
    const u = await check({ timeout: 15000 });
    if (u) {
      return {
        version: u.version,
        url: page(u.version),
        install: async onProgress => {
          let total = 0, got = 0;
          await u.downloadAndInstall(e => {
            if (e.event === 'Started') total = e.data.contentLength ?? 0;
            if (e.event === 'Progress') { got += e.data.chunkLength; if (total) onProgress(Math.round((got / total) * 100)); }
          });
          const { relaunch } = await import('@tauri-apps/plugin-process');
          await relaunch();
        },
      };
    }
    // No signed update manifest newer than us: still check the release list,
    // in case a release was published without updater signatures.
  } catch (e) {
    console.warn('in-app update check failed, falling back to GitHub releases', e);
  }

  const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!r.ok) throw new Error(`GitHub returned ${r.status}`);
  const rel = await r.json() as { tag_name: string; html_url: string };
  return newer(rel.tag_name, current) ? { version: rel.tag_name.replace(/^v/, ''), url: rel.html_url } : null;
}
