package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type helloConn struct {
	net.Conn
	reader io.Reader
}

func (c helloConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

// Discard TLS server alerts; passthrough never sends a server handshake to the client.
func (c helloConn) Write(p []byte) (int, error) { return len(p), nil }
func sniffSNI(c net.Conn) (string, []byte, error) {
	var captured bytes.Buffer
	name := ""
	found := false
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	defer c.SetReadDeadline(time.Time{})
	tap := helloConn{c, io.TeeReader(io.LimitReader(c, 256<<10), &captured)}
	server := tls.Server(tap, &tls.Config{GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
		name = hello.ServerName
		found = true
		return nil, errors.New("hello captured")
	}})
	_ = server.Handshake()
	if !found {
		return "", nil, errors.New("invalid or oversized TLS ClientHello")
	}
	return name, captured.Bytes(), nil
}

type countedWriter struct {
	writer io.Writer
	add    func(int64)
}

var streamBuffers = sync.Pool{New: func() any { buffer := make([]byte, 32<<10); return &buffer }}

func copyStream(dst io.Writer, src io.Reader) (int64, error) {
	buffer := streamBuffers.Get().(*[]byte)
	defer streamBuffers.Put(buffer)
	return io.CopyBuffer(dst, src, *buffer)
}

func (w countedWriter) Write(p []byte) (int, error) {
	n, err := w.writer.Write(p)
	w.add(int64(n))
	return n, err
}

func (e *Engine) serveTCP(b *binding) {
	for {
		c, err := b.tcp.Accept()
		if err != nil {
			return
		}
		snapshot := e.current.Load()
		g := snapshot.Groups[b.key]
		if g == nil {
			_ = c.Close()
			continue
		}
		go e.proxyTCP(c, snapshot, g)
	}
}
func (e *Engine) proxyTCP(c net.Conn, s *Snapshot, g *Group) {
	defer c.Close()
	sni := ""
	var initial []byte
	var err error
	if g.Mode == "l4-sni" {
		sni, initial, err = sniffSNI(c)
		if err != nil {
			e.errors.Add(1)
			return
		}
	}
	route, ok := matchRoute(g, sni, nil)
	if !ok {
		e.errors.Add(1)
		return
	}
	target, state, err := e.choose(s, route.BackendID, clientIP(c.RemoteAddr().String()), "tcp")
	if err != nil {
		e.errors.Add(1)
		return
	}
	defer e.release(state)
	upstream, err := net.DialTimeout("tcp", target.Address, 10*time.Second)
	if err != nil {
		e.errors.Add(1)
		return
	}
	upstream = e.shapeConn(upstream, route.RateGroup)
	defer upstream.Close()
	if target.ProxyProtocol != "" && target.ProxyProtocol != "none" {
		_ = upstream.SetWriteDeadline(time.Now().Add(10 * time.Second))
		err := writeProxyHeader(upstream, target.ProxyProtocol, c.RemoteAddr(), c.LocalAddr())
		_ = upstream.SetWriteDeadline(time.Time{})
		if err != nil {
			e.errors.Add(1)
			return
		}
	}
	if len(initial) > 0 {
		n, err := upstream.Write(initial)
		e.in.Add(int64(n))
		state.BytesIn.Add(int64(n))
		if err != nil {
			return
		}
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, err := copyStream(countedWriter{upstream, func(n int64) { e.in.Add(n); state.BytesIn.Add(n) }}, c)
		if v, ok := upstream.(interface{ CloseWrite() error }); ok {
			_ = v.CloseWrite()
		}
		if err != nil {
			_ = upstream.Close()
			_ = c.Close()
		}
	}()
	go func() {
		defer wg.Done()
		_, err := copyStream(countedWriter{c, func(n int64) { e.out.Add(n); state.BytesOut.Add(n) }}, upstream)
		if v, ok := c.(*net.TCPConn); ok {
			_ = v.CloseWrite()
		}
		if err != nil {
			_ = upstream.Close()
			_ = c.Close()
		}
	}()
	wg.Wait()
}

