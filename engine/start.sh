#!/bin/sh
# The helper's VM: start Docker and the guarded API proxy (webrange-engine).
#   start.sh vm    PID 1 of the VM (QEMU or vfkit): the token and settings
#                  come from the config disk the helper wrote.
#   start.sh wsl PORT   in a WSL2 distro: the token is the first line on
#                  stdin; Windows reaches PORT through WSL's localhost forwarding.
mode=${1:-vm}
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
mkdir -p /run/webrange /var/log
log() { echo "webrange: $*"; }

if [ "$mode" = vm ]; then
	mount -t tmpfs -o mode=755 run /run 2>/dev/null; mkdir -p /run/webrange
	mount -t tmpfs tmp /tmp
	mkdir -p /dev/pts /dev/shm
	mount -t devpts -o gid=5,mode=620,ptmxmode=666 devpts /dev/pts
	mount -t tmpfs -o mode=1777 shm /dev/shm
	mount -t cgroup2 cgroup2 /sys/fs/cgroup
	mount -t binfmt_misc binfmt_misc /proc/sys/fs/binfmt_misc 2>/dev/null
	hostname webrange-vm
	ip link set lo up
	# Disks by what is on them: the root is squashfs, the config disk starts
	# with WEBRANGE, the data disk is the other one (formatted on first use).
	cfg= data=
	for d in /dev/vd?; do
		case "$(head -c 8 "$d" 2>/dev/null)" in
		hsqs*) ;;
		WEBRANGE) cfg=$d ;;
		*) data=$d ;;
		esac
	done
	[ -n "$cfg" ] && tr -d '\000' < "$cfg" | tail -n +2 > /run/webrange/config
	token=$(sed -n 's/^token=//p' /run/webrange/config)
	if [ -n "$data" ]; then
		if [ "$(dd if="$data" bs=1 skip=1080 count=2 2>/dev/null | od -An -tx1 | tr -d ' \n')" != 53ef ]; then
			log "formatting the data disk $data"
			mkfs.ext4 -q -F -L webrange-data -E lazy_itable_init=1,lazy_journal_init=1 "$data"
		fi
		mkdir -p /data
		mount -t ext4 -o noatime,discard "$data" /data || log "can't mount $data"
	fi
	mkdir -p /data/docker /data/containerd /var/lib/docker /var/lib/containerd
	mount --bind /data/docker /var/lib/docker
	mount --bind /data/containerd /var/lib/containerd
	# Network: the hypervisor's NAT (QEMU user net, Apple's vmnet) by DHCP.
	# (Only real NICs: modules like dummy add interfaces of their own.)
	for i in $(ls /sys/class/net); do
		[ -e "/sys/class/net/$i/device" ] || continue
		ip link set "$i" up
		udhcpc -b -q -t 20 -T 1 -i "$i" -s /usr/share/udhcpc/default.script >/dev/null 2>&1 && break
	done
	# amd64 programs on an arm64 VM: Rosetta (vfkit on Apple silicon) when
	# the host shares it, else QEMU's user emulator (tonistiigi/binfmt's, which
	# wants argv[0] preserved: flag P).
	if [ "$(uname -m)" = aarch64 ]; then
		x86magic='\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x02\x00\x3e\x00'
		x86mask='\xff\xff\xff\xff\xff\xfe\xfe\x00\xff\xff\xff\xff\xff\xff\xff\xff\xfe\xff\xff\xff'
		mkdir -p /run/rosetta
		if mount -t virtiofs rosetta /run/rosetta 2>/dev/null && [ -x /run/rosetta/rosetta ]; then
			printf "%s\n" ":rosetta:M::$x86magic:$x86mask:/run/rosetta/rosetta:CF" > /proc/sys/fs/binfmt_misc/register && log "amd64 programs run with Rosetta"
		elif [ -x /usr/local/bin/qemu-x86_64 ]; then
			printf "%s\n" ":qemu-x86_64:M::$x86magic:$x86mask:/usr/local/bin/qemu-x86_64:PCF" > /proc/sys/fs/binfmt_misc/register && log "amd64 programs run with QEMU"
		fi
	fi
	# The host's proxy and extra CA certificates, for pulls (corporate networks).
	# "localhost" in a proxy address means the host: the VM's gateway.
	gw=$(ip route | awk '/^default/ { print $3; exit }')
	for k in https_proxy http_proxy no_proxy; do
		v=$(sed -n "s/^$k=//p" /run/webrange/config | sed "s#//\(localhost\|127\.0\.0\.1\)\([:/]\|\$\)#//$gw\2#")
		[ -n "$v" ] && export "$k=$v" "$(echo $k | tr a-z A-Z)=$v"
	done
	sed -n 's/^ca=//p' /run/webrange/config | base64 -d >> /etc/ssl/certs/ca-certificates.crt 2>/dev/null
	(ntpd -n -q -p time.cloudflare.com -p pool.ntp.org >/dev/null 2>&1; ntpd -p time.cloudflare.com -p pool.ntp.org >/dev/null 2>&1) &
else
	read -r token
	echo "port=${2:-2375}" > /run/webrange/config
	mountpoint -q /sys/fs/cgroup || mount -t cgroup2 cgroup2 /sys/fs/cgroup
	mkdir -p /var/lib/docker
fi

[ -n "$token" ] || { log "no token"; [ "$mode" = vm ] && poweroff -f; exit 1; }
printf '%s\n' "$token" > /run/webrange/token
chmod 600 /run/webrange/token
unset token

log "starting Docker"
# dind's entrypoint picks iptables (nft or legacy) and starts dockerd.
dockerd-entrypoint.sh dockerd --host=unix:///var/run/docker.sock --data-root=/var/lib/docker \
	--log-level=warn > /var/log/dockerd.log 2>&1 &
port=$(sed -n 's/^port=//p' /run/webrange/config 2>/dev/null)
if [ "$mode" = vm ]; then
	webrange-engine -token-file /run/webrange/token -tcp "0.0.0.0:${port:-2375}" -vsock 2375 -shutdown poweroff > /var/log/webrange-engine.log 2>&1 &
else
	webrange-engine -token-file /run/webrange/token -tcp "0.0.0.0:${port:-2375}" -shutdown exit > /var/log/webrange-engine.log 2>&1 &
fi
for i in $(seq 1 120); do
	[ -S /var/run/docker.sock ] && docker version >/dev/null 2>&1 && break
	sleep 0.5
done
if docker version >/dev/null 2>&1; then log "ready: Docker $(docker version -f '{{.Server.Version}}')"; else log "Docker didn't start:"; tail -20 /var/log/dockerd.log; fi
[ "$mode" = vm ] && log "address: $(ip -4 -o addr show scope global | awk '{ print $2, $4 }' | tr '\n' ' ')"
sleep 1
pgrep -x webrange-engine >/dev/null || { log "webrange-engine didn't start:"; cat /var/log/webrange-engine.log; }

if [ "$mode" = vm ]; then
	# PID 1: reap orphans until the proxy powers the VM off.
	trap '' TERM INT
	while :; do wait; sleep 1; done
else
	# WSL: run until the helper closes our stdin (it went away) or asks for shutdown.
	cat > /dev/null
	pkill -TERM dockerd
	sleep 3
fi
