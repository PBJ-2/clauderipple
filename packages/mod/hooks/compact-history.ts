// Only installed main-chat boundaries count. The router sees attempts (including precomputes),
// and the engine's messages() sees only the part after the most recent boundary.
export async function boundaryCount(size: number, chunk: (offset: number, length: number) => Promise<string>, current: () => boolean): Promise<number | null> {
  const ids = new Set<string>()
  let tail = ''
  let dropping = false
  const width = 1024 * 1024
  function accept(line: string) {
    if (!line.includes('compact_boundary')) return
    try {
      const row = JSON.parse(line)
      if (row?.type === 'system' && row.subtype === 'compact_boundary' && !row.isSidechain && !row.agentId &&
          typeof row.uuid === 'string' && row.uuid) ids.add(row.uuid)
    } catch { /* a partial or damaged line is not a boundary */ }
  }
  for (let offset = 0; offset < size; offset += width) {
    if (!current()) return null
    const text = await chunk(offset, Math.min(width, size - offset))
    if (!text || !current()) return null
    const rows = text.split('\n')
    rows[0] = tail + rows[0]!
    tail = rows.pop()!
    for (const row of rows) {
      if (!dropping) accept(row)
      dropping = false
    }
    // Don't carry multi-megabyte inline media across reads.
    if (tail.length > width) dropping = true
    if (dropping) tail = ''
  }
  if (!dropping) accept(tail)
  return ids.size
}