// PROXY precedes the original TLS ClientHello, so the upstream receives the
// client's address without terminating or changing its TLS session.
func writeProxyHeader(w io.Writer, version string, source, destination net.Addr) error {
	src, sourceOK := source.(*net.TCPAddr)
	dst, destinationOK := destination.(*net.TCPAddr)
	if !sourceOK || !destinationOK {
		return errors.New("PROXY requires TCP addresses")
	}
	sourceIP, destinationIP := src.IP.To4(), dst.IP.To4()
	family := byte(0x11)
	network := "TCP4"
	if sourceIP == nil || destinationIP == nil {
		sourceIP, destinationIP = src.IP.To16(), dst.IP.To16()
		family, network = 0x21, "TCP6"
	}
	if sourceIP == nil || destinationIP == nil {
		return errors.New("invalid PROXY address")
	}
	if version == "v1" {
		_, err := fmt.Fprintf(w, "PROXY %s %s %s %d %d\r\n", network, sourceIP, destinationIP, src.Port, dst.Port)
		return err
	}
	if version != "v2" {
		return errors.New("unknown PROXY protocol")
	}
	header := append([]byte("\r\n\r\n\x00\r\nQUIT\n"), 0x21, family, 0, byte(len(sourceIP)*2+4))
	header = append(header, sourceIP...)
	header = append(header, destinationIP...)
	header = binary.BigEndian.AppendUint16(header, uint16(src.Port))
	header = binary.BigEndian.AppendUint16(header, uint16(dst.Port))
	_, err := io.Copy(w, bytes.NewReader(header))
	return err
}

type udpSession struct {
	conn   net.Conn
	remote *net.UDPAddr
	state  *targetState
	shaper *trafficShaper
	ctx    context.Context
	cancel context.CancelFunc
}

func (e *Engine) serveUDP(b *binding) {
	buffer := make([]byte, 65535)
	for {
		n, remote, err := b.udp.ReadFromUDP(buffer)
		if err != nil {
			return
		}
		key := remote.String()
		value, exists := b.sessions.Load(key)
		if !exists {
			b.mu.Lock()
			if !b.accepting.Load() {
				b.mu.Unlock()
				continue
			}
			s := e.current.Load()
			g := s.Groups[b.key]
			if g == nil {
				b.mu.Unlock()
				continue
			}
			route, ok := matchRoute(g, "", nil)
			if !ok {
				b.mu.Unlock()
				continue
			}
			target, state, err := e.choose(s, route.BackendID, remote.IP.String(), "udp")
			if err != nil {
				e.errors.Add(1)
				b.mu.Unlock()
				continue
			}
			conn, err := net.DialTimeout("udp", target.Address, 5*time.Second)
			if err != nil {
				e.release(state)
				e.errors.Add(1)
				b.mu.Unlock()
				continue
			}
			ctx, cancel := context.WithCancel(context.Background())
			session := &udpSession{conn: conn, remote: remote, state: state, shaper: e.shaper(route.RateGroup), ctx: ctx, cancel: cancel}
			b.sessions.Store(key, session)
			b.count.Add(1)
			b.mu.Unlock()
			value = session
			go func(key string, session *udpSession) {
				defer func() {
					session.cancel()
					_ = session.conn.Close()
					b.sessions.Delete(key)
					e.release(session.state)
					if b.count.Add(-1) == 0 && !b.accepting.Load() {
						_ = b.udp.Close()
					}
				}()
				response := make([]byte, 65535)
				for {
					_ = session.conn.SetReadDeadline(time.Now().Add(60 * time.Second))
					n, err := session.conn.Read(response)
					if err != nil {
						return
					}
					if session.shaper != nil {
						if err := session.shaper.outgoing.wait(session.ctx, n); err != nil {
							return
						}
					}
					n, err = b.udp.WriteToUDP(response[:n], session.remote)
					if err != nil {
						return
					}
					e.out.Add(int64(n))
					session.state.BytesOut.Add(int64(n))
				}
			}(key, session)
		}
		session := value.(*udpSession)
		if session.shaper != nil {
			if err := session.shaper.incoming.wait(session.ctx, n); err != nil {
				continue
			}
		}
		_ = session.conn.SetReadDeadline(time.Now().Add(60 * time.Second))
		written, err := session.conn.Write(buffer[:n])
		if err != nil {
			e.errors.Add(1)
		}
		e.in.Add(int64(written))
		session.state.BytesIn.Add(int64(written))
	}
}

