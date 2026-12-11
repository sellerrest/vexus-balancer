package main

import (
	"bufio"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testEngine(t *testing.T) *Engine {
	t.Helper()
	e := newEngine(filepath.Join(t.TempDir(), "config.json"))
	t.Cleanup(func() {
		e.mu.Lock()
		defer e.mu.Unlock()
		for _, b := range e.bindings {
			b.accepting.Store(false)
			if b.tcp != nil {
				_ = b.tcp.Close()
			}
			if b.udp != nil {
				_ = b.udp.Close()
				b.sessions.Range(func(k, v any) bool { _ = v.(*udpSession).conn.Close(); return true })
			}
		}
		e.transport.CloseIdleConnections()
	})
	return e
}
func address(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	a := l.Addr().String()
	_ = l.Close()
	return a
}
func tcpEcho(t *testing.T, prefix string) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				r := bufio.NewReader(c)
				for {
					line, err := r.ReadString('\n')
					if err != nil {
						return
					}
					_, _ = io.WriteString(c, prefix+line)
				}
			}()
		}
	}()
	return l.Addr().String()
}
func udpEcho(t *testing.T, prefix string) string {
	t.Helper()
	c, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	go func() {
		buffer := make([]byte, 65535)
		for {
			n, addr, err := c.ReadFrom(buffer)
			if err != nil {
				return
			}
			_, _ = c.WriteTo(append([]byte(prefix), buffer[:n]...), addr)
		}
	}()
	return c.LocalAddr().String()
}
func backend(id, addr string) Backend {
	return Backend{ID: id, Algorithm: "round-robin", HashTTL: 3600, Targets: []Target{{ID: id, Address: addr, Weight: 1, Enabled: true}}}
}
func listener(bind, mode, proto, id string) Listener {
	return Listener{ID: bind, Bind: bind, Mode: mode, Protocol: proto, Routes: []Route{{BackendID: id}}}
}
func apply(t *testing.T, e *Engine, c Config) {
	t.Helper()
	if err := e.apply(c, true); err != nil {
		t.Fatal(err)
	}
}
func exchange(t *testing.T, c net.Conn, want string) {
	t.Helper()
	_ = c.SetDeadline(time.Now().Add(3 * time.Second))
	_, err := io.WriteString(c, "hello\n")
	if err != nil {
		t.Fatal(err)
	}
	got, err := bufio.NewReader(c).ReadString('\n')
	if err != nil || got != want+"hello\n" {
		t.Fatalf("got %q err %v, want prefix %q", got, err, want)
	}
}

