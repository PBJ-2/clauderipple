// Desktop stream-json writes a contentless queue-operation before prompt.submit can see the
// message. This is only a wake-up hint, never a source of prompts or evidence of consent.
export class AgyQueue {
  private partial: string | null = ''
  private pending = 0
  private signalled = 0
  constructor(readonly session: string, readonly since: number) {}

  // Reads are byte ranges; only the short ASCII metadata rows can straddle reads. Never
  // build up a large row (a request blob or media) or keep the text of a queued prompt.
  append(chunk: string): void {
    const prefix = '{"type":"queue-operation",'
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf('\n', start)
      const stop = end < 0 ? chunk.length : end
      if (this.partial !== null) {
        const limit = Math.min(stop, start + 512 - this.partial.length)
        const line: string = this.partial + chunk.slice(start, limit)
        // 2.1.345 writes the original message on remove, after sessionId. Parse only
        // the metadata before it, even if the body spans several reads. An enqueue
        // with content is never a wake hint, including when its body is short.
        const body = line.indexOf(',"content":')
        if (body >= 0) {
          if (line.startsWith(prefix)) this.record(line.slice(0, body) + '}', true)
          this.partial = null
        } else if (limit < stop || !(prefix.startsWith(line) || line.startsWith(prefix))) this.partial = null
        else if (end < 0) this.partial = line
        else if (line.startsWith(prefix)) this.record(line, false)
      }
      if (end < 0) break
      this.partial = ''
      start = end + 1
    }
  }

  private record(line: string, hasBody: boolean): void {
    try {
      const row = JSON.parse(line)
      if (row.sessionId !== this.session || !(Date.parse(row.timestamp) >= this.since)) return
      if (row.operation === 'enqueue' && !hasBody && !('content' in row)) this.pending++
      if (row.operation === 'dequeue' || row.operation === 'remove') {
        this.pending = Math.max(0, this.pending - 1)
        this.signalled = Math.max(0, this.signalled - 1)
      }
    } catch { /* a damaged row is no signal */ }
  }

  due(): boolean { return this.pending > this.signalled }
  sent(): void { this.signalled = this.pending }
}
