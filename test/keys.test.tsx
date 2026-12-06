import { expect, test } from 'bun:test'
import { Text } from 'ink'
import { render } from 'ink-testing-library'
import { useState } from 'react'
import { splitKeys, useKeys } from '../src/tui/keys'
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

/** A text field: it takes typed text while focused. */
function Field({ focus, onType }: { focus: boolean; onType: (text: string) => void }) {
  useKeys(
    (input) => {
      if (input) onType(input)
    },
    { isActive: focus },
  )
  return null
}

/** Two text fields; Enter moves from the first to the second, then sends. */
function TwoFields() {
  const [values, setValues] = useState(['', ''])
  const [at, setAt] = useState(0)
  const [sent, setSent] = useState(false)
  useKeys((_input, key) => {
    if (!key.return) return
    if (at === 0) setAt(1)
    else setSent(true)
  })
  const typeInto = (i: number) => (text: string) => setValues((v) => v.map((x, j) => (j === i ? x + text : x)))
  return (
    <>
      <Field focus={at === 0} onType={typeInto(0)} />
      <Field focus={at === 1} onType={typeInto(1)} />
      <Text>
        {values.join('|')}
        {sent ? '|sent' : ''}
      </Text>
    </>
  )
}

test('keys typed in one read reach their handlers one at a time, each after the screen the last one made', async () => {
  const app = render(
    <AppStateProvider>
      <TwoFields />
    </AppStateProvider>,
  )
  try {
    await settle()
    // Typed while the app was busy: the terminal hands it over in one read.
    app.stdin.write('ab\rcd\r')
    await settle()
    expect(app.lastFrame()).toBe('ab|cd|sent')
  } finally {
    app.unmount()
  }
})

/** A review screen: Enter signs. */
function Review() {
  const [signed, setSigned] = useState(false)
  useKeys((_input, key) => {
    if (key.return) setSigned(true)
  })
  return <Text>{signed ? 'signed' : 'review'}</Text>
}

test('a paste is never keys: an Enter pasted on a screen with no text field presses nothing', async () => {
  const app = render(
    <AppStateProvider>
      <Review />
    </AppStateProvider>,
  )
  try {
    await settle()
    // Bracketed paste, as terminals send it while it is on.
    app.stdin.write('\u001B[200~0x1111111111111111111111111111111111111111\r\u001B[201~')
    await settle()
    expect(app.lastFrame()).toBe('review')
    app.stdin.write('\r')
    await settle()
    expect(app.lastFrame()).toBe('signed')
  } finally {
    app.unmount()
  }
})

test('splitKeys: control keys one by one, printable text together, escape sequences whole', () => {
  expect(splitKeys('pässwörd\r')).toEqual(['pässwörd', '\r'])
  expect(splitKeys('\t\t')).toEqual(['\t', '\t'])
  expect(splitKeys('ab\rcd\r')).toEqual(['ab', '\r', 'cd', '\r'])
  expect(splitKeys('2q')).toEqual(['2q'])
  expect(splitKeys('👍🏽\r')).toEqual(['👍🏽', '\r'])
  expect(splitKeys('\u001B[A')).toEqual(['\u001B[A'])
  expect(splitKeys('\r')).toEqual(['\r'])
})
