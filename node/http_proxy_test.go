package main

import (
	"bufio"
	"crypto/sha1"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func boolPtr(v bool) *bool { return &v }
func fetchBody(t *testing.T, client *http.Client, url string) (int, string, int) {
	t.Helper()
	r, err := client.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Body.Close()
	body, err := io.ReadAll(r.Body)
	if err != nil {
		t.Fatal(err)
	}
	return r.StatusCode, string(body), r.ProtoMajor
}
func tlsListener(t *testing.T, l Listener) (Listener, *x509.CertPool) {
	t.Helper()
	dir := t.TempDir()
	_, _, pem, err := bootstrap(dir, "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	l.TLS = true
	l.CertLocation = "node"
	l.CertFile = filepath.Join(dir, "api-cert.pem")
	l.KeyFile = filepath.Join(dir, "api-key.pem")
	roots := x509.NewCertPool()
	roots.AppendCertsFromPEM([]byte(pem))
	return l, roots
}
func frontClient(t *testing.T, roots *x509.CertPool, h2 bool) *http.Client {
	t.Helper()
	transport := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}, ForceAttemptHTTP2: h2}
	if !h2 {
		transport.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
	}
	t.Cleanup(transport.CloseIdleConnections)
	return &http.Client{Transport: transport, Timeout: 4 * time.Second}
}

func TestHTTPSBackendVerificationAndPoolIsolation(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprintf(w, "%s %s %s", r.Method, r.Host, r.URL.Path) }))
	defer upstream.Close()
	e := testEngine(t)
	bind := address(t)
	l := listener(bind, "l7-http", "tcp", "pool")
	l.Routes[0].Scheme = "https"
	l.Routes[0].TLSVerify = boolPtr(false)
	config := Config{Backends: []Backend{backend("pool", upstream.Listener.Addr().String())}, Listeners: []Listener{l}}
	apply(t, e, config)
	client := &http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	defer client.CloseIdleConnections()
	code, body, _ := fetchBody(t, client, "http://"+bind+"/ws")
	if code != 200 || !strings.Contains(body, "GET "+bind+" /ws") {
		t.Fatal(code, body)
	}
	// Turning verification on must never reuse the already-open unverified TLS pool.
	config.Listeners[0].Routes[0].TLSVerify = boolPtr(true)
	apply(t, e, config)
	code, _, _ = fetchBody(t, client, "http://"+bind+"/ws")
	if code != 502 {
		t.Fatalf("self-signed certificate accepted without trust: %d", code)
	}
	state := e.state("pool", config.Backends[0].Targets[0])
	trusted := e.upstreamTransport(config.Listeners[0].Routes[0], false, state)
	roots := x509.NewCertPool()
	roots.AddCert(upstream.Certificate())
	trusted.TLSClientConfig.RootCAs = roots
	code, _, _ = fetchBody(t, client, "http://"+bind+"/ws")
	if code != 200 {
		t.Fatal("trusted certificate rejected", code)
	}
	config.Listeners[0].Routes[0].TLSServerName = "wrong.invalid"
	apply(t, e, config)
	e.upstreamTransport(config.Listeners[0].Routes[0], false, state).TLSClientConfig.RootCAs = roots
	code, _, _ = fetchBody(t, client, "http://"+bind+"/ws")
	if code != 502 {
		t.Fatal("incorrect TLS name accepted", code)
	}
	// Host and method are forwarded, and no longer restrict route matching.
	config.Listeners[0].Routes[0].TLSServerName = ""
	apply(t, e, config)
	req, _ := http.NewRequest("POST", "http://"+bind+"/anything", strings.NewReader("payload"))
	req.Host = "arbitrary.example"
	response, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	got, _ := io.ReadAll(response.Body)
	if response.StatusCode != 200 || string(got) != "POST arbitrary.example /anything" {
		t.Fatal(response.StatusCode, string(got))
	}
}

