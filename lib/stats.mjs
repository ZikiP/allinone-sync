/**
 * 各 sync 服务的同步统计适配器
 *
 * 各服务的健康检查返回结构不同：这里统一成面板能直接展示的字段，
 * 失败时返回 null，不影响健康状态本身。
 */
export async function collectStats(service, healthBody) {
  if (!healthBody || typeof healthBody !== 'object') return null;

  if (service.kind === 'favour') {
    return {
      type: 'favour',
      items: Number(healthBody.count) || 0,
      revision: Number(healthBody.revision) || 0,
      serverRevision: Number(healthBody.serverRevision) || 0,
      updatedAt: Number(healthBody.updatedAt) || 0,
      syncedAt: Number(healthBody.syncedAt) || 0,
    };
  }

  if (service.kind === 'zeno') {
    return {
      type: 'zeno',
      plugins: Number(healthBody.plugins) || 0,
      shelf: Number(healthBody.shelf) || 0,
      positions: Number(healthBody.positions) || 0,
      bookmarks: Number(healthBody.bookmarks) || 0,
      changes: Number(healthBody.changes) || 0,
      seq: Number(healthBody.seq) || 0,
      allowedHostsCount: Number(healthBody.allowedHostsCount) || 0,
    };
  }

  if (service.kind === 'exam') {
    const updatedAt = Number(healthBody.progressUpdatedAt) || 0;
    const entries = Number(healthBody.progressEntries) || 0;
    return {
      type: 'exam',
      updatedAt,
      hasProgress: updatedAt > 0 || entries > 0,
      stateKeys: entries,
    };
  }

  if (service.kind === 'relay') {
    return {
      type: 'relay',
      texts: Number(healthBody.texts) || 0,
      files: Number(healthBody.files) || 0,
      bytes: Number(healthBody.bytes) || 0,
      updatedAt: Number(healthBody.latestAt) || 0,
    };
  }

  return { type: service.kind, raw: healthBody };
}
