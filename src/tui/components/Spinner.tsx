import { Text } from 'ink'
import { useEffect, useState } from 'react'

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

export function Spinner() {
  const [frame, setFrame] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setFrame((f) => f + 1), 80)
    return () => clearInterval(timer)
  }, [])
  return <Text color="cyan">{FRAMES[frame % FRAMES.length]}</Text>
}

/** A loader with what's happening now. */
export function Busy({ message }: { message: string }) {
  return (
    <Text>
      <Spinner /> <Text color="yellow">{message}</Text>
    </Text>
  )
}
