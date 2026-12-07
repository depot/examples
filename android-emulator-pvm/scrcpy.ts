// The stock Android emulator on a Depot sandbox (PVM kernel), with a WireGuard link
// to your machine so scrcpy can show and control its screen.
//
//   DEPOT_TOKEN=... pnpm scrcpy <your WireGuard public key> <your public IPv4>:<UDP port>
//
// Prints a wireproxy config for your side, then waits. Ctrl-C kills the sandbox.

import {createClient, Sandbox} from '@depot/sandbox'

const SYSTEM_IMAGE = 'system-images;android-36;google_apis;x86_64'
const SDK_BIN = '"$ANDROID_HOME/cmdline-tools/latest/bin"'
const ADB = '"$ANDROID_HOME/platform-tools/adb"'
const LOG = '/tmp/emulator.log'
const EMULATOR_FLAGS = '-no-window -gpu swiftshader_indirect -no-audio -no-snapshot -no-boot-anim -no-metrics'
const TIMEOUT_MINUTES = 60
// The link's private addresses, the sandbox's UDP port and the adb port on your machine.
const SANDBOX_ADDR = '10.89.0.1'
const VIEWER_ADDR = '10.89.0.2'
const SANDBOX_PORT = 51821
const LOCAL_ADB = '127.0.0.1:5557'

const usage = (problem: string): never => {
  console.error(`${problem}\nusage: pnpm scrcpy <WireGuard public key> <public IPv4>:<UDP port>`)
  process.exit(2)
}
const [viewerKey, viewerEndpoint] = process.argv.slice(2)
if (!viewerKey || !viewerEndpoint) usage('Two arguments are required.')
if (Buffer.from(viewerKey, 'base64').length !== 32) usage('The first argument is not a WireGuard public key.')
const [viewerHost, viewerPort, ...rest] = viewerEndpoint.split(':')
const port = Number(viewerPort)
if (!viewerHost || rest.length > 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
  usage('The second argument must look like 203.0.113.7:51821.')
}
if (!process.env.DEPOT_TOKEN) throw new Error('Missing required env var DEPOT_TOKEN')
const client = createClient({token: process.env.DEPOT_TOKEN, orgID: process.env.DEPOT_ORG_ID})

// runCommand executes argv directly with no shell, so pipes and `$VARS` need bash.
// Arguments after the script arrive as $1, $2, so nothing you pass is spliced into shell text.
// The Android SDK is on the base image, but ANDROID_HOME is not set for commands.
const env = {ANDROID_HOME: '/usr/local/lib/android/sdk'}
const sh = async (box: Sandbox, script: string, {args = [] as string[], sudo = false} = {}): Promise<string> => {
  const cmd = await box.runCommand({cmd: '/bin/bash', args: ['-c', script, 'bash', ...args], env, sudo})
  const out = await cmd.output('stdout')
  const {exitCode} = await cmd.wait()
  if (exitCode !== 0) {
    const stderr = (await cmd.output('stderr')).trim().split('\n').slice(-5).join('\n')
    throw new Error(`command exited ${exitCode}: ${script.trim().split('\n')[0]}\n${stderr}`)
  }
  return out.trim()
}

// Ctrl-C while the sandbox is still being created: wait for it, then kill it.
let interrupted = false
const interruptedEarly = () => {
  interrupted = true
}
process.on('SIGINT', interruptedEarly)
const created = Date.now()
const box = await Sandbox.create(client, {
  runtime: {kernel: 'pvm'},
  resources: {vcpus: 8, memoryMb: 32768},
  timeoutMinutes: TIMEOUT_MINUTES,
})
const kill = () =>
  box.kill().then(
    () => console.log('\nsandbox killed'),
    (err) => console.error(`\ncould not kill sandbox ${box.sandboxId}: ${err instanceof Error ? err.message : err}`),
  )
process.once('SIGINT', () => void kill().then(() => process.exit(130)))
process.off('SIGINT', interruptedEarly)
if (interrupted) {
  await kill()
  process.exit(130)
}
console.log(`Sandbox ${box.sandboxId} is up.`)

