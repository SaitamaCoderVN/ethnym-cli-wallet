#!/usr/bin/env node
// @ethnym/cli's launcher. npm installs the one platform package that fits this
// machine (@ethnym/cli-<platform>-<arch>, an optional dependency), and this
// runs the ethnym binary inside it with the same arguments and terminal.
'use strict'

const { spawnSync } = require('node:child_process')

const name = `@ethnym/cli-${process.platform}-${process.arch}`
const exe = process.platform === 'win32' ? 'ethnym.exe' : 'ethnym'

let bin
try {
  bin = require.resolve(`${name}/bin/${exe}`)
} catch {
  console.error(`ethnym: ${name} isn't installed, so there's no binary to run.`)
  console.error(
    'Either this platform has no build, or optional dependencies were skipped (--omit=optional). ' +
      'Reinstall without that, or download a binary from https://github.com/zxstimlabs/ethnym-cli-wallet/releases',
  )
  process.exit(1)
}

const result = spawnSync(bin, process.argv.slice(2), { stdio: 'inherit' })
if (result.error) {
  console.error(`ethnym: couldn't run ${bin}: ${result.error.message}`)
  process.exit(1)
}
// Ended by a signal (ctrl+c): end the same way, so the shell sees it.
if (result.signal) process.kill(process.pid, result.signal)
process.exit(result.status ?? 1)