func TestHTTP2BothDirectionsAndPinnedReload(t *testing.T) {
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, r.ProtoMajor) }))
	upstream.EnableHTTP2 = true
	upstream.StartTLS()
	defer upstream.Close()
	e := testEngine(t)
	bind := address(t)
	l := listener(bind, "l7-http", "tcp", "pool")
	l, roots := tlsListener(t, l)
	l.ALPN = []string{"h2", "http/1.1"}
	l.Routes[0].Scheme = "https"
	l.Routes[0].ALPN = "h2"
	l.Routes[0].TLSVerify = boolPtr(false)
	config := Config{Backends: []Backend{backend("pool", upstream.Listener.Addr().String())}, Listeners: []Listener{l}}
	apply(t, e, config)
	oldClient := frontClient(t, roots, true)
	code, body, proto := fetchBody(t, oldClient, "https://"+bind+"/")
	if code != 200 || body != "2" || proto != 2 {
		t.Fatalf("front/back h2: %d %q HTTP/%d", code, body, proto)
	}
	config.Listeners[0].Routes[0].ALPN = "h1"
	apply(t, e, config)
	code, body, proto = fetchBody(t, oldClient, "https://"+bind+"/")
	if code != 200 || body != "2" || proto != 2 {
		t.Fatal("existing HTTP/2 connection lost its pinned configuration", code, body, proto)
	}
	fresh := frontClient(t, roots, true)
	code, body, proto = fetchBody(t, fresh, "https://"+bind+"/")
	if code != 200 || body != "1" || proto != 2 {
		t.Fatal("fresh h2 frontend did not use h1 backend", code, body, proto)
	}
	h1 := frontClient(t, roots, false)
	code, body, proto = fetchBody(t, h1, "https://"+bind+"/")
	if code != 200 || body != "1" || proto != 1 {
		t.Fatal("h1 ALPN failed", code, body, proto)
	}
}

func TestCleartextHTTP2Backend(t *testing.T) {
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, r.ProtoMajor) }))
	upstream.Config.Protocols = new(http.Protocols)
	upstream.Config.Protocols.SetUnencryptedHTTP2(true)
	upstream.Start()
	defer upstream.Close()
	e := testEngine(t)
	bind := address(t)
	l := listener(bind, "l7-http", "tcp", "pool")
	l.Routes[0].ALPN = "h2"
	apply(t, e, Config{Backends: []Backend{backend("pool", upstream.Listener.Addr().String())}, Listeners: []Listener{l}})
	client := &http.Client{Timeout: 4 * time.Second}
	code, body, _ := fetchBody(t, client, "http://"+bind+"/")
	if code != 200 || body != "2" {
		t.Fatal("h2c backend failed", code, body)
	}
}

func readFrame(reader io.Reader) (byte, []byte, error) {
	var h [2]byte
	if _, err := io.ReadFull(reader, h[:]); err != nil {
		return 0, nil, err
	}
	size := uint64(h[1] & 127)
	if size == 126 {
		var length [2]byte
		if _, err := io.ReadFull(reader, length[:]); err != nil {
			return 0, nil, err
		}
		size = uint64(binary.BigEndian.Uint16(length[:]))
	} else if size == 127 {
		var length [8]byte
		if _, err := io.ReadFull(reader, length[:]); err != nil {
			return 0, nil, err
		}
		size = binary.BigEndian.Uint64(length[:])
	}
	if size > 1<<20 {
		return 0, nil, fmt.Errorf("oversized test frame")
	}
	var mask [4]byte
	if h[1]&128 != 0 {
		if _, err := io.ReadFull(reader, mask[:]); err != nil {
			return 0, nil, err
		}
	}
	payload := make([]byte, int(size))
	if _, err := io.ReadFull(reader, payload); err != nil {
		return 0, nil, err
	}
	if h[1]&128 != 0 {
		for i := range payload {
			payload[i] ^= mask[i%4]
		}
	}
	return h[0] & 15, payload, nil
}
func writeFrame(writer io.Writer, opcode byte, payload []byte, masked bool) error {
	header := []byte{0x80 | opcode}
	flag := byte(0)
	if masked {
		flag = 128
	}
	if len(payload) < 126 {
		header = append(header, flag|byte(len(payload)))
	} else {
		header = append(header, flag|126, byte(len(payload)>>8), byte(len(payload)))
	}
	data := append([]byte(nil), payload...)
	if masked {
		mask := []byte{0x12, 0x34, 0x56, 0x78}
		header = append(header, mask...)
		for i := range data {
			data[i] ^= mask[i%4]
		}
	}
	_, err := writer.Write(append(header, data...))
	return err
}
func wsServer(t *testing.T, encrypted bool) *httptest.Server {
	t.Helper()
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 1 || !isWebSocket(r) {
			http.Error(w, "requires WebSocket over h1", 400)
			return
		}
		conn, rw, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		digest := sha1.Sum([]byte(r.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: %s\r\n\r\n", base64.StdEncoding.EncodeToString(digest[:]))
		_ = rw.Flush()
		for {
			op, payload, err := readFrame(rw)
			if err != nil {
				return
			}
			if op == 8 {
				return
			}
			if op == 9 {
				op = 10
			}
			if err = writeFrame(rw, op, payload, false); err != nil {
				return
			}
			if err = rw.Flush(); err != nil {
				return
			}
		}
	})
	server := httptest.NewUnstartedServer(handler)
	server.EnableHTTP2 = encrypted
	if encrypted {
		server.StartTLS()
	} else {
		server.Start()
	}
	t.Cleanup(server.Close)
	return server
}
func connectWS(t *testing.T, bind string, roots *x509.CertPool) (net.Conn, *bufio.Reader) {
	t.Helper()
	var conn net.Conn
	var err error
	if roots == nil {
		conn, err = net.DialTimeout("tcp", bind, 3*time.Second)
	} else {
		conn, err = tls.DialWithDialer(&net.Dialer{Timeout: 3 * time.Second}, "tcp", bind, &tls.Config{RootCAs: roots, NextProtos: []string{"http/1.1"}})
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
	fmt.Fprintf(conn, "GET /ws?location=de HTTP/1.1\r\nHost: %s\r\nConnection: keep-alive, Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nX-Vexus-Location: de\r\n\r\n", bind)
	reader := bufio.NewReader(conn)
	response, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != 101 {
		body, _ := io.ReadAll(response.Body)
		_ = response.Body.Close()
		t.Fatalf("WebSocket upgrade: %d %q", response.StatusCode, body)
	}
	if response.Header.Get("Sec-WebSocket-Accept") != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" {
		t.Fatal("WebSocket handshake was modified")
	}
	return conn, reader
}
func wsExchange(t *testing.T, conn net.Conn, reader *bufio.Reader, opcode byte, payload []byte) {
	t.Helper()
	_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
	if err := writeFrame(conn, opcode, payload, true); err != nil {
		t.Fatal(err)
	}
	gotOp, got, err := readFrame(reader)
	wantOp := opcode
	if opcode == 9 {
		wantOp = 10
	}
	if err != nil || gotOp != wantOp || !bytesEqual(got, payload) {
		t.Fatalf("WebSocket payload mismatch: op=%d len=%d error=%v", gotOp, len(got), err)
	}
}
func bytesEqual(a, b []byte) bool { return string(a) == string(b) }

