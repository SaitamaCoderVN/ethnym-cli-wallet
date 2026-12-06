import { Box, Text } from 'ink'
import { useEffect, useRef, useState } from 'react'
import { useKeys } from '../keys'
import { usePanel } from '../state'
import { errorText } from '../util'
import { Busy } from './Spinner'
import { TextInput } from './TextInput'

export type Field =
  | { key: string; label: string; kind: 'text' | 'secret'; placeholder?: string; optional?: boolean }
  | { key: string; label: string; kind: 'choice'; options: { label: string; value: string }[] }

export type FormValues = Record<string, string>

const ignore = () => {}

/** A field's value: a choice that appeared after the form opened has none yet, and shows its first option. */
const valueOf = (field: Field, values: FormValues) => values[field.key] ?? (field.kind === 'choice' ? (field.options[0]?.value ?? '') : '')

type Props = {
  /** May change with the values, e.g. a field that only appears for one choice. */
  fields: Field[] | ((values: FormValues) => Field[])
  initial?: FormValues
  /** May be async: if it fails, the form shows why. */
  onSubmit: (values: FormValues) => void | Promise<unknown>
  /** Esc. Without it, esc only stops typing (the form stays), and enter or ↑↓ goes back in. */
  onCancel?: (() => void) | undefined
  /** Shown while the submit runs; keys are ignored. */
  busy?: string | undefined
  error?: string | undefined
  submitLabel?: string
}

/**
 * A form for the keyboard: ↑↓ move between fields, typing fills the current
 * one, ←→ change a choice, enter moves on (and submits on the last field), esc
 * cancels. While it's open the panel is "typing", so q, ? and the number keys
 * go into fields instead of acting as shortcuts.
 */
export function Form({ fields: fieldsOrFn, initial = {}, onSubmit, onCancel, busy, error, submitLabel = 'Continue' }: Props) {
  const { active, setTyping } = usePanel()
  const [values, setValues] = useState<FormValues>(() => {
    const start = { ...initial }
    const list = typeof fieldsOrFn === 'function' ? fieldsOrFn(start) : fieldsOrFn
    for (const f of list) if (f.kind === 'choice' && start[f.key] === undefined) start[f.key] = f.options[0]?.value ?? ''
    return start
  })
  const fields = typeof fieldsOrFn === 'function' ? fieldsOrFn(values) : fieldsOrFn
  const [index, setIndex] = useState(0)
  // A required field left empty, or why an async submit failed.
  const [missing, setMissing] = useState<string | undefined>()
  const [blurred, setBlurred] = useState(false)
  const cancel = () => (onCancel ? onCancel() : setBlurred(true))
  // Keys can arrive several at once, before a re-render: read the latest here.
  // Every change to values or index writes it too.
  const latest = useRef({ values, index })

  useEffect(() => {
    setTyping(!blurred)
    return () => setTyping(false)
  }, [setTyping, blurred])

  // A blurred form: enter or ↑↓ goes back into it.
  useKeys(
    (_input, key) => {
      if (key.return || key.upArrow || key.downArrow) setBlurred(false)
    },
    { isActive: active && blurred && !busy },
  )

  const current = fields[Math.min(index, fields.length - 1)]

  const set = (key: string, update: (v: string) => string) =>
    setValues((v) => {
      const next = { ...v, [key]: update(v[key] ?? '') }
      latest.current.values = next
      return next
    })

  const move = (by: number) => {
    const next = Math.max(0, Math.min(fields.length - 1, latest.current.index + by))
    latest.current.index = next
    setIndex(next)
  }

  const submit = () => {
    const vals = latest.current.values
    const list = typeof fieldsOrFn === 'function' ? fieldsOrFn(vals) : fieldsOrFn
    const empty = list.find((f) => f.kind !== 'choice' && !f.optional && !(vals[f.key] ?? '').trim())
    if (empty) {
      setMissing(`${empty.label} is required`)
      const at = list.indexOf(empty)
      latest.current.index = at
      setIndex(at)
      return
    }
    setMissing(undefined)
    // Only the fields shown count: a hidden field's old value isn't sent.
    const result = onSubmit(Object.fromEntries(list.map((f) => [f.key, valueOf(f, vals)])))
    if (result instanceof Promise) result.catch((e: unknown) => setMissing(errorText(e)))
  }

  const next = () => (latest.current.index >= fields.length - 1 ? submit() : move(1))

  useKeys(
    (_input, key) => {
      if (key.upArrow) return move(-1)
      if (key.downArrow) return move(1)
      // Enter and esc are handled here for every field, and only here: a text
      // field handling them too would act on the same key twice.
      if (key.escape) return cancel()
      if (key.return) return next()
      const field = fields[latest.current.index]
      if (field?.kind === 'choice' && (key.leftArrow || key.rightArrow)) {
        const { options } = field
        const at = options.findIndex((o) => o.value === valueOf(field, latest.current.values))
        const to = options[(at + (key.rightArrow ? 1 : -1) + options.length) % options.length]
        if (to) set(field.key, () => to.value)
      }
    },
    { isActive: active && !busy && !blurred },
  )

  return (
    <Box flexDirection="column">
      {fields.map((field, i) => {
        const focused = active && !busy && !blurred && i === index
        return (
          <Box key={field.key} flexDirection="column">
            <Text color={focused ? 'cyan' : undefined} dimColor={!focused}>
              {focused ? '❯ ' : '  '}
              {field.label}
              {field.kind !== 'choice' && field.optional ? ' (optional)' : ''}
            </Text>
            <Box paddingLeft={2}>
              {field.kind === 'choice' ? (
                <Text>
                  {field.options.map((o) => (o.value === valueOf(field, values) ? `[${o.label}]` : ` ${o.label} `)).join(' ')}
                </Text>
              ) : (
                <TextInput
                  value={values[field.key] ?? ''}
                  onChange={(update) =>
                    set(field.key, typeof update === 'function' ? update : () => update)
                  }
                  onSubmit={ignore}
                  focus={focused}
                  mask={field.kind === 'secret'}
                  placeholder={field.placeholder}
                />
              )}
            </Box>
          </Box>
        )
      })}
      <Box marginTop={1}>
        {busy ? (
          <Busy message={busy} />
        ) : missing || error ? (
          <Text color="red">{missing ?? error}</Text>
        ) : blurred ? (
          <Text dimColor>enter to edit</Text>
        ) : (
          <Text dimColor>
            enter: {index >= fields.length - 1 ? submitLabel.toLowerCase() : 'next'} · ↑↓ fields{current?.kind === 'choice' ? ' · ←→ choose' : ''} · esc {onCancel ? 'cancel' : 'stop typing'}
          </Text>
        )}
      </Box>
    </Box>
  )
}