try {
  if (box.runtime?.kernel !== 'pvm') {
    throw new Error("runtime.kernel: 'pvm' was not applied; this sandbox booted on the default kernel")
  }
  if (!(await sh(box, 'command -v depot-android-emulator || true'))) {
    throw new Error('depot-android-emulator is not on this sandbox image; it needs a newer image')
  }

  await sh(box, `(yes || true) | ${SDK_BIN}/sdkmanager --licenses > /dev/null`)
  await sh(box, `${SDK_BIN}/sdkmanager "platform-tools" "emulator" "${SYSTEM_IMAGE}" > /dev/null`)
  await sh(box, `echo no | ${SDK_BIN}/avdmanager create avd -n test -k "${SYSTEM_IMAGE}" -d pixel_6`)
  console.log('Emulator and system image installed.')

  // The emulator outlives this command, so it runs detached and leaves a marker when it exits.
  await box.runCommand({
    cmd: '/bin/bash',
    args: ['-c', `depot-android-emulator -avd test ${EMULATOR_FLAGS} > ${LOG} 2>&1; touch ${LOG}.exited`],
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
  console.log('Android booted.')

  // The emulator listens for adb on the sandbox's loopback only. The WireGuard interface
  // accepts one peer, your key, and socat forwards adb to the interface's private address.
  const link = await sh(
    box,
    `set -e
     if ! command -v wg >/dev/null || ! command -v socat >/dev/null; then
       apt-get update -qq >/dev/null 2>&1
       DEBIAN_FRONTEND=noninteractive apt-get install -y -qq wireguard-tools socat >/dev/null 2>&1
     fi
     umask 077
     mkdir -p /etc/wireguard
     wg genkey > /etc/wireguard/scrcpy.key
     ip link add wg0 type wireguard
     wg set wg0 listen-port ${SANDBOX_PORT} private-key /etc/wireguard/scrcpy.key \\
       peer "$1" allowed-ips ${VIEWER_ADDR}/32 endpoint "$2" persistent-keepalive 1
     ip addr add ${SANDBOX_ADDR}/30 dev wg0
     ip link set wg0 up
     setsid nohup socat TCP-LISTEN:5555,bind=${SANDBOX_ADDR},fork,reuseaddr TCP:127.0.0.1:5555 \\
       </dev/null >/var/log/socat-adb.log 2>&1 &
     key=$(wg pubkey < /etc/wireguard/scrcpy.key)
     ip=$(curl -fsS -m 10 https://checkip.amazonaws.com)
     echo "$key $ip"`,
    {args: [viewerKey, viewerEndpoint], sudo: true},
  )
  const [sandboxKey, sandboxIp] = link.split(' ')
  if (!sandboxKey || !sandboxIp) throw new Error('could not read the sandbox public key and address')

  console.log(`
Save this as wireproxy.conf, with your private key on the PrivateKey line:

[Interface]
PrivateKey = <your private key>
Address = ${VIEWER_ADDR}/32
ListenPort = ${port}

[Peer]
PublicKey = ${sandboxKey}
Endpoint = ${sandboxIp}:${SANDBOX_PORT}
AllowedIPs = ${SANDBOX_ADDR}/32
PersistentKeepalive = 1

[TCPClientTunnel]
BindAddress = ${LOCAL_ADB}
Target = ${SANDBOX_ADDR}:5555

Then, on your machine:

  wireproxy -c wireproxy.conf
  adb connect ${LOCAL_ADB}
  scrcpy -s ${LOCAL_ADB} --no-audio --force-adb-forward

Press Ctrl-C to kill the sandbox. It times out after ${TIMEOUT_MINUTES} minutes.`)

  // Nothing else keeps Node alive, so hold a timer until Ctrl-C or the sandbox's own timeout.
  await new Promise((resolve) => setTimeout(resolve, TIMEOUT_MINUTES * 60_000 - (Date.now() - created)))
  console.log(`\nThe sandbox reached its ${TIMEOUT_MINUTES}-minute timeout.`)
  process.exit(0)
} catch (err) {
  console.error(`\n✗ ${err instanceof Error ? err.message : err}`)
  await kill()
  process.exit(1)
}
