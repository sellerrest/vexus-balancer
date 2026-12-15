package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestMultipleSNINames(t *testing.T) {
	for _, name := range []string{"first.test", "SECOND.TEST.", "api.example.com"} {
		if !matchesName("first.test, second.test\n*.example.com", name) {
			t.Fatalf("did not match %s", name)
		}
	}
	for _, name := range []string{"example.com", "other.test", "notexample.com"} {
		if matchesName("first.test, second.test\n*.example.com", name) {
			t.Fatalf("unexpected match %s", name)
		}
	}
	if !matchesName("first.test, *", "anything.test") {
		t.Fatal("wildcard fallback missing")
	}
}

func TestFirstAliveFailoverAndRecovery(t *testing.T) {
	e := testEngine(t)
	b := backend("primary", "127.0.0.1:1")
	b.Algorithm = "first-alive"
	b.Targets = append(b.Targets, Target{ID: "backup", Address: "127.0.0.1:2", Weight: 100, Enabled: true})
	s, err := validate(Config{Backends: []Backend{b}})
	if err != nil {
		t.Fatal(err)
	}
	check := func(expected string) {
		t.Helper()
		target, state, err := e.choose(s, b.ID, "1.2.3.4", "tcp")
		if err != nil {
			t.Fatal(err)
		}
		defer e.release(state)
		if target.ID != expected {
			t.Fatalf("got %s, expected %s", target.ID, expected)
		}
	}
	for i := 0; i < 5; i++ {
		check("primary")
	}
	primary := e.state(b.ID, b.Targets[0])
	primary.mu.Lock()
	primary.Healthy = false
	primary.mu.Unlock()
	check("backup")
	primary.mu.Lock()
	primary.Healthy = true
	primary.mu.Unlock()
	check("primary")
}

func TestProxyV2AddressFamilies(t *testing.T) {
	for _, pair := range [][2]string{{"192.0.2.1:1234", "198.51.100.1:443"}, {"[2001:db8::1]:1234", "[2001:db8::2]:443"}} {
		src, _ := net.ResolveTCPAddr("tcp", pair[0])
		dst, _ := net.ResolveTCPAddr("tcp", pair[1])
		var buffer bytes.Buffer
		if err := writeProxyHeader(&buffer, "v2", src, dst); err != nil {
			t.Fatal(err)
		}
		data := buffer.Bytes()
		size := 12
		family := byte(0x11)
		sourceIP := src.IP.To4()
		if sourceIP == nil {
			size = 36
			family = 0x21
			sourceIP = src.IP.To16()
		}
		if !bytes.Equal(data[:12], []byte("\r\n\r\n\x00\r\nQUIT\n")) || data[12] != 0x21 || data[13] != family || int(binary.BigEndian.Uint16(data[14:16])) != size {
			t.Fatalf("invalid PROXY header %x", data)
		}
		if !bytes.Equal(data[16:16+len(sourceIP)], sourceIP) || binary.BigEndian.Uint16(data[len(data)-4:len(data)-2]) != 1234 || binary.BigEndian.Uint16(data[len(data)-2:]) != 443 {
			t.Fatal("wrong addresses or ports")
		}
	}
}

func TestProxyHeaderPrecedesPayload(t *testing.T) {
	upstream, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer upstream.Close()
	received := make(chan string, 1)
	go func() {
		c, err := upstream.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		_ = c.SetDeadline(time.Now().Add(3 * time.Second))
		r := bufio.NewReader(c)
		header, _ := r.ReadString('\n')
		payload := make([]byte, 5)
		_, _ = io.ReadFull(r, payload)
		received <- header + string(payload)
		_, _ = c.Write([]byte("reply"))
	}()
	e := testEngine(t)
	b := backend("proxy", upstream.Addr().String())
	b.Targets[0].ProxyProtocol = "v1"
	bind := address(t)
	if err := e.apply(Config{Backends: []Backend{b}, Listeners: []Listener{{ID: "l", Name: "proxy", Bind: bind, Mode: "l4-port", Protocol: "tcp", Routes: []Route{{BackendID: b.ID}}}}}, false); err != nil {
		t.Fatal(err)
	}
	client, err := net.Dial("tcp", bind)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	_ = client.SetDeadline(time.Now().Add(3 * time.Second))
	_, _ = client.Write([]byte("hello"))
	reply := make([]byte, 5)
	if _, err = io.ReadFull(client, reply); err != nil {
		t.Fatal(err)
	}
	header := <-received
	if !bytes.HasPrefix([]byte(header), []byte("PROXY TCP4 127.0.0.1 127.0.0.1 ")) || !bytes.HasSuffix([]byte(header), []byte("\r\nhello")) || string(reply) != "reply" {
		t.Fatal(header, string(reply))
	}
	state := e.state(b.ID, b.Targets[0])
	deadline := time.Now().Add(time.Second)
	for state.BytesOut.Load() < 5 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if state.BytesIn.Load() != 5 || state.BytesOut.Load() != 5 {
		t.Fatal("wrong TCP traffic counters")
	}
}

func TestTargetTrafficIsolatedForSharedHTTPSAddress(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.Copy(w, r.Body) }))
	defer upstream.Close()
	e := testEngine(t)
	a := backend("a", strings.TrimPrefix(upstream.URL, "https://"))
	b := backend("b", a.Targets[0].Address)
	verify := false
	bind := address(t)
	config := Config{Backends: []Backend{a, b}, Listeners: []Listener{{ID: "http", Name: "http", Bind: bind, Protocol: "tcp", Mode: "l7-http", Routes: []Route{{Path: "/a", BackendID: a.ID, Scheme: "https", TLSVerify: &verify}, {Path: "/b", BackendID: b.ID, Scheme: "https", TLSVerify: &verify}}}}}
	if err := e.apply(config, false); err != nil {
		t.Fatal(err)
	}
	transport := &http.Transport{Proxy: nil}
	defer transport.CloseIdleConnections()
	client := http.Client{Transport: transport, Timeout: 3 * time.Second}
	exchange := func(path string) {
		t.Helper()
		resp, err := client.Post("http://"+bind+path, "text/plain", strings.NewReader("payload"))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != 200 || string(body) != "payload" {
			t.Fatal(resp.StatusCode, string(body))
		}
	}
	exchange("/a")
	sa, sb := e.state(a.ID, a.Targets[0]), e.state(b.ID, b.Targets[0])
	beforeIn, beforeOut := sa.BytesIn.Load(), sa.BytesOut.Load()
	if beforeIn <= 7 || beforeOut <= 7 || sb.BytesIn.Load() != 0 || sb.BytesOut.Load() != 0 {
		t.Fatal("missing TLS counters or cross-pool attribution")
	}
	exchange("/b")
	if sb.BytesIn.Load() <= 7 || sb.BytesOut.Load() <= 7 || sa.BytesIn.Load() != beforeIn || sa.BytesOut.Load() != beforeOut {
		t.Fatal("shared address mixed target traffic")
	}
}
