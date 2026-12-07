# The Android emulator on the PVM kernel

The stock Android emulator needs `/dev/kvm`. Depot's runners and sandboxes do not expose hardware
nested virtualization, so on the default kernel there is no usable `/dev/kvm` and the emulator
cannot start with acceleration. The PVM kernel is an alternative kernel for the runner or sandbox
that provides a working `/dev/kvm` anyway. It runs the nested guest's kernel as an ordinary
unprivileged process and handles its privileged operations in software, so nothing extra is asked
of the host CPU.

With it, the emulator commands you already use boot Google's official system images, Play services
included.

> **Before you start.** The PVM kernel is opt-in: you ask for it per job or per sandbox, and nothing
> changes for jobs that don't. It is x86-64 only — there is no PVM kernel for arm64. It is also in
> limited availability, enabled per organization; [contact us](https://depot.dev/help) to have it
> turned on. A job from an organization without it, or on an arm64 image, fails as soon as it starts
> rather than silently falling back to the default kernel:
>
> ```
> Dispatch failed: The PVM kernel (kernel: pvm) was requested, but it is in limited availability and
> is not enabled for this organization. Contact https://depot.dev/help to request access, or remove
> the kernel option to use the default kernel.
> ```
>
> The job also needs `depot-android-emulator`, the helper described below, which is on the default
> runner image. The example checks for it first and stops with a clear message if it is missing, as
> it will be on an older image.

What's here:

- [`../.depot/workflows/android-emulator-pvm.yml`](../.depot/workflows/android-emulator-pvm.yml) — a
  Depot CI job that runs `sdkmanager` and `avdmanager`, boots the emulator headless, installs an app
  and checks it over adb.
- [`sandbox.ts`](sandbox.ts) — the same boot on a sandbox, with the Sandbox SDK.
- [`scrcpy.ts`](scrcpy.ts) — the same sandbox with a private link to your machine, so you can watch
  and control the emulator's screen with scrcpy.

## Run it in Depot CI

The opt-in is one key, `kernel: pvm`, in the object form of `runs-on`:

```yaml
jobs:
  android:
    runs-on:
      size: 8x32
      kernel: pvm
    env:
      ANDROID_HOME: /usr/local/lib/android/sdk
    steps:
      - name: Install the emulator and a system image
        run: |
          echo "$ANDROID_HOME/cmdline-tools/latest/bin" >> "$GITHUB_PATH"
          echo "$ANDROID_HOME/platform-tools" >> "$GITHUB_PATH"
          SDKMANAGER="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
          (yes || true) | "$SDKMANAGER" --licenses > /dev/null
          "$SDKMANAGER" "platform-tools" "emulator" "system-images;android-36;google_apis;x86_64" > /dev/null

      - name: Create the AVD
        run: echo no | avdmanager create avd -n test -k "system-images;android-36;google_apis;x86_64" -d pixel_6

      - name: Boot the emulator
        run: |
          nohup depot-android-emulator -avd test -no-window -gpu swiftshader_indirect \
            -no-audio -no-snapshot -no-boot-anim -no-metrics > emulator.log 2>&1 &
          until [ "$(adb shell getprop sys.boot_completed 2> /dev/null | tr -d "\r")" = 1 ]; do sleep 1; done
```

`size: 8x32` is 8 vCPUs and 32 GB. The Android SDK command-line tools are already on the runner
image at `/usr/local/lib/android/sdk`, but `ANDROID_HOME` is not set for job steps, so the job sets
it. `sdkmanager` then only downloads the emulator and the system image, which took 25–40 seconds in
our testing.

The one difference from a workflow you'd write elsewhere is `depot-android-emulator` in place of
`emulator`. It is a small wrapper on the runner image that starts the stock emulator with a guest
kernel and firmware built for PVM, and it takes the same arguments as `emulator`. The workflow file
adds two checks left out above: the job fails at once with a clear message if the runner image does
not have the wrapper, and it prints `emulator.log` and stops if the emulator exits before Android
has booted. Run on a job
without `kernel: pvm`, it exits with a message that names the missing option.

The remaining steps are the same adb check as the [redroid example](../android-redroid): install a
pinned APK, launch it, assert that it is the foreground activity, and take a screenshot that must
not be blank. The job then runs `adb emu kill` and uploads the screenshot and `emulator.log`.

Depot CI workflows live in `.depot/workflows/`, not `.github/workflows/`. You can run this one
straight off your working tree, no commit needed:

```bash
depot ci run --workflow .depot/workflows/android-emulator-pvm.yml --follow
```

### With `android-emulator-runner`

[`reactivecircus/android-emulator-runner`](https://github.com/ReactiveCircus/android-emulator-runner)
launches `emulator` itself, so it cannot call the wrapper. Ask the wrapper for the arguments it would
add, and pass them through the action's `emulator-options`:

```yaml
      - name: Install the system image and get the PVM emulator arguments
        id: pvm
        run: |
          IMAGE="system-images;android-36;google_apis;x86_64"
          "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" "$IMAGE" > /dev/null
          echo "args=$(depot-android-emulator print-args "$IMAGE")" >> "$GITHUB_OUTPUT"

      - uses: reactivecircus/android-emulator-runner@v2
        with:
          api-level: 36
          target: google_apis
          arch: x86_64
          emulator-options: -no-window -gpu swiftshader_indirect -no-audio -no-snapshot -no-boot-anim ${{ steps.pvm.outputs.args }}
          script: adb shell getprop ro.build.fingerprint
```

We tested this in two halves. The action booted API 36 on the PVM kernel and ran its script with a
guest kernel, ramdisk and firmware passed through `emulator-options` by hand; and the `print-args`
output booted an emulator launched with the same command line the action builds. The two have not
yet been run together, so treat this variant as likely to work rather than tested end to end.

## Run it on a sandbox

On a sandbox the opt-in is `runtime: {kernel: 'pvm'}`:

```ts
const box = await Sandbox.create(client, {
  runtime: {kernel: 'pvm'},
  resources: {vcpus: 8, memoryMb: 32768},
})
```

```bash
pnpm install
DEPOT_TOKEN=... pnpm start
```

The script installs the emulator and a system image, creates the AVD, and boots the emulator
headless as a detached command. It then reads the Android version, build fingerprint and guest
kernel over adb, and waits. Ctrl-C kills the sandbox; left alone, it times out after 60 minutes.

```
▸ Booting a sandbox on the PVM kernel
  ✓ 8nv50kw8mm1m1tm in 3.9s

▸ Installing the emulator and a system image
  ✓ done in 27.3s

▸ Booting the emulator
  ✓ Android booted in 34.6s

▸ Talking to it over adb
  ✓ Android 16 — google/sdk_gphone64_x86_64/emu64xa:16/BE2A.250530.026.F3/13894323:userdebug/dev-keys
  ✓ guest kernel 6.12.97-pvmemu, Google Play services present
```

This run was on a test setup; see the timings below for what we measured with `kernel: pvm`.

### Environment variables

| Variable        | Required | Description                                                        |
| --------------- | -------- | ------------------------------------------------------------------ |
| `DEPOT_TOKEN`   | yes      | Your Depot API token.                                              |
| `DEPOT_ORG_ID`  | no       | Organization id, for app/service tokens or multi-org user tokens.  |

## Watch the screen with scrcpy

[`scrcpy.ts`](scrcpy.ts) boots the emulator on a sandbox as above and adds a private WireGuard link
to your machine, so [scrcpy](https://github.com/Genymobile/scrcpy) can show the emulator's screen
in a window and send it your mouse and keyboard. The steps, the tools you need and the limits are
the same as in the [redroid example](../android-redroid/README.md#watch-the-screen-with-scrcpy);
read that first. Only the ports differ, so both can run at once:

```bash
pnpm install
DEPOT_TOKEN=... pnpm scrcpy <your public key> <your public ip>:51821
```

Save the config it prints as `wireproxy.conf` with your private key filled in, then:

```bash
wireproxy -c wireproxy.conf
adb connect 127.0.0.1:5557
scrcpy -s 127.0.0.1:5557 --no-audio --force-adb-forward
```

Ctrl-C in the script's terminal kills the sandbox; left alone, it times out after 60 minutes.

- `--force-adb-forward`: keep it. Without it scrcpy often failed to connect to the emulator in our
  testing (`Server connection failed`). With it, it connected every time.
- `--no-audio`: the emulator is started with `-no-audio`, so there is nothing to hear.
- The script uses the `google_apis` system image. It has Google Play services but no Play Store
  app, and adb connects without an authorization prompt. A `google_apis_playstore` image is a
  production build: it shows an "Allow USB debugging?" prompt for your adb key, which you would
  have to accept from inside the sandbox first. We have not run this script with that image.
- The emulator's screen is 1080x2400, encoded in software. A screen that is not changing sends few
  frames; that is the encoder, not a stall.

## How fast is it?

In our testing, with 8 vCPUs and 32 GB, across API 34 to 36:

| Step                                                                  | Time              |
| --------------------------------------------------------------------- | ----------------- |
| Emulator launch to `sys.boot_completed`, AVD that has booted before   | 19–22 seconds     |
| Emulator launch to `sys.boot_completed`, brand-new AVD (first boot)   | 32–42 seconds     |
| Installing the same 12 MB APK                                         | 3–10 seconds      |
| The whole example job                                                 | about 90 seconds  |

First boots took 32 to 42 seconds, across nine runs on API 34 to 36. Later boots of the same AVD took
19 to 22 seconds, across nine boots on API 36. The whole example job took 85 or 86 seconds in each of
three runs. The example waits up to 300 seconds for Android to boot.

## How it compares to redroid

redroid is faster to start and faster to run, because nothing is virtualized, and it needs a smaller
change to the runner (`kernel: android` keeps the default kernel). Under PVM, straight
computation inside the emulator runs at essentially full speed — within about 4% in our
measurements on AMD hosts — but anything that enters the guest kernel pays for the software
handling. A file `stat` or a small write takes about 2x as long, a minimal system call and a page
fault 5–6x, and creating a process about 10x. Android boots, installs and launches apps comfortably
at that cost, but a test suite heavy on process creation or I/O will run slower than it would on
hardware-accelerated KVM. Commands run directly on the runner, outside the emulator, were not
measurably slower on the PVM kernel. Intel hosts were not measured.

## Tested images

| System image                                            | Result in our testing                              |
| ------------------------------------------------------- | -------------------------------------------------- |
| `system-images;android-34;google_apis;x86_64`           | Boots                                              |
| `system-images;android-35;google_apis;x86_64`           | Boots                                              |
| `system-images;android-35;google_atd;x86_64`            | Boots                                              |
| `system-images;android-36;google_apis;x86_64`           | Boots; this example installs and runs an app on it |
| `system-images;android-36;google_apis_playstore;x86_64` | Boots; the Play Store opens to its sign-in screen  |
| API 37.0                                                | Not supported: system services abort; the helper refuses it by default |
| API 30, 31 and 33                                       | Do not boot (the graphics service crashes)         |

Only x86_64 images are supported. `depot-android-emulator` refuses the images in the last two rows,
and any other image it has not been tested with, unless you set
`DEPOT_ANDROID_EMULATOR_ALLOW_UNTESTED=1`.

## Known gaps

- Telephony starts (the SIM reports ready with an operator), but calls and SMS are untested.
- Graphics are rendered in software (`-gpu swiftshader_indirect`). There is no hardware-accelerated
  GPU.
- Emulator snapshots are untested. The example always cold boots (`-no-snapshot`).
- The guest logs one module-loader abort at early boot; it is expected with the replacement kernel
  and does not affect the boot.
- Not tested by us: more than 4 emulator CPU cores, audio, camera, signing in to the Play Store, and
  long soak runs.
- x86-64 only, and in limited availability (see "Before you start" above).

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

These examples are Depot CI workflows and Sandbox SDK scripts. Depot's GitHub Actions runners do not
have either kernel option.

> This applies to `sandbox.ts` and `scrcpy.ts` only; the CI workflow does not need the SDK. The Sandbox SDK is in
> private beta. [Contact us](https://depot.dev/help) to request access for your organization.
