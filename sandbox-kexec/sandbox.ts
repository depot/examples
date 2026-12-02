// A kernel of your choice on a Depot sandbox, with kexec.
//
// Boots a sandbox, installs an Ubuntu kernel package, jumps into it with
// `kexec -e`, waits for the sandbox to answer again on the new kernel, and
// keeps it up until you press Ctrl-C.
//
//   DEPOT_TOKEN=... pnpm start
//   DEPOT_TOKEN=... ARCHITECTURE=arm64 pnpm start
//
// The SDK surface on display (all documented at
// https://depot.dev/docs/api/sandbox-sdk-reference):
//   Sandbox.create()              — boot a VM
//   sandbox.fs().writeFile()      — upload a script
//   sandbox.runCommand()          — run a command; `detached` for one that never reports back
//   sandbox.kill()                — tear it down immediately

import {readFileSync} from 'node:fs'
import {createClient, Sandbox} from '@depot/sandbox'

const need = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`Missing required env var ${name}`)
  return v
}

const client = createClient({token: need('DEPOT_TOKEN'), orgID: process.env.DEPOT_ORG_ID})

const KERNEL_PACKAGE = process.env.KERNEL_PACKAGE || 'linux-image-virtual'
const ARCHITECTURE = process.env.ARCHITECTURE || 'amd64'
if (ARCHITECTURE !== 'amd64' && ARCHITECTURE !== 'arm64') throw new Error('ARCHITECTURE must be amd64 or arm64')
const TIMEOUT_MINUTES = 60
const JUMP_TIMEOUT_MS = 120_000

const paint = (code: string) => (s: string | number) => `\x1b[${code}m${s}\x1b[0m`
const bold = paint('1')
const dim = paint('2')
const green = paint('32')
const yellow = paint('33')
const cyan = paint('36')
const step = (s: string) => console.log(`\n${cyan('▸')} ${bold(s)}`)
const ok = (s: string) => console.log(`  ${green('✓')} ${s}`)
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const run = async (box: Sandbox, argv: string[], sudo = false): Promise<string> => {
  const cmd = await box.runCommand({cmd: argv[0], args: argv.slice(1), sudo})
  const out = await cmd.output('stdout')
  const {exitCode} = await cmd.wait()
  if (exitCode !== 0) {
    const err = (await cmd.output('stderr')).trim().split('\n').slice(-5).join('\n')
    throw new Error(`${argv.join(' ')} exited ${exitCode}\n${err}`)
  }
  return out.trim()
}
// runCommand executes argv directly with no shell, so pipes and `$VARS` need bash.
const sh = (box: Sandbox, script: string) => run(box, ['/bin/bash', '-c', script])

// A new boot ID means a new kernel is running, even if it is the same version.
// A command sent while the old kernel is going away can hang, so each try is bounded.
const bootId = (box: Sandbox): Promise<string> => {
  const answer = run(box, ['/bin/cat', '/proc/sys/kernel/random/boot_id'])
  answer.catch(() => {})
  return Promise.race([answer, sleep(10_000).then(() => Promise.reject(new Error('no answer')))])
}

step('Booting a sandbox')
let t0 = Date.now()
const created = t0
const box = await Sandbox.create(client, {
  architecture: ARCHITECTURE,
  resources: {vcpus: 4, memoryMb: 8192},
  timeoutMinutes: TIMEOUT_MINUTES,
}).catch((err) => {
  console.error(`\n✗ ${err instanceof Error ? err.message : err}`)
  process.exit(1)
})
ok(`${box.sandboxId} in ${yellow(secs(Date.now() - t0))}`)

// Ctrl-C at any point, including halfway through setup, kills the sandbox.
const kill = () =>
  box.kill().then(
    () => console.log(`\n  ${green('✓')} sandbox killed`),
    (err) => console.error(`\n✗ could not kill sandbox ${box.sandboxId}: ${err instanceof Error ? err.message : err}`),
  )
process.once('SIGINT', () => void kill().then(() => process.exit(130)))

try {
  ok(`it booted Linux ${await sh(box, 'uname -r')}`)

  step(`Staging ${KERNEL_PACKAGE}`)
  t0 = Date.now()
  await box.fs().writeFile('/tmp/load-kernel.sh', readFileSync(new URL('./load-kernel.sh', import.meta.url)))
  const staged = await run(box, ['/bin/bash', '/tmp/load-kernel.sh', KERNEL_PACKAGE], true)
  const version = staged.split('\n').pop() ?? ''
  ok(`Linux ${version} loaded in ${yellow(secs(Date.now() - t0))}`)

  step('Jumping into it')
  // `kexec -e` skips the normal shutdown, so write out anything that should survive first.
  await sh(box, 'echo "written before the jump" > ~/before-kexec.txt && sync')
  const before = await bootId(box)
  t0 = Date.now()
  // Detached, because the kernel that would report the exit code is about to be replaced.
  // The full path matters: runCommand does not find `kexec` by name.
  await box.runCommand({cmd: '/usr/sbin/kexec', args: ['-e'], sudo: true, detached: true})
  let after = before
  while (after === before) {
    if (Date.now() - t0 > JUMP_TIMEOUT_MS) throw new Error('the sandbox did not answer on a new kernel within 2 minutes')
    await sleep(100)
    after = await bootId(box).catch(() => before)
  }
  ok(`the sandbox answered on the new kernel after ${yellow(secs(Date.now() - t0))}`)

  step('Checking what survived')
  const running = await sh(box, 'uname -r')
  if (running !== version) throw new Error(`expected Linux ${version}, but the sandbox is running ${running}`)
  ok(`Linux ${running}, up for ${await sh(box, 'cut -d" " -f1 /proc/uptime')}s`)
  ok(`the disk: ~/before-kexec.txt says "${await sh(box, 'cat ~/before-kexec.txt')}"`)
  // The Docker daemon is started again at boot; give it a moment before using it.
  await sh(box, `timeout 60 bash -c 'until docker info > /dev/null 2>&1; do sleep 0.2; done'`)
  const hello = await sh(box, 'docker run --rm hello-world | grep -c "Hello from Docker!"')
  if (hello !== '1') throw new Error('docker run hello-world did not print its greeting')
  ok('Docker and the network: docker run hello-world pulled and ran')

  const line = cyan('─'.repeat(64))
  console.log(`\n${line}`)
  console.log(`  Sandbox ${green(box.sandboxId)} is ${bold(`running Linux ${running}`)}`)
  console.log(dim(`\n  Press Ctrl-C to kill the sandbox. It times out after ${TIMEOUT_MINUTES} minutes.`))
  console.log(line)

  // Nothing else keeps Node alive, so hold a timer until Ctrl-C or the sandbox's own timeout.
  await sleep(TIMEOUT_MINUTES * 60_000 - (Date.now() - created))
  console.log(dim(`\n  The sandbox reached its ${TIMEOUT_MINUTES}-minute timeout.`))
  process.exit(0)
} catch (err) {
  console.error(`\n✗ ${err instanceof Error ? err.message : err}`)
  await kill()
  process.exit(1)
}
