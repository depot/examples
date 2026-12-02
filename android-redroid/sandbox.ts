// Android in a container on a Depot sandbox.
//
// Boots a sandbox, starts redroid (Android running as a Docker container on the
// sandbox's own kernel), waits for Android to finish booting, runs a few adb
// commands, and keeps the sandbox up until you press Ctrl-C.
//
//   DEPOT_TOKEN=... pnpm start
//
// The SDK surface on display (all documented at
// https://depot.dev/docs/api/sandbox-sdk-reference):
//   Sandbox.create({runtime: {kernel: 'android'}})  — boot a VM that can run Android
//   sandbox.runCommand()                            — run a command; await .output() and .wait()
//   sandbox.kill()                                  — tear it down immediately

import {createClient, Sandbox} from '@depot/sandbox'

const need = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`Missing required env var ${name}`)
  return v
}

const client = createClient({token: need('DEPOT_TOKEN'), orgID: process.env.DEPOT_ORG_ID})

const IMAGE =
  'redroid/redroid:13.0.0-latest@sha256:41e5f0c1ff27a4a474c474e5595168cedf6c40fc5dd102c5617f48c80f511e9e'
const DEVICE = '127.0.0.1:5555'
const TIMEOUT_MINUTES = 60
const ADB = '"$ANDROID_HOME/platform-tools/adb"'

const paint = (code: string) => (s: string | number) => `\x1b[${code}m${s}\x1b[0m`
const bold = paint('1')
const dim = paint('2')
const green = paint('32')
const yellow = paint('33')
const cyan = paint('36')
const step = (s: string) => console.log(`\n${cyan('▸')} ${bold(s)}`)
const ok = (s: string) => console.log(`  ${green('✓')} ${s}`)
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`

// runCommand executes argv directly with no shell, so pipes and `$VARS` need bash.
// The Android SDK is on the base image, but ANDROID_HOME is not set for commands.
const env = {ANDROID_HOME: '/usr/local/lib/android/sdk'}
const sh = async (box: Sandbox, script: string): Promise<string> => {
  const cmd = await box.runCommand({cmd: '/bin/bash', args: ['-c', script], env})
  const out = await cmd.output('stdout')
  const {exitCode} = await cmd.wait()
  if (exitCode !== 0) throw new Error(`command exited ${exitCode}: ${script.split('\n')[0]}`)
  return out.trim()
}

step('Booting a sandbox with the Android kernel settings')
let t0 = Date.now()
const created = t0
// Ctrl-C while the sandbox is still being created: wait for it, then kill it.
let interrupted = false
const interruptedEarly = () => {
  interrupted = true
  console.log('\n  Interrupted; the sandbox will be killed as soon as it has been created.')
}
process.on('SIGINT', interruptedEarly)
const box = await Sandbox.create(client, {
  runtime: {kernel: 'android'},
  resources: {vcpus: 8, memoryMb: 32768},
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
process.off('SIGINT', interruptedEarly)
if (interrupted) {
  await kill()
  process.exit(130)
}

try {
  // An API that does not know the option ignores it and boots the default kernel.
  if (box.runtime?.kernel !== 'android') {
    throw new Error("runtime.kernel: 'android' was not applied; this sandbox booted on the default kernel")
  }
  step('Starting Android')
  t0 = Date.now()
  // adb is published on the sandbox's loopback only: it has no authentication.
  const publish = `-p ${DEVICE}:5555`
  await sh(box, `docker run -d --name redroid --privileged ${publish} ${IMAGE} androidboot.redroid_gpu_mode=guest`)
  const startMs = Date.now() - t0
  t0 = Date.now()
  await sh(
    box,
    `timeout 120 bash -c 'until [ "$(docker exec redroid getprop sys.boot_completed 2>/dev/null)" = 1 ]; do sleep 0.2; done'`,
  )
  ok(`container started in ${yellow(secs(startMs))}, Android booted in ${yellow(secs(Date.now() - t0))}`)

  step('Talking to it over adb')
  await sh(box, `${ADB} connect ${DEVICE} && timeout 60 ${ADB} -s ${DEVICE} wait-for-device`)
  const release = await sh(box, `${ADB} -s ${DEVICE} shell getprop ro.build.version.release`)
  const abis = await sh(box, `${ADB} -s ${DEVICE} shell getprop ro.product.cpu.abilist`)
  const packages = await sh(box, `${ADB} -s ${DEVICE} shell pm list packages | wc -l`)
  ok(`Android ${release}, ${packages} packages, ABIs ${abis}`)

  const line = cyan('─'.repeat(64))
  console.log(`\n${line}`)
  console.log(`  ${bold('Android is running')} in sandbox ${green(box.sandboxId)}`)
  console.log(`\n  ${bold('From the SDK')}  box.runCommand() with: ${ADB} -s ${DEVICE} shell ...`)
  console.log(dim(`\n  Press Ctrl-C to kill the sandbox. It times out after ${TIMEOUT_MINUTES} minutes.`))
  console.log(line)

  // Nothing else keeps Node alive, so hold a timer until Ctrl-C or the sandbox's own timeout.
  await new Promise((resolve) => setTimeout(resolve, TIMEOUT_MINUTES * 60_000 - (Date.now() - created)))
  console.log(dim(`\n  The sandbox reached its ${TIMEOUT_MINUTES}-minute timeout.`))
  process.exit(0)
} catch (err) {
  console.error(`\n✗ ${err instanceof Error ? err.message : err}`)
  await kill()
  process.exit(1)
}
