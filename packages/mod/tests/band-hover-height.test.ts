import { expect, test } from 'claude-code/testing'

import { hoverLight } from '../hooks/ui/kit'
import type { Frame } from '../hooks/ui/view'

const frame: Frame = { surface: 'desktop', columns: 94, maxRows: 12, now: 0, appearance: 'auto', skin: 'deep', lang: 'en' }

test('band hover lights opt out of the bordered Box’s default vertical padding', () => {
  for (const skin of ['deep', 'flat'] as const) {
    expect(hoverLight({ ...frame, skin })).toMatchObject({ borderStyle: 'round', paddingY: 0 })
    expect(hoverLight({ ...frame, skin }, 'ripple-tip-context')).toMatchObject({ paddingY: 0, hover: { scope: 'ripple-tip-context' } })
  }
})
