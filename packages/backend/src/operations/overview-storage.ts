// Only the worker calls the sampler. The API and alerts read its persisted numbers.
import { lstat, opendir, statfs } from "node:fs/promises";
import path from "node:path";
import type { OverviewStorage } from "@aihot/contracts/admin-overview";
import { config, isProduction } from "../config.ts";
import { sql } from "../db.ts";
import { sha256 } from "../lib/ids.ts";

export function overviewEnabled() {
  return process.env.ADMIN_OVERVIEW_ENABLED ? process.env.ADMIN_OVERVIEW_ENABLED === "true" : !isProduction;
}

const DAY = 86_400_000;
type Disk = Omit<OverviewStorage["disks"][number], "daysLeft">;
type Sample = Omit<OverviewStorage, "disks"> & { disks: Disk[] };

async function databaseUsage() {
  const [size] = await sql<{ bytes: number }[]>`SELECT pg_database_size(current_database()) AS bytes`;
  const tables = await sql<{ name: string; bytes: number }[]>`
    SELECT relname AS name, pg_total_relation_size(relid) AS bytes FROM pg_stat_user_tables
    WHERE schemaname='public' ORDER BY bytes DESC, relname LIMIT 8`;
  return { bytes: size.bytes, tables };
}

/** File metadata only. Never open a file, persist a path or cross a symlink (including a linked
 * root). An unreadable tree is missing data, not a partial sum labelled as a volume total. */
async function volumeUsage(now: Date) {
  const root = path.resolve(config.dataDir);
  let checked = path.parse(root).root;
  if (root === checked) return null;
  for (const part of root.slice(checked.length).split(path.sep)) {
    checked = path.join(checked, part);
    if (!(await lstat(checked)).isDirectory()) return null;
  }
  const disks = new Map<number, Disk>();
  const visited = new Set<string>();
  const data = { bytes: 0, backupBytes: 0, caches: (["imgcache","ogcache"] as const).map(kind =>
    ({ kind, files: 0, bytes: 0, expired: 0, reclaimable: 0 })) };
  async function walk(dir: string, category: string): Promise<void> {
    const d = await lstat(dir);
    if (!d.isDirectory()) return;
    const inode = `${d.dev}:${d.ino}`;
    if (visited.has(inode)) return;
    visited.add(inode);
    if (!disks.has(d.dev)) {
      const fs = await statfs(dir).catch(() => null);
      if (fs && fs.blocks > 0 && fs.bsize > 0) {
        disks.set(d.dev, { id: sha256(String(d.dev)).slice(0, 12), totalBytes: fs.blocks * fs.bsize, freeBytes: fs.bavail * fs.bsize });
      }
    }
    for await (const entry of await opendir(dir)) {
      if (entry.isSymbolicLink()) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(file, category || entry.name);
        continue;
      }
      const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!stat?.isFile()) continue;
      if (stat.nlink > 1) {
        const id = `${stat.dev}:${stat.ino}`;
        if (visited.has(id)) continue;
        visited.add(id);
      }
      data.bytes += stat.size;
      if (category === "backups") data.backupBytes += stat.size;
      const cache = data.caches.find(c => c.kind === category);
      if (!cache) continue;
      cache.files++;
      cache.bytes += stat.size;
      // Match operations/retention.ts. A multiply linked file is not guaranteed to release space.
      if (stat.nlink === 1 && now.getTime() - stat.mtimeMs > 30 * DAY) {
        cache.expired++;
        cache.reclaimable += stat.size;
      }
    }
  }
  await walk(root, "");
  return { data, disks: [...disks.values()] };
}

export async function sampleOverviewStorage(now = new Date()) {
  const [database, volume] = await Promise.all([databaseUsage().catch(() => null), volumeUsage(now).catch(() => null)]);
  const sample: Sample = { sampledAt: now.toISOString(), database, data: volume?.data ?? null, disks: volume?.disks ?? [] };
  await sql.begin(async tx => {
    await tx`INSERT INTO overview_storage (hour, sampled_at, snapshot)
      VALUES (date_trunc('hour', ${now}::timestamptz, 'UTC'), ${now}, ${tx.json(sample as never)})
      ON CONFLICT (hour) DO UPDATE SET sampled_at=excluded.sampled_at, snapshot=excluded.snapshot
      WHERE overview_storage.sampled_at <= excluded.sampled_at`;
    await tx`DELETE FROM overview_storage WHERE sampled_at < ${new Date(now.getTime()-8*DAY)}`;
  });
  return { database: !!database, data: !!volume, disks: sample.disks.length };
}

/** Chronological measurements on one filesystem. Require the two endpoints plus daily coverage. */
export function remainingDays(rows: { sampledAt: string; freeBytes: number; totalBytes: number }[]): number | null {
  if (rows.length < 8) return null;
  const last = rows.at(-1)!;
  const first = rows[0];
  const elapsed = (Date.parse(last.sampledAt) - Date.parse(first.sampledAt)) / DAY;
  const growth = first.freeBytes - last.freeBytes;
  if (Math.abs(elapsed - 7) > 1/24 || growth <= 0) return null;
  if (rows.some((r,i) => r.totalBytes !== last.totalBytes || (i && Date.parse(r.sampledAt)-Date.parse(rows[i-1].sampledAt) > DAY))) return null;
  return last.freeBytes * elapsed / growth;
}

export async function readOverviewStorage(): Promise<OverviewStorage | null> {
  const [row] = await sql<{ snapshot: Sample }[]>`SELECT snapshot FROM overview_storage ORDER BY hour DESC LIMIT 1`;
  if (!row) return null;
  const sample = row.snapshot;
  const since = new Date(Date.parse(sample.sampledAt) - 7*DAY - 3600_000);
  const history = await sql<{ at: Date; disks: Disk[] }[]>`
    SELECT sampled_at AS at, snapshot->'disks' AS disks FROM overview_storage
    WHERE sampled_at > ${since} AND sampled_at <= ${sample.sampledAt} ORDER BY hour`;
  const disks = sample.disks.map(d => {
    const rows = history.flatMap(h => h.disks.filter(x => x.id === d.id).map(x => ({ ...x, sampledAt: h.at.toISOString() })));
    return { ...d, daysLeft: remainingDays(rows) };
  });
  return { ...sample, disks };
}

export async function readOverviewDisks() {
  const sample = await readOverviewStorage();
  return sample && { sampledAt: sample.sampledAt, disks: sample.disks };
}