func TestTCPHotReloadAndRollback(t *testing.T) {
	e := testEngine(t)
	a, b := tcpEcho(t, "A:"), tcpEcho(t, "B:")
	bind := address(t)
	c := Config{Revision: "one", Backends: []Backend{backend("pool", a)}, Listeners: []Listener{listener(bind, "l4-port", "tcp", "pool")}}
	apply(t, e, c)
	old, err := net.Dial("tcp", bind)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	exchange(t, old, "A:")
	for i := 0; i < 30; i++ {
		c.Revision = fmt.Sprint(i)
		c.Backends = []Backend{backend("pool", b)}
		apply(t, e, c)
		exchange(t, old, "A:")
	}
	fresh, err := net.Dial("tcp", bind)
	if err != nil {
		t.Fatal(err)
	}
	exchange(t, fresh, "B:")
	_ = fresh.Close()
	occupied, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()
	invalid := c
	invalid.Revision = "bad"
	invalid.Listeners = append(append([]Listener{}, c.Listeners...), listener(occupied.Addr().String(), "l4-port", "tcp", "pool"))
	if err = e.apply(invalid, true); err == nil {
		t.Fatal("occupied socket must reject transaction")
	}
	if e.current.Load().Config.Revision == "bad" {
		t.Fatal("failed transaction published")
	}
	exchange(t, old, "A:")
	c.Listeners = nil
	apply(t, e, c)
	exchange(t, old, "A:")
}
func TestUDPSessionsSurviveReloadAndRemoval(t *testing.T) {
	e := testEngine(t)
	a, b := udpEcho(t, "A:"), udpEcho(t, "B:")
	bind := address(t)
	c := Config{Backends: []Backend{backend("pool", a)}, Listeners: []Listener{listener(bind, "l4-port", "udp", "pool")}}
	apply(t, e, c)
	oldBinding := e.bindings["udp|"+bind]
	t.Cleanup(func() {
		_ = oldBinding.udp.Close()
		oldBinding.sessions.Range(func(k, v any) bool { _ = v.(*udpSession).conn.Close(); return true })
	})
	old, err := net.Dial("udp", bind)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	udpExchange := func(c net.Conn, want string) {
		t.Helper()
		_ = c.SetDeadline(time.Now().Add(3 * time.Second))
		_, _ = c.Write([]byte("packet"))
		buf := make([]byte, 100)
		n, err := c.Read(buf)
		if err != nil || string(buf[:n]) != want+"packet" {
			t.Fatalf("UDP %q %v", buf[:n], err)
		}
	}
	udpExchange(old, "A:")
	c.Backends = []Backend{backend("pool", b)}
	apply(t, e, c)
	udpExchange(old, "A:")
	fresh, err := net.Dial("udp", bind)
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	udpExchange(fresh, "B:")
	c.Listeners = nil
	apply(t, e, c)
	udpExchange(old, "A:")
	udpExchange(fresh, "B:")
}
func TestWeightedAlgorithms(t *testing.T) {
	e := testEngine(t)
	b := backend("pool", "127.0.0.1:1")
	b.Targets = append(b.Targets, Target{ID: "B", Address: "127.0.0.1:2", Enabled: true, Weight: 3})
	s, err := validate(Config{Backends: []Backend{b}})
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for i := 0; i < 400; i++ {
		target, state, err := e.choose(s, b.ID, "1.2.3.4", "tcp")
		if err != nil {
			t.Fatal(err)
		}
		counts[target.ID]++
		e.release(state)
	}
	if counts["B"] != 300 || counts["pool"] != 100 {
		t.Fatal(counts)
	}
	b.Algorithm = "ip-hash"
	s.Backends[b.ID] = b
	first := ""
	for i := 0; i < 20; i++ {
		target, state, _ := e.choose(s, b.ID, "1.2.3.4", "tcp")
		if first != "" && first != target.ID {
			t.Fatal("IP hash changed")
		}
		first = target.ID
		e.release(state)
	}
	b.Algorithm = "least-con"
	s.Backends[b.ID] = b
	st := e.state(b.ID, b.Targets[0])
	st.Active.Store(12)
	target, state, _ := e.choose(s, b.ID, "x", "tcp")
	if target.ID != "B" {
		t.Fatal("least-con did not choose empty target")
	}
	e.release(state)
	st.Active.Store(0)
	st.mu.Lock()
	st.Healthy = false
	st.mu.Unlock()
	for i := 0; i < 10; i++ {
		target, state, _ := e.choose(s, b.ID, "x", "tcp")
		if target.ID != "B" {
			t.Fatal("unhealthy TCP target selected")
		}
		e.release(state)
	}
	b.Algorithm = "round-robin"
	s.Backends[b.ID] = b
	counts = map[string]int{}
	for i := 0; i < 4; i++ {
		target, state, _ := e.choose(s, b.ID, "x", "udp")
		counts[target.ID]++
		e.release(state)
	}
	if counts["pool"] != 1 {
		t.Fatal("UDP incorrectly excluded by TCP health probe")
	}
	b.Algorithm = "least-ping"
	s.Backends[b.ID] = b
	st.mu.Lock()
	st.Healthy = true
	st.Ping = 1
	st.mu.Unlock()
	other := e.state(b.ID, b.Targets[1])
	other.mu.Lock()
	other.Ping = 100
	other.mu.Unlock()
	target, state, _ = e.choose(s, b.ID, "x", "tcp")
	if target.ID != "pool" {
		t.Fatal("least-ping")
	}
	e.release(state)
	b.Algorithm = "least-load"
	s.Backends[b.ID] = b
	st.mu.Lock()
	st.LoadValid = true
	st.Load = 10
	st.mu.Unlock()
	other.mu.Lock()
	other.LoadValid = true
	other.Load = 1
	other.mu.Unlock()
	target, state, _ = e.choose(s, b.ID, "x", "tcp")
	if target.ID != "B" {
		t.Fatal("least-load")
	}
	e.release(state)
}

