import { Text, useInput, usePaste } from 'ink'
import type { Dispatch, SetStateAction } from 'react'

type Props = {
  value: string
  onChange: Dispatch<SetStateAction<string>>
  onSubmit: () => void
  /** Esc: stop typing in this field. */
  onCancel?: () => void
  /** Only a focused input takes keys and pastes, and shows the cursor. */
  focus?: boolean
  /** Show dots instead of what is typed: passwords and secrets. */
  mask?: boolean
  placeholder?: string | undefined
}

/** Single-line text input. Typed keys and pasted text both append. */
export function TextInput({ value, onChange, onSubmit, onCancel, focus = true, mask = false, placeholder }: Props) {
  useInput(
    (input, key) => {
      if (key.return) return onSubmit()
      if (key.escape) return onCancel?.()
      // Most terminals send DEL for Backspace, which Ink reports as `delete`.
      if (key.backspace || key.delete) return onChange((v) => v.slice(0, -1))
      if (key.ctrl || key.meta || key.tab) return
      if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) return
      if (input) onChange((v) => v + input)
    },
    { isActive: focus },
  )

  usePaste((text) => onChange((v) => v + text.replace(/[\r\n]+/g, '')), { isActive: focus })

  return (
    <Text>
      {value ? (mask ? '•'.repeat([...value].length) : value) : <Text dimColor>{placeholder}</Text>}
      {focus && <Text inverse> </Text>}
    </Text>
  )
}
