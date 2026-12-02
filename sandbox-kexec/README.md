# Boot your own kernel with kexec

A Depot sandbox boots a kernel that Depot builds. `kexec` lets a running Linux system load a
different kernel and jump straight into it, and a sandbox survives that jump: it keeps its ID, its
disk and its network address, and about a second later it answers commands again on the kernel you
chose.

That is useful when your code has to run on a particular kernel: testing against the kernel your
servers run, trying a newer release, or loading kernel modules, which Depot's own kernel does not
support.

> **Before you start.** This works on x86-64 and arm64 sandboxes created through the Sandbox SDK. It
> needs no special option: every such sandbox can do it. The Sandbox SDK is in private beta;
> [contact us](https://depot.dev/help) to request access for your organization.

What's here:

- [`sandbox.ts`](sandbox.ts) — a Sandbox SDK script that boots a sandbox, jumps into an Ubuntu
  kernel, checks what survived and leaves the sandbox running for you to use.
- [`load-kernel.sh`](load-kernel.sh) — the script it runs inside the sandbox to install the kernel
  and get it ready for the jump.

## Run it

```bash
pnpm install
DEPOT_TOKEN=... pnpm start
```

```
▸ Booting a sandbox
  ✓ t4q16cppczrhp6t in 1.8s
  ✓ it booted Linux 6.12.115+

▸ Staging linux-image-virtual
  ✓ Linux 6.8.0-151-generic loaded in 9.5s

▸ Jumping into it
  ✓ the sandbox answered on the new kernel after 0.9s

▸ Checking what survived
  ✓ Linux 6.8.0-151-generic, up for 0.93s
  ✓ the disk: ~/before-kexec.txt says "written before the jump"
  ✓ Docker and the network: docker run hello-world pulled and ran
```

Ctrl-C kills the sandbox; left alone, it times out after 60 minutes.

The kernel comes from an Ubuntu package, `linux-image-virtual` by default, which is Ubuntu 24.04's
standard 6.8 kernel. Set `KERNEL_PACKAGE` to pick another one:

```bash
DEPOT_TOKEN=... KERNEL_PACKAGE=linux-image-virtual-hwe-24.04 pnpm start   # Linux 7.0
```

The sandbox is x86-64 unless you ask for arm64:

```bash
DEPOT_TOKEN=... ARCHITECTURE=arm64 pnpm start
```

### Environment variables

| Variable         | Required | Description                                                       |
| ---------------- | -------- | ----------------------------------------------------------------- |
| `DEPOT_TOKEN`    | yes      | Your Depot API token.                                             |
| `DEPOT_ORG_ID`   | no       | Organization id, for app/service tokens or multi-org user tokens. |
| `KERNEL_PACKAGE` | no       | Ubuntu kernel package to boot. Default `linux-image-virtual`.     |
| `ARCHITECTURE`   | no       | `amd64` (default) or `arm64`.                                     |

## How it works

There are three steps: get a kernel ready, jump, and wait for the sandbox to answer again.

**Getting the kernel ready** is [`load-kernel.sh`](load-kernel.sh). It installs `kexec-tools` and
the kernel package with `apt-get`, then loads the kernel with `kexec -l`, passing the command line
the sandbox booted with:

```bash
kexec -l "/boot/vmlinuz-$version" --initrd=/boot/initramfs-kexec.gz --command-line="$(cat /proc/cmdline)"
```

The part that is specific to Depot is the initramfs. A sandbox is run by a small init program from
Depot. It is PID 1, it sets up the network, and it is what receives the commands you send, so it has
to be PID 1 on the new kernel too. It is not a file on the sandbox's disk, but a running copy is
always readable at `/proc/1/exe`. The script puts that copy in a new initramfs.

The init needs four drivers that Depot's kernel has built in and Ubuntu's kernels ship as loadable
modules: `qemu_fw_cfg`, which is where the init reads its configuration, and `vsock` with its two
virtio transport modules, which is how commands reach the sandbox. So the initramfs starts with a
five-line wrapper that loads those modules and then hands over to the init:

```sh
#!/bin/busybox sh
for module in $(/bin/busybox cat /modules/order); do
  /bin/busybox insmod "/modules/$module.ko"
done
exec /sandbox-init "$@"
```

On arm64 the wrapper loads a fifth module, `rtc-pl031`, the clock device. An arm64 kernel reads the
date from it at boot, and Ubuntu ships that driver as a module too. Without it the new kernel
starts in 1970, the sandbox stops accepting commands, and it is ended about 25 seconds after the
jump. x86-64 gets the date another way and does not need it.

**The jump** is one command:

```ts
await box.runCommand({cmd: '/usr/sbin/kexec', args: ['-e'], sudo: true, detached: true})
```

It is `detached` because it never reports back: the kernel that would deliver its exit code is the
one being replaced. Waiting on it does not return. Use the full path, because `runCommand` does not
find `kexec` by name.

**Waiting** is a loop that reads `/proc/sys/kernel/random/boot_id` until the value changes. Linux
generates a new boot ID on every boot, so a different value means the new kernel is answering, even
when it has the same version as the old one.

## What survives the jump

A kexec is a reboot without the firmware, so the rule is the same as for a reboot.

These carry over:

- The sandbox itself: its ID, its `running` status, its hostname, its network address and its
  expiry time. The jump does not reset the timeout.
- Everything on disk, including `/tmp`.
- Docker. The daemon is started again on the new kernel, and it works there.

These do not:

- Every process, including ones started with `detached: true`. Nothing of yours is started again
  after the jump, so start what you need once the sandbox answers.
- A command that is still running when you jump. Its `wait()` rejects with an error like
  `could not find command by pid`.
- Anything in memory, such as files in `/run` or `/dev/shm`.
- The sandbox's connection to your organization's tailnet, if it had one. After the jump Tailscale
  was running again but logged out, so `sandbox.tailnet` has no address.

`kexec -e` does not shut the system down first. Run `sync` before it, as the example does, and stop
anything that needs a clean stop.

## How fast is it?

In our testing, on a sandbox with 4 vCPUs:

| Step                                                           | Time             |
| -------------------------------------------------------------- | ---------------- |
| Installing the kernel package and getting it ready             | 9.5–12.8 seconds |
| From `kexec -e` to the first command answered on the new kernel | 0.9–1.0 seconds  |

Those are ten runs of this example on x86-64: eight with the default package and two with
`linux-image-virtual-hwe-24.04`. On arm64, six runs with the default package took 15.7–20.5 seconds
to get the kernel ready and 0.8–0.9 seconds from `kexec -e` to the first command. The second number includes the round trips from the script to the
sandbox. Measured from inside, the new kernel had been up for about 0.3 seconds when the first
command ran.

## Limits

- The new kernel has to come up with the correct date, on either architecture. A sandbox whose clock
  is earlier than the moment it was created stops accepting commands. After a jump that left the
  clock at 1970, an arm64 sandbox was ended about 25 seconds later. The same goes for setting the
  clock back yourself: after `date -s 2020-01-01` every later command failed and the sandbox stayed
  `running` but unreachable until it was killed.
- On arm64, only the default package works. With `linux-image-virtual-hwe-24.04` the load step
  failed in our one test: `kexec` reported `Cannot determine the file type` for the 7.0 kernel image.
- Sandbox SDK only. A Depot CI job is not kept alive across a kexec: a job that ran these steps
  failed at the jump.
- The kernel has to be able to run the sandbox's init. That means virtio PCI, block, network and
  console drivers, plus the drivers named above, either built in or loaded by the wrapper. We
  have run two kernels: Ubuntu 24.04's `linux-image-virtual` (6.8.0-151) on both architectures and
  `linux-image-virtual-hwe-24.04` (7.0.0-44) on x86-64.
- We have not got a kernel we built ourselves to work. Linux 6.12.120 and 6.18.66 from kernel.org,
  built from `defconfig` and `kvm_guest.config` with the four drivers built in, never answered
  after the jump, and we do not yet know why.
- A kernel that does not come up gives you nothing to look at. The sandbox stops answering, keeps
  the status `running`, and becomes `failed` about six minutes later. There is no console to read,
  so kill it and start again.
- The `kernel` option of a sandbox (`pvm` or `android`) chooses the kernel Depot boots. After the
  jump you are on your kernel instead: a sandbox created with `kernel: 'pvm'` no longer had
  `/dev/kvm` once it had jumped into Ubuntu's kernel.
- The jump lasts as long as the sandbox does. A new sandbox boots Depot's kernel again.
- We only tested the kernel command line the sandbox booted with, passed through unchanged.
- Jumping twice in one sandbox works; we tested Ubuntu's kernel into itself.

## Where this runs

This example is a Sandbox SDK script. There is no Depot CI workflow, because a CI job does not
survive the jump.
