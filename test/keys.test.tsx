import { expect, test } from 'bun:test'
import { Text } from 'ink'
import { render } from 'ink-testing-library'
import { useState } from 'react'
import { useKeys } from '../src/tui/keys'
import { AppStateProvider } from '../src/tui/state'
import { useTempHome } from './helpers'

useTempHome()

const settle = () => new Promise((resolve) => setTimeout(resolve, 200))

/** Work that takes well over React's 5 ms time slice, like a render on a busy machine. */
function slowWork(): number {
  let sum = 0
  for (let i = 0; i < 30_000_000; i++) sum += i % 7
  return sum
}

/**
 * "a" turns the second handler on and "z" turns it off, from a timer: the way
 * a finished network call shows a result screen. The second handler records
 * every key it takes.
 */
function Probe() {
  const [on, setOn] = useState(false)
  const [got, setGot] = useState('')
  useKeys((input) => {
    if (input === 'a') setTimeout(() => setOn(true), 0)
    if (input === 'z') setTimeout(() => setOn(false), 0)
  })
  useKeys((input) => setGot((g) => g + input), { isActive: on })
  slowWork()
  return (
    <Text>
      {on ? 'on' : 'off'}:{got}
    </Text>
  )
}

test('a handler takes a key pressed the moment its screen shows, and none once it is off', async () => {
  const app = render(
    <AppStateProvider>
      <Probe />
    </AppStateProvider>,
  )
  // Presses `key` right after the first frame that shows `screen` is drawn:
  // React has drawn it, but a slow render made it put off its effects (where
  // Ink attaches and detaches key listeners) to a later task.
  const pressWhenShown = (screen: string, key: string) => {
    const write = app.stdout.write
    app.stdout.write = (frame: string) => {
      write(frame)
      if (!frame.startsWith(screen)) return
      app.stdout.write = write
      queueMicrotask(() => app.stdin.write(key))
    }
  }
  try {
    await settle()
    pressWhenShown('on:', 'b')
    app.stdin.write('a')
    await settle()
    expect(app.lastFrame()).toBe('on:b')

    pressWhenShown('off:', 'd')
    app.stdin.write('z')
    await settle()
    expect(app.lastFrame()).toBe('off:bz')
  } finally {
    app.unmount()
  }
})