func TestWebSocketHTTPAndHTTPSWithReload(t *testing.T) {
	for _, encrypted := range []bool{false, true} {
		t.Run(fmt.Sprintf("TLS=%v", encrypted), func(t *testing.T) {
			upstream := wsServer(t, encrypted)
			e := testEngine(t)
			e.transport.ResponseHeaderTimeout = 50 * time.Millisecond
			bind := address(t)
			l := listener(bind, "l7-http", "tcp", "pool")
			l.Routes[0].Path = "/ws"
			l.Routes[0].Headers = map[string]string{"X-Vexus-Location": "de"}
			var roots *x509.CertPool
			if encrypted {
				l, roots = tlsListener(t, l)
				l.ALPN = []string{"h2", "http/1.1"}
				l.Routes[0].Scheme = "https"
				l.Routes[0].ALPN = "h2"
				l.Routes[0].TLSVerify = boolPtr(false)
			}
			config := Config{Backends: []Backend{backend("pool", upstream.Listener.Addr().String())}, Listeners: []Listener{l}}
			apply(t, e, config)
			conn, reader := connectWS(t, bind, roots)
			wsExchange(t, conn, reader, 1, []byte("hello"))
			wsExchange(t, conn, reader, 2, []byte(strings.Repeat("binary", 3000)))
			wsExchange(t, conn, reader, 9, []byte("ping"))
			time.Sleep(80 * time.Millisecond)
			wsExchange(t, conn, reader, 1, []byte("past header timeout"))
			if encrypted {
				config.Listeners[0].Routes[0].TLSVerify = boolPtr(true)
			} else {
				config.Listeners[0].Routes[0].Headers = map[string]string{"X-Vexus-Location": "other"}
			}
			apply(t, e, config)
			wsExchange(t, conn, reader, 1, []byte("after reload"))
			client := frontClient(t, roots, false)
			scheme := "http"
			want := 404
			if encrypted {
				scheme = "https"
				want = 502
			}
			req, _ := http.NewRequest("GET", scheme+"://"+bind+"/ws", nil)
			req.Header.Set("Connection", "Upgrade")
			req.Header.Set("Upgrade", "websocket")
			req.Header.Set("Sec-WebSocket-Version", "13")
			req.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
			req.Header.Set("X-Vexus-Location", "de")
			response, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			_ = response.Body.Close()
			if response.StatusCode != want {
				t.Fatal("new WebSocket ignored updated headers/TLS verification policy", response.StatusCode, want)
			}
			config.Listeners = nil
			apply(t, e, config)
			wsExchange(t, conn, reader, 1, []byte("after listener removal"))
			_ = conn.Close()
		})
	}
}