// Measure at the client socket, including HTTP headers, TLS and upgraded streams.
type meteredConn struct {
	net.Conn
	in, out *atomic.Int64
}

func (c *meteredConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.in.Add(int64(n))
	return n, err
}
func (c *meteredConn) Write(p []byte) (int, error) {
	n, err := c.Conn.Write(p)
	c.out.Add(int64(n))
	return n, err
}

type contextKey struct{}
type pinnedRoute struct {
	snapshot *Snapshot
	group    *Group
}

type transportKey struct {
	scheme, alpn, serverName string
	rateGroup                string
	insecure                 bool
	target                   *targetState
}

func isWebSocket(r *http.Request) bool {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return false
	}
	for _, token := range strings.Split(r.Header.Get("Connection"), ",") {
		if strings.EqualFold(strings.TrimSpace(token), "upgrade") {
			return true
		}
	}
	return false
}
func (e *Engine) upstreamTransport(route Route, websocket bool, target *targetState) *http.Transport {
	scheme, alpn := route.Scheme, route.ALPN
	if scheme == "" {
		scheme = "http"
	}
	if alpn == "" {
		alpn = "auto"
	}
	if websocket {
		alpn = "h1"
	}
	if scheme == "http" && alpn != "h2" && target == nil && route.RateGroup == "" {
		return e.transport
	}
	key := transportKey{scheme: scheme, alpn: alpn, target: target, rateGroup: route.RateGroup}
	if scheme == "https" {
		key.serverName = route.TLSServerName
		key.insecure = route.TLSVerify != nil && !*route.TLSVerify
	}
	if value, ok := e.transports.Load(key); ok {
		return value.(*http.Transport)
	}
	transport := e.transport.Clone()
	if target != nil {
		dial := transport.DialContext
		if dial == nil {
			dial = (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext
		}
		transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
			conn, err := dial(ctx, network, address)
			if err != nil {
				return nil, err
			}
			// Meter below upstream TLS; pools are isolated per target so an idle
			// connection cannot attribute another pool's traffic to this one.
			return &meteredConn{e.shapeConn(conn, route.RateGroup), &target.BytesOut, &target.BytesIn}, nil
		}
	}
	protocols := new(http.Protocols)
	protocols.SetHTTP1(alpn != "h2")
	protocols.SetHTTP2(scheme == "https" && alpn != "h1")
	protocols.SetUnencryptedHTTP2(scheme == "http" && alpn == "h2")
	transport.Protocols = protocols
	transport.ForceAttemptHTTP2 = alpn != "h1"
	if scheme == "https" {
		// This flag applies only to this explicitly configured upstream route.
		// Management API certificate verification is independent and always enabled.
		transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, ServerName: key.serverName, InsecureSkipVerify: key.insecure}
		if alpn == "h2" {
			transport.TLSClientConfig.VerifyConnection = func(state tls.ConnectionState) error {
				if state.NegotiatedProtocol != "h2" {
					return errors.New("backend did not negotiate h2")
				}
				return nil
			}
		}
	}
	actual, loaded := e.transports.LoadOrStore(key, transport)
	if loaded {
		transport.CloseIdleConnections()
	}
	return actual.(*http.Transport)
}
func (e *Engine) closeIdleTransports() {
	e.transport.CloseIdleConnections()
	e.transports.Range(func(_, value any) bool { value.(*http.Transport).CloseIdleConnections(); return true })
}

