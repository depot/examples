// The stock Android emulator on a Depot sandbox.
//
// Boots a sandbox on the PVM kernel (which provides /dev/kvm), installs the
// emulator and Google's API 36 system image with sdkmanager, boots an AVD
// headless, runs a few adb commands, and keeps the sandbox up until you press
// Ctrl-C.
//
//   DEPOT_TOKEN=... pnpm start
//
// The SDK surface on display (all documented at
// https://depot.dev/docs/api/sandbox-sdk-reference):
//   Sandbox.create({runtime: {kernel: 'pvm'}})  — boot a VM on the PVM kernel
//   sandbox.runCommand()                        — run a command; await .output() and .wait()
//   {detached: true}                            — a long-lived process (the emulator)
//   sandbox.kill()                              — tear it down immediately

import {createClient, Sandbox} from '@depot/sandbox'

const TIMEOUT_MINUTES = 60

const need = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`Missing required env var ${name}`)
  return v
}

const client = createClient({token: need('DEPOT_TOKEN'), orgID: process.env.DEPOT_ORG_ID})

const SYSTEM_IMAGE = 'system-images;android-36;google_apis;x86_64'
const SDK_BIN = '"$ANDROID_HOME/cmdline-tools/latest/bin"'
const ADB = '"$ANDROID_HOME/platform-tools/adb"'
const EMULATOR = '"$ANDROID_HOME/emulator/emulator"'
const LOG = '/tmp/emulator.log'
const EMULATOR_FLAGS = '-no-window -gpu swiftshader_indirect -no-audio -no-snapshot -no-boot-anim -no-metrics'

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

step('Booting a sandbox on the PVM kernel')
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
  runtime: {kernel: 'pvm'},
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
  if (box.runtime?.kernel !== 'pvm') {
    throw new Error("runtime.kernel: 'pvm' was not applied; this sandbox booted on the default kernel")
  }
  step('Installing the emulator and a system image')
  t0 = Date.now()
  await sh(box, `(yes || true) | ${SDK_BIN}/sdkmanager --licenses > /dev/null`)
  await sh(box, `${SDK_BIN}/sdkmanager "platform-tools" "emulator" "${SYSTEM_IMAGE}" > /dev/null`)
  // An image that prepares the emulator for the PVM kernel leaves a link here.
  if (!(await sh(box, `[ -L ${EMULATOR} ] && echo yes || true`))) {
    throw new Error('this sandbox image does not set up the emulator for the PVM kernel; it needs a newer image')
  }
  await sh(box, `echo no | ${SDK_BIN}/avdmanager create avd -n test -k "${SYSTEM_IMAGE}" -d pixel_6`)
  ok(`done in ${yellow(secs(Date.now() - t0))}`)

  step('Booting the emulator')
  // The emulator outlives this command, so it runs detached and leaves a marker when it exits.
  t0 = Date.now()
  await box.runCommand({
    cmd: '/bin/bash',
    args: ['-c', `${EMULATOR} -avd test ${EMULATOR_FLAGS} > ${LOG} 2>&1; touch ${LOG}.exited`],
    env,
    detached: true,
  })
  const boot = await sh(
    box,
    `until [ "$(${ADB} shell getprop sys.boot_completed 2> /dev/null | tr -d "\\r")" = 1 ]; do
       if [ -e ${LOG}.exited ]; then echo "the emulator exited before Android booted:"; tail -n 20 ${LOG}; exit 0; fi
       if [ "$SECONDS" -ge 300 ]; then echo "Android did not boot within 300 seconds"; exit 0; fi
       sleep 1
     done`,
  )
  if (boot) throw new Error(boot)
  ok(`Android booted in ${yellow(secs(Date.now() - t0))}`)

  step('Talking to it over adb')
  const release = await sh(box, `${ADB} shell getprop ro.build.version.release`)
  const fingerprint = await sh(box, `${ADB} shell getprop ro.build.fingerprint`)
  const kernel = await sh(box, `${ADB} shell uname -r`)
  const gms = await sh(box, `${ADB} shell pm path com.google.android.gms | head -n 1`)
  ok(`Android ${release} — ${fingerprint}`)
  ok(`guest kernel ${kernel}, Google Play services ${gms ? 'present' : 'missing'}`)

  const line = cyan('─'.repeat(64))
  console.log(`\n${line}`)
  console.log(`  ${bold('The emulator is running')} in sandbox ${green(box.sandboxId)}`)
  console.log(`\n  ${bold('From the SDK')}  box.runCommand() with: ${ADB} shell ...`)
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
