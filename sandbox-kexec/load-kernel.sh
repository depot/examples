#!/bin/bash
# Gets an Ubuntu kernel package ready for `kexec -e` in a Depot sandbox. Run as root:
#   load-kernel.sh [package]      prints the kernel version it loaded
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
package=${1:-linux-image-virtual}

apt-get update -qq
apt-get install -y -qq --no-install-recommends kexec-tools busybox-static zstd "$package" > /dev/null
newest=$(ls -t /boot/vmlinuz-* | head -1)
version=${newest#/boot/vmlinuz-}
# Older Ubuntu kernels keep one of the drivers below in a separate package.
modinfo -k "$version" qemu_fw_cfg > /dev/null 2>&1 ||
  apt-get install -y -qq --no-install-recommends "linux-modules-extra-$version" > /dev/null

# The sandbox's own init has to be PID 1 on the new kernel as well. It needs
# four drivers that Ubuntu builds as modules, so a wrapper loads them first.
modules="qemu_fw_cfg vsock vmw_vsock_virtio_transport_common vmw_vsock_virtio_transport"
# On arm64 the clock comes from this driver. Without it the new kernel starts in 1970.
[ "$(uname -m)" = aarch64 ] && modules="$modules rtc-pl031"
work=$(mktemp -d)
cd "$work"
mkdir bin modules
touch modules/order
cp /proc/1/exe sandbox-init
cp /usr/bin/busybox bin/busybox
for module in $modules; do
  file=$(modinfo -k "$version" -n "$module")
  [ "$file" = "(builtin)" ] && continue
  zstd -dq "$file" -o "modules/$module.ko"
  echo "$module" >> modules/order
done
cat > init << 'EOF'
#!/bin/busybox sh
for module in $(/bin/busybox cat /modules/order); do
  /bin/busybox insmod "/modules/$module.ko"
done
exec /sandbox-init "$@"
EOF
chmod +x init
find . | cpio -o -H newc --quiet | gzip -1 > /boot/initramfs-kexec.gz

kexec -l "/boot/vmlinuz-$version" --initrd=/boot/initramfs-kexec.gz --command-line="$(cat /proc/cmdline)"
echo "$version"