func (e *Engine) serveHTTP(b *binding) {
	// Pin a snapshot at connection acceptance; keepalive requests and TLS handshake
	// continue to use that snapshot, while fresh connections see updated rules.
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pinned, ok := r.Context().Value(contextKey{}).(pinnedRoute)
		if !ok || pinned.group == nil {
			http.Error(w, "listener removed", 503)
			return
		}
		s, g := pinned.snapshot, pinned.group
		sni := ""
		if r.TLS != nil {
			sni = r.TLS.ServerName
		}
		route, ok := matchRoute(g, sni, r)
		if !ok {
			http.Error(w, "no matching route", 404)
			return
		}
		if isWebSocket(r) && len(route.AllowedALPN) > 0 {
			permitted := false
			for _, protocol := range route.AllowedALPN {
				if protocol == "h1" {
					permitted = true
				}
			}
			if !permitted {
				http.Error(w, "WebSocket requires h1; channel policy only permits h2", http.StatusForbidden)
				return
			}
		}
		target, state, err := e.choose(s, route.BackendID, clientIP(r.RemoteAddr), "tcp")
		if err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
		defer e.release(state)
		// The trusted node supplies all proxy headers. Never trust a client-supplied XFF.
		r.Header.Del("X-Forwarded-For")
		r.Header.Del("Forwarded")
		r.Header.Del("X-Forwarded-Host")
		r.Header.Del("X-Forwarded-Proto")
		scheme := route.Scheme
		if scheme == "" {
			scheme = "http"
		}
		address := target.Address
		proxy := httputil.ReverseProxy{Transport: e.upstreamTransport(route, isWebSocket(r), state), FlushInterval: -1,
			Rewrite: func(pr *httputil.ProxyRequest) {
				pr.Out.URL.Scheme = scheme
				pr.Out.URL.Host = address
				pr.Out.Host = pr.In.Host
				pr.SetXForwarded()
			},
			ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
				e.errors.Add(1)
				http.Error(w, "backend unavailable", 502)
			}}
		proxy.ServeHTTP(w, r)
	})
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 15 * time.Second, IdleTimeout: 90 * time.Second, MaxHeaderBytes: 1 << 20,
		TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12, NextProtos: []string{"h2", "http/1.1"}},
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			pinned, _ := e.pinned.LoadAndDelete(c)
			return context.WithValue(ctx, contextKey{}, pinned)
		}}
	server.Protocols = new(http.Protocols)
	server.Protocols.SetHTTP1(true)
	server.Protocols.SetHTTP2(true)
	listener := &snapshotTLSListener{Listener: b.tcp, engine: e, key: b.key, encrypted: b.encrypted}
	_ = server.Serve(listener)
}

type snapshotTLSListener struct {
	net.Listener
	engine    *Engine
	key       string
	encrypted bool
}

func (l *snapshotTLSListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	snapshot := l.engine.current.Load()
	g := snapshot.Groups[l.key]
	if g == nil {
		_ = conn.Close()
		return nil, net.ErrClosed
	}
	if !l.encrypted {
		conn = &meteredConn{Conn: conn, in: &l.engine.in, out: &l.engine.out}
		l.engine.pinned.Store(conn, pinnedRoute{snapshot, g})
		return conn, nil
	}
	config := &tls.Config{MinVersion: tls.VersionTLS12, GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
		for _, entry := range g.certificates {
			for _, name := range entry.names {
				if matchesName(name, hello.ServerName) {
					return &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{entry.cert}, NextProtos: entry.alpn}, nil
				}
			}
		}
		return nil, errors.New("no matching TLS certificate for " + strings.ToLower(hello.ServerName))
	}}
	tlsConn := tls.Server(&meteredConn{Conn: conn, in: &l.engine.in, out: &l.engine.out}, config)
	l.engine.pinned.Store(tlsConn, pinnedRoute{snapshot, g})
	return tlsConn, nil
}
