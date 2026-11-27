import { Text, useInput, usePaste } from 'ink'
import type { Dispatch, SetStateAction } from 'react'

type Props = {
  value: string
  onChange: Dispatch<SetStateAction<string>>
  onSubmit: () => void
  placeholder?: string
}

/** Single-line text input. Typed keys and pasted text both append. */
export function TextInput({ value, onChange, onSubmit, placeholder }: Props) {
  useInput((input, key) => {
    if (key.return) return onSubmit()
    // Most terminals send DEL for Backspace, which Ink reports as `delete`.
    if (key.backspace || key.delete) return onChange((v) => v.slice(0, -1))
    if (key.ctrl || key.meta || key.escape || key.tab) return
    if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) return
    if (input) onChange((v) => v + input)
  })

  usePaste((text) => onChange((v) => v + text.replace(/[\r\n]+/g, '')))

  return (
    <Text>
      {value || <Text dimColor>{placeholder}</Text>}
      <Text inverse> </Text>
    </Text>
  )
}
