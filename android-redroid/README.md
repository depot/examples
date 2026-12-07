# Android as a container (redroid)

[redroid](https://github.com/remote-android/redroid-doc) runs Android as an ordinary Docker
container. It shares the Linux kernel of the machine it runs on instead of booting a virtual device,
so there is no emulator and no `/dev/kvm` involved: Android is up in seconds and apps run at the
machine's native speed. The trade is that there are no Google Play services.

> **Before you start.** Android needs two kernel settings that are off by default on Depot runners;
> `kernel: android` turns them on for this job or sandbox, and nothing changes for jobs that don't
> ask. The option is in limited availability, enabled per organization;
> [contact us](https://depot.dev/help) to have it turned on. Without it the job fails as soon as it
> starts, rather than running where Android cannot boot:
>
> ```
> Dispatch failed: The Android kernel option (kernel: android) was requested, but it is in limited
> availability and is not enabled for this organization. Contact https://depot.dev/help to request
> access, or remove the kernel option to use the default kernel.
> ```

What's here:

- [`../.depot/workflows/android-redroid.yml`](../.depot/workflows/android-redroid.yml) — a Depot CI
  job that starts Android, installs an app, launches it and checks it is on screen, all over adb.
- [`sandbox.ts`](sandbox.ts) — a Sandbox SDK script that does the same boot on a sandbox and leaves
  it running for you to use.
- [`scrcpy.ts`](scrcpy.ts) — the same sandbox with a private link to your machine, so you can watch
  and control the screen with scrcpy.

## Run it in Depot CI

The opt-in is one key, `kernel: android`, in the object form of `runs-on`. After that, starting
Android is one `docker run` followed by a wait for boot:

```yaml
jobs:
  android:
    runs-on:
      size: 8x32
      kernel: android
    env:
      ANDROID_HOME: /usr/local/lib/android/sdk
      ANDROID_SERIAL: 127.0.0.1:5555
    steps:
      - name: Start Android
        run: |
          docker run -d --name redroid --privileged -p 127.0.0.1:5555:5555 \
            redroid/redroid:13.0.0-latest@sha256:41e5f0c1ff27a4a474c474e5595168cedf6c40fc5dd102c5617f48c80f511e9e \
            androidboot.redroid_gpu_mode=guest

      - name: Wait for boot
        run: |
          echo "$ANDROID_HOME/platform-tools" >> "$GITHUB_PATH"
          timeout 120 bash -c 'until [ "$(docker exec redroid getprop sys.boot_completed 2>/dev/null)" = 1 ]; do sleep 1; done'
          "$ANDROID_HOME/platform-tools/adb" connect "$ANDROID_SERIAL"
          timeout 60 "$ANDROID_HOME/platform-tools/adb" wait-for-device
```

`size: 8x32` is 8 vCPUs and 32 GB; leave `size` out and the job gets 2 vCPUs and 8 GB. The Android
SDK, adb included, is already on the runner image at `/usr/local/lib/android/sdk`, but `ANDROID_HOME`
is not set for job steps, so the job sets it. From there it is plain adb. The rest of the workflow installs a pinned F-Droid client APK with
`adb install -g`, launches it, waits for it to be the foreground activity, takes a screenshot and
fails if the frame is blank. The screenshot is uploaded as an artifact.

To test your own app, replace those steps with your own `adb install` and `adb shell am instrument`,
or point Gradle's `connectedAndroidTest` at the device — `ANDROID_SERIAL` is already set. We have
not run either of those ourselves in this example; the workflow stops at the adb check described
above.

Depot CI workflows live in `.depot/workflows/`, not `.github/workflows/`. You can run this one
straight off your working tree, no commit needed:

```bash
depot ci run --workflow .depot/workflows/android-redroid.yml --follow
```

Three notes on the `docker run` line:

- `--privileged` is required. Android's init needs to mount filesystems and create device nodes.
- The image is pinned by tag and by digest, so bump both together.
- `androidboot.redroid_gpu_mode=guest` selects software rendering, which is the only mode available
  here.

## Run it on a sandbox

On a sandbox the opt-in is `runtime: {kernel: 'android'}`:

```ts
const box = await Sandbox.create(client, {
  runtime: {kernel: 'android'},
  resources: {vcpus: 8, memoryMb: 32768},
})
```

```bash
pnpm install
DEPOT_TOKEN=... pnpm start
```

The script boots a sandbox, starts the same container, waits for boot, prints the Android version
and package count read over adb, and then waits. Ctrl-C kills the sandbox; left alone, it times out
after 60 minutes.

```
▸ Booting a sandbox with the Android kernel settings
  ✓ w6lld7hm1jm3fls in 2.8s

▸ Starting Android
  ✓ container started in 8.2s, Android booted in 17.2s

▸ Talking to it over adb
  ✓ Android 13, 102 packages, ABIs x86_64,arm64-v8a,x86,armeabi-v7a,armeabi
```

This run was on a test image, where the first boot is slow. With `kernel: android` we measured about
3 seconds; see the timings below.

adb is published on the sandbox's loopback address only, because adb over TCP has no
authentication. Drive it through `box.runCommand()`, as the script does.

### Environment variables

| Variable        | Required | Description                                                        |
| --------------- | -------- | ------------------------------------------------------------------ |
| `DEPOT_TOKEN`   | yes      | Your Depot API token.                                              |
| `DEPOT_ORG_ID`  | no       | Organization id, for app/service tokens or multi-org user tokens.  |

## Watch the screen with scrcpy

[scrcpy](https://github.com/Genymobile/scrcpy) shows an Android device's screen in a window on your
machine and sends it your mouse and keyboard, all over adb. The sandbox keeps adb on its loopback
address, so [`scrcpy.ts`](scrcpy.ts) sets up a private WireGuard link between your machine and the
sandbox and you run adb through that. Nothing on your machine needs root.

You need `scrcpy`, `adb`, `wg` (from wireguard-tools, only to make a key) and
[wireproxy](https://github.com/windtf/wireproxy), a WireGuard client that runs as an ordinary
program. On macOS:

```bash
brew install scrcpy wireguard-tools
brew install --cask android-platform-tools
go install github.com/windtf/wireproxy/cmd/wireproxy@v1.1.3
```

`go install` puts `wireproxy` in `$(go env GOPATH)/bin`. Add that directory to your `PATH`, or run
it from there.

**1. Make a key pair and find your public address.**

```bash
umask 077
wg genkey > viewer.key
wg pubkey < viewer.key
curl -s https://checkip.amazonaws.com
```

**2. Start the sandbox.** Pass your public key, and your public IPv4 address with a UDP port of
your choice:

```bash
pnpm install
DEPOT_TOKEN=... pnpm scrcpy <your public key> <your public ip>:51820
```

The script boots a sandbox, starts Android, brings up WireGuard in the sandbox and prints the
config for your side. Ctrl-C kills the sandbox; left alone, it times out after 60 minutes.

```
Sandbox <sandbox id> is up.
Android booted.

Save this as wireproxy.conf, with your private key on the PrivateKey line:

[Interface]
PrivateKey = <your private key>
Address = 10.88.0.2/32
ListenPort = 51820

[Peer]
PublicKey = <the sandbox's public key>
Endpoint = <the sandbox's public ip>:51820
AllowedIPs = 10.88.0.1/32
PersistentKeepalive = 1

[TCPClientTunnel]
BindAddress = 127.0.0.1:5556
Target = 10.88.0.1:5555
```

**3. Bring up your side.** Save that as `wireproxy.conf`, put the contents of `viewer.key` on the
`PrivateKey` line, and leave wireproxy running in a second terminal:

```bash
wireproxy -c wireproxy.conf
```

**4. Connect.**

```bash
adb connect 127.0.0.1:5556
scrcpy -s 127.0.0.1:5556 --no-audio --force-adb-forward
```

Keep both flags:

- `--no-audio`: in our testing scrcpy's server on the device was killed when it tried to start
  audio capture on this image.
- `--force-adb-forward`: scrcpy's default way of connecting (`adb reverse`) failed over this link in
  our testing. With the flag it connected every time.

Things to know:

- Neither end needs an open inbound port. The link comes up because both ends send to each other at
  the same time, which needs your router to keep the UDP port you chose. Many home routers do.
  Carrier-grade NAT, some corporate networks and phone hotspots can rewrite the port, and the link
  may not come up there.
- The sandbox is given your public address when it starts. If your address changes, start again
  from step 2.
- Only the holder of your private key can reach adb through the link: the sandbox's WireGuard
  interface accepts one peer, and adb is otherwise on the sandbox's loopback only. On your machine
  the link is a local port, `127.0.0.1:5556`, that any local program can use, and adb on this image
  has no authentication. The sandbox's own private key is generated in the sandbox and never
  leaves it.
- The script installs `socat` (and `wireguard-tools`, if missing) in the sandbox with `apt-get`.

We ran this from one macOS machine on one network, with scrcpy 5.0.1. Other networks and
other operating systems are untested.

## How fast is it?

In our testing, on an 8-vCPU runner:

| Step                                             | Time              |
| ------------------------------------------------ | ----------------- |
| Pulling the 2 GB image                           | 14–16 seconds     |
| `docker run` to `sys.boot_completed`             | about 3 seconds   |
| Installing a 12 MB APK                           | under a second    |
| The whole example job, from queued to finished   | 31–38 seconds     |

The boot took 2.8 to 2.9 seconds in each of six runs, first boot or later. The job time is from
three runs.

A CPU-bound benchmark ran in the same time inside Android as directly on the runner (2.02 s against
2.01 s), because it is the same kernel running the same code.

## Limits

- No Google Play services and no Play Store. The image is built from the Android Open Source
  Project, so apps that need Google sign-in, Maps, Firebase Cloud Messaging or Play Integrity will
  not work. Use the [emulator example](../android-emulator-pvm) for those.
- It is a privileged container sharing the VM's kernel, not an isolated virtual device. On Depot
  that VM is yours alone and is thrown away after the job, but inside it Android is not sandboxed
  from the rest of the job.
- Rendering is in software. There is no GPU.
- This example is x86-64. The pinned image lists arm64 and armeabi ABIs, so ARM-only apps should
  run through translation, but we have not tested that.
- On arm64, `kernel: android` works in a sandbox created through the SDK (`architecture: 'arm64'`),
  with two differences. The pinned image exits immediately there, so use the 64-bit-only build,
  `redroid/redroid:13.0.0_64only-latest@sha256:5a42a569ee1d7c71796c0385e906cbaa4c3e0a162a56d9f26b29bdb1befac13b`,
  which booted in about 4 seconds in our testing. And the arm64 image has no Android SDK, so install
  adb yourself. A Depot CI job with `kernel` runs on x86-64 today.
- This example pins Android 13. redroid publishes other versions; we have only tested this one.
- It needs `kernel: android`. On a runner or sandbox without it the container starts but Android
  never finishes booting.

## Which one should I use?

There are two ways to run Android on Depot, and they trade startup speed against how closely the
device matches a Google one.

|                            | [android-redroid](../android-redroid)                                                    | [android-emulator-pvm](../android-emulator-pvm)                                            |
| -------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| What it is                 | Android running as a Docker container on the runner's own kernel                         | The stock Android emulator with Google's official system images                            |
| Boot time (in our testing) | About 3 seconds, after a 14-second image pull                                            | 32–42 seconds for a brand-new AVD, 19–22 seconds once it has booted before                  |
| Google Play services       | No                                                                                       | Yes (with a `google_apis` or `google_apis_playstore` image)                                |
| Opt-in                     | `kernel: android` — the default kernel with two settings changed                         | `kernel: pvm` — a different kernel that provides `/dev/kvm`                                |
| Availability               | Limited; enabled per organization                                                        | Limited; enabled per organization                                                          |
| Architectures              | x86-64 in this example; arm64 with a different image tag and your own adb                | x86-64 only                                                                                |
| Best when                  | You want speed and don't need Google services                                            | You need Google's images or Play services, or your pipeline already drives `emulator`      |

The two are not exclusive: both can run in the same workflow as separate jobs.

## Where this runs

This example is a Depot CI workflow and a Sandbox SDK script. Depot's GitHub Actions runners do not
have the `kernel: android` option.

> This applies to `sandbox.ts` and `scrcpy.ts` only; the CI workflow does not need the SDK. The Sandbox SDK is in
> private beta. [Contact us](https://depot.dev/help) to request access for your organization.
