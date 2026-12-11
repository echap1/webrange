// webrange-engine: the one program of ours in the helper's VM (see
// engine/README.md). It guards the VM's Docker Engine API: the helper reaches
// the VM over a forwarded TCP port (QEMU, WSL) or a vsock port (vfkit), and
// every connection must carry the VM's token in its first request
// (X-Webrange-Token), so nothing else on the computer, and no web page
// (browsers can't set that header without a CORS preflight, which this
// refuses), can drive Docker in the VM. A good connection is then spliced to
// /var/run/docker.sock as it is, hijacked attach/exec streams included.
//
// A few requests it answers itself, under /webrange/:
//
//	GET  /webrange/ping       "ok"
//	POST /webrange/build?t=TAG&dockerfile=PATH   body: the build context
//	     (tar). Runs `docker build` (BuildKit) here and streams its plain
//	     progress lines, then "webrange-build-exit N".
//	POST /webrange/shutdown   stops Docker cleanly and powers the VM off.
package main

import (
	"bufio"
	"bytes"
	"crypto/subtle"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var (
	token      string
	dockerSock string
	onShutdown string
)

func main() {
	tcp := flag.String("tcp", "", "listen on this TCP address (host:port)")
	vsock := flag.Int("vsock", 0, "listen on this vsock port")
	tokenFile := flag.String("token-file", "", "file holding the token (else $WEBRANGE_TOKEN)")
	flag.StringVar(&dockerSock, "docker", "/var/run/docker.sock", "Docker's socket")
	flag.StringVar(&onShutdown, "shutdown", "poweroff", "what /webrange/shutdown does: poweroff (the VM) or exit (WSL)")
	flag.Parse()
	token = os.Getenv("WEBRANGE_TOKEN")
	if *tokenFile != "" {
		b, err := os.ReadFile(*tokenFile)
		if err != nil {
			log.Fatal(err)
		}
		token = strings.TrimSpace(string(b))
	}
	if len(token) < 16 {
		log.Fatal("no token (or too short)")
	}
	var wg sync.WaitGroup
	if *tcp != "" {
		l, err := net.Listen("tcp", *tcp)
		if err != nil {
			log.Fatal(err)
		}
		wg.Add(1)
		go func() { defer wg.Done(); serveNet(l) }()
		log.Printf("listening on tcp %s", *tcp)
	}
	if *vsock != 0 {
		fd, err := listenVsock(uint32(*vsock))
		if err != nil {
			log.Printf("vsock %d: %v", *vsock, err)
		} else {
			wg.Add(1)
			go func() { defer wg.Done(); serveVsock(fd) }()
			log.Printf("listening on vsock %d", *vsock)
		}
	}
	wg.Wait()
}

func serveNet(l net.Listener) {
	for {
		c, err := l.Accept()
		if err != nil {
			log.Print(err)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		go handle(c)
	}
}

// vsock with the standard library only: AF_VSOCK = 40, struct sockaddr_vm.
const afVsock = 40

type sockaddrVM struct {
	family    uint16
	reserved1 uint16
	port      uint32
	cid       uint32
	flags     uint8
	zero      [3]uint8
}

func listenVsock(port uint32) (int, error) {
	fd, err := syscall.Socket(afVsock, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return -1, err
	}
	sa := sockaddrVM{family: afVsock, port: port, cid: 0xffffffff} // VMADDR_CID_ANY
	if _, _, e := syscall.Syscall(syscall.SYS_BIND, uintptr(fd), uintptr(unsafe.Pointer(&sa)), unsafe.Sizeof(sa)); e != 0 {
		syscall.Close(fd)
		return -1, e
	}
	if err := syscall.Listen(fd, 64); err != nil {
		syscall.Close(fd)
		return -1, err
	}
	return fd, nil
}

func serveVsock(fd int) {
	for {
		nfd, _, e := syscall.Syscall6(syscall.SYS_ACCEPT4, uintptr(fd), 0, 0, syscall.SOCK_CLOEXEC, 0, 0)
		if e != 0 {
			if e == syscall.EINTR {
				continue
			}
			log.Print("vsock accept: ", e)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		go handle(&fileConn{os.NewFile(nfd, "vsock")})
	}
}

// A vsock connection as an io.ReadWriteCloser with half-close.
type fileConn struct{ *os.File }

func (f *fileConn) CloseWrite() error {
	return syscall.Shutdown(int(f.Fd()), syscall.SHUT_WR)
}

type conn interface {
	io.ReadWriteCloser
}

func handle(c conn) {
	defer c.Close()
	br := bufio.NewReaderSize(c, 64<<10)
	// The first request's head, as sent.
	var head []byte
	for {
		line, err := br.ReadSlice('\n')
		head = append(head, line...)
		if err != nil || len(head) > 60<<10 {
			return
		}
		if len(line) <= 2 && strings.TrimSpace(string(line)) == "" {
			break
		}
	}
	req, err := http.ReadRequest(bufio.NewReader(bytes.NewReader(head)))
	if err != nil {
		return
	}
	got := req.Header.Get("X-Webrange-Token")
	if req.Header.Get("Origin") != "" || subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
		io.WriteString(c, "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: 32\r\n\r\n{\"message\":\"wrong or no token\"}\n")
		return
	}
	if strings.HasPrefix(req.URL.Path, "/webrange/") {
		own(c, br, req)
		return
	}
	d, err := net.Dial("unix", dockerSock)
	if err != nil {
		msg := fmt.Sprintf("{\"message\":%q}\n", "Docker in the VM isn't up yet: "+err.Error())
		fmt.Fprintf(c, "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: %d\r\n\r\n%s", len(msg), msg)
		return
	}
	defer d.Close()
	if _, err := d.Write(head); err != nil {
		return
	}
	done := make(chan struct{}, 2)
	go func() {
		io.Copy(d, br) // the rest, buffered or not
		d.(*net.UnixConn).CloseWrite()
		done <- struct{}{}
	}()
	go func() {
		io.Copy(c, d)
		if cw, ok := c.(interface{ CloseWrite() error }); ok {
			cw.CloseWrite()
		}
		done <- struct{}{}
	}()
	<-done
	<-done
}

func own(c conn, br *bufio.Reader, req *http.Request) {
	switch req.URL.Path {
	case "/webrange/ping":
		io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: 3\r\n\r\nok\n")
	case "/webrange/build":
		build(c, br, req)
	case "/webrange/shutdown":
		io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: 3\r\n\r\nok\n")
		c.Close()
		shutdown()
	default:
		io.WriteString(c, "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
	}
}

func build(c conn, br *bufio.Reader, req *http.Request) {
	n, err := strconv.ParseInt(req.Header.Get("Content-Length"), 10, 64)
	if err != nil || n < 0 {
		io.WriteString(c, "HTTP/1.1 411 Length Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
		return
	}
	q := req.URL.Query()
	args := []string{"build", "--progress=plain", "-t", q.Get("t"), "-f", q.Get("dockerfile")}
	if p := q.Get("platform"); p != "" {
		args = append(args, "--platform", p)
	}
	if t := q.Get("target"); t != "" {
		args = append(args, "--target", t)
	}
	for _, a := range q["buildarg"] {
		args = append(args, "--build-arg", a)
	}
	args = append(args, "-")
	cmd := exec.Command("docker", args...)
	cmd.Env = append(os.Environ(), "DOCKER_HOST=unix://"+dockerSock, "DOCKER_BUILDKIT=1")
	cmd.Stdin = io.LimitReader(br, n)
	io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n")
	w := &lockedWriter{w: c}
	cmd.Stdout, cmd.Stderr = w, w
	code := 0
	if err := cmd.Run(); err != nil {
		code = 1
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			fmt.Fprintf(w, "ERROR: %v\n", err)
		}
	}
	fmt.Fprintf(w, "webrange-build-exit %d\n", code)
}

type lockedWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (l *lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

var shutOnce sync.Once

func shutdown() {
	shutOnce.Do(func() {
		log.Print("shutting down")
		exec.Command("sh", "-c", "pkill -TERM dockerd; for i in $(seq 1 40); do pgrep dockerd >/dev/null || break; sleep 0.25; done; sync").Run()
		if onShutdown == "poweroff" {
			syscall.Sync()
			syscall.Reboot(syscall.LINUX_REBOOT_CMD_POWER_OFF)
		}
		os.Exit(0)
	})
}