type fragmentedConn struct{ net.Conn }

func (c fragmentedConn) Write(p []byte) (int, error) {
	total := 0
	for len(p) > 0 {
		size := min(19, len(p))
		n, err := c.Conn.Write(p[:size])
		total += n
		p = p[n:]
		if err != nil {
			return total, err
		}
	}
	return total, nil
}
func TestSNIOnSharedPortWithFragmentedHello(t *testing.T) {
	a := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "A") }))
	defer a.Close()
	b := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "B") }))
	defer b.Close()
	e := testEngine(t)
	bind := address(t)
	one := listener(bind, "l4-sni", "tcp", "a")
	one.Routes[0].SNI = "a.test"
	two := listener(bind, "l4-sni", "tcp", "b")
	two.Routes[0].SNI = "b.test"
	apply(t, e, Config{Backends: []Backend{backend("a", a.Listener.Addr().String()), backend("b", b.Listener.Addr().String())}, Listeners: []Listener{one, two}})
	for _, name := range []string{"a.test", "b.test"} {
		raw, err := net.Dial("tcp", bind)
		if err != nil {
			t.Fatal(err)
		}
		conn := tls.Client(fragmentedConn{raw}, &tls.Config{ServerName: name, InsecureSkipVerify: true})
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		if err := conn.Handshake(); err != nil {
			t.Fatal(err)
		}
		_, _ = fmt.Fprintf(conn, "GET / HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n", name)
		res, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		_ = conn.Close()
		if string(body) != strings.ToUpper(name[:1]) {
			t.Fatalf("wrong SNI target %s: %s", name, body)
		}
	}
}
func TestL7TLSHeadersAndPinnedKeepalive(t *testing.T) {
	a := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "A") }))
	defer a.Close()
	b := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "B") }))
	defer b.Close()
	e := testEngine(t)
	dir := t.TempDir()
	_, _, certPEM, err := bootstrap(dir, "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	bind := address(t)
	l := listener(bind, "l7-http", "tcp", "a")
	l.TLS = true
	l.CertLocation = "node"
	l.CertFile = filepath.Join(dir, "api-cert.pem")
	l.KeyFile = filepath.Join(dir, "api-key.pem")
	l.Routes = []Route{{SNI: "app.test", Host: "app.test", Path: "/api", Method: "GET", Headers: map[string]string{"Referer": "https://google.com/"}, BackendID: "b"}, {BackendID: "a"}}
	config := Config{Backends: []Backend{backend("a", a.Listener.Addr().String()), backend("b", b.Listener.Addr().String())}, Listeners: []Listener{l}}
	apply(t, e, config)
	conn, err := tls.Dial("tcp", bind, &tls.Config{ServerName: "app.test", InsecureSkipVerify: true})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
	reader := bufio.NewReader(conn)
	request := func(want string) {
		t.Helper()
		_, _ = io.WriteString(conn, "GET /api/v1 HTTP/1.1\r\nHost: app.test\r\nReferer: https://google.com/\r\n\r\n")
		res, err := http.ReadResponse(reader, nil)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if string(body) != want {
			t.Fatalf("L7 got %q want %s", body, want)
		}
	}
	request("B")
	config.Listeners[0].Routes = []Route{{BackendID: "a"}}
	apply(t, e, config)
	request("B")
	transport := &http.Transport{TLSClientConfig: &tls.Config{ServerName: "app.test", InsecureSkipVerify: true}, DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
	res, err := client.Get("https://" + bind + "/api")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if string(body) != "A" {
		t.Fatal("fresh connection missed update")
	}
	// Panel-owned certificate material is accepted as PEM; invalid key must roll back.
	config.Listeners[0].CertLocation = "panel"
	config.Listeners[0].CertPEM = certPEM
	keyBytes, err := os.ReadFile(filepath.Join(dir, "api-key.pem"))
	key := string(keyBytes)
	if err != nil {
		t.Fatal(err)
	}
	config.Listeners[0].KeyPEM = key
	apply(t, e, config)
	config.Listeners[0].KeyPEM = "invalid"
	if err = e.apply(config, true); err == nil {
		t.Fatal("bad TLS key must fail")
	}
	request("B")
}
