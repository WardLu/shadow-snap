#!/usr/bin/env node
/**
 * 构建前的磁盘余量检查：本地等价门禁的 build 和生产部署的 `vercel build` 都要往仓库里写上 GB 的产物
 * （`.next`、`.vercel/output`）。余量不够时 Next 会在预渲染中途报 ENOSPC，门禁里只剩一行
 * `FAILED: build (exit 1)`，看起来像代码问题（2026-12-16 推进前即如此）。这里在开跑前先量一次，
 * 不够就直接说「磁盘不足」并非零退出。
 *
 * 用法：node scripts/ci/disk-space.mjs [目录…]   （默认当前目录；发布时同时传仓库与快照所在的 TMPDIR，可能不在同一卷）
 */

import { statfsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// 实测（2026-12-16，macOS）：一次完整门禁留下约 0.8 GiB，构建峰值更高；3 GiB 给其他进程同时写盘留余地。
export const MIN_FREE_GIB = 3;
const GIB = 1024 ** 3;

export function freeBytes(dir, statfs = statfsSync) {
  let stats;
  try {
    stats = statfs(dir);
  } catch (error) {
    throw new Error(`disk_space_unknown: 量不到 ${path.resolve(dir)} 所在磁盘的余量（${error.code ?? error.message}）`);
  }
  return Number(stats.bavail) * Number(stats.bsize);
}

/** 余量足够时返回可用字节数，不够时抛出带处置办法的错误。 */
export function assertFreeSpace(dir, { minGib = MIN_FREE_GIB, statfs = statfsSync } = {}) {
  const free = freeBytes(dir, statfs);
  if (free >= minGib * GIB) return free;
  throw new Error(
    `disk_space_low: ${path.resolve(dir)} 所在磁盘只剩 ${(free / GIB).toFixed(1)} GiB，构建至少需要 ${minGib} GiB。` +
      '先清理磁盘（df -h 看余量；可先跑 wt-deps sweep --dry 估算可去重空间），再重跑；不要把随后的 build 失败当成代码问题排查。',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const dirs = process.argv.length > 2 ? process.argv.slice(2) : [process.cwd()];
  try {
    for (const dir of dirs) {
      const free = assertFreeSpace(dir);
      console.log(`✅ ${path.resolve(dir)} 磁盘余量 ${(free / GIB).toFixed(1)} GiB（要求 ≥ ${MIN_FREE_GIB} GiB）`);
    }
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exitCode = 1;
  }
}
